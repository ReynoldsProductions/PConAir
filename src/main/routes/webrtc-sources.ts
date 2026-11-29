// Spec 25 §3.12 item 1 — saved WebRTC (VDO.Ninja view link) sources.
//
//   GET    /api/webrtc-sources                  requireOperator  { sources: [{id,name,url,allowed}], allowedOrigins }
//   POST   /api/admin/webrtc-sources            requireAdmin     { id?, name, url } -> 201 created / 200 updated
//   DELETE /api/admin/webrtc-sources/:id        requireAdmin     also releases the source's output claim
//   POST   /api/webrtc-sources/:id/output       requireOperator  { output: 'player:<id>:<n>' | null }
//
// The origin allowlist is an app setting (PATCH /api/app-settings webrtcAllowedOrigins).
// Sources can only be assigned to player outputs: the host has no local output
// window for them (render pages are claimed advisory-only for displays today).

import { Router, type Request, type Response } from 'express';
import type { AuthManager } from '../auth';
import type { StateStore } from '../state';
import { requireAdmin, requireOperator } from './middleware';
import { claimOutput } from '../players/claims';
import { checkWebrtcUrl, type WebrtcSource } from '../../shared/webrtc-sources';
import { WebrtcSourceValidationError, type WebrtcSourcesStore } from '../webrtc-sources';

export interface WebrtcSourcesRouterDeps {
  store: StateStore;
  auth: AuthManager;
  sources: WebrtcSourcesStore;
}

function notFound(res: Response, id: string): void {
  res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: `No WebRTC source '${id}'` } });
}

export function createWebrtcSourcesRouter(d: WebrtcSourcesRouterDeps): Router {
  const router = Router();
  const opGuard = requireOperator(d.auth);
  const adminGuard = requireAdmin(d.auth);
  const allowedOrigins = (): string[] => d.store.getState().webrtcAllowedOrigins ?? [];

  router.get('/api/webrtc-sources', opGuard, (_req: Request, res: Response) => {
    const origins = allowedOrigins();
    res.json({
      sources: d.sources.list().map((s: WebrtcSource) => ({ ...s, allowed: checkWebrtcUrl(s.url, origins).ok })),
      allowedOrigins: origins,
    });
  });

  router.post('/api/admin/webrtc-sources', adminGuard, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { id?: unknown; name?: unknown; url?: unknown };
    try {
      if (typeof body.id === 'string' && body.id !== '') {
        const updated = d.sources.update(body.id, body);
        if (!updated) return notFound(res, body.id);
        res.json(updated);
      } else {
        res.status(201).json(d.sources.create(body));
      }
    } catch (err) {
      if (err instanceof WebrtcSourceValidationError) {
        res.status(400).json({ error: { code: err.code === 'INVALID_NAME' ? 'INVALID_MODE' : err.code, message: err.message } });
        return;
      }
      throw err;
    }
  });

  router.delete('/api/admin/webrtc-sources/:id', adminGuard, (req: Request, res: Response) => {
    const id = req.params.id;
    if (!d.sources.remove(id)) return notFound(res, id);
    res.json({ ok: true });
  });

  router.post('/api/webrtc-sources/:id/output', opGuard, (req: Request, res: Response) => {
    const id = req.params.id;
    const source = d.sources.findById(id);
    if (!source) return notFound(res, id);
    const raw = (req.body as { output?: unknown } | undefined)?.output;
    const releasing = raw === undefined || raw === null || raw === '';
    if (!releasing) {
      if (typeof raw !== 'string' || !raw.startsWith('player:')) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'WebRTC sources can only be assigned to player outputs (player:<id>:<n>)' } });
        return;
      }
      const check = checkWebrtcUrl(source.url, allowedOrigins());
      if (!check.ok) {
        res.status(400).json({ error: { code: 'WEBRTC_ORIGIN_NOT_ALLOWED', message: check.message } });
        return;
      }
    }
    const outcome = claimOutput(d.store, { kind: 'source', sourceId: id }, raw);
    if (!outcome.ok) {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: outcome.message } });
      return;
    }
    res.json({ sourceOutputs: d.store.getState().sourceOutputs, warning: outcome.warning, replaced: outcome.replaced });
  });

  return router;
}
