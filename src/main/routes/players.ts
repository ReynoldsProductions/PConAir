// Spec 25 §3.4 — pairing and player management. Contract: src/shared/players.ts.
//
//   POST   /api/players/pair/request          no auth, rate-limited, IP-allowlist exempt (server.ts)
//   GET    /api/players/pair/status           no auth; the token is returned exactly once
//   GET    /api/admin/players                 requireAdmin
//   POST   /api/admin/players/pair            requireAdmin, refused under Show Lock
//   PATCH  /api/admin/players/:id { name }    requireAdmin
//   DELETE /api/admin/players/:id             requireAdmin (revoke)
//   POST   /api/admin/players/:id/identify    requireOperator
//   POST   /api/players/session               device token in X-PConAir-Player-Token → session cookie
//
// The two unauthenticated endpoints are refused through the Cloudflare tunnel
// unless the admin setting allowPlayersViaTunnel is on (spec 25 §3.11).

import { Router, type Request, type Response } from 'express';
import type { AuthManager } from '../auth';
import { requireAdmin, requireOperator } from './middleware';
import type { PairingService, PairingFailure } from '../players/pairing';
import type { PlayerRegistry } from '../players/registry';
import type { PlayerHubInternal } from '../players/hub';
import type { PlayerSessionStore } from '../players/http-access';
import type { FailureLimiter } from '../auth';
import { PLAYER_SESSION_COOKIE, PLAYER_SESSION_PATH, PLAYER_SESSION_TOKEN_HEADER, type PlayerSessionResponse } from '../../shared/players';
import { param } from './params';

export interface PlayersRouterDeps {
  auth: AuthManager;
  pairing: PairingService;
  registry: PlayerRegistry;
  hub: PlayerHubInternal;
  getAdminShowLocked: () => boolean;
  isViaTunnel: (req: Request) => boolean;
  allowPlayersViaTunnel: () => boolean;
  sessions: PlayerSessionStore;
  /** Bad device tokens per address on the session endpoint. */
  sessionLimiter: FailureLimiter;
}

function clientIp(req: Request): string {
  return (req as Request & { pconairClientIp?: string }).pconairClientIp ?? req.ip ?? '0.0.0.0';
}

function sendFailure(res: Response, f: PairingFailure): void {
  if (f.retryAfter !== undefined) res.set('Retry-After', String(f.retryAfter));
  res.status(f.status).json({ error: { code: f.code, message: f.message } });
}

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: 'No paired player with that id' } });
}

export function createPlayersRouter(d: PlayersRouterDeps): Router {
  const router = Router();
  const adminGuard = requireAdmin(d.auth);
  const opGuard = requireOperator(d.auth);

  function tunnelRefused(req: Request, res: Response): boolean {
    if (d.isViaTunnel(req) && !d.allowPlayersViaTunnel()) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Players are not accepted through the tunnel' } });
      return true;
    }
    return false;
  }

  router.post('/api/players/pair/request', (req, res) => {
    if (tunnelRefused(req, res)) return;
    const r = d.pairing.request(req.body, clientIp(req));
    if (!r.ok) return sendFailure(res, r);
    res.json(r.response);
  });

  router.get('/api/players/pair/status', (req, res) => {
    if (tunnelRefused(req, res)) return;
    res.json(d.pairing.status(req.query.requestId));
  });

  router.post(PLAYER_SESSION_PATH, (req, res) => {
    if (tunnelRefused(req, res)) return;
    const ip = clientIp(req);
    if (d.sessionLimiter.isLockedOut(ip)) {
      const retry = d.sessionLimiter.getRetryAfterSeconds(ip);
      if (retry !== null) res.set('Retry-After', String(retry));
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many invalid device tokens; try again later.' } });
      return;
    }
    const rec = d.registry.verifyToken(req.get(PLAYER_SESSION_TOKEN_HEADER));
    if (!rec) {
      d.sessionLimiter.recordFailure(ip);
      res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Invalid device token' } });
      return;
    }
    d.sessionLimiter.recordSuccess(ip);
    const session = d.sessions.create(rec.id);
    res.cookie(PLAYER_SESSION_COOKIE, session.id, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: session.expiresAt - Date.now(),
    });
    const body: PlayerSessionResponse = { playerId: rec.id, expiresAt: session.expiresAt };
    res.json(body);
  });

  router.get('/api/admin/players', adminGuard, (_req, res) => {
    res.json({
      players: d.registry.list().map((r) => ({
        id: r.id,
        name: r.name,
        tier: r.tier,
        pairedAt: r.pairedAt,
        online: d.hub.isOnline(r.id),
      })),
    });
  });

  router.post('/api/admin/players/pair', adminGuard, (req, res) => {
    if (d.getAdminShowLocked()) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Admin locked for show. Pairing is disabled until unlocked.' } });
      return;
    }
    const r = d.pairing.adminPair(req.body, clientIp(req));
    if (!r.ok) return sendFailure(res, r);
    d.hub.syncPaired();
    res.json({ player: d.hub.info(r.record.id) });
  });

  router.patch('/api/admin/players/:id', adminGuard, (req, res) => {
    const id = param(req, 'id');
    if (!d.registry.has(id)) return notFound(res);
    const name = (req.body as { name?: unknown } | undefined)?.name;
    const updated = typeof name === 'string' ? d.registry.rename(id, name) : null;
    if (!updated) {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'name must be 1-64 printable characters' } });
      return;
    }
    d.hub.syncPaired();
    res.json({ player: d.hub.info(id) });
  });

  router.delete('/api/admin/players/:id', adminGuard, (req, res) => {
    const id = param(req, 'id');
    if (!d.registry.has(id)) return notFound(res);
    d.hub.revoke(id);
    res.json({ ok: true });
  });

  router.post('/api/admin/players/:id/identify', opGuard, (req, res) => {
    const id = param(req, 'id');
    if (!d.registry.has(id)) return notFound(res);
    const raw = (req.body as { seconds?: unknown } | undefined)?.seconds;
    if (raw !== undefined && (typeof raw !== 'number' || !Number.isFinite(raw))) {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'seconds must be a number' } });
      return;
    }
    d.hub.identify(id, raw ?? 5);
    res.json({ ok: true, online: d.hub.isOnline(id) });
  });

  return router;
}
