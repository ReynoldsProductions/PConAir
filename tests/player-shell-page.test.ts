// Spec 25 §3.2: the tier 1 /player/ shell. The page script exposes
// `PConAirPlayer.create(env)` so the whole state machine runs in jsdom against
// a fake WebSocket, fake fetch and a manual clock (jsdom has no real rAF clock
// we could trust, and the heartbeat/ready timers need to be stepped).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { PLAYER_PAGE_HTML, renderPlayerPage } from '../src/main/player-shell/page';
import { PLAYER_HEARTBEAT_MS } from '../src/shared/players';
import { checkWebrtcUrl } from '../src/shared/webrtc-sources';

interface Timer { id: number; at: number; every: number | null; fn: () => void }

class FakeClock {
  t = 1_000_000;
  private next = 1;
  timers: Timer[] = [];
  rafs: Array<(t: number) => void> = [];
  setTimeout = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: null, fn }); return id; };
  setInterval = (fn: () => void, ms: number) => { const id = this.next++; this.timers.push({ id, at: this.t + ms, every: ms, fn }); return id; };
  clear = (id: number) => { this.timers = this.timers.filter((x) => x.id !== id); };
  raf = (fn: (t: number) => void) => { this.rafs.push(fn); return this.rafs.length; };
  now = () => this.t;
  /** Advance time, firing due timers in order and one rAF per 16ms step when frames=true. */
  advance(ms: number, frames = false) {
    const end = this.t + ms;
    let nextFrame = this.t + 16;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      const frameDue = frames && nextFrame <= end && (!due || nextFrame <= due.at);
      if (frameDue) {
        this.t = nextFrame; nextFrame += 16;
        const cbs = this.rafs; this.rafs = [];
        cbs.forEach((cb) => cb(this.t));
        continue;
      }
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
  drop() { this.readyState = 3; this.onclose?.(); }
}

interface FetchCall { url: string; init?: any }

interface Booted {
  win: any; doc: Document; clock: FakeClock; calls: FetchCall[];
  pairResponses: any[]; statusResponses: any[];
  /** Statuses for POST /api/players/session; empty = 200. An Error = network failure. */
  sessionResponses: Array<number | Error>;
  shell: any;
  sock(): FakeSocket;
  flush(): Promise<void>;
  frames(): HTMLIFrameElement[];
  visible(): HTMLIFrameElement | undefined;
}

function boot(query = '?id=lectern', opts: { stored?: Record<string, string>; frameOrigins?: string[] } = {}): Booted {
  FakeSocket.all = [];
  const vc = new VirtualConsole();
  const dom = new JSDOM(renderPlayerPage(opts.frameOrigins), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'http://pconair.test/player/' + query,
    virtualConsole: vc,
    beforeParse(w) { (w as any).__PCONAIR_PLAYER_MANUAL__ = true; },
  });
  const win = dom.window as any;
  for (const [k, v] of Object.entries(opts.stored ?? {})) win.localStorage.setItem(k, v);
  const clock = new FakeClock();
  const calls: FetchCall[] = [];
  const pairResponses: any[] = [];
  const statusResponses: any[] = [];
  const sessionResponses: Array<number | Error> = [];
  const fetchFake = async (url: string, init?: any) => {
    calls.push({ url, init });
    if (url === '/api/players/session') {
      const st = sessionResponses.length ? sessionResponses.shift()! : 200;
      if (st instanceof Error) throw st;
      return { ok: st >= 200 && st < 300, status: st, json: async () => ({ playerId: 'lectern', expiresAt: 0 }) };
    }
    const q = url.includes('/pair/request') ? pairResponses : statusResponses;
    const next = q.shift();
    if (!next) throw new Error('no response queued for ' + url);
    if (next instanceof Error) throw next;
    return { ok: true, status: 200, json: async () => next };
  };
  const reloads = { count: 0 };
  (win as any).__reloads = reloads;
  const shell = win.PConAirPlayer.create({
    win, fetch: fetchFake, WebSocket: FakeSocket as any,
    setTimeout: clock.setTimeout, clearTimeout: clock.clear,
    setInterval: clock.setInterval, clearInterval: clock.clear,
    raf: clock.raf, now: clock.now,
    reload: () => { reloads.count++; },
  });
  const b: Booted = {
    win, doc: win.document, clock, calls, pairResponses, statusResponses, sessionResponses, shell,
    sock: () => FakeSocket.all[FakeSocket.all.length - 1],
    flush: async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); },
    frames: () => Array.from(win.document.querySelectorAll('iframe')) as HTMLIFrameElement[],
    visible: () => (Array.from(win.document.querySelectorAll('iframe')) as HTMLIFrameElement[]).find((f) => f.dataset.state === 'live'),
  };
  return b;
}

const view = (b: Booted) => b.doc.body.dataset.view;
const text = (b: Booted, id: string) => b.doc.getElementById(id)?.textContent ?? '';

function ready(b: Booted, frame: HTMLIFrameElement) {
  b.doc.defaultView!.dispatchEvent(new b.win.MessageEvent('message', {
    data: { type: 'pconair:ready' }, origin: 'http://pconair.test', source: frame.contentWindow,
  }));
}

/** Boot paired: token stored, socket open, hello sent. */
async function bootPaired(query = '?id=lectern') {
  const b = boot(query, { stored: { 'pconair.player.token.lectern': 'tok123' } });
  b.shell.start(); await b.flush();
  b.sock().open();
  return b;
}

describe('pairing', () => {
  it('requests a code, shows code, host and id, and polls status every ~2s', async () => {
    const b = boot('?id=lectern');
    b.pairResponses.push({ code: '123456', requestId: 'r1', playerId: 'lectern', expiresAt: b.clock.t + 600000 });
    b.statusResponses.push({ status: 'pending' }, { status: 'pending' });
    b.shell.start(); await b.flush();
    expect(b.calls[0].url).toBe('/api/players/pair/request');
    expect(b.calls[0].init.method).toBe('POST');
    expect(JSON.parse(b.calls[0].init.body)).toMatchObject({ playerId: 'lectern', tier: 'browser' });
    expect(view(b)).toBe('pairing');
    expect(text(b, 'pair-code')).toBe('123456');
    expect(text(b, 'pair-host')).toContain('pconair.test');
    expect(text(b, 'pair-id')).toContain('lectern');
    expect(b.doc.getElementById('pair-hint')!.hidden).toBe(true);
    b.clock.advance(2000); await b.flush();
    expect(b.calls[1].url).toBe('/api/players/pair/status?requestId=r1');
    b.clock.advance(2000); await b.flush();
    expect(b.calls).toHaveLength(3);
  });

  it('without ?id= omits playerId, shows the host-assigned id and the ?id= hint', async () => {
    const b = boot('');
    b.pairResponses.push({ code: '654321', requestId: 'r1', playerId: 'player-7', expiresAt: 0 });
    b.shell.start(); await b.flush();
    expect(JSON.parse(b.calls[0].init.body).playerId).toBeUndefined();
    expect(text(b, 'pair-id')).toContain('player-7');
    expect(b.doc.getElementById('pair-hint')!.hidden).toBe(false);
    expect(text(b, 'pair-hint')).toContain('?id=player-7');
  });

  it('ignores an invalid ?id= and lets the host pick', async () => {
    const b = boot('?id=Bad_ID!');
    b.pairResponses.push({ code: '111111', requestId: 'r1', playerId: 'player-1', expiresAt: 0 });
    b.shell.start(); await b.flush();
    expect(JSON.parse(b.calls[0].init.body).playerId).toBeUndefined();
  });

  it('requests a fresh code when the pending one expires', async () => {
    const b = boot();
    b.pairResponses.push({ code: '111111', requestId: 'r1', playerId: 'lectern', expiresAt: 0 },
      { code: '222222', requestId: 'r2', playerId: 'lectern', expiresAt: 0 });
    b.statusResponses.push({ status: 'expired' });
    b.shell.start(); await b.flush();
    b.clock.advance(2000); await b.flush(); await b.flush();
    expect(b.calls.filter((c) => c.url.includes('/pair/request'))).toHaveLength(2);
    expect(text(b, 'pair-code')).toBe('222222');
  });

  it('retries the request when the host is unreachable', async () => {
    const b = boot();
    b.pairResponses.push(new Error('offline'), { code: '333333', requestId: 'r1', playerId: 'lectern', expiresAt: 0 });
    b.shell.start(); await b.flush();
    b.clock.advance(3000); await b.flush();
    expect(text(b, 'pair-code')).toBe('333333');
  });

  it('stores the token (localStorage + cookie) on paired and connects with the subprotocols', async () => {
    const b = boot();
    b.pairResponses.push({ code: '111111', requestId: 'r1', playerId: 'lectern', expiresAt: 0 });
    b.statusResponses.push({ status: 'paired', playerId: 'lectern', token: 'secret-token' });
    b.shell.start(); await b.flush();
    b.clock.advance(2000); await b.flush();
    expect(b.win.localStorage.getItem('pconair.player.token.lectern')).toBe('secret-token');
    expect(b.win.document.cookie).toContain('pconair_player_token_lectern=secret-token');
    expect(b.sock().url).toBe('ws://pconair.test/ws?player=1');
    expect(b.sock().protocols).toEqual(['pconair-player', 'tok.secret-token']);
    expect(b.sock().url).not.toContain('secret-token');
  });

  it('adopts the host-assigned id for token storage when ?id= is absent, and reuses it on next boot', async () => {
    const b = boot('');
    b.pairResponses.push({ code: '111111', requestId: 'r1', playerId: 'player-7', expiresAt: 0 });
    b.statusResponses.push({ status: 'paired', playerId: 'player-7', token: 'tk' });
    b.shell.start(); await b.flush();
    b.clock.advance(2000); await b.flush();
    expect(b.win.localStorage.getItem('pconair.player.token.player-7')).toBe('tk');
    const b2 = boot('', { stored: {
      'pconair.player.token.player-7': 'tk', 'pconair.player.lastId': 'player-7' } });
    b2.shell.start(); await b2.flush();
    expect(b2.sock().protocols).toEqual(['pconair-player', 'tok.tk']);
    expect(b2.calls.map((c) => c.url)).toEqual(['/api/players/session']);
  });

  it('falls back to the cookie when localStorage is empty', async () => {
    const b = boot();
    b.win.document.cookie = 'pconair_player_token_lectern=from-cookie';
    b.shell.start(); await b.flush();
    expect(b.sock().protocols[1]).toBe('tok.from-cookie');
  });

  it('skips pairing when a token is stored', async () => {
    const b = boot('?id=lectern', { stored: { 'pconair.player.token.lectern': 'tok' } });
    b.shell.start(); await b.flush();
    expect(b.calls.map((c) => c.url)).toEqual(['/api/players/session']);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe('hello and heartbeat', () => {
  it('sends hello with one browser output on open', async () => {
    const b = await bootPaired();
    const hello = b.sock().sent[0];
    expect(hello.type).toBe('hello');
    expect(hello.tier).toBe('browser');
    expect(hello.outputs).toEqual([{
      index: 0, label: 'Browser', width: b.win.innerWidth, height: b.win.innerHeight, refreshHz: null,
    }]);
  });

  it('heartbeats every PLAYER_HEARTBEAT_MS with seq, fps and showing', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    const f = b.frames()[0];
    ready(b, f);
    b.clock.advance(PLAYER_HEARTBEAT_MS * 3, true);
    const hbs = b.sock().sent.filter((m) => m.type === 'heartbeat');
    expect(hbs.map((h) => h.seq)).toEqual([1, 2, 3]);
    expect(hbs[2].outputs[0].index).toBe(0);
    expect(hbs[2].outputs[0].showing).toBe('/render/l3');
    // 16ms frames -> 62.5 fps
    expect(hbs[2].outputs[0].fps).toBeGreaterThan(55);
    expect(hbs[2].outputs[0].fps).toBeLessThan(70);
  });

  it('reports fps null before any frames, and showing null when idle', async () => {
    const b = await bootPaired();
    b.clock.advance(PLAYER_HEARTBEAT_MS);
    const hb = b.sock().sent.find((m) => m.type === 'heartbeat');
    expect(hb.outputs[0]).toEqual({ index: 0, fps: null, showing: null });
  });

  it('fps uses a rolling 5 s window', async () => {
    const b = await bootPaired();
    b.clock.advance(5000, true); // 62.5fps
    b.clock.advance(5000, false); // frames stop
    b.clock.advance(0);
    const sent = b.sock().sent.filter((m) => m.type === 'heartbeat');
    expect(sent[sent.length - 1].outputs[0].fps).toBe(0);
  });
});

describe('assignment', () => {
  it('loads a page url into a full-viewport iframe, appends the ticket, and sends ready', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3?bg=black', ticket: 'tkt1' });
    expect(b.frames()).toHaveLength(1);
    expect(b.frames()[0].getAttribute('src')).toBe('/render/l3?bg=black&ticket=tkt1');
    expect(b.visible()).toBeUndefined(); // not swapped in until it is ready
    expect(b.sock().sent.some((m) => m.type === 'ready')).toBe(false);
    ready(b, b.frames()[0]);
    expect(b.visible()).toBe(b.frames()[0]);
    expect(view(b)).toBe('content');
    expect(b.sock().sent.find((m) => m.type === 'ready')).toEqual({ type: 'ready', index: 0, url: '/render/l3?bg=black' });
  });

  it('accepts kind page and url without a ticket', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, kind: 'page', url: '/packages/hoops/render/main' });
    expect(b.frames()[0].getAttribute('src')).toBe('/packages/hoops/render/main');
  });

  it('swaps on reassignment only when the new frame is ready, then drops the old frame', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    const first = b.frames()[0]; ready(b, first);
    b.sock().host({ type: 'assign', index: 0, url: '/render/stills' });
    expect(b.frames()).toHaveLength(2);
    const second = b.frames()[1];
    expect(b.visible()).toBe(first); // old frame stays up while the new one loads
    expect(second.dataset.state).toBe('pending');
    ready(b, second);
    expect(b.visible()).toBe(second);
    expect(b.frames()).toEqual([second]);
    expect(b.sock().sent.filter((m) => m.type === 'ready').pop()).toMatchObject({ url: '/render/stills' });
  });

  it('ignores ready from a frame that is not the pending one', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    b.doc.defaultView!.dispatchEvent(new b.win.MessageEvent('message', {
      data: { type: 'pconair:ready' }, origin: 'http://pconair.test', source: b.win,
    }));
    expect(b.visible()).toBeUndefined();
  });

  it('ignores ready posted from another origin', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    b.doc.defaultView!.dispatchEvent(new b.win.MessageEvent('message', {
      data: { type: 'pconair:ready' }, origin: 'http://evil.test', source: b.frames()[0].contentWindow,
    }));
    expect(b.visible()).toBeUndefined();
  });

  it('swaps anyway after 8 s without ready and reports an error', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    b.clock.advance(7900);
    expect(b.visible()).toBeUndefined();
    b.clock.advance(200);
    expect(b.visible()).toBe(b.frames()[0]);
    const err = b.sock().sent.find((m) => m.type === 'error');
    expect(err).toMatchObject({ type: 'error', index: 0 });
    expect(err.message).toMatch(/ready/i);
    // a late ready after the timeout must not send a second ready/swap problem
    ready(b, b.frames()[0]);
    expect(b.frames()).toHaveLength(1);
  });

  it('a newer assign supersedes a pending one', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    b.sock().host({ type: 'assign', index: 0, url: '/render/stills' });
    expect(b.frames()).toHaveLength(1);
    expect(b.frames()[0].getAttribute('src')).toBe('/render/stills');
    b.clock.advance(9000);
    expect(b.sock().sent.filter((m) => m.type === 'error')).toHaveLength(1); // only for the live pending one
  });

  it('a replayed identical assign (same url and ticket) does not reload', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3', ticket: 't' });
    const f = b.frames()[0]; ready(b, f);
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3', ticket: 't' });
    expect(b.frames()).toEqual([f]);
    expect(b.visible()).toBe(f);
  });

  it.each([
    'http://evil.test/render/l3',
    'https://pconair.test/render/l3',
    '//evil.test/x',
    'javascript:alert(1)',
    'render/l3',
    '/\\evil.test',
    'data:text/html,hi',
  ])('rejects non-same-origin url %s and reports an error', async (url) => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url });
    expect(b.frames()).toHaveLength(0);
    expect(b.sock().sent.find((m) => m.type === 'error')).toMatchObject({ index: 0 });
  });

  it('a rejected url keeps the current content', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    const f = b.frames()[0]; ready(b, f);
    b.sock().host({ type: 'assign', index: 0, url: 'http://evil.test/' });
    expect(b.visible()).toBe(f);
  });

  it('url null goes idle and clears frames', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    ready(b, b.frames()[0]);
    b.sock().host({ type: 'assign', index: 0, url: null });
    expect(b.frames()).toHaveLength(0);
    expect(view(b)).toBe('idle');
    b.clock.advance(PLAYER_HEARTBEAT_MS);
    const hb = b.sock().sent.filter((m) => m.type === 'heartbeat').pop();
    expect(hb.outputs[0].showing).toBeNull();
  });

  it.each(['stream'])('treats kind %s as idle and reports unsupported', async (kind) => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, kind, url: 'https://vdo.ninja/?view=x', streamId: 's' });
    expect(b.frames()).toHaveLength(0);
    expect(view(b)).toBe('idle');
    expect(b.sock().sent.find((m) => m.type === 'error').message).toMatch(/unsupported/i);
  });

  it('ignores assigns for other output indexes', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 1, url: '/render/l3' });
    expect(b.frames()).toHaveLength(0);
  });
});

describe('frame policy refresh', () => {
  const NEW = 'https://guest.example';
  it('reloads once for a fresh CSP when the host allows an origin this page cannot frame', async () => {
    const b = boot('?id=lectern', { stored: { 'pconair.player.token.lectern': 't' }, frameOrigins: ['https://vdo.ninja'] });
    b.shell.start(); await b.flush(); b.sock().open();
    b.sock().host({ type: 'assign', index: 0, kind: 'webrtc-link', url: NEW + '/?view=x', allowedOrigins: ['https://vdo.ninja', NEW] });
    expect(b.win.__reloads.count).toBe(1);
    expect(b.frames()).toHaveLength(0);
    // Same origin again within the guard window: no reload loop, an error instead.
    b.sock().host({ type: 'assign', index: 0, kind: 'webrtc-link', url: NEW + '/?view=y', allowedOrigins: ['https://vdo.ninja', NEW] });
    expect(b.win.__reloads.count).toBe(1);
    expect(b.sock().sent.some((m) => m.type === 'error' && /frame policy/.test(m.message))).toBe(true);
  });

  it('serves the CSP origins to the page and drops anything that is not a plain origin', () => {
    const html = renderPlayerPage(['https://vdo.ninja', 'http://192.168.1.22:8900', '"><script>x</script>']);
    expect(html).toContain('<meta name="pconair-frame-origins" content="https://vdo.ninja http://192.168.1.22:8900" />');
    expect(html).not.toContain('<script>x</script>');
  });
});

describe('webrtc links (spec 25 section 3.12)', () => {
  const VDO = 'https://vdo.ninja/?view=cam1&cleanoutput&noaudio';
  const link = (b: Booted, over: Record<string, unknown> = {}) =>
    b.sock().host({ type: 'assign', index: 0, kind: 'webrtc-link', url: VDO, allowedOrigins: ['https://vdo.ninja'], ...over });
  const loaded = (frame: HTMLIFrameElement) => frame.dispatchEvent(new (frame.ownerDocument.defaultView as any).Event('load'));

  it('frames the link with allow=autoplay only, swaps on load, and sends ready', async () => {
    const b = await bootPaired();
    link(b);
    expect(b.frames()).toHaveLength(1);
    const f = b.frames()[0];
    expect(f.getAttribute('src')).toBe(VDO);
    expect(f.getAttribute('allow')).toBe('autoplay');
    expect(b.visible()).toBeUndefined();
    loaded(f);
    expect(b.visible()).toBe(f);
    expect(view(b)).toBe('content');
    expect(b.sock().sent.find((m) => m.type === 'ready')).toEqual({ type: 'ready', index: 0, url: VDO });
    expect(b.sock().sent.some((m) => m.type === 'error')).toBe(false);
  });

  it('does not swap on a pconair:ready message from the link frame', async () => {
    const b = await bootPaired();
    link(b);
    ready(b, b.frames()[0]);
    expect(b.visible()).toBeUndefined();
  });

  it('keeps the old frame until the new link has loaded', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    const first = b.frames()[0]; ready(b, first);
    link(b);
    expect(b.visible()).toBe(first);
    const second = b.frames()[1];
    loaded(second);
    expect(b.visible()).toBe(second);
    expect(b.frames()).toEqual([second]);
  });

  it('falls back to the timeout: reports an error and shows the frame anyway', async () => {
    const b = await bootPaired();
    link(b);
    b.clock.advance(8001);
    expect(b.visible()).toBe(b.frames()[0]);
    expect(b.sock().sent.find((m) => m.type === 'error').message).toMatch(/did not finish loading/);
  });

  it('ignores a late load from a frame that was replaced', async () => {
    const b = await bootPaired();
    link(b);
    const stale = b.frames()[0];
    link(b, { url: 'https://vdo.ninja/?view=cam2' });
    expect(b.frames()).toHaveLength(1);
    loaded(stale);
    expect(b.visible()).toBeUndefined();
  });

  it('refuses an origin that is not in the host-sent allowlist, and keeps what was showing', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    ready(b, b.frames()[0]);
    link(b, { url: 'https://evil.example/?view=x' });
    expect(b.frames()).toHaveLength(1);
    expect(b.visible()).toBe(b.frames()[0]);
    expect(b.sock().sent.find((m) => m.type === 'error').message).toMatch(/not on the allowlist/);
  });

  it.each([
    ['no allowlist sent', { allowedOrigins: undefined }],
    ['empty allowlist', { allowedOrigins: [] }],
    ['different port', { url: 'https://vdo.ninja:8443/?view=x' }],
    ['credentials', { url: 'https://u:p@vdo.ninja/?view=x' }],
    ['javascript url', { url: 'javascript:alert(1)', allowedOrigins: ['https://vdo.ninja'] }],
    ['relative path', { url: '/render/l3' }],
    ['plain http on a public host', { url: 'http://vdo.ninja/?view=x', allowedOrigins: ['http://vdo.ninja'] }],
  ])('rejects: %s', async (_name, over) => {
    const b = await bootPaired();
    link(b, over as Record<string, unknown>);
    expect(b.frames()).toHaveLength(0);
    expect(b.sock().sent.find((m) => m.type === 'error').message).toMatch(/rejected webrtc link/);
  });

  it('agrees with the host-side check (src/shared/webrtc-sources.ts) on every case', async () => {
    const allowed = ['https://vdo.ninja', 'http://192.168.1.22:8900', 'http://100.64.1.2:8900', 'http://localhost:8900', 'http://evil.example'];
    const urls = [
      'https://vdo.ninja/?view=a', 'https://vdo.ninja:8443/?view=a', 'http://vdo.ninja/?view=a', 'http://192.168.1.22:8900/x',
      'http://192.168.1.22:8901/x', 'http://100.64.1.2:8900/', 'http://localhost:8900/', 'http://evil.example/', 'https://u:p@vdo.ninja/',
      'ftp://vdo.ninja/', 'javascript:alert(1)', '//vdo.ninja/x', 'vdo.ninja', 'https://VDO.NINJA/?view=a', 'http://172.32.0.1:8900/',
    ];
    for (const u of urls) {
      const b = await bootPaired();
      link(b, { url: u, allowedOrigins: allowed });
      expect(b.frames().length === 1, u).toBe(checkWebrtcUrl(u, allowed).ok);
    }
  });

  it('accepts plain http for a private self-hosted origin', async () => {
    const b = await bootPaired();
    link(b, { url: 'http://192.168.1.22:8900/?view=x', allowedOrigins: ['http://192.168.1.22:8900'] });
    expect(b.frames()[0].getAttribute('src')).toBe('http://192.168.1.22:8900/?view=x');
  });

  it('reports fps null and a password-free showing for a link, and fps again for a page', async () => {
    const b = await bootPaired();
    link(b, { url: 'https://vdo.ninja/?view=cam1&password=hunter2&cleanoutput' });
    loaded(b.frames()[0]);
    b.clock.advance(PLAYER_HEARTBEAT_MS * 2, true);
    const hb = b.sock().sent.filter((m) => m.type === 'heartbeat').pop();
    expect(hb.outputs[0].fps).toBeNull();
    expect(hb.outputs[0].showing).toBe('https://vdo.ninja/?view=cam1&cleanoutput');
    expect(JSON.stringify(b.sock().sent)).not.toContain('hunter2');
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    ready(b, b.frames()[1]);
    b.clock.advance(PLAYER_HEARTBEAT_MS * 2, true);
    expect(b.sock().sent.filter((m) => m.type === 'heartbeat').pop().outputs[0].fps).toBeGreaterThan(55);
  });

  it('re-sending the same assignment re-announces ready without reloading', async () => {
    const b = await bootPaired();
    link(b);
    loaded(b.frames()[0]);
    link(b);
    expect(b.frames()).toHaveLength(1);
    expect(b.sock().sent.filter((m) => m.type === 'ready')).toHaveLength(2);
  });

  it('goes idle on a null assignment', async () => {
    const b = await bootPaired();
    link(b);
    loaded(b.frames()[0]);
    b.sock().host({ type: 'assign', index: 0, url: null });
    expect(view(b)).toBe('idle');
  });
});

describe('idle looks', () => {
  it('is black by default, with no text', async () => {
    const b = await bootPaired();
    expect(view(b)).toBe('idle');
    expect(b.doc.body.dataset.idle).toBe('black');
    expect(b.doc.getElementById('idle')!.textContent).toBe('');
  });

  it('?idle=slate shows the player id', async () => {
    const b = await bootPaired('?id=lectern&idle=slate');
    expect(b.doc.body.dataset.idle).toBe('slate');
    expect(b.doc.getElementById('idle')!.textContent).toContain('lectern');
  });

  it('?idle=code requests and shows a fresh pairing code', async () => {
    const b = boot('?id=lectern&idle=code', { stored: { 'pconair.player.token.lectern': 't' } });
    b.pairResponses.push({ code: '999000', requestId: 'r', playerId: 'lectern', expiresAt: 0 });
    b.shell.start(); await b.flush(); b.sock().open(); await b.flush();
    expect(b.doc.getElementById('idle')!.textContent).toContain('999000');
  });
});

describe('identify, reload, revoked', () => {
  it('identify overlays name/id and output index for N seconds', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'identify', seconds: 4 });
    const el = b.doc.getElementById('identify')!;
    expect(el.hidden).toBe(false);
    expect(el.textContent).toContain('lectern');
    expect(el.textContent).toContain('Output 0');
    b.clock.advance(3900);
    expect(el.hidden).toBe(false);
    b.clock.advance(200);
    expect(el.hidden).toBe(true);
  });

  it('reload reloads the live frame', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3', ticket: 't' });
    const f = b.frames()[0]; ready(b, f);
    let reloaded = 0;
    Object.defineProperty(f, 'contentWindow', { value: { location: { reload: () => { reloaded++; } } } });
    b.sock().host({ type: 'reload', index: 0 });
    expect(reloaded).toBe(1);
  });

  it('revoked clears the token, closes the socket without reconnecting, and returns to pairing', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    ready(b, b.frames()[0]);
    b.pairResponses.push({ code: '424242', requestId: 'r9', playerId: 'lectern', expiresAt: 0 });
    const socks = FakeSocket.all.length;
    b.sock().host({ type: 'revoked' });
    await b.flush();
    expect(b.win.localStorage.getItem('pconair.player.token.lectern')).toBeNull();
    expect(b.win.document.cookie).not.toContain('tok123');
    expect(b.frames()).toHaveLength(0);
    expect(view(b)).toBe('pairing');
    expect(text(b, 'pair-code')).toBe('424242');
    b.clock.advance(20000);
    expect(FakeSocket.all.length).toBe(socks);
  });
});

describe('lost connection', () => {
  async function liveWithFrame(query?: string) {
    const b = await bootPaired(query);
    b.sock().host({ type: 'assign', index: 0, url: '/render/l3' });
    ready(b, b.frames()[0]);
    return b;
  }

  it('holds the last frame with no on-screen change', async () => {
    const b = await liveWithFrame();
    const f = b.visible();
    b.sock().drop();
    b.clock.advance(60000);
    expect(b.visible()).toBe(f);
    expect(view(b)).toBe('content');
    expect(b.doc.getElementById('cover')!.hidden).toBe(true);
  });

  it('reconnects with backoff capped at 5 s and re-sends hello', async () => {
    const b = await liveWithFrame();
    const gaps: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = FakeSocket.all.length;
      b.sock().drop();
      let waited = 0;
      while (FakeSocket.all.length === n && waited < 20000) { b.clock.advance(100); await b.flush(); waited += 100; }
      gaps.push(waited);
    }
    expect(gaps[0]).toBeLessThanOrEqual(1000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(5100);
    expect(gaps[gaps.length - 1]).toBeGreaterThanOrEqual(4000);
    b.sock().open();
    expect(b.sock().sent[0].type).toBe('hello');
  });

  it('resets backoff after a successful open', async () => {
    const b = await liveWithFrame();
    for (let i = 0; i < 4; i++) { b.sock().drop(); b.clock.advance(6000); await b.flush(); }
    b.sock().open();
    const n = FakeSocket.all.length;
    b.sock().drop();
    b.clock.advance(1100); await b.flush();
    expect(FakeSocket.all.length).toBe(n + 1);
  });

  it('?lost=black&lostAfter=N goes black after N s and recovers on reconnect', async () => {
    const b = await liveWithFrame('?id=lectern&lost=black&lostAfter=3');
    b.sock().drop();
    b.clock.advance(2900);
    const cover = b.doc.getElementById('cover')!;
    expect(cover.hidden).toBe(true);
    b.clock.advance(200);
    expect(cover.hidden).toBe(false);
    b.clock.advance(1000); await b.flush(); // reconnect attempts keep failing; cover must stay
    b.sock().open();
    expect(cover.hidden).toBe(true);
  });

  it('without ?lost=black, lostAfter alone does nothing', async () => {
    const b = await liveWithFrame('?id=lectern&lostAfter=3');
    b.sock().drop(); b.clock.advance(10000);
    expect(b.doc.getElementById('cover')!.hidden).toBe(true);
  });

  it('does not cache assignments: the replayed assign after reconnect drives content', async () => {
    const b = await liveWithFrame();
    b.sock().drop(); b.clock.advance(6000); await b.flush();
    b.sock().open();
    expect(b.frames()).toHaveLength(1); // nothing re-requested by the shell itself
    b.sock().host({ type: 'assign', index: 0, url: '/render/stills' });
    expect(b.frames()).toHaveLength(2);
  });
});

describe('player session', () => {
  it('exchanges the token for the session cookie before opening the socket', async () => {
    const b = boot('?id=lectern', { stored: { 'pconair.player.token.lectern': 'tok' } });
    b.shell.start();
    expect(FakeSocket.all).toHaveLength(0);
    await b.flush();
    const call = b.calls[0];
    expect(call.url).toBe('/api/players/session');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['x-pconair-player-token']).toBe('tok');
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('a 401 means the token is dead: clear it and go back to pairing', async () => {
    const b = boot('?id=lectern', { stored: { 'pconair.player.token.lectern': 'tok' } });
    b.sessionResponses.push(401);
    b.pairResponses.push({ code: '222222', requestId: 'r2', playerId: 'lectern', expiresAt: 0 });
    b.shell.start(); await b.flush();
    expect(FakeSocket.all).toHaveLength(0);
    expect(b.win.localStorage.getItem('pconair.player.token.lectern')).toBeNull();
    expect(b.calls.some((c) => c.url.includes('/pair/request'))).toBe(true);
    expect(b.doc.getElementById('pair-code')!.textContent).toBe('222222');
  });

  it('a network failure or 5xx retries with backoff and keeps the token', async () => {
    const b = boot('?id=lectern', { stored: { 'pconair.player.token.lectern': 'tok' } });
    b.sessionResponses.push(new Error('down'), 503);
    b.shell.start(); await b.flush();
    expect(FakeSocket.all).toHaveLength(0);
    b.clock.advance(1000); await b.flush();
    expect(FakeSocket.all).toHaveLength(0);
    b.clock.advance(5000); await b.flush();
    expect(FakeSocket.all).toHaveLength(1);
    expect(b.win.localStorage.getItem('pconair.player.token.lectern')).toBe('tok');
  });

  it('identify shows the name the host sends', async () => {
    const b = await bootPaired();
    b.sock().host({ type: 'identify', seconds: 3, name: 'Lectern left' });
    expect(b.doc.getElementById('identify')!.textContent).toContain('Lectern left');
  });
});

describe('page chrome', () => {
  it('hides the cursor and scrollbars', () => {
    expect(PLAYER_PAGE_HTML).toMatch(/cursor:\s*none/);
    expect(PLAYER_PAGE_HTML).toMatch(/overflow:\s*hidden/);
  });
  it('is self-contained (no external scripts or stylesheets)', () => {
    expect(PLAYER_PAGE_HTML).not.toMatch(/<script[^>]+src=/);
    expect(PLAYER_PAGE_HTML).not.toMatch(/https?:\/\/(?!pconair)/);
  });
});

afterEach(() => { FakeSocket.all = []; });
beforeEach(() => { FakeSocket.all = []; });

describe('GET /player/', () => {
  it('serves the shell publicly with a CSP, no-store, and no X-Frame-Options override needed', async () => {
    const request = (await import('supertest')).default;
    const { createStateStore } = await import('../src/main/state');
    const { createFullServer } = await import('./_test-server');
    const { app } = createFullServer({ store: createStateStore(), operatorPin: '1234', adminPin: 'supersecret' });
    for (const p of ['/player/', '/player']) {
      const res = await request(app).get(p + '?id=lectern');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['content-security-policy']).toContain("frame-src 'self'");
      expect(res.text).toContain('PConAirPlayer');
    }
  });
});

describe('framing headers', () => {
  it('lets the same origin frame render surfaces but keeps DENY elsewhere', async () => {
    const request = (await import('supertest')).default;
    const { createStateStore } = await import('../src/main/state');
    const { createFullServer } = await import('./_test-server');
    const { app } = createFullServer({ store: createStateStore(), operatorPin: '1234', adminPin: 'supersecret' });
    for (const p of ['/render/l3', '/prompter', '/prompter/']) {
      const res = await request(app).get(p);
      expect(res.headers['x-frame-options'], p).toBe('SAMEORIGIN');
      expect(res.headers['content-security-policy'], p).toContain("frame-ancestors 'self'");
    }
    for (const p of ['/operator/', '/admin/', '/remote/', '/prompter-control/', '/player/']) {
      const res = await request(app).get(p);
      expect(res.headers['x-frame-options'], p).toBe('DENY');
    }
  });
});
