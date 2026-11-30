import { Router, Request, Response } from 'express';
import { renderPlayerPage, buildPlayerCsp } from '../player-shell/page';

/**
 * GET /player/ — the tier 1 network output shell (spec 25 §3.2).
 *
 * Public, no cookies: the page proves itself to the host with a device token
 * obtained by pairing, not with the operator PIN. Never cached, so a host
 * upgrade reaches a kiosk on its next reload. The CSP `frame-src` is built per
 * request from the WebRTC origin allowlist (spec 25 §3.12).
 */
export function createPlayerShellRouter(getAllowedWebrtcOrigins: () => readonly string[] = () => []): Router {
  const router = Router();
  router.get('/player', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const origins = getAllowedWebrtcOrigins();
    res.setHeader('Content-Security-Policy', buildPlayerCsp(origins));
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.send(renderPlayerPage(origins));
  });
  return router;
}
