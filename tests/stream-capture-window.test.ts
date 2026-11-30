// Characterization test (CLAUDE.md: src/main/** importing electron) for the
// hidden host-stream publisher window, spec 25 §3.12 item 2.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', async () => (await import('./setup/electron-mock')).electronModule);

describe('stream capture window', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  async function load() {
    const { electronMock, electronModule } = await import('./setup/electron-mock');
    electronMock.reset();
    (electronModule.session.fromPartition as ReturnType<typeof vi.fn>).mockClear();
    const mod = await import('../src/main/players/stream-capture-window');
    return { electronMock, electronModule, mod };
  }

  function sourceWindow(id: string) {
    return {
      isDestroyed: () => false,
      webContents: { getMediaSourceId: vi.fn((requester: unknown) => `media:${id}:${requester ? 'pub' : 'none'}`) },
    };
  }

  it('opens one hidden offscreen, unthrottled, sandboxed window on its own partition and loads the loopback publisher page', async () => {
    const { electronMock, electronModule, mod } = await load();
    const setCaptureProvider = vi.fn();
    const cap = mod.createStreamCaptureWindow({ port: 8080, secret: 'S'.repeat(43), setCaptureProvider, getWindow: () => null, log: () => {} });
    cap.initialize();
    expect(electronMock.windows).toHaveLength(1);
    const w = electronMock.windows[0];
    expect(w.options).toMatchObject({ show: false });
    expect(w.options.webPreferences).toMatchObject({
      offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true,
    });
    expect(electronMock.partitionsRequested).toEqual([mod.STREAM_PUBLISHER_PARTITION]);
    expect(w.loadedUrl).toBe('http://127.0.0.1:8080/player/publisher');
    expect(w.loadedUrl).not.toContain('S'.repeat(10)); // secret never in the URL

    const sess = (electronModule.session.fromPartition as ReturnType<typeof vi.fn>).mock.results[0].value;
    const req = sess.setPermissionRequestHandler.mock.calls[0][0];
    const cb = vi.fn();
    req(null, 'media', cb);
    req(null, 'geolocation', cb);
    expect(cb.mock.calls).toEqual([[true], [false]]);
    const check = sess.setPermissionCheckHandler.mock.calls[0][0];
    expect(check(null, 'media')).toBe(true);
    expect(check(null, 'notifications')).toBe(false);
  });

  it('starts the page with the secret after load', async () => {
    const { electronMock, mod } = await load();
    const cap = mod.createStreamCaptureWindow({ port: 8080, secret: 'S'.repeat(43), setCaptureProvider: vi.fn(), getWindow: () => null, log: () => {} });
    cap.initialize();
    const wc = electronMock.windows[0].webContents;
    const exec = vi.spyOn(wc, 'executeJavaScript');
    wc.emit('did-finish-load');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toContain(`instance.start({"secret":"${'S'.repeat(43)}"})`);
  });

  it('provides fresh media source ids for the requested window, for the publisher only', async () => {
    const { electronMock, mod } = await load();
    const setCaptureProvider = vi.fn();
    const slidesA = sourceWindow('slides-a');
    const getWindow = vi.fn((source: string, inst: string) => (source === 'slides' && inst === 'A' ? slidesA : null));
    const cap = mod.createStreamCaptureWindow({ port: 8080, secret: 'S'.repeat(43), setCaptureProvider, getWindow: getWindow as never, log: () => {} });
    cap.initialize();
    const provider = setCaptureProvider.mock.calls[0][0];
    expect(provider.mediaSourceId({ streamId: 'slides-a', source: 'slides', instance: 'A' })).toBe('media:slides-a:pub');
    expect(slidesA.webContents.getMediaSourceId).toHaveBeenCalledWith(electronMock.windows[0].webContents);
    expect(provider.mediaSourceId({ streamId: 'url-b', source: 'url', instance: 'B' })).toBeNull();
    (slidesA.webContents as any).invalidate = vi.fn();
    provider.refresh({ streamId: 'slides-a', source: 'slides', instance: 'A' });
    expect((slidesA.webContents as any).invalidate).toHaveBeenCalledTimes(1);
    provider.refresh({ streamId: 'url-b', source: 'url', instance: 'B' }); // no window: no-op
    cap.destroy();
    expect(setCaptureProvider).toHaveBeenLastCalledWith(null);
    expect(electronMock.windows[0].destroyed).toBe(true);
  });

  it('reloads after the renderer goes away', async () => {
    const { electronMock, mod } = await load();
    const cap = mod.createStreamCaptureWindow({ port: 9000, secret: 'S'.repeat(43), setCaptureProvider: vi.fn(), getWindow: () => null, log: () => {} });
    cap.initialize();
    const w = electronMock.windows[0];
    w.loadedUrl = null;
    w.webContents.emit('render-process-gone', { reason: 'crashed' });
    w.webContents.emit('render-process-gone', { reason: 'crashed' }); // one reload, not two
    vi.advanceTimersByTime(mod.PUBLISHER_RELOAD_MS);
    expect(w.loadedUrl).toBe('http://127.0.0.1:9000/player/publisher');
  });
});
