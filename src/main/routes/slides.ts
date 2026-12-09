import { Router, Request, Response } from 'express';
import http from 'http';
import type { StateStore } from '../state';
import type { AuthManager } from '../auth';
import type { SlidesWindowManager } from '../slides/window-manager';
import type { AppSettings } from '../app-settings';
import { requireOperator, isValidUrl } from './middleware';
import { slideLoadOp, slideNextOp, slidePrevOp, slideGotoOp, slideReloadOp, slideOfflineModeOp } from '../services/slide-ops';
import { gscStatusFields } from '../services/gsc-status';
import { param } from './params';

export interface SlidesRouterDeps {
  openGoogleAuthWindow?: () => void;
  getGoogleAuthState?: () => Promise<{ loggedIn: boolean; email: string | null }>;
  windowManager?: SlidesWindowManager;
  /** Returns backup settings for the /backup-status pull endpoint. */
  getBackupSettings?: () => { operationMode: AppSettings['operationMode']; backupIps: string[]; port: number };
}

/** HEAD or GET a single backup IP to check reachability. Returns true on a 2xx response. */
function probeBackup(ip: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: ip, port, path: '/api/status', method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume(); // drain
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

export function createSlidesRouter(store: StateStore, auth: AuthManager, deps: SlidesRouterDeps = {}): Router {
  const windowManager = deps.windowManager;
  const router = Router();
  const opGuard = requireOperator(auth);

  router.get('/auth', opGuard, async (_req: Request, res: Response) => {
    if (!deps.getGoogleAuthState) {
      res.json({ loggedIn: false, email: null });
      return;
    }
    try {
      const state = await deps.getGoogleAuthState();
      res.json(state);
    } catch {
      res.json({ loggedIn: false, email: null });
    }
  });

  router.post('/auth/open', opGuard, (_req: Request, res: Response) => {
    if (!deps.openGoogleAuthWindow) {
      res.status(501).json({ error: { code: 'NOT_IMPLEMENTED', message: 'Google auth window not available in this environment' } });
      return;
    }
    deps.openGoogleAuthWindow();
    res.json({ opened: true });
  });

  router.post('/load', opGuard, (req: Request, res: Response) => {
    const { deckUrl, instance, backupUrl } = req.body as { deckUrl?: string; instance?: string; backupUrl?: string };
    if (!deckUrl || !isValidUrl(deckUrl)) {
      res.status(400).json({ error: { code: 'INVALID_URL', message: 'deckUrl must be a valid URL' } });
      return;
    }
    const r = slideLoadOp(store, deckUrl, instance, backupUrl);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  // Read-only; unauthenticated on LAN (gated by global IP allowlist).
  router.get('/status', (_req: Request, res: Response) => {
    const state = store.getState();
    const gsc = gscStatusFields(state);
    res.json({
      slide: gsc.currentSlide,
      total: gsc.totalSlides,
      notes: state.slides?.notes ?? '',
      deckTitle: state.slides?.deckTitle ?? null,
      contentKind: state.slides?.contentKind ?? 'none',
      deckLoaded: state.slides !== null && !state.slides.isLoading,
      backupLoaded: state.slides?.backupLoaded ?? false,
      offlineMode: state.slides?.offlineMode ?? false,
      cacheWarmed: state.slides?.cacheWarmed ?? false,
    });
  });

  router.get('/thumbnails', (_req: Request, res: Response) => {
    // Legacy compat: images no longer live in state, read them from the host store.
    res.json({
      current: windowManager?.thumbnails.legacy('current') ?? null,
      next: windowManager?.thumbnails.legacy('next') ?? null,
    });
  });

  // Thumbnail bytes (spec 25 §3.6). Unauthenticated like the other read paths
  // that render pages use (IP allowlist applies); ?rev=N is a cache-buster only.
  router.get('/thumbnail/:which', (req: Request, res: Response) => {
    const which = param(req, 'which');
    if (which !== 'current' && which !== 'next') {
      res.status(404).json({ error: 'Unknown thumbnail' });
      return;
    }
    const t = windowManager?.thumbnails.get(which);
    if (!t) {
      res.status(204).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    if (t.kind === 'redirect') {
      res.redirect(302, t.url);
      return;
    }
    res.setHeader('ETag', `"${which}-${t.rev}"`);
    res.type(t.mime).send(t.data);
  });

  router.post('/offline-mode', opGuard, (req: Request, res: Response) => {
    const { enabled } = req.body as { enabled?: boolean };
    const r = slideOfflineModeOp(store, enabled === true);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/next', opGuard, (_req: Request, res: Response) => {
    const r = slideNextOp(store);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/prev', opGuard, (_req: Request, res: Response) => {
    const r = slidePrevOp(store);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/goto', opGuard, (req: Request, res: Response) => {
    const { slideIndex } = req.body as { slideIndex?: number };
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex)) {
      res.status(400).json({ error: { code: 'SLIDE_OUT_OF_RANGE', message: 'slideIndex must be an integer' } });
      return;
    }
    const r = slideGotoOp(store, slideIndex);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/reload', opGuard, (_req: Request, res: Response) => {
    const r = slideReloadOp(store);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/notes/scroll', opGuard, (req: Request, res: Response) => {
    const { direction } = req.body as { direction?: string };
    if (direction !== 'up' && direction !== 'down') {
      res.status(400).json({ error: { code: 'INVALID_PARAM', message: 'direction must be "up" or "down"' } });
      return;
    }
    if (direction === 'up') {
      windowManager?.scrollNotesUp();
    } else {
      windowManager?.scrollNotesDown();
    }
    res.json({ ok: true });
  });

  router.post('/notes/zoom', opGuard, (req: Request, res: Response) => {
    const { direction } = req.body as { direction?: string };
    if (direction !== 'in' && direction !== 'out') {
      res.status(400).json({ error: { code: 'INVALID_PARAM', message: 'direction must be "in" or "out"' } });
      return;
    }
    if (direction === 'in') {
      windowManager?.zoomInNotes();
    } else {
      windowManager?.zoomOutNotes();
    }
    res.json({ ok: true });
  });

  // Pull-based backup status — fires one GET /api/status per backup IP on request.
  router.get('/backup-status', opGuard, async (_req: Request, res: Response) => {
    if (!deps.getBackupSettings) {
      res.json({ backups: [] });
      return;
    }
    const { backupIps, port } = deps.getBackupSettings();
    const results = await Promise.all(
      backupIps.map(async (ip) => {
        const start = Date.now();
        const reachable = await probeBackup(ip, port);
        return { ip, port, reachable, lastCheckMs: Date.now() - start };
      }),
    );
    res.json({ backups: results });
  });

  return router;
}
