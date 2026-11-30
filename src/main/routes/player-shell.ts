import { Router, Request, Response } from 'express';
import { renderPlayerPage, buildPlayerCsp } from '../player-shell/page';
import { PUBLISHER_CSP, PUBLISHER_PAGE_HTML } from '../player-shell/publisher-page';
import { PUBLISHER_PAGE_PATH } from '../../shared/players';
import { isLoopbackAddress } from '../players/streams';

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
  // Spec 25 §3.12: the host-stream publisher page, loaded by the hidden
  // capture window on this machine. Never served to anything else, and
  // never through the tunnel (cf-* headers), even though it holds no secret.
  router.get(PUBLISHER_PAGE_PATH, (req: Request, res: Response) => {
    const viaTunnel = Boolean(req.headers['cf-connecting-ip'] ?? req.headers['cf-ray']);
    if (viaTunnel || !isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', PUBLISHER_CSP);
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.send(PUBLISHER_PAGE_HTML);
  });
  router.get('/player', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const origins = getAllowedWebrtcOrigins();
    res.setHeader('Content-Security-Policy', buildPlayerCsp(origins));
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.send(renderPlayerPage(origins));
  });
  return router;
}
