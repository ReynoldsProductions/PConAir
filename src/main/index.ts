import { app, screen, session, ipcMain, dialog, BrowserWindow } from 'electron';
import fs from 'fs';
import path from 'path';
import { createOperatorWindow } from './window';
import { appSettingsPath, loadAppSettings, resolvePort, saveAppSettings, type AppSettings } from './app-settings';
import { createTunnelManager } from './tunnel/manager';
import { showQrOverlay, hideQrOverlay } from './tunnel/qr-overlay';
import { createStageTimerOverlay } from './stagetimer/overlay';
import { createAppTray } from './tray';
import { registerSettingsIpc, openSettingsWindow } from './settings-window';
import { registerDirectorIpc, openDirectorWindow, broadcastOfficeStatus, broadcastOfficeState } from './director-window';
import { createOfficeManager } from './director/office-manager';
import { createServer } from './server';
import { getStore } from './state';
import { makePrompterState } from '../shared/types';
import { createAuthManager } from './auth';
import { createPresetsStore } from './presets';
import { createScriptDocsStore } from './prompter/script-docs';
import { fetchDocText } from './prompter/doc-source';
import { createElectronDocTransport } from './prompter/doc-transport';
import { createDocWatcher } from './prompter/doc-watcher';
import { createSlidesWindowManager } from './slides/window-manager';
import { createUrlWindowManager } from './url/window-manager';
import { createStreamCaptureWindow } from './players/stream-capture-window';
import { createPrompterWindowManager } from './prompter/window-manager';
import { createL3CueStore } from './l3/cue-store';
import { createL3ThemeStore } from './l3/theme-store';
import { createL3LogoStore } from './l3/logo-store';
import { createMediaLibraryStore } from './media-library/item-store';
import { createMediaLibraryWindowManager } from './media-library/window-manager';
import { createSlideshowEngine } from './media-library/slideshow';
import { createActionDispatcher } from './action-dispatch';
import { renderCueToPng, renderLowerThirdCardToPng } from './l3/cue-renderer';
import { wireRuntimePersistence } from './runtime-persistence';
import { snapshotDisplays } from './displays';
import { wireOutputClaimsPersistence } from './profiles/output-claims-sync';
import { bootstrapProfiles, parseProfileCliArg, getActiveMarker, loadProfile, syncActiveProfileUrlPresets, syncActiveProfileScriptDocs, clearIpAllowlistForActiveProfile } from './profiles/bootstrap';
import { bootstrapGraphicsPresets } from './graphics/bootstrap-presets';
import { profileRuntimeStatePath } from './profiles/paths';
import { parsePconairCli } from './cli-options';
import { startWatchdog } from './watchdog-electron';
import { applyLaunchAtLogin } from './launch-at-login';
import { createCameraManager } from './camera/manager';
import { cameraBootPatchFromSettings } from './camera/settings-bridge';

const cli = parsePconairCli(process.argv);
const OPERATOR_PIN = cli.operatorPin ?? process.env.PCONAIR_OPERATOR_PIN ?? '0000';
const ADMIN_PIN = cli.adminPin ?? process.env.PCONAIR_ADMIN_PIN ?? '00000000';

function validatePins(operator: string, admin: string): void {
  if (operator.length < 4) {
    console.error('PCONAIR_OPERATOR_PIN must be at least 4 characters.');
    app.exit(1);
  }
  if (admin.length < 8) {
    console.error('PCONAIR_ADMIN_PIN must be at least 8 characters.');
    app.exit(1);
  }
  if (operator === admin) {
    console.error('PCONAIR_ADMIN_PIN must be different from PCONAIR_OPERATOR_PIN.');
    app.exit(1);
  }
}

function syncDisplaysToStore(): void {
  const store = getStore();
  store.setState({ displays: snapshotDisplays() });
}

async function main() {
  validatePins(OPERATOR_PIN, ADMIN_PIN);
  const cliProfile = parseProfileCliArg(process.argv);
  const userData = app.getPath('userData');
  const settingsFile = appSettingsPath(userData);
  const appSettings = loadAppSettings(settingsFile);
  const port = resolvePort(process.env.PCONAIR_PORT, appSettings);
  applyLaunchAtLogin(appSettings.launchAtLogin);
  if (cli.clearAllowlist) {
    clearIpAllowlistForActiveProfile(userData);
    console.log('[security] IP allowlist cleared for active profile.');
  }
  const boot = bootstrapProfiles(userData, { operatorPin: OPERATOR_PIN, adminPin: ADMIN_PIN }, cliProfile);

  const store = getStore();

  const officeManager = createOfficeManager({
    onStatus: (officeId, status) => broadcastOfficeStatus(officeId, status),
    onState: (officeId, state) => broadcastOfficeState(officeId, state),
  });
  officeManager.sync(appSettings.director.offices);
  registerDirectorIpc({
    officeManager,
    getOffices: () => loadAppSettings(settingsFile).director.offices,
  });
  app.on('before-quit', () => officeManager.stopAll());
  const operatorSessionMs =
    cli.operatorSessionTimeoutSec != null
      ? cli.operatorSessionTimeoutSec * 1000
      : boot.profile.appPreferences.operatorSessionDurationMinutes * 60 * 1000;
  const adminSessionMs =
    cli.adminSessionTimeoutSec != null
      ? cli.adminSessionTimeoutSec * 1000
      : boot.profile.appPreferences.adminSessionDurationMinutes * 60 * 1000;

  const auth = createAuthManager({
    operatorPinHash: boot.profile.operatorPinHash,
    adminPinHash: boot.profile.adminPinHash,
    operatorSessionMs,
    adminSessionMs,
    maxFailures: 5,
    failureWindowMs: 5 * 60 * 1000,
    lockoutMs: 5 * 60 * 1000,
  });

  let markRuntimeFlush: () => void = () => {};
  const chain = () => {
    markRuntimeFlush();
    const id = getActiveMarker(boot.paths)?.id ?? boot.activeId;
    syncActiveProfileUrlPresets(boot.paths, id, presets.list());
  };
  const scriptDocsChain = () => {
    const id = getActiveMarker(boot.paths)?.id ?? boot.activeId;
    syncActiveProfileScriptDocs(boot.paths, id, scriptDocs.list());
  };

  const presets = createPresetsStore(chain);
  presets.replaceAll(boot.profile.urlPresets);
  const scriptDocs = createScriptDocsStore(scriptDocsChain);
  scriptDocs.replaceAll(boot.profile.scriptDocs);
  const l3Cues = createL3CueStore(chain);

  // Google Doc script source (design doc 2026-09-21-prompter-drive-scripts-design.md).
  // `fetchDoc` binds the pure fetch layer to the real, Electron-only transport;
  // the watcher polls it against the shared store every 60s so a producer's
  // edits show up as a staged, amber "update ready" without anyone coordinating
  // over comms. Stopped alongside the other long-lived resources on quit.
  const fetchDoc = (docId: string) => fetchDocText(docId, createElectronDocTransport());
  const docWatcher = createDocWatcher({
    store,
    fetchDoc,
    now: Date.now,
    setIntervalFn: setInterval,
    clearIntervalFn: (handle) => clearInterval(handle as NodeJS.Timeout),
  });
  app.on('before-quit', () => docWatcher.stop());
  const persistPath = profileRuntimeStatePath(boot.paths, boot.activeId);
  markRuntimeFlush = wireRuntimePersistence(persistPath, { presets, cues: l3Cues }).markDirty;

  const mediaLibraryRoot = path.join(app.getPath('userData'), 'media-library');
  const mediaLibrary = createMediaLibraryStore({ rootDir: mediaLibraryRoot });

  const l3FilesRoot = path.join(userData, 'still-store');
  const l3ThemeStore = createL3ThemeStore({ l3FilesRoot });
  const l3Logos = createL3LogoStore({ l3FilesRoot });

  const slideshow = createSlideshowEngine({ store, media: mediaLibrary });

  syncDisplaysToStore();
  screen.on('display-added', syncDisplaysToStore);
  screen.on('display-removed', syncDisplaysToStore);
  screen.on('display-metrics-changed', syncDisplaysToStore);

  function getDisplayPreference(): string | null {
    const id = getActiveMarker(boot.paths)?.id ?? boot.activeId;
    return loadProfile(boot.paths, id)?.displayPreference ?? null;
  }

  const slidesManager = createSlidesWindowManager({ store, getDisplayPreference });
  slidesManager.initialize();

  // Set once createServer() below constructs the transport engine alongside
  // the package hub. `panic` reads this lazily (it is a live binding, not a
  // snapshot) so construction order — dispatcher built before the server —
  // does not matter; see action-dispatch.ts's getTransportEngine doc.
  let transportEngineRef: import('./packages/transport').TransportEngine | null = null;

  const dispatchAction = createActionDispatcher({
    store,
    auth,
    presets,
    cues: l3Cues,
    logos: l3Logos,
    media: mediaLibrary,
    slideshow,
    windowManager: slidesManager,
    getPrompterHost: () => loadAppSettings(settingsFile).prompterHost,
    isPrompterEnabled: () => loadAppSettings(settingsFile).prompterEnabled,
    getBackupSettings: () => {
      const s = loadAppSettings(settingsFile);
      return { operationMode: s.operationMode, backupIps: s.backupIps, port };
    },
    getTransportEngine: () => transportEngineRef,
    scriptDocsStore: scriptDocs,
    fetchDoc,
  });

  const urlManager = createUrlWindowManager({ store, getDisplayPreference });

  // Talent-facing prompter output — opened on demand from Admin → Prompter,
  // on whichever monitor the confidence display or glass rig is wired to.
  const prompterManager = createPrompterWindowManager({ getPort: () => port, getDisplayPreference });
  urlManager.initialize();

  const mediaLibraryManager = createMediaLibraryWindowManager({ store, media: mediaLibrary, getDisplayPreference });
  mediaLibraryManager.initialize();

  const stageTimerOverlay = createStageTimerOverlay({
    getCredentials: () => {
      const s = loadAppSettings(settingsFile);
      return { roomId: s.stagetimerRoomId, apiKey: s.stagetimerApiKey };
    },
    getNotesWindowBounds: () => slidesManager.getNotesWindowBounds(),
  });
  store.setState({
    stageTimer: {
      overlayEnabled: false, // restored below once the server is up
      overlayPosition: appSettings.stageTimerOverlayPosition,
      overlaySize: appSettings.stageTimerOverlaySize,
      roomId: appSettings.stagetimerRoomId,
      configured: appSettings.stagetimerRoomId !== null && appSettings.stagetimerApiKey !== null,
    },
    prompter: {
      ...makePrompterState(),
      enabled: appSettings.prompterEnabled,
      host: appSettings.prompterHost,
    },
  });

  // Spec 25: restore output claims from the active profile (after the prompter
  // state above was reset), then save them back on change.
  wireOutputClaimsPersistence({
    store,
    paths: boot.paths,
    getActiveProfileId: () => getActiveMarker(boot.paths)?.id ?? boot.activeId,
  });

  const tunnelManager = createTunnelManager({
    store,
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    resourcesPath: app.isPackaged ? process.resourcesPath : null,
  });
  const startTunnelFromSettings = (): void => {
    const s = loadAppSettings(settingsFile);
    tunnelManager.start({ token: s.tunnelToken, domain: s.tunnelDomain });
  };
  // Camera mode (spec 24 Phase 1A): restore the operator's persisted choices
  // on boot. permissionStatus/connectionStatus are deliberately NOT seeded
  // here -- they are live/transient and the camera manager below re-probes
  // them, exactly like tunnel.status is runtime-only while tunnel.enabled is
  // seeded from settings just below.
  store.setState({
    camera: { ...store.getState().camera, ...cameraBootPatchFromSettings(appSettings) },
  });
  const cameraManager = createCameraManager({ store });
  cameraManager.initialize();
  app.on('before-quit', () => cameraManager.destroy());

  store.setState({
    tunnel: {
      ...store.getState().tunnel,
      enabled: appSettings.tunnelEnabled,
      pinRequired: appSettings.tunnelPinHash !== null,
    },
  });

  const server = createServer({
    store,
    auth,
    presets,
    l3Cues,
    l3ThemeStore,
    l3Logos,
    l3FilesRoot,
    mediaLibrary,
    slideshow,
    dispatchAction,
    port,
    getTunnelPinHash: () => loadAppSettings(settingsFile).tunnelPinHash,
    startTunnel: startTunnelFromSettings,
    stopTunnel: () => tunnelManager.stop(),
    saveTunnelSettings: (patch) => {
      saveAppSettings(settingsFile, patch);
    },
    showQrOverlay,
    hideQrOverlay,
    stageTimer: {
      showOverlay: (position, size) => stageTimerOverlay.show(position, size),
      hideOverlay: () => stageTimerOverlay.hide(),
      updateOverlaySettings: (position, size) => stageTimerOverlay.updateSettings(position, size),
      saveStageTimerSettings: (patch) => {
        saveAppSettings(settingsFile, patch);
      },
      hasApiKey: () => loadAppSettings(settingsFile).stagetimerApiKey !== null,
    },
    openGoogleAuthWindow: () => slidesManager.openGoogleAuthWindow(),
    getGoogleAuthState: () => slidesManager.getGoogleAuthState(),
    // Survives a crash mid-show: headlines and name-card copy come back, while
    // on-air flags stay off (see the package manifests' transientFields).
    packageStatePath: path.join(userData, 'package-state.json'),
    packagesRoot: (() => {
      const userPackages = path.join(userData, 'packages');
      fs.mkdirSync(userPackages, { recursive: true });
      // Bundled packages ship with the app (forge extraResource); user packages
      // load after them so a user folder can't shadow a bundled id.
      const bundled = app.isPackaged
        ? path.join(process.resourcesPath, 'bundled-packages')
        : path.join(app.getAppPath(), 'bundled-packages');
      return [bundled, userPackages];
    })(),
    graphicsRoot: app.isPackaged
      ? path.join(process.resourcesPath, 'graphics')
      : path.join(app.getAppPath(), 'graphics'),
    // Shared package runtime. Shipped as its own extraResource (see
    // forge.config.ts) because packaged builds don't carry the raw src/ tree.
    runtimeRoot: app.isPackaged
      ? path.join(process.resourcesPath, 'runtime')
      : path.join(app.getAppPath(), 'src/runtime'),
    // Packaged builds ship the raw `src/` tree nowhere — the vendored
    // React/Slate bundle must be copied in as its own extraResource (see
    // forge.config.ts) and located via resourcesPath, same as graphicsRoot.
    vendorRoot: app.isPackaged
      ? path.join(process.resourcesPath, 'vendor')
      : path.join(app.getAppPath(), 'src/renderer/vendor'),
    profilePaths: boot.paths,
    getActiveProfileId: () => getActiveMarker(boot.paths)?.id ?? boot.activeId,
    onProfileActivate: () => {
      app.relaunch();
      app.exit(0);
    },
    trustForwardedFor: cli.trustForwardedFor,
    renderManualCue: (cue) => renderCueToPng(cue, `http://127.0.0.1:${port}`),
    renderAdHocCard: (input) => renderLowerThirdCardToPng({ ...input, fontsOrigin: `http://127.0.0.1:${port}` }),
    getCustomLogoPath: () => loadAppSettings(settingsFile).customLogoPath,
    getCustomCssPath: () => loadAppSettings(settingsFile).customCssPath,
    saveBrandingSettings: (patch) => {
      saveAppSettings(settingsFile, patch);
    },
    slidesWindowManager: slidesManager,
    getPrompterHost: () => loadAppSettings(settingsFile).prompterHost,
    isPrompterEnabled: () => loadAppSettings(settingsFile).prompterEnabled,
    prompterWindow: prompterManager,
    scriptDocsStore: scriptDocs,
    fetchDoc,
    savePrompterSettings: (patch) => {
      saveAppSettings(settingsFile, {
        ...(patch.host !== undefined ? { prompterHost: patch.host } : {}),
        ...(patch.enabled !== undefined ? { prompterEnabled: patch.enabled } : {}),
      });
    },
    getBackupSettings: () => {
      const s = loadAppSettings(settingsFile);
      return { operationMode: s.operationMode, backupIps: s.backupIps, port };
    },
    getAppSettings: () => loadAppSettings(settingsFile),
    saveAppSettingsPatch: (patch: Partial<Omit<AppSettings, 'schemaVersion'>>) => {
      const next = saveAppSettings(settingsFile, patch);
      officeManager.sync(next.director.offices);
      if (patch.launchAtLogin !== undefined) applyLaunchAtLogin(next.launchAtLogin);
      return next;
    },
    openDirectorWindow: () => openDirectorWindow(),
    saveCameraSettings: (patch) => {
      saveAppSettings(settingsFile, patch);
    },
    listCameraDevices: () => cameraManager.listDevices(),
    refreshCameraDevices: () => cameraManager.refreshDevices(),
  });
  transportEngineRef = server.transportEngine ?? null;
  let serverError: string | null = null;
  try {
    await server.listen();
    console.log(`PConAir server running on http://localhost:${port}`);
  } catch (err) {
    serverError =
      (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `port ${port} is already in use`
        : String((err as Error).message ?? err);
    console.error(`PConAir server failed to start: ${serverError}`);
  }

  // Spec 25 §3.12: host streams of Slides and URLs to network players. The
  // hidden publisher window loads from this server, so it starts after listen.
  if (!serverError) {
    const streamCapture = createStreamCaptureWindow({
      port,
      secret: server.streams.secret,
      setCaptureProvider: (p) => server.streams.setCaptureProvider(p),
      getWindow: (source, instance) =>
        source === 'slides' ? slidesManager.getInstanceWindow(instance) : urlManager.getInstanceWindow(instance),
    });
    streamCapture.initialize();
    app.on('before-quit', () => streamCapture.destroy());
  }

  if (!serverError && appSettings.tunnelEnabled) {
    startTunnelFromSettings();
  }

  // Appliance behavior: the overlay survives restarts like the tunnel does.
  if (!serverError && appSettings.stageTimerOverlayEnabled) {
    stageTimerOverlay.show(appSettings.stageTimerOverlayPosition, appSettings.stageTimerOverlaySize);
    store.setState({ stageTimer: { ...store.getState().stageTimer, overlayEnabled: true } });
  }

  if (!serverError) {
    // Pre-authenticate the local Electron shell so tray-opened windows skip the PIN prompt.
    const opSession = auth.createTrustedSession('operator');
    await session.defaultSession.cookies.set({
      url: `http://localhost:${port}`,
      name: 'pconair_operator_session',
      value: opSession.id,
      httpOnly: true,
      expirationDate: Math.floor(opSession.expiresAt / 1000),
    });
  }

  registerSettingsIpc({
    runningPort: port,
    serverError: () => serverError,
    profilePaths: boot.paths,
    getActiveProfileId: () => getActiveMarker(boot.paths)?.id ?? boot.activeId,
  });

  // ── Branding IPC ──────────────────────────────────────────────────────────
  // File picker: choose a logo image
  ipcMain.handle('branding:choose-logo', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
    const result = await dialog.showOpenDialog(win as BrowserWindow, {
      title: 'Select brand logo',
      properties: ['openFile'],
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) {
      return { canceled: true, filePath: null };
    }
    return { canceled: false, filePath: result.filePaths[0] };
  });

  // File picker: choose a CSS file
  ipcMain.handle('branding:choose-css', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
    const result = await dialog.showOpenDialog(win as BrowserWindow, {
      title: 'Select custom CSS file',
      properties: ['openFile'],
      filters: [
        { name: 'CSS', extensions: ['css'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) {
      return { canceled: true, filePath: null };
    }
    return { canceled: false, filePath: result.filePaths[0] };
  });

  // Save-dialog: download CSS template to a location the user chooses
  ipcMain.handle('branding:download-template', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
    const result = await dialog.showSaveDialog(win as BrowserWindow, {
      title: 'Save CSS template',
      defaultPath: path.join(app.getPath('downloads'), 'pconair-branding-template.css'),
      filters: [
        { name: 'CSS', extensions: ['css'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true, filePath: null };
    }
    // The template content is served at GET /branding/template.css but we also
    // write it here so the IPC caller gets a local file without an HTTP round-trip.
    // Keep in sync with the CSS_TEMPLATE constant in routes/branding.ts.
    try {
      // Fetch from local server to avoid duplicating the template string.
      const http = await import('http');
      const templateCss: string = await new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/branding/template.css`, (res) => {
          let data = '';
          res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
          res.on('end', () => resolve(data));
        });
        req.on('error', reject);
      });
      fs.writeFileSync(result.filePath, templateCss, 'utf-8');
      return { canceled: false, filePath: result.filePath };
    } catch (err) {
      return { canceled: false, error: String((err as Error).message ?? err) };
    }
  });

  // Appliance model: no windows at boot. The tray is the only persistent UI;
  // operators use the web GUI from a browser.
  createAppTray({
    port,
    serverError,
    operatorPin: OPERATOR_PIN,
    adminPin: ADMIN_PIN,
    onOpenSettings: () => openSettingsWindow(),
    onOpenOperatorWindow: () => createOperatorWindow(port),
    onOpenDirectorWindow: () => openDirectorWindow(),
  });

  if (serverError) {
    // Surface the problem immediately so the port can be fixed without a terminal.
    openSettingsWindow();
  }
}

app.whenReady().then(main).catch((err: unknown) => {
  console.error('Failed to start PC On Air:', err);
  app.exit(1);
});

// Tray app: closing windows must not stop the server. Quit only via the tray menu.
app.on('window-all-closed', () => {
  /* keep running */
});
