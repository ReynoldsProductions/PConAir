// Spec 25 §3.2/§3.5: pages shown inside the /player/ shell must (a) tell their
// parent once they have rendered (`pconair:ready`) and (b) forward `?ticket=`
// onto the WebSocket they open, on every reconnect. Covers the core render
// pages, the prompter display and the shared package runtime.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { JSDOM, VirtualConsole } from 'jsdom';
import request from 'supertest';
import { createStateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { PROMPTER_PAGE_HTML } from '../src/main/prompter/page';

const RUNTIME_SRC = fs.readFileSync(path.join(process.cwd(), 'src', 'runtime', 'pconair.js'), 'utf8');

interface Sock { url: string; fireOpen(): void; fireMessage(m: unknown): void; fireClose(): void }

function makeHarness(html: string, urlPath: string, opts: { framed: boolean; fetchJson?: unknown; runtime?: boolean }) {
  const socks: Sock[] = [];
  const posts: Array<{ data: any; target: string }> = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'http://pconair.test' + urlPath,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      const w = window as any;
      if (opts.framed) {
        Object.defineProperty(window, 'parent', {
          configurable: true,
          value: { postMessage: (data: unknown, target: string) => posts.push({ data, target }) },
        });
      }
      w.fetch = async () => ({ ok: true, json: async () => opts.fetchJson ?? {} });
      w.WebSocket = class {
        readyState = 0;
        onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
        constructor(public url: string) {
          socks.push(this as unknown as Sock);
        }
        send() {}
        close() { this.readyState = 3; }
        fireOpen() { this.readyState = 1; this.onopen?.(); }
        fireMessage(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
        fireClose() { this.readyState = 3; this.onclose?.(); }
      };
    },
  });
  return { dom, socks, posts, win: dom.window as any };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const STATE = {
  renderOutputs: { l3: { bg: 'transparent' }, slides: { bg: 'transparent' }, stills: { bg: 'transparent' }, url: { bg: 'transparent' } },
  graphics: { lowerThirds: {} },
  slides: null,
  mediaLibrary: null,
};

const pages: Record<string, { html: string; headers: Record<string, string> }> = {};
beforeAll(async () => {
  const { app } = createFullServer({ store: createStateStore(), operatorPin: '1234', adminPin: 'supersecret' });
  for (const t of ['slides', 'l3', 'stills', 'url']) {
    const res = await request(app).get(`/render/${t}`);
    pages[t] = { html: res.text, headers: res.headers as Record<string, string> };
  }
});
async function renderHtml(type: string) { return pages[type]; }

describe.each(['slides', 'l3', 'stills', 'url'])('core render page /render/%s', (type) => {
  it('posts pconair:ready to its parent once, after the first state', async () => {
    const { html } = await renderHtml(type);
    const h = makeHarness(html, `/render/${type}`, { framed: true });
    await tick();
    expect(h.posts).toHaveLength(0); // nothing yet: no state hydrated
    h.socks[0].fireOpen();
    h.socks[0].fireMessage({ type: 'state', payload: STATE });
    await tick(60);
    expect(h.posts).toEqual([{ data: { type: 'pconair:ready' }, target: 'http://pconair.test' }]);
    h.socks[0].fireMessage({ type: 'state_patch', payload: { currentUrl: 'x' } });
    await tick(60);
    expect(h.posts).toHaveLength(1);
    h.win.close();
  });

  it('does not post when it is not framed', async () => {
    const { html } = await renderHtml(type);
    const h = makeHarness(html, `/render/${type}`, { framed: false });
    h.socks[0].fireMessage({ type: 'state', payload: STATE });
    await tick(60);
    expect(h.posts).toHaveLength(0);
    h.win.close();
  });

  it('forwards ?ticket= onto every socket it opens', async () => {
    const { html } = await renderHtml(type);
    const h = makeHarness(html, `/render/${type}?bg=black&ticket=abc%20123`, { framed: true });
    expect(h.socks[0].url).toBe('ws://pconair.test/ws?render=1&ticket=abc%20123');
    h.socks[0].fireClose();
    await tick(1200);
    expect(h.socks.length).toBeGreaterThan(1);
    expect(h.socks[1].url).toBe('ws://pconair.test/ws?render=1&ticket=abc%20123');
    h.win.close();
  });

  it('opens a plain ?render=1 socket without a ticket', async () => {
    const { html } = await renderHtml(type);
    const h = makeHarness(html, `/render/${type}`, { framed: false });
    expect(h.socks[0].url).toBe('ws://pconair.test/ws?render=1');
    h.win.close();
  });

  it('is framable by the same origin (the /player/ shell needs this)', async () => {
    const { headers } = await renderHtml(type);
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
  });
});

describe('prompter display', () => {
  const PROMPTER = {
    script: 'hello world', scrolling: false, speed: 0, offset: 0, startedAt: null, fontSize: 72,
    lineHeight: 1.4, sidePadding: 6, textAlign: 'left', markerPosition: 38, markerVisible: true,
    mirrorX: false, mirrorY: false,
  };
  const fetchJson = { prompter: PROMPTER, serverNow: Date.now() };

  it('posts pconair:ready once, after hydrating from the view endpoint', async () => {
    const h = makeHarness(PROMPTER_PAGE_HTML, '/prompter/', { framed: true, fetchJson });
    await tick(100);
    expect(h.posts).toEqual([{ data: { type: 'pconair:ready' }, target: 'http://pconair.test' }]);
    h.socks[0].fireOpen(); // reconnect hydrate must not re-post
    await tick(100);
    expect(h.posts).toHaveLength(1);
    h.win.close();
  });

  it('does not post when unframed', async () => {
    const h = makeHarness(PROMPTER_PAGE_HTML, '/prompter/', { framed: false, fetchJson });
    await tick(100);
    expect(h.posts).toHaveLength(0);
    h.win.close();
  });

  it('forwards ?ticket= onto its socket', async () => {
    const h = makeHarness(PROMPTER_PAGE_HTML, '/prompter/?ticket=t9', { framed: true, fetchJson });
    await tick(100);
    expect(h.socks[0].url).toBe('ws://pconair.test/ws?graphics=1&ticket=t9&reading=1');
    h.win.close();
  });
});

describe('shared package runtime (pconair.js)', () => {
  function load(urlPath: string, framed: boolean) {
    const h = makeHarness('<!DOCTYPE html><html><body></body></html>', urlPath, { framed });
    h.win.eval(RUNTIME_SRC);
    return h;
  }

  it('posts pconair:ready once after the first state frame of a render page', async () => {
    const h = load('/packages/p/render/main', true);
    const c = h.win.PConAir.connect('p', { role: 'render' });
    const seen: unknown[] = [];
    c.on((s: unknown) => seen.push(s));
    h.socks[0].fireOpen();
    expect(h.posts).toHaveLength(0);
    h.socks[0].fireMessage({ type: 'state', namespace: 'package:p', state: { a: 1 } });
    await tick(60);
    expect(seen).toHaveLength(1);
    expect(h.posts).toEqual([{ data: { type: 'pconair:ready' }, target: 'http://pconair.test' }]);
    h.socks[0].fireMessage({ type: 'state', namespace: 'package:p', state: { a: 2 } });
    await tick(60);
    expect(h.posts).toHaveLength(1);
    h.win.close();
  });

  it('does not post for a control-role connection or when unframed', async () => {
    const framedControl = load('/packages/p/control', true);
    framedControl.win.PConAir.connect('p', { role: 'control' });
    framedControl.socks[0].fireMessage({ type: 'state', namespace: 'package:p', state: { a: 1 } });
    const unframed = load('/packages/p/render/main', false);
    unframed.win.PConAir.connect('p', { role: 'render' });
    unframed.socks[0].fireMessage({ type: 'state', namespace: 'package:p', state: { a: 1 } });
    await tick(60);
    expect(framedControl.posts).toHaveLength(0);
    expect(unframed.posts).toHaveLength(0);
  });

  it('forwards ?ticket= to the socket URL including reconnects', async () => {
    const h = load('/packages/p/render/main?ticket=zz9', true);
    h.win.PConAir.connect('p', { role: 'render' });
    expect(h.socks[0].url).toBe('ws://pconair.test/ws?render=1&ticket=zz9');
    h.socks[0].fireClose();
    await tick(1200);
    expect(h.socks[1].url).toBe('ws://pconair.test/ws?render=1&ticket=zz9');
    h.win.close();
  });
});
