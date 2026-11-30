// Spec 25 §3.12 item 2: the host-stream publisher page in jsdom, against a
// fake RTCPeerConnection, fake WebSocket and a fake capture source.
import { describe, it, expect } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { PUBLISHER_PAGE_HTML, PUBLISHER_CSP } from '../src/main/player-shell/publisher-page';

class Clock {
  t = 1_000_000;
  private next = 1;
  timers: Array<{ id: number; at: number; every: number | null; fn: () => void }> = [];
  setTimeout = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: null, fn }); return id; };
  setInterval = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: ms, fn }); return id; };
  clear = (id: number) => { this.timers = this.timers.filter((x) => x.id !== id); };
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

class Sock {
  static all: Sock[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string, public protocols: string[]) { Sock.all.push(this); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.onclose?.(); } }
  open() { this.readyState = 1; this.onopen?.(); }
  host(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
  of(t: string) { return this.sent.filter((m) => m.type === t); }
}

class Track {
  static all: Track[] = [];
  contentHint = '';
  stopped = false;
  onended: (() => void) | null = null;
  constructor(public label: string) { Track.all.push(this); }
  getSettings() { return { width: 1920, height: 1080, frameRate: 30 }; }
  clone() { return new Track(this.label + '+clone'); }
  stop() { this.stopped = true; }
}

class PC {
  static all: PC[] = [];
  connectionState = 'new';
  onicecandidate: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  transceivers: Array<{ track: Track; init: any; sender: any }> = [];
  localDescription: any = null;
  remote: any = null;
  added: any[] = [];
  closed = false;
  bytes = 0;
  constructor(public config: any) { PC.all.push(this); }
  addTransceiver(track: Track, init: any) {
    const sender = { params: { encodings: [{}] } as any, set: null as any,
      getParameters() { return JSON.parse(JSON.stringify(this.params)); },
      setParameters(p: any) { this.set = p; return Promise.resolve(); } };
    this.transceivers.push({ track, init, sender });
    return { sender };
  }
  getSenders() { return this.transceivers.map((t) => t.sender); }
  createOffer() { return Promise.resolve({ type: 'offer', sdp: 'v=0\r\noffer\r\n' }); }
  setLocalDescription(d: any) { this.localDescription = d; return Promise.resolve(); }
  setRemoteDescription(d: any) { this.remote = d; return Promise.resolve(); }
  addIceCandidate(c: any) { this.added.push(c); return Promise.resolve(); }
  close() { this.closed = true; }
  getStats() {
    const t = Date.now();
    const m = new Map([['o', { type: 'outbound-rtp', kind: 'video', bytesSent: this.bytes, timestamp: this.statsAt ?? t, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 29 }]]);
    return Promise.resolve(m);
  }
  statsAt: number | null = null;
  state(s: string) { this.connectionState = s; this.onconnectionstatechange?.(); }
}

const CFG = { type: 'pub_config', iceServers: [{ urls: 'turn:t.example', username: 'u', credential: 'c' }], maxBitrateKbps: 4000, fps: 25, maxWidth: 1920, maxHeight: 1080 };

async function boot(opts: { failCapture?: boolean } = {}) {
  Sock.all = []; PC.all = []; Track.all = [];
  const dom = new JSDOM(PUBLISHER_PAGE_HTML, {
    runScripts: 'dangerously', url: 'http://127.0.0.1:8080/player/publisher', virtualConsole: new VirtualConsole(),
    beforeParse(w) { (w as any).__PCONAIR_PUBLISHER_MANUAL__ = true; },
  });
  const win = dom.window as any;
  const clock = new Clock();
  const captured: Array<{ sourceId: string; cfg: any }> = [];
  const pub = win.PConAirPublisher.create({
    win, WebSocket: Sock, RTCPeerConnection: PC,
    setTimeout: clock.setTimeout, clearTimeout: clock.clear, setInterval: clock.setInterval, now: clock.now,
    getTabMedia: (sourceId: string, cfg: any) => {
      captured.push({ sourceId, cfg: { ...cfg } });
      if (opts.failCapture) return Promise.reject(Object.assign(new Error('nope'), { name: 'NotAllowedError' }));
      const track = new Track('cap:' + sourceId);
      return Promise.resolve({ id: 'ms-' + sourceId, getVideoTracks: () => [track] });
    },
  });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  pub.start({ secret: 'S'.repeat(43) });
  const sock = Sock.all[0];
  sock.open();
  sock.host(CFG);
  return { win, pub, clock, sock, flush, captured };
}

async function live(b: Awaited<ReturnType<typeof boot>>, streamId = 'slides-a') {
  b.sock.host({ type: 'capture', streamId, sourceId: 'src-' + streamId });
  await b.flush();
}

describe('publisher page', () => {
  it('serves a locked-down CSP', () => {
    expect(PUBLISHER_CSP).toContain("default-src 'none'");
    expect(PUBLISHER_CSP).toContain("frame-ancestors 'none'");
  });

  it('connects with the publisher protocol and secret, then says hello', async () => {
    const b = await boot();
    expect(b.sock.url).toBe('ws://127.0.0.1:8080/ws?publisher=1');
    expect(b.sock.protocols).toEqual(['pconair-publisher', 'tok.' + 'S'.repeat(43)]);
    expect(b.sock.of('pub_hello')).toHaveLength(1);
  });

  it('captures with the media source id, marks the track as detail, and reports live', async () => {
    const b = await boot();
    await live(b);
    expect(b.captured).toEqual([{ sourceId: 'src-slides-a', cfg: expect.objectContaining({ fps: 25, maxWidth: 1920 }) }]);
    expect(Track.all[0].contentHint).toBe('detail');
    expect(b.sock.of('stream_status')).toEqual([{ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null }]);
  });

  it('reports a failed capture', async () => {
    const b = await boot({ failCapture: true });
    await live(b);
    expect(b.sock.of('stream_status')).toEqual([{ type: 'stream_status', streamId: 'slides-a', live: false, width: null, height: null, error: 'capture failed: NotAllowedError' }]);
  });

  it('peer_want → one send-only peer on a cloned track, capped and maintain-resolution, with an offer and trickle ICE', async () => {
    const b = await boot();
    await live(b);
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    const pc = PC.all[0];
    expect(pc.config).toEqual({ iceServers: CFG.iceServers, bundlePolicy: 'max-bundle' });
    const tx = pc.transceivers[0];
    expect(tx.track.label).toBe('cap:src-slides-a+clone');
    expect(tx.track.contentHint).toBe('detail');
    expect(tx.init).toMatchObject({ direction: 'sendonly', sendEncodings: [{ maxBitrate: 4_000_000, maxFramerate: 25 }] });
    expect(tx.sender.set).toMatchObject({ degradationPreference: 'maintain-resolution', encodings: [{ maxBitrate: 4_000_000, maxFramerate: 25 }] });
    expect(b.sock.of('rtc_offer')).toEqual([{ type: 'rtc_offer', peer: 'lectern:0', streamId: 'slides-a', sdp: 'v=0\r\noffer\r\n' }]);
    pc.onicecandidate!({ candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.2 5 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    pc.onicecandidate!({ candidate: null });
    expect(b.sock.of('rtc_ice').map((m) => m.candidate && m.candidate.candidate)).toEqual(['candidate:1 1 udp 1 192.168.1.2 5 typ host', null]);
  });

  it('a peer wanted before the capture is live starts once it is', async () => {
    const b = await boot();
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    expect(PC.all).toHaveLength(0);
    await live(b);
    await b.flush();
    expect(PC.all).toHaveLength(1);
    expect(b.sock.of('rtc_offer')).toHaveLength(1);
  });

  it('applies the answer and flushes ICE queued before it', async () => {
    const b = await boot();
    await live(b);
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    const cand = { candidate: 'candidate:9 1 udp 1 10.0.0.9 9 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    b.sock.host({ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: cand });
    expect(PC.all[0].added).toEqual([]);
    b.sock.host({ type: 'rtc_answer', peer: 'lectern:0', streamId: 'slides-a', sdp: 'v=0\r\nanswer\r\n' });
    await b.flush();
    expect(PC.all[0].remote).toEqual({ type: 'answer', sdp: 'v=0\r\nanswer\r\n' });
    expect(PC.all[0].added).toEqual([cand]);
    b.sock.host({ type: 'rtc_answer', peer: 'wall:0', streamId: 'slides-a', sdp: 'x' }); // unknown peer: ignored
  });

  it('restarts a failed peer with backoff while it is wanted; a dropped peer is closed without stopping the capture', async () => {
    const b = await boot();
    await live(b);
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    PC.all[0].state('failed');
    b.clock.advance(999);
    expect(PC.all).toHaveLength(1);
    b.clock.advance(2);
    await b.flush();
    expect(PC.all).toHaveLength(2);
    expect(PC.all[0].closed).toBe(true);
    expect(b.sock.of('rtc_offer')).toHaveLength(2);
    PC.all[1].state('failed');
    b.clock.advance(1500);
    expect(PC.all).toHaveLength(2); // second retry waits 2 s
    b.clock.advance(600);
    await b.flush();
    expect(PC.all).toHaveLength(3);

    b.sock.host({ type: 'peer_drop', peer: 'lectern:0' });
    expect(PC.all[2].closed).toBe(true);
    expect(PC.all[2].transceivers[0].track.stopped).toBe(true);
    expect(Track.all[0].stopped).toBe(false); // the capture itself
    PC.all[2].state('failed');
    b.clock.advance(20_000);
    expect(PC.all).toHaveLength(3);
  });

  it('release stops the capture and closes its peers; an ended track reports not live', async () => {
    const b = await boot();
    await live(b, 'slides-a');
    await live(b, 'url-a');
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    b.sock.host({ type: 'peer_want', peer: 'wall:0', streamId: 'url-a' });
    await b.flush();
    b.sock.host({ type: 'release', streamId: 'slides-a' });
    expect(Track.all[0].stopped).toBe(true);
    expect(PC.all[0].closed).toBe(true);
    expect(PC.all[1].closed).toBe(false);
    Track.all[1].onended!();
    expect(b.sock.of('stream_status').at(-1)).toEqual({ type: 'stream_status', streamId: 'url-a', live: false, width: null, height: null, error: 'capture ended' });
    expect(PC.all[1].closed).toBe(true);
  });

  it('a capture released while getUserMedia is pending is stopped when it resolves', async () => {
    const b = await boot();
    b.sock.host({ type: 'capture', streamId: 'slides-a', sourceId: 's' });
    b.sock.host({ type: 'release', streamId: 'slides-a' });
    await b.flush();
    expect(Track.all[0].stopped).toBe(true);
    expect(b.sock.of('stream_status')).toEqual([]);
  });

  it('reports stats per stream with per-peer bitrate', async () => {
    const b = await boot();
    await live(b);
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    const pc = PC.all[0];
    pc.connectionState = 'connected';
    pc.statsAt = 1000; pc.bytes = 0;
    b.clock.advance(2000);
    await b.flush();
    pc.statsAt = 3000; pc.bytes = 250_000; // 2 Mbit over 2 s = 1000 kbps
    b.clock.advance(2000);
    await b.flush();
    expect(b.sock.of('stream_stats').at(-1)).toEqual({
      type: 'stream_stats',
      streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 29, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 1000 }] }],
    });
  });

  it('on socket loss closes everything and reconnects with a fresh hello', async () => {
    const b = await boot();
    await live(b);
    b.sock.host({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });
    await b.flush();
    b.sock.close();
    expect(PC.all[0].closed).toBe(true);
    expect(Track.all[0].stopped).toBe(true);
    b.clock.advance(600);
    expect(Sock.all).toHaveLength(2);
    Sock.all[1].open();
    expect(Sock.all[1].of('pub_hello')).toHaveLength(1);
  });
});
