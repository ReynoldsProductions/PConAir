import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import type { StateStore } from '../state';
import type { AuthManager } from '../auth';
import type { MediaLibraryStore } from '../media-library/item-store';
import { requireOperator } from './middleware';
import { isVideoMime } from '../media-library/image-meta';
import { createSlideshowEngine, type SlideshowEngine } from '../media-library/slideshow';
import { stillsTakeOp, stillsClearOp } from '../media-library/stills-ops';
import type { SlideshowTransition } from '../../shared/types';
import { param } from './params';

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_UPLOAD_FILES = 25;

const upload = multer({
  storage: multer.memoryStorage(),
  // 500 MB per file to accommodate video clips alongside stills.
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES },
});

/**
 * Multer rejects oversized or over-count uploads by erroring out of its
 * middleware. Without this the express default handler returns an opaque 500
 * HTML page, so the operator sees "Upload failed" with no reason.
 */
function handleUploadErrors(
  mw: (req: Request, res: Response, next: (err?: unknown) => void) => void
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    mw(req, res, (err?: unknown) => {
      if (!err) {
        next();
        return;
      }
      const code = (err as { code?: string }).code;
      if (code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: {
            code: 'FILE_TOO_LARGE',
            message: `File is larger than the ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit.`,
          },
        });
        return;
      }
      if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') {
        res.status(400).json({
          error: {
            code: 'INVALID_MODE',
            message: `Too many files in one upload (max ${MAX_UPLOAD_FILES}).`,
          },
        });
        return;
      }
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'Upload rejected.' } });
    });
  };
}

function listPayload(items: ReturnType<MediaLibraryStore['list']>) {
  return {
    items: items.map((it) => ({
      id: it.id,
      displayName: it.displayName,
      filename: it.filename,
      mimeType: it.mimeType,
      fileSize: it.fileSize,
      width: it.width,
      height: it.height,
      hasTransparency: it.hasTransparency,
      durationMs: it.durationMs,
      uploadedAt: it.uploadedAt,
      updatedAt: it.updatedAt,
    })),
  };
}

export function createMediaLibraryRouter(
  store: StateStore,
  auth: AuthManager,
  media: MediaLibraryStore,
  slideshowEngine?: SlideshowEngine
): Router {
  const router = Router();
  // Operators manage the still store from /remote/#/stills, which carries an
  // operator session — admin-gating these would 403 the whole upload flow.
  const opGuard = requireOperator(auth);
  // Shared with the action dispatcher when injected (Companion drives the same engine).
  const slideshow = slideshowEngine ?? createSlideshowEngine({ store, media });

  router.post('/slideshow', opGuard, (req: Request, res: Response) => {
    const body = req.body as {
      action?: string;
      itemIds?: string[];
      intervalSec?: number;
      transition?: string;
      shuffle?: boolean;
    };
    const action = body.action;
    if (action === 'play') {
      const itemIds = Array.isArray(body.itemIds) ? body.itemIds.filter((x): x is string => typeof x === 'string') : [];
      const intervalSec = typeof body.intervalSec === 'number' ? body.intervalSec : 5;
      const transition: SlideshowTransition = body.transition === 'fade' ? 'fade' : 'cut';
      const r = slideshow.play({ itemIds, intervalSec, transition, shuffle: body.shuffle === true });
      if (!r.ok) {
        res.status(400).json({ error: { code: 'ITEM_NOT_FOUND', message: r.error } });
        return;
      }
    } else if (action === 'pause') {
      if (!slideshow.pause()) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'No slideshow running' } });
        return;
      }
    } else if (action === 'resume') {
      if (!slideshow.resume()) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'No slideshow running' } });
        return;
      }
    } else if (action === 'stop') {
      slideshow.stop();
    } else if (action === 'shuffle') {
      // Defaults to enabling: the button exists to turn randomness on.
      const enabled = body.shuffle !== false;
      const sourceIds = Array.isArray(body.itemIds)
        ? body.itemIds.filter((x): x is string => typeof x === 'string')
        : undefined;
      if (!slideshow.setShuffle(enabled, sourceIds)) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'No slideshow loaded' } });
        return;
      }
    } else if (action === 'next' || action === 'prev') {
      const moved = action === 'next' ? slideshow.next() : slideshow.prev();
      if (!moved) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'No slideshow loaded' } });
        return;
      }
    } else {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: "action must be play|pause|resume|stop|shuffle|next|prev" } });
      return;
    }
    res.json({ mediaLibrary: store.getState().mediaLibrary });
  });

  router.get('/', opGuard, (_req: Request, res: Response) => {
    res.json(listPayload(media.list()));
  });

  router.post(
    '/upload',
    opGuard,
    handleUploadErrors(
      upload.fields([
        { name: 'files[]', maxCount: MAX_UPLOAD_FILES },
        { name: 'files', maxCount: MAX_UPLOAD_FILES },
      ])
    ),
    async (req: Request, res: Response) => {
      const grouped = req.files as Record<string, Express.Multer.File[]> | undefined;
      const raw = [...(grouped?.['files[]'] ?? []), ...(grouped?.files ?? [])];
      if (raw.length === 0) {
        res.status(400).json({ error: { code: 'INVALID_MODE', message: 'No files uploaded (use field files[] or files)' } });
        return;
      }
      let imported = 0;
      let failed = 0;
      const items: Array<{
        id: string;
        displayName: string;
        mimeType: string;
        fileSize: number;
        width?: number;
        height?: number;
      }> = [];
      const failures: string[] = [];

      for (const file of raw) {
        const outcome = await media.ingestUpload(file.originalname, file.buffer);
        if (!outcome.ok) {
          failed += 1;
          failures.push(`${file.originalname}: ${outcome.reason}`);
          continue;
        }
        const rec = outcome.record;
        imported += 1;
        items.push({
          id: rec.id,
          displayName: rec.displayName,
          mimeType: rec.mimeType,
          fileSize: rec.fileSize,
          width: rec.width,
          height: rec.height,
        });
      }

      res.json({ imported, failed, items, failures });
    }
  );

  router.post('/take', opGuard, (req: Request, res: Response) => {
    const { itemId, transition } = req.body as { itemId?: string; transition?: string };
    if (!itemId || typeof itemId !== 'string') {
      res.status(400).json({ error: { code: 'INVALID_MODE', message: 'itemId is required' } });
      return;
    }
    const r = stillsTakeOp(store, media, itemId, transition === 'fade' ? 'fade' : 'cut');
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.json(r.body);
  });

  router.post('/clear', opGuard, (_req: Request, res: Response) => {
    res.json(stillsClearOp(store).body);
  });

  // Unauthenticated: consumed by /render pages in OBS (no cookies on LAN).
  router.get('/:itemId/download', (req: Request, res: Response) => {
    const itemId = param(req, 'itemId');
    const item = media.findById(itemId);
    if (!item) {
      res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: `Media item '${itemId}' not found` } });
      return;
    }
    const abs = media.absolutePath(item);
    res.setHeader('Content-Type', item.mimeType);
    // Video must be inline so <video> on the render page plays it rather than
    // treating it as a download; sendFile already honours Range for seeking.
    const disposition = isVideoMime(item.mimeType) ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(item.filename)}"`);
    res.sendFile(abs, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: { code: 'INVALID_MODE', message: 'Failed to read file' } });
      }
    });
  });

  /**
   * Wipe the entire still store. Registered before `/:itemId` so the bare path
   * is not captured as an id. Destructive and unrecoverable, so it takes an
   * explicit `confirm: true` body rather than firing on the bare verb.
   */
  router.delete('/', opGuard, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { confirm?: unknown };
    if (body.confirm !== true) {
      res.status(400).json({
        error: {
          code: 'INVALID_MODE',
          message: 'Wiping the still store requires confirm: true',
        },
      });
      return;
    }
    // Anything on air necessarily refers to an item that is about to be gone.
    const st = store.getState();
    if (st.currentMode === 'media-library' || st.mediaLibrary) {
      slideshow.stop();
      store.setState({ currentMode: 'idle', mediaLibrary: null });
    }
    const removed = media.removeAll();
    const after = store.getState();
    res.json({ removed, currentMode: after.currentMode, mediaLibrary: after.mediaLibrary });
  });

  router.delete('/:itemId', opGuard, (req: Request, res: Response) => {
    const itemId = param(req, 'itemId');
    if (!media.findById(itemId)) {
      res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: `Media item '${itemId}' not found` } });
      return;
    }
    const st = store.getState();
    if (st.currentMode === 'media-library' && st.mediaLibrary?.activeItemId === itemId) {
      store.setState({ currentMode: 'idle', mediaLibrary: null });
    }
    media.remove(itemId);
    res.status(204).end();
  });

  return router;
}
