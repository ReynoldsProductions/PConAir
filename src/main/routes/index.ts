import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { createAuthRouter } from './auth';
import { createApiRouter } from './api';
import { createSlidesRouter, type SlidesRouterDeps } from './slides';
import { createUrlRouter } from './url';
import { createOperatorRouter } from './operator';
import { createRemoteRouter } from './remote';
import { createPrompterControlRouter } from './prompter-control';
import { createGscCompatRouter } from './gsc-compat';
import { createTunnelRouter } from './tunnel';
import { createStageTimerRouter, type StageTimerRouterDeps } from './stagetimer';
import { createRenderRouter } from './render';
import { createPlayerShellRouter } from './player-shell';
import { createWebrtcSourcesRouter } from './webrtc-sources';
import type { WebrtcSourcesStore } from '../webrtc-sources';
import { createPackagesRouter } from './packages';
import type { PackageHub } from '../packages/state-hub';
import type { PresenceRegistry } from '../packages/presence';
import type { TransportEngine } from '../packages/transport';
import { createAdminRouter } from './admin';
import { createPresetsRouter } from './presets';
import { createL3Router } from './l3';
import { createActionRouter } from './action';
import { createBackgroundRouter } from './background';
import { createMediaLibraryRouter } from './media-library';
import { createCameraRouter } from './camera';
import { createProfilesRouter } from './profiles';
import { loadProfile } from '../profiles/bootstrap';
import { createBrandingRouter } from './branding';
import { createPrompterRouter, type PrompterRouterDeps } from './prompter';
import { createPlayersRouter, type PlayersRouterDeps } from './players';
import type { ScriptDocsStore } from '../prompter/script-docs';
import type { DocFetchResult } from '../prompter/doc-source';
import type { StateStore } from '../state';
import type { AuthManager } from '../auth';
import type { PresetsStore } from '../presets';
import type { L3CueStore } from '../l3/cue-store';
import type { L3ThemeStore } from '../l3/theme-store';
import type { L3LogoStore } from '../l3/logo-store';
import type { MediaLibraryStore } from '../media-library/item-store';
import type { SlideshowEngine } from '../media-library/slideshow';
import type { ActionDispatcher } from '../action-dispatch';
import type { ProfilePaths } from '../profiles/paths';
import type { ReliabilityStore } from '../reliability-store';
import type { L3Cue } from '../l3/cue-store';
import type { SlidesWindowManager } from '../slides/window-manager';

export interface RouteServices {
  store: StateStore;
  auth: AuthManager;
  presets: PresetsStore;
  l3Cues: L3CueStore;
  l3ThemeStore: L3ThemeStore;
  l3Logos: L3LogoStore;
  l3FilesRoot: string;
  graphicsRoot?: string;
  /**
   * Serves the shared package runtime (src/runtime) at /packages/_runtime.
   * Every package render and control page loads it instead of shipping its own
   * copy of state.js. Resolved via app.isPackaged/resourcesPath in Electron
   * main, exactly like `graphicsRoot` above.
   */
  runtimeRoot?: string;
  /**
   * Serves the vendored React + Slate design-system bundle at /vendor.
   * Omit to fall back to `VENDOR_ROOT_CANDIDATES`' self-resolving guess (works
   * for `electron-forge start` and vitest, but NOT for a packaged app — the
   * raw `src/` tree isn't shipped inside `app.asar`). Electron main passes
   * this explicitly, computed via `app.isPackaged`/`resourcesPath`, exactly
   * like `graphicsRoot` above.
   */
  vendorRoot?: string;
  mediaLibrary: MediaLibraryStore;
  /** Shared slideshow engine (same instance the action dispatcher uses). */
  slideshow?: SlideshowEngine;
  dispatchAction: ActionDispatcher;
  profilePaths: ProfilePaths;
  getActiveProfileId: () => string;
  onProfileActivate?: () => void;
  setAdminShowLocked: (locked: boolean) => void;
  syncAdminShowLockedToStore: () => void;
  closeSocketsForSession: (sessionId: string) => void;
  getAdminShowLocked: () => boolean;
  reliability: ReliabilityStore;
  serverStartedAt: number;
  buildDateIso: string;
  /** Server port — used for LAN URLs in QR codes. */
  port: number;
  crashDumpsPath: string;
  getSlidesNotes: () => Promise<string | null>;
  getProfileName: () => string;
  renderManualCue?: (cue: L3Cue) => Promise<Buffer>;
  /** Ad-hoc "export whatever is currently typed" render, for the live Lower Thirds tab. */
  renderAdHocCard?: (input: {
    name: string;
    title?: string | null;
    subtitle?: string | null;
    theme?: string | null;
    logoDataUrl?: string | null;
    side?: 'left' | 'right' | null;
  }) => Promise<Buffer>;
  /** Tunnel control hooks (Electron main); absent in tests. */
  startTunnel?: () => void;
  stopTunnel?: () => void;
  saveTunnelSettings?: (patch: {
    tunnelEnabled?: boolean;
    tunnelDomain?: string | null;
    tunnelToken?: string | null;
    tunnelPinHash?: string | null;
  }) => void;
  showQrOverlay?: (url: string, durationMs: number) => Promise<void>;
  hideQrOverlay?: () => void;
  /** Stagetimer overlay hooks (Electron main); absent in tests. */
  stageTimer?: Omit<StageTimerRouterDeps, 'store' | 'auth'>;
  /** Graphics packages hub; null when the packages system is disabled. */
  packageHub: PackageHub | null;
  /** Output presence registry (spec 16) -- which render/control pages are subscribed to each package. */
  presence: PresenceRegistry;
  /** Transport engine for packageHub; null exactly when packageHub is null. */
  transportEngine: TransportEngine | null;
  /** Per-package data source overrides (spec 20); null when packages are disabled. */
  dataOverrides: import('../packages/data-overrides').DataOverridesStore | null;
  /** Data source poller (spec 20); null when packages are disabled. */
  dataSourcePoller: import('../packages/data-sources').DataSourcePoller | null;
  /** Live text-fit overflow warnings (spec 22). */
  warningsStore: import('../packages/warnings').WarningsStore;
  /** Google Slides auth hooks (Electron main only). */
  openGoogleAuthWindow?: SlidesRouterDeps['openGoogleAuthWindow'];
  getGoogleAuthState?: SlidesRouterDeps['getGoogleAuthState'];
  /** Returns the current custom logo path from app settings (live, not cached). */
  getCustomLogoPath: () => string | null;
  /** Returns the current custom CSS path from app settings (live, not cached). */
  getCustomCssPath: () => string | null;
  /** Persists a branding settings patch to app-settings.json. */
  saveBrandingSettings: (patch: { customLogoPath?: string | null; customCssPath?: string | null }) => void;
  /** Slides window manager — enables notes scroll/zoom HTTP endpoints. */
  slidesWindowManager?: SlidesWindowManager;
  /** Returns the active prompter base URL (empty string when not configured). */
  getPrompterHost: () => string;
  /** Returns whether prompter proxy is enabled. */
  isPrompterEnabled: () => boolean;
  /** Persists prompter config to app-settings.json. */
  savePrompterSettings: (patch: { host?: string; enabled?: boolean }) => void;
  /** Fullscreen prompter output window (Electron main only); absent in tests. */
  prompterWindow?: PrompterRouterDeps['prompterWindow'];
  /** Saved Google Doc script library — pure JS, always available. */
  scriptDocsStore: ScriptDocsStore;
  /** Fetches a Google Doc's plain text; wraps `fetchDocText` with a real or fake `DocTransport`. */
  fetchDoc: (docId: string) => Promise<DocFetchResult>;
  /** Returns all app settings for GET /api/app-settings. */
  getAppSettings?: () => import('../app-settings').AppSettings;
  /** Persists a patch to app settings for PATCH /api/app-settings. */
  saveAppSettingsPatch?: (patch: Partial<Omit<import('../app-settings').AppSettings, 'schemaVersion'>>) => import('../app-settings').AppSettings;
  /** Returns backup settings for fan-out and GSC status. */
  getBackupSettings?: () => { operationMode: import('../app-settings').AppSettings['operationMode']; backupIps: string[]; port: number };
  /** Opens the Director window (Electron main only); absent in tests. */
  openDirectorWindow?: () => void;
  /** Persists camera device/output-mode/NDI choices to app-settings.json (spec 24 Phase 1A); absent in tests. */
  saveCameraSettings?: import('./camera').CameraRouterOptions['saveCameraSettings'];
  /** Track 1A's last known enumerated camera device list; absent in tests -> empty list. */
  listCameraDevices?: import('./camera').CameraRouterOptions['listDevices'];
  /** Forces a fresh camera enumeration/permission probe; absent in tests -> 501. */
  refreshCameraDevices?: import('./camera').CameraRouterOptions['refreshDevices'];
  /** Spec 25 pairing and player management; omitted = routes not mounted. */
  players?: Omit<PlayersRouterDeps, 'auth' | 'getAdminShowLocked'>;
  /** Saved WebRTC (VDO.Ninja) sources, spec 25 §3.12. */
  webrtcSources?: WebrtcSourcesStore;
}

// Renderer windows (operator, admin, remote) are loaded through this app's
// own Express server (see e.g. `src/main/window.ts`'s
// `loadURL('http://localhost:.../operator/')`), not directly from webpack's
// dev server — so a page's relative asset URLs (e.g. `../vendor/...` in
// `operator/index.html`) must resolve to a route on THIS server, regardless
// of whether webpack's asset pipeline also copies the vendored files into
// `.webpack/renderer/vendor/` (it currently does not — see task 2 report).
// Same style of candidate-path resolution as `OPERATOR_HTML_CANDIDATES` in
// `./operator.ts`, extended with one more entry since __dirname takes on
// three different shapes here depending on how this module is loaded:
//   - `.webpack/main`     (`electron-forge start` and packaged builds — main
//                          process bundled to a single directory)
//   - `src/main/routes`   (vitest, which type-checks/runs this file in place
//                          without webpack bundling)
const VENDOR_ROOT_CANDIDATES = [
  path.resolve(__dirname, '../renderer/vendor'), // .webpack/main -> .webpack/renderer/vendor (if webpack ever copies vendor/ there)
  path.resolve(__dirname, '../../src/renderer/vendor'), // .webpack/main -> <repo root>/src/renderer/vendor
  path.resolve(__dirname, '../../../src/renderer/vendor'), // src/main/routes (vitest) -> <repo root>/src/renderer/vendor
];

function resolveVendorRoot(override?: string): string {
  if (override) return override;
  for (const p of VENDOR_ROOT_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return VENDOR_ROOT_CANDIDATES[VENDOR_ROOT_CANDIDATES.length - 1];
}

export function mountRoutes(app: Express, s: RouteServices): void {
  app.use(cookieParser());

  // Vendored React + Slate design-system bundle — public, no auth (same
  // trust level as the graphics templates below; it's just static library
  // code referenced from operator/admin/remote HTML via relative <script>/
  // <link> tags).
  app.use('/vendor', express.static(resolveVendorRoot(s.vendorRoot)));

  // Built-in graphics templates — served statically (public, no auth). See specs/13.
  if (s.graphicsRoot) {
    app.use('/graphics', express.static(s.graphicsRoot));
  }

  // Shared package runtime — public, no auth, same trust level as /graphics.
  // Mounted ahead of the packages router so `_runtime` can never be shadowed
  // by a package id (validateManifest rejects a leading underscore anyway).
  // fallthrough:false so a missing file 404s here rather than leaking into the
  // package routes below.
  if (s.runtimeRoot) {
    app.use('/packages/_runtime', express.static(s.runtimeRoot, { index: false, fallthrough: false }));
  }
  app.use(
    '/auth',
    createAuthRouter(s.auth, {
      setAdminShowLocked: s.setAdminShowLocked,
      syncAdminShowLockedToStore: s.syncAdminShowLockedToStore,
      closeSocketsForSession: s.closeSocketsForSession,
    })
  );
  if (s.players) {
    app.use(createPlayersRouter({ ...s.players, auth: s.auth, getAdminShowLocked: s.getAdminShowLocked }));
  }
  app.use('/operator', createOperatorRouter(s.auth));
  app.use('/remote', createRemoteRouter(s.auth));
  app.use('/prompter-control', createPrompterControlRouter(s.auth));
  app.use(
    '/branding',
    createBrandingRouter({
      auth: s.auth,
      getCustomLogoPath: s.getCustomLogoPath,
      getCustomCssPath: s.getCustomCssPath,
      saveBrandingSettings: s.saveBrandingSettings,
    })
  );
  app.use(
    '/admin',
    createAdminRouter({
      auth: s.auth,
      getAdminShowLocked: s.getAdminShowLocked,
    })
  );
  // Mounted at the root: this router owns both the operator-facing
  // /api/prompter endpoints and the public talent display at /prompter.
  app.use(createPrompterRouter({
    store: s.store,
    auth: s.auth,
    getPrompterHost: s.getPrompterHost,
    isPrompterEnabled: s.isPrompterEnabled,
    savePrompterSettings: s.savePrompterSettings,
    prompterWindow: s.prompterWindow,
    scriptDocsStore: s.scriptDocsStore,
    fetchDoc: s.fetchDoc,
  }));
  app.use('/api/slides', createSlidesRouter(s.store, s.auth, {
    openGoogleAuthWindow: s.openGoogleAuthWindow,
    getGoogleAuthState: s.getGoogleAuthState,
    windowManager: s.slidesWindowManager,
    getBackupSettings: s.getBackupSettings,
  }));
  // GSC Companion module compat — cookie-less, IP-allowlist-gated (see gsc-compat.ts)
  app.use('/api', createGscCompatRouter(s.store));
  app.use(createRenderRouter(s.store, s.auth));
  // Tier 1 network output shell (spec 25): public like the render pages.
  app.use(createPlayerShellRouter(() => s.store.getState().webrtcAllowedOrigins ?? []));
  if (s.webrtcSources) app.use(createWebrtcSourcesRouter({ store: s.store, auth: s.auth, sources: s.webrtcSources }));
  if (s.packageHub && s.transportEngine) {
    app.use(
      createPackagesRouter({
        hub: s.packageHub,
        auth: s.auth,
        transportEngine: s.transportEngine,
        presence: s.presence,
        dataOverrides: s.dataOverrides,
        dataSourcePoller: s.dataSourcePoller,
        warningsStore: s.warningsStore,
        store: s.store,
      })
    );
  }
  app.use(
    createTunnelRouter({
      store: s.store,
      auth: s.auth,
      port: s.port,
      startTunnel: s.startTunnel,
      stopTunnel: s.stopTunnel,
      saveTunnelSettings: s.saveTunnelSettings,
      showQrOverlay: s.showQrOverlay,
      hideQrOverlay: s.hideQrOverlay,
    })
  );
  app.use(createStageTimerRouter({ store: s.store, auth: s.auth, getBackupSettings: s.getBackupSettings, ...s.stageTimer }));
  app.use('/api/url', createUrlRouter(s.store, s.auth));
  app.use('/api/presets', createPresetsRouter(s.store, s.auth, s.presets));
  app.use('/api/l3', createL3Router(s.auth, s.l3Cues, s.l3ThemeStore, s.l3Logos, s.l3FilesRoot, s.renderManualCue, s.renderAdHocCard));
  app.use('/api/media-library', createMediaLibraryRouter(s.store, s.auth, s.mediaLibrary, s.slideshow));
  app.use('/api/camera', createCameraRouter(s.store, s.auth, {
    saveCameraSettings: s.saveCameraSettings,
    listDevices: s.listCameraDevices,
    refreshDevices: s.refreshCameraDevices,
  }));
  app.use('/api/background', createBackgroundRouter({
    store: s.store,
    auth: s.auth,
    paths: s.profilePaths,
    getActiveProfileId: s.getActiveProfileId,
  }));
  app.use('/api/action', createActionRouter(s.auth, s.dispatchAction));
  app.use(
    '/api/profiles',
    createProfilesRouter({
      paths: s.profilePaths,
      getActiveProfileId: s.getActiveProfileId,
      auth: s.auth,
      presets: s.presets,
      l3Cues: s.l3Cues,
      mediaLibrary: s.mediaLibrary,
      store: s.store,
      onProfileActivate: s.onProfileActivate,
    })
  );
  app.use(
    '/api',
    createApiRouter({
      store: s.store,
      auth: s.auth,
      reliability: s.reliability,
      serverStartedAt: s.serverStartedAt,
      buildDateIso: s.buildDateIso,
      getAdminShowLocked: s.getAdminShowLocked,
      setAdminShowLocked: s.setAdminShowLocked,
      syncAdminShowLockedToStore: s.syncAdminShowLockedToStore,
      getActiveProfileId: s.getActiveProfileId,
      port: s.port,
      crashDumpsPath: s.crashDumpsPath,
      // Electron main doesn't inject getProfileName (server.ts defaults it to
      // ''), so fall back to the active profile's name — the same value the
      // admin dashboard writes back via PATCH /api/profiles/:id.
      getProfileName: () =>
        s.getProfileName() || loadProfile(s.profilePaths, s.getActiveProfileId())?.name || '',
      getBackupSettings: s.getBackupSettings,
      getAppSettings: s.getAppSettings,
      saveAppSettingsPatch: s.saveAppSettingsPatch,
      openDirectorWindow: s.openDirectorWindow,
      getDisplayPreference: () =>
        loadProfile(s.profilePaths, s.getActiveProfileId())?.displayPreference ?? null,
    })
  );
}
