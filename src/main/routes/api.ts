import { parseWebrtcOrigins } from '../../shared/webrtc-sources';
import { Router, Request, Response } from 'express';
import { computePlayerAssignments, streamCapOverflow } from '../players/assignments';
import { listClaims } from '../players/claims';
import { keepIceCredentials, maskStreamSettings, parsePlayerStreamSettings } from '../players/rtc-messages';
import { DEFAULT_PLAYER_STREAM_SETTINGS, STREAM_SHOWING_PREFIX, parsePlayerOutputId } from '../../shared/players';
import type { PlayerAssignment } from '../players/types';
import { randomUUID } from 'crypto';
import os from 'os';
import type { StateStore } from '../state';
import type { AuthManager } from '../auth';
import type { ReliabilityStore } from '../reliability-store';
import type { AppState, Mode, ABInstance } from '../../shared/types';
import type { AppSettings, DirectorOffice } from '../app-settings';
import { requireOperator, requireAdmin } from './middleware';
import { gscStatusFields } from '../services/gsc-status';

const VALID_MODES: Mode[] = ['slides', 'url', 'media-library', 'camera', 'idle'];

export interface CreateApiRouterDeps {
  store: StateStore;
  auth: AuthManager;
  reliability: ReliabilityStore;
  serverStartedAt: number;
  buildDateIso: string;
  getAdminShowLocked: () => boolean;
  setAdminShowLocked: (locked: boolean) => void;
  syncAdminShowLockedToStore: () => void;
  getActiveProfileId: () => string;
  /** Server port — used to build the share URLs in GET /api/server-info. */
  port: number;
  /** Directory Electron writes crash dumps to; surfaced by GET /api/server-info. */
  crashDumpsPath: string;
  /** Display name of the active profile, shown as "Machine" in the admin UI. */
  getProfileName: () => string;
  /** Returns current backup settings for GSC status field population. */
  getBackupSettings?: () => Pick<AppSettings, 'operationMode' | 'backupIps'>;
  /** Returns all app settings (for GET /api/app-settings). */
  getAppSettings?: () => AppSettings;
  /** Persists a patch to app settings (for PATCH /api/app-settings). */
  saveAppSettingsPatch?: (patch: Partial<Omit<AppSettings, 'schemaVersion'>>) => AppSettings;
  /** Opens the Director window (Electron main only); absent in tests. */
  openDirectorWindow?: () => void;
  /** Active profile's Admin -> Monitors display preference; surfaced by GET /api/displays. */
  getDisplayPreference?: () => string | null;
}

function instKey(instance: ABInstance): 'instanceA' | 'instanceB' {
  return instance === 'A' ? 'instanceA' : 'instanceB';
}

function describeAssignment(a: PlayerAssignment | null): string | null {
  if (!a) return null;
  if (a.kind === 'stream') return a.streamId ? `${STREAM_SHOWING_PREFIX}${a.streamId}` : null;
  return a.url;
}

/** Spec 25 §3.12: host streams for the Health dashboard, with plain-language warnings. */
function streamsHealth(state: AppState) {
  const hs = state.hostStreams;
  const warnings: string[] = [];
  const overflow = streamCapOverflow(state);
  if (overflow.length > 0) {
    warnings.push(
      `Direct-peer cap (${hs.maxDirectPeers}) reached: ${overflow.join(', ')} ` +
        `${overflow.length === 1 ? 'shows' : 'show'} the snapshot instead of the stream. ` +
        'Each direct peer is one video encode on the host; raise playerStreams.maxDirectPeers only if the host has headroom.'
    );
  }
  const wantsStream = (['slides', 'url'] as const).some((t) => (state.renderOutputs[t]?.claimedOutput ?? '').startsWith('player:'));
  if (hs.enabled && wantsStream && !hs.publisherConnected) {
    warnings.push('Streaming is on but the host capture page is not connected: Slides and URLs on players show the snapshot.');
  }
  for (const s of Object.values(hs.streams)) {
    if (s.error) warnings.push(`Stream ${s.id}: ${s.error}`);
  }
  return {
    enabled: hs.enabled,
    publisherConnected: hs.publisherConnected,
    maxDirectPeers: hs.maxDirectPeers,
    maxBitrateKbps: hs.maxBitrateKbps,
    fps: hs.fps,
    list: Object.values(hs.streams).map((s) => ({
      id: s.id, live: s.live, width: s.width, height: s.height, fps: s.fps, peers: s.peers, bitrateKbps: s.bitrateKbps, error: s.error,
    })),
    overCap: overflow,
    warnings,
  };
}

export function createApiRouter(deps: CreateApiRouterDeps): Router {
  const {
    store,
    auth,
    reliability,
    serverStartedAt,
    buildDateIso,
    getAdminShowLocked,
    setAdminShowLocked,
    syncAdminShowLockedToStore,
    getActiveProfileId,
    port,
    crashDumpsPath,
    getProfileName,
    getBackupSettings,
    getAppSettings,
    saveAppSettingsPatch,
    openDirectorWindow,
    getDisplayPreference,
  } = deps;

  const router = Router();
  const opGuard = requireOperator(auth);
  const adminGuard = requireAdmin(auth);
  const reloadTimers = new Map<ABInstance, ReturnType<typeof setTimeout>>();

  // Unauthenticated on LAN (v2 plan §Connections): read-only, gated by the
  // global IP allowlist, and polled cookie-less by the GSC Companion module.
  // GSC-compat flat fields are merged alongside the AppState fields.
  router.get('/status', (_req: Request, res: Response) => {
    const state = store.getState();
    // Player addresses are operator-visible only (spec 25 §3.3); this route is unauthenticated.
    const players = Object.fromEntries(
      Object.entries(state.players).map(([id, p]) => [id, { ...p, address: '' }])
    );
    res.json({ ...state, players, ...gscStatusFields(state, getBackupSettings?.()) });
  });

  router.get('/debug/logs', adminGuard, (_req: Request, res: Response) => {
    res.json({
      errors: reliability.getErrors(),
      warnings: reliability.getWarnings(),
      processUptimeMs: process.uptime() * 1000,
      nodeVersion: process.version,
    });
  });

  router.get('/debug/logs', adminGuard, (_req: Request, res: Response) => {
    res.json({
      errors: reliability.getErrors(),
      warnings: reliability.getWarnings(),
      processUptimeMs: process.uptime() * 1000,
      nodeVersion: process.version,
    });
  });

  router.get('/health', adminGuard, (_req: Request, res: Response) => {
    const state = store.getState();
    const assignments = computePlayerAssignments(state);
    const mem = process.memoryUsage();
    const heapUsedMb = Math.round(mem.heapUsed / (1024 * 1024));
    const heapTotalMb = Math.round(mem.heapTotal / (1024 * 1024));
    const pctUsed = mem.heapTotal > 0 ? Math.round((mem.heapUsed / mem.heapTotal) * 100) : 0;
    const trend = reliability.pushHeapSample(mem.heapUsed);
    reliability.maybeLogMemoryPressure(heapUsedMb, heapTotalMb, pctUsed);

    const locked = getAdminShowLocked();
    const hb = reliability.getCompanionLastHeartbeat();
    const electronVer = process.versions.electron ?? null;

    res.json({
      app: {
        version: process.env.npm_package_version ?? '0.1.0',
        buildDate: buildDateIso,
        mode: locked ? 'Show Locked' : 'Rehearsal',
        uptime: Math.floor((Date.now() - serverStartedAt) / 1000),
      },
      environment: {
        node: process.version.replace(/^v/, ''),
        electron: electronVer,
        os: process.platform === 'darwin' ? 'macOS' : process.platform,
        platform: process.platform,
        arch: process.arch,
      },
      operator: {
        activeProfile: getActiveProfileId(),
        currentMode:
          state.currentMode === 'media-library'
            ? 'Media Library'
            : state.currentMode.charAt(0).toUpperCase() + state.currentMode.slice(1),
        connectedClients: state.connectionStatus.webSocketClients,
      },
      companion: {
        connected: state.connectionStatus.companionConnected,
        lastHeartbeat: hb,
        version: null as string | null,
      },
      errors: reliability.getErrors(),
      warnings: reliability.getWarnings(),
      infrastructure: {
        wanTunnel: {
          status: 'Inactive' as const,
          url: null as string | null,
          lastHeartbeat: null as string | null,
        },
        displays: state.displays.map((d) => ({
          id: d.id,
          name: d.name,
          instance: state.abState.activeInstance,
          url: state.currentUrl,
          lastUpdate: new Date().toISOString(),
        })),
      },
      resources: {
        memory: {
          heapUsed: heapUsedMb,
          heapTotal: heapTotalMb,
          percentUsed: pctUsed,
        },
        trend,
      },
      watchdog: state.watchdog,
      // Spec 25 §3.6: one row per paired player. Admin-only (address is operator-visible only).
      // Claims restored from a show profile for boxes not paired on this host (they activate on pairing).
      unpairedAssignments: listClaims(state).flatMap((c) => {
        const addr = parsePlayerOutputId(c.output);
        if (!addr || state.players?.[addr.playerId]) return [];
        return [{ playerId: addr.playerId, outputIndex: addr.outputIndex, assigned: assignments.get(addr.playerId)?.find((a) => a.index === addr.outputIndex)?.assignment?.url ?? null }];
      }),
      players: Object.values(state.players ?? {}).map((p) => ({
        id: p.id,
        name: p.name,
        tier: p.tier,
        status: p.status,
        address: p.address,
        rttMs: p.rttMs,
        lastSeenAt: p.lastSeenAt,
        outputs: p.outputs.map((o) => ({
          index: o.index,
          label: o.label,
          fps: o.fps,
          showing: o.showing,
          assigned: describeAssignment(assignments.get(p.id)?.find((a) => a.index === o.index)?.assignment ?? null),
          // Spec 25 §3.12: what a streamed output decodes, as the player reports it.
          received: o.received ?? undefined,
        })),
      })),
      streams: streamsHealth(state),
    });
  });

  router.post('/panic', opGuard, (req: Request, res: Response) => {
    const { action } = req.body as { action?: string };
    if (action !== 'toggle' && action !== 'on' && action !== 'off') {
      res.status(400).json({
        error: { code: 'INVALID_MODE', message: 'action must be "toggle", "on", or "off"' },
      });
      return;
    }
    const rel = store.getState().reliability;
    let next: boolean;
    if (action === 'toggle') next = !rel.panicActive;
    else if (action === 'on') next = true;
    else next = false;
    store.setState({
      reliability: { panicActive: next, panicSlate: rel.panicSlate },
    });
    const slate = store.getState().reliability.panicSlate;
    res.json({
      panicActive: next,
      slate: { type: slate.type, value: slate.value },
      message: next ? 'Panic activated — output hidden' : 'Panic cleared — output restored',
    });
  });

  router.post('/reload-instance', opGuard, (req: Request, res: Response) => {
    const { instance, timeout: timeoutRaw } = req.body as { instance?: string; timeout?: number };
    if (instance !== 'A' && instance !== 'B') {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'instance must be "A" or "B"' } });
      return;
    }
    if (
      timeoutRaw !== undefined &&
      (typeof timeoutRaw !== 'number' || timeoutRaw <= 0 || timeoutRaw > 120)
    ) {
      res.status(400).json({
        error: { code: 'INVALID_MODE', message: 'timeout must be between 1 and 120 seconds' },
      });
      return;
    }
    const inst = instance as ABInstance;
    const state = store.getState();
    if (inst === state.abState.activeInstance) {
      res.status(400).json({
        error: {
          code: 'INVALID_INSTANCE',
          message: 'Cannot reload on-air instance; use off-air instance for safe reload.',
        },
      });
      return;
    }
    /** Simulated async completion (real URL/slides reload is slower; short delay for tests/SOP polling). */
    const delayMs = 50;

    const prevT = reloadTimers.get(inst);
    if (prevT) clearTimeout(prevT);

    const key = instKey(inst);
    const cur = state.abState[key];
    store.setState({
      abState: {
        ...state.abState,
        [key]: { ...cur, isLoading: true, isReady: false },
      },
    });

    const startIso = new Date().toISOString();
    const t = setTimeout(() => {
      const s = store.getState();
      const k = instKey(inst);
      const row = s.abState[k];
      store.setState({
        abState: {
          ...s.abState,
          [k]: { ...row, isLoading: false, isReady: true },
        },
      });
      reloadTimers.delete(inst);
    }, delayMs);
    reloadTimers.set(inst, t);

    res.status(202).json({
      status: 'reloading',
      instance: inst,
      startTime: startIso,
      estimatedComplete: new Date(Date.now() + delayMs).toISOString(),
    });
  });

  router.get('/instance-status', opGuard, (req: Request, res: Response) => {
    const q = req.query.instance as string | undefined;
    if (q !== 'A' && q !== 'B') {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'instance query must be A or B' } });
      return;
    }
    const inst = q as ABInstance;
    const state = store.getState();
    const row = state.abState[instKey(inst)];
    const status = row.isLoading ? 'loading' : row.isReady ? 'ready' : 'idle';
    const url = row.url ?? state.currentUrl;
    res.json({
      instance: inst,
      status,
      url,
      lastUpdate: new Date().toISOString(),
      message: `Instance ${inst} — ${status === 'ready' ? 'Ready' : status === 'loading' ? 'Loading' : 'Idle'}`,
    });
  });

  router.post('/show-lock', adminGuard, (req: Request, res: Response) => {
    const { action, confirmationToken } = req.body as { action?: string; confirmationToken?: string };
    if (action === 'unlock') {
      setAdminShowLocked(false);
      syncAdminShowLockedToStore();
      res.json({
        showLockActive: false,
        message: 'Show lock cleared — rehearsal mode',
      });
      return;
    }
    if (action !== 'lock') {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'action must be "lock" or "unlock"' } });
      return;
    }
    if (getAdminShowLocked()) {
      res.status(400).json({
        error: { code: 'INVALID_MODE', message: 'Show lock is already active' },
      });
      return;
    }
    if (!confirmationToken) {
      const arm = reliability.armShowLock();
      res.status(202).json({
        status: arm.status,
        message: arm.message,
        confirmationToken: arm.confirmationToken,
      });
      return;
    }
    const consumed = reliability.consumeShowLockConfirmation(confirmationToken);
    if (!consumed.ok) {
      res.status(400).json({
        error: {
          code: 'INVALID_TOKEN',
          message: consumed.reason === 'expired' ? 'Confirmation token expired' : 'Invalid confirmation token',
        },
      });
      return;
    }
    setAdminShowLocked(true);
    syncAdminShowLockedToStore();
    res.json({
      showLockActive: true,
      message: 'Admin is now locked — access to /admin is blocked',
    });
  });

  router.get('/displays', opGuard, (_req: Request, res: Response) => {
    // `defaultDisplayId` lets operator surfaces label their "Default" option
    // with the monitor it actually resolves to — the preference itself lives
    // behind an admin-only route.
    res.json({
      displays: store.getState().displays,
      defaultDisplayId: getDisplayPreference?.() ?? null,
    });
  });

  router.post('/mode', opGuard, (req: Request, res: Response) => {
    const { mode } = req.body as { mode?: string };
    if (!mode || !VALID_MODES.includes(mode as Mode)) {
      res.status(400).json({
        error: { code: 'INVALID_MODE', message: `mode must be one of: ${VALID_MODES.join(', ')}` },
      });
      return;
    }
    const nextMode = mode as Mode;
    const patch: Partial<AppState> = { currentMode: nextMode };
    if (nextMode !== 'media-library') patch.mediaLibrary = null;
    store.setState(patch);
    res.json({ currentMode: nextMode });
  });

  router.post('/ab/switch', opGuard, (req: Request, res: Response) => {
    const { instance } = req.body as { instance?: string };
    if (instance !== 'A' && instance !== 'B') {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'instance must be "A" or "B"' } });
      return;
    }
    const state = store.getState();
    store.setState({
      abState: { ...state.abState, activeInstance: instance as 'A' | 'B' },
    });
    res.json({ abState: { activeInstance: instance as 'A' | 'B' } });
  });

  // Machine identity + every LAN URL the operator/admin/Companion clients can
  // be reached on. The admin dashboard and Network pages are built from this.
  router.get('/server-info', opGuard, (_req: Request, res: Response) => {
    const addresses: Array<{ name: string; address: string; family: string }> = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const entry of list ?? []) {
        if (!entry.internal) {
          addresses.push({ name, address: entry.address, family: entry.family });
        }
      }
    }
    addresses.unshift({ name: 'localhost', address: '127.0.0.1', family: 'IPv4' });
    res.json({
      machineName: getProfileName(),
      port,
      networkAddresses: addresses,
      operatorUrls: addresses.map((a) => `http://${a.address}:${port}/operator/`),
      adminUrls: addresses.map((a) => `http://${a.address}:${port}/admin/`),
      companionUrls: addresses.map((a) => `http://${a.address}:${port}`),
      prompterUrls: addresses.map((a) => `http://${a.address}:${port}/prompter/`),
      crashDumpsPath,
      uptime: Math.floor((Date.now() - serverStartedAt) / 1000),
    });
  });

  // App settings — read and patch (admin-level; these are machine-wide)
  router.get('/app-settings', adminGuard, (_req: Request, res: Response) => {
    if (!getAppSettings) {
      res.status(501).json({ error: { code: 'NOT_IMPLEMENTED', message: 'App settings not available in this environment' } });
      return;
    }
    const s = getAppSettings();
    // Never expose secrets over the wire — operatorPin is masked (present/absent only).
    res.json({
      operationMode: s.operationMode,
      backupIps: s.backupIps,
      port: s.port,
      tunnelEnabled: s.tunnelEnabled,
      tunnelDomain: s.tunnelDomain,
      stageTimerOverlayPosition: s.stageTimerOverlayPosition,
      stageTimerOverlaySize: s.stageTimerOverlaySize,
      stageTimerOverlayEnabled: s.stageTimerOverlayEnabled,
      prompterEnabled: s.prompterEnabled,
      prompterHost: s.prompterHost,
      launchAtLogin: s.launchAtLogin,
      allowPlayersViaTunnel: s.allowPlayersViaTunnel,
      webrtcAllowedOrigins: s.webrtcAllowedOrigins,
      playerStreams: maskStreamSettings(s.playerStreams),
      director: {
        offices: s.director.offices.map((o) => ({
          id: o.id,
          name: o.name,
          baseUrl: o.baseUrl,
          hasOperatorPin: o.operatorPin.length > 0,
        })),
      },
    });
  });

  router.patch('/app-settings', adminGuard, (req: Request, res: Response) => {
    if (!saveAppSettingsPatch) {
      res.status(501).json({ error: { code: 'NOT_IMPLEMENTED', message: 'App settings not available in this environment' } });
      return;
    }
    const body = req.body as Record<string, unknown>;
    const patch: Partial<Omit<AppSettings, 'schemaVersion'>> = {};
    if (body.operationMode !== undefined) patch.operationMode = body.operationMode as AppSettings['operationMode'];
    if (body.backupIps !== undefined) patch.backupIps = body.backupIps as string[];
    if (typeof body.launchAtLogin === 'boolean') patch.launchAtLogin = body.launchAtLogin;
    if (typeof body.allowPlayersViaTunnel === 'boolean') patch.allowPlayersViaTunnel = body.allowPlayersViaTunnel;
    if (body.webrtcAllowedOrigins !== undefined) {
      const parsed = parseWebrtcOrigins(body.webrtcAllowedOrigins);
      if (!parsed.ok) {
        res.status(400).json({ error: { code: 'INVALID_URL', message: parsed.message } });
        return;
      }
      patch.webrtcAllowedOrigins = parsed.origins;
    }
    if (body.playerStreams !== undefined && body.playerStreams !== null && typeof body.playerStreams === 'object') {
      const incoming = body.playerStreams as Record<string, unknown>;
      const current = getAppSettings ? getAppSettings().playerStreams : DEFAULT_PLAYER_STREAM_SETTINGS;
      patch.playerStreams = parsePlayerStreamSettings(
        {
          ...incoming,
          ...(Array.isArray(incoming.iceServers) ? { iceServers: keepIceCredentials(incoming.iceServers, current.iceServers) } : {}),
        },
        current
      );
    }
    if (body.director !== undefined) {
      const raw = body.director as { offices?: unknown };
      const incoming = Array.isArray(raw?.offices) ? (raw.offices as unknown[]) : [];
      const current = getAppSettings ? getAppSettings().director.offices : [];
      const offices: DirectorOffice[] = incoming.map((entry) => {
        const o = (entry ?? {}) as Record<string, unknown>;
        const id = typeof o.id === 'string' && o.id.length > 0 ? o.id : randomUUID();
        const existing = current.find((c) => c.id === id);
        // Blank PIN on an edit means "keep the existing one" — the GET
        // endpoint never returns the real PIN, so the admin UI can't round-trip it.
        const operatorPin =
          typeof o.operatorPin === 'string' && o.operatorPin.length > 0
            ? o.operatorPin
            : existing?.operatorPin ?? '';
        return {
          id,
          name: typeof o.name === 'string' ? o.name : '',
          baseUrl: typeof o.baseUrl === 'string' ? o.baseUrl : '',
          operatorPin,
        };
      });
      patch.director = { offices };
    }
    const next = saveAppSettingsPatch(patch);
    res.json({
      operationMode: next.operationMode,
      backupIps: next.backupIps,
      launchAtLogin: next.launchAtLogin,
      allowPlayersViaTunnel: next.allowPlayersViaTunnel,
      webrtcAllowedOrigins: next.webrtcAllowedOrigins,
      playerStreams: maskStreamSettings(next.playerStreams),
      director: {
        offices: next.director.offices.map((o) => ({
          id: o.id,
          name: o.name,
          baseUrl: o.baseUrl,
          hasOperatorPin: o.operatorPin.length > 0,
        })),
      },
    });
  });

  router.post('/director/open-window', adminGuard, (_req: Request, res: Response) => {
    if (!openDirectorWindow) {
      res.status(501).json({ error: { code: 'NOT_IMPLEMENTED', message: 'Director window not available in this environment' } });
      return;
    }
    openDirectorWindow();
    res.json({ opened: true });
  });

  return router;
}
