// Spec 25 §3.12 phase 2: the /player/ shell's `kind: 'stream'` path in jsdom,
// against a fake RTCPeerConnection. Real decoding is covered by the real
// Chromium check described in docs/network-players.md; this pins the state
// machine: answer/ICE, swap after the first frame, hold on re-offer, cleanup.
import { describe, it, expect } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { PLAYER_PAGE_HTML } from '../src/main/player-shell/page';
import { PLAYER_HEARTBEAT_MS } from '../src/shared/players';

interface Timer { id: number; at: number; every: number | null; fn: () => void }

class FakeClock {
  t = 1_000_000;
  private next = 1;
  timers: Timer[] = [];
  setTimeout = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: null, fn }); return id; };
  setInterval = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: ms, fn }); return id; };
  clear = (id: number) => { this.timers = this.timers.filter((x) => x.id !== id); };
  raf = () => 0;
  now = () => this.t;
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      if (due.every !== null) due.at += due.every; else this.timers = this.timers.filter((x) => x !== due);
      due.fn();
    }
    this.t = end;
  }
}

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string, public protocols: string[]) { FakeSocket.all.push(this); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.onclose?.(); } }
  open() { this.readyState = 1; this.onopen?.(); }
  host(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  of(type: string) { return this.sent.filter((m) => m.type === type); }
}

class FakePC {
  static all: FakePC[] = [];
  ontrack: ((e: any) => void) | null = null;
  onicecandidate: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  remote: any = null;
  localDescription: any = null;
  added: any[] = [];
  closed = false;
  constructor(public config: any) { FakePC.all.push(this); }
  setRemoteDescription(d: any) { this.remote = d; return Promise.resolve(); }
  createAnswer() { return Promise.resolve({ type: 'answer', sdp: 'v=0\r\nanswer\r\n' }); }
  setLocalDescription(d: any) { this.localDescription = d; return Promise.resolve(); }
  addIceCandidate(c: any) { this.added.push(c); return Promise.resolve(); }
  close() { this.closed = true; }
  fireTrack() { this.ontrack?.({ track: { kind: 'video' }, streams: [{ id: 'ms1' }] }); }
}

const OFFER = (streamId = 'slides-a', extra: Record<string, unknown> = {}) => ({
  type: 'rtc_offer', index: 0, streamId, sdp: 'v=0\r\noffer\r\n', iceServers: [], ...extra,
});

async function bootStreaming(opts: { rvfc?: boolean } = {}) {
  FakeSocket.all = [];
  FakePC.all = [];
  const dom = new JSDOM(PLAYER_PAGE_HTML, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'http://pconair.test/player/?id=lectern',
    virtualConsole: new VirtualConsole(),
    beforeParse(w) { (w as any).__PCONAIR_PLAYER_MANUAL__ = true; },
  });
  const win = dom.window as any;
  const frameCallbacks: Array<() => void> = [];
  if (opts.rvfc) {
    win.HTMLVideoElement.prototype.requestVideoFrameCallback = function (cb: () => void) { frameCallbacks.push(cb); return frameCallbacks.length; };
  }
  win.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
  win.localStorage.setItem('pconair.player.token.lectern', 'tok123');
  const clock = new FakeClock();
  const shell = win.PConAirPlayer.create({
    win,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    WebSocket: FakeSocket as any,
    setTimeout: clock.setTimeout, clearTimeout: clock.clear,
    setInterval: clock.setInterval, clearInterval: clock.clear,
    raf: clock.raf, now: clock.now,
    RTCPeerConnection: FakePC,
  });
  shell.start();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  await flush();
  const sock = FakeSocket.all[FakeSocket.all.length - 1];
  sock.open();
  const doc: Document = win.document;
  return {
    win, doc, clock, sock, flush,
    videos: () => Array.from(doc.querySelectorAll('video')) as HTMLVideoElement[],
    frames: () => Array.from(doc.querySelectorAll('iframe')) as HTMLIFrameElement[],
    liveEl: () => doc.querySelector('[data-state="live"]') as HTMLElement | null,
    view: () => doc.body.dataset.view,
    /** Fire every pending requestVideoFrameCallback once. */
    presentFrame: () => { const cbs = frameCallbacks.splice(0); cbs.forEach((cb) => cb()); },
  };
}

describe('player shell: host streams', () => {
  it('assign → waits for the offer, answers it, trickles ICE, and swaps after the first frame', async () => {
    const b = await bootStreaming();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    const [v] = b.videos();
    expect(v.dataset.state).toBe('pending');
    expect(v.muted).toBe(true);
    expect(v.hasAttribute('playsinline')).toBe(true);
    expect(v.hasAttribute('autoplay')).toBe(true);
    expect(b.view()).toBe('idle');
    expect(b.sock.of('error')).toEqual([]);

    b.sock.host(OFFER('slides-a', { iceServers: [{ urls: 'turn:t.example', username: 'u', credential: 'c' }, { bogus: 1 }] }));
    await b.flush();
    const pc = FakePC.all[0];
    expect(pc.config.iceServers).toEqual([{ urls: 'turn:t.example', username: 'u', credential: 'c' }]);
    expect(pc.remote).toEqual({ type: 'offer', sdp: 'v=0\r\noffer\r\n' });
    expect(b.sock.of('rtc_answer')).toEqual([{ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: 'v=0\r\nanswer\r\n' }]);

    pc.onicecandidate!({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.9 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    pc.onicecandidate!({ candidate: null });
    expect(b.sock.of('rtc_ice')).toEqual([
      { type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.9 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } },
      { type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null },
    ]);

    pc.fireTrack();
    expect((v as any).srcObject).toEqual({ id: 'ms1' });
    expect(b.view()).toBe('idle'); // track alone is not a frame
    v.dispatchEvent(new b.win.Event('loadeddata'));
    expect(v.dataset.state).toBe('live');
    expect(b.view()).toBe('content');
    expect(b.sock.of('ready')).toEqual([{ type: 'ready', index: 0, url: 'stream:slides-a' }]);
  });

  it('queues host ICE candidates until the offer is applied', async () => {
    const b = await bootStreaming();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER());
    const cand = { candidate: 'candidate:2 1 udp 1 192.168.1.5 6000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    b.sock.host({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: cand });
    expect(FakePC.all[0].added).toEqual([]);
    await b.flush();
    expect(FakePC.all[0].added).toEqual([cand]);
    b.sock.host({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: cand });
    expect(FakePC.all[0].added).toHaveLength(2);
    b.sock.host({ type: 'rtc_ice', index: 0, streamId: 'url-a', candidate: cand }); // other stream: ignored
    b.sock.host({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null }); // end-of-candidates
    expect(FakePC.all[0].added).toHaveLength(2);
  });

  it('a page stays on screen until the stream decodes its first frame (no blank frame)', async () => {
    const b = await bootStreaming({ rvfc: true });
    b.sock.host({ type: 'assign', index: 0, url: '/render/slides?bg=opaque', ticket: 't1' });
    const [frame] = b.frames();
    b.win.dispatchEvent(new b.win.MessageEvent('message', { data: { type: 'pconair:ready' }, origin: 'http://pconair.test', source: frame.contentWindow }));
    expect(b.liveEl()).toBe(frame);

    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER());
    await b.flush();
    FakePC.all[0].fireTrack();
    expect(b.liveEl()).toBe(frame); // still the snapshot page
    b.presentFrame();
    expect(b.liveEl()!.tagName).toBe('VIDEO');
    expect(b.frames()).toHaveLength(0);
  });

  it('a re-offer for the live stream builds a fresh connection underneath and holds the last frame until it decodes', async () => {
    const b = await bootStreaming({ rvfc: true });
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER());
    await b.flush();
    FakePC.all[0].fireTrack();
    b.presentFrame();
    const first = b.liveEl()!;

    // connection lost; the host re-offers
    b.sock.host(OFFER());
    await b.flush();
    expect(FakePC.all).toHaveLength(2);
    expect(FakePC.all[0].closed).toBe(false);
    expect(b.liveEl()).toBe(first);
    expect(b.videos()).toHaveLength(2);
    FakePC.all[1].fireTrack();
    b.presentFrame();
    expect(b.liveEl()).not.toBe(first);
    expect(b.videos()).toHaveLength(1);
    expect(FakePC.all[0].closed).toBe(true);
    expect(FakePC.all[1].closed).toBe(false);
    expect(b.sock.of('rtc_answer')).toHaveLength(2);
  });

  it('a second offer before the first decodes replaces the pending connection', async () => {
    const b = await bootStreaming();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER());
    await b.flush();
    b.sock.host(OFFER());
    await b.flush();
    expect(FakePC.all[0].closed).toBe(true);
    expect(b.videos()).toHaveLength(1);
  });

  it('ignores offers for a stream the output is not assigned', async () => {
    const b = await bootStreaming();
    b.sock.host(OFFER());
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER('slides-b'));
    b.sock.host({ ...OFFER(), index: 1 });
    await b.flush();
    expect(FakePC.all).toHaveLength(0);
  });

  it('reassigning the same live stream re-announces ready; going idle or to a page closes the connection', async () => {
    const b = await bootStreaming({ rvfc: true });
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'url-a' });
    b.sock.host(OFFER('url-a'));
    await b.flush();
    FakePC.all[0].fireTrack();
    b.presentFrame();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'url-a' });
    expect(b.sock.of('ready')).toHaveLength(2);
    expect(b.videos()).toHaveLength(1);

    b.sock.host({ type: 'assign', index: 0, url: '/render/l3', ticket: 't' });
    expect(FakePC.all[0].closed).toBe(false); // still live until the page is ready
    const [frame] = b.frames();
    b.win.dispatchEvent(new b.win.MessageEvent('message', { data: { type: 'pconair:ready' }, origin: 'http://pconair.test', source: frame.contentWindow }));
    expect(FakePC.all[0].closed).toBe(true);
    expect(b.videos()).toHaveLength(0);

    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'url-a' });
    b.sock.host(OFFER('url-a'));
    await b.flush();
    b.sock.host({ type: 'assign', index: 0, url: null });
    expect(FakePC.all[1].closed).toBe(true);
    expect(b.videos()).toHaveLength(0);
    expect(b.view()).toBe('idle');
  });

  it('reports decoded fps and received size in heartbeats', async () => {
    const b = await bootStreaming({ rvfc: true });
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host(OFFER());
    await b.flush();
    FakePC.all[0].fireTrack();
    const v = b.videos()[0];
    Object.defineProperty(v, 'videoWidth', { value: 1920 });
    Object.defineProperty(v, 'videoHeight', { value: 1080 });
    b.presentFrame();
    for (let i = 0; i < 60; i++) { b.clock.t += 33; b.presentFrame(); }
    b.clock.advance(PLAYER_HEARTBEAT_MS);
    const hb = b.sock.of('heartbeat').pop();
    expect(hb.outputs[0].showing).toBe('stream:slides-a');
    expect(hb.outputs[0].received).toMatchObject({ width: 1920, height: 1080 });
    expect(hb.outputs[0].fps).toBeGreaterThan(20);
    expect(hb.outputs[0].fps).toBe(hb.outputs[0].received.fps);
  });

  it('a stream that never decodes reports an error but swaps nothing in; a bad stream id is rejected', async () => {
    const b = await bootStreaming();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.clock.advance(9000);
    expect(b.sock.of('error').at(-1).message).toMatch(/did not deliver a frame/);
    expect(b.liveEl()).toBeNull();
    expect(b.view()).toBe('idle');
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: '../x' });
    expect(b.sock.of('error').at(-1).message).toMatch(/bad stream id/);
  });

  it('ignores a malformed offer', async () => {
    const b = await bootStreaming();
    b.sock.host({ type: 'assign', index: 0, kind: 'stream', url: null, streamId: 'slides-a' });
    b.sock.host({ ...OFFER(), sdp: 42 });
    await b.flush();
    expect(FakePC.all).toHaveLength(0);
  });
});
