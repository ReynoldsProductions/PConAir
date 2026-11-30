// Spec 25 §3.12 item 2 — the Electron half of host streams: one hidden
// window that loads the publisher page (src/main/player-shell/publisher-page.ts)
// from this host's own server, and the capture provider that turns a Slides
// or URL window into a media source id for it.
//
// Capture approach: Chromium tab capture of the window's WebContents
// (`webContents.getMediaSourceId(publisher.webContents)` +
// `getUserMedia({ chromeMediaSource: 'tab' })`). Why this one:
// - It reads the window's compositor frames directly. No desktopCapturer, so
//   no macOS Screen Recording (TCC) grant, no dependence on the window being
//   on a real display, and no cursor or overlapping windows in the picture.
// - It works on shown, hidden and `offscreen: true` windows alike (checked
//   under Electron 44.4.5 + Xvfb, see docs/network-players.md), so the
//   headless host of phase 5 can keep the same path with offscreen Slides and
//   URL windows; the offscreen-paint → canvas.captureStream() route stays the
//   fallback if a platform's tab capture misbehaves.
// - The publisher window itself is `offscreen: true` and never shown.
//
// All logic beyond window plumbing (what to capture, peers, signalling) is
// Electron-free in ./streams.ts and the publisher page.

import { BrowserWindow, session } from 'electron';
import { PUBLISHER_PAGE_PATH, type HostStreamInstance, type HostStreamSource } from '../../shared/players';
import type { CaptureProvider } from './streams';

/** Not persisted: the publisher keeps no cookies or storage. */
export const STREAM_PUBLISHER_PARTITION = 'pconair-stream-publisher';
export const PUBLISHER_RELOAD_MS = 2000;

export interface StreamCaptureWindowDeps {
  port: number;
  /** The coordinator's per-boot secret; injected into the page, never put in its URL. */
  secret: string;
  setCaptureProvider: (p: CaptureProvider | null) => void;
  /** The Slides or URL window for an instance, or null when there isn't one. */
  getWindow: (source: HostStreamSource, instance: HostStreamInstance) => BrowserWindow | null;
  reloadMs?: number;
  log?: (msg: string) => void;
}

export function createStreamCaptureWindow(deps: StreamCaptureWindowDeps) {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const reloadMs = deps.reloadMs ?? PUBLISHER_RELOAD_MS;
  let win: BrowserWindow | null = null;
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const url = `http://127.0.0.1:${deps.port}${PUBLISHER_PAGE_PATH}`;

  function scheduleReload(why: string): void {
    if (reloadTimer || !win || win.isDestroyed()) return;
    log(`[streams] publisher window ${why}; reloading in ${reloadMs} ms`);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (win && !win.isDestroyed()) void win.loadURL(url).catch(() => scheduleReload('failed to load'));
    }, reloadMs);
  }

  function initialize(): void {
    const sess = session.fromPartition(STREAM_PUBLISHER_PARTITION);
    // Tab capture is a 'media' request from our own page; nothing else is granted.
    sess.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'media'));
    sess.setPermissionCheckHandler((_wc, permission) => permission === 'media');

    win = new BrowserWindow({
      show: false,
      width: 320,
      height: 180,
      webPreferences: {
        offscreen: true,
        // Hidden windows throttle timers; the stats/restart timers must keep running.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        session: sess,
      },
    });
    const wc = win.webContents;
    wc.on('did-finish-load', () => {
      const arg = JSON.stringify({ secret: deps.secret });
      void wc
        .executeJavaScript(`window.PConAirPublisher && window.PConAirPublisher.instance && window.PConAirPublisher.instance.start(${arg}); true`)
        .catch((err: Error) => log(`[streams] publisher start failed: ${err.message}`));
    });
    wc.on('did-fail-load', () => scheduleReload('failed to load'));
    wc.on('render-process-gone', () => scheduleReload('renderer exited'));
    void win.loadURL(url).catch(() => scheduleReload('failed to load'));

    deps.setCaptureProvider({
      mediaSourceId(req) {
        const source = deps.getWindow(req.source, req.instance);
        if (!source || source.isDestroyed() || !win || win.isDestroyed()) return null;
        // Valid for ~10 s and only for the publisher's WebContents.
        return source.webContents.getMediaSourceId(win.webContents);
      },
      refresh(req) {
        const source = deps.getWindow(req.source, req.instance);
        // A full repaint gives tab capture a new frame on static content.
        if (source && !source.isDestroyed()) source.webContents.invalidate();
      },
    });
  }

  function destroy(): void {
    deps.setCaptureProvider(null);
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = null;
    win?.destroy();
    win = null;
  }

  return { initialize, destroy, getWindow: () => (win && !win.isDestroyed() ? win : null) };
}

export type StreamCaptureWindow = ReturnType<typeof createStreamCaptureWindow>;
