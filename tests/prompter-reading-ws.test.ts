// Integration: prompter displays report their reading position over the
// read-only `?graphics=1&reading=1` socket, and the server publishes one
// report as AppState.prompterReading (src/main/prompter/reading.ts).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import type { PrompterReadingState } from '../src/shared/types';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const SCRIPT = 'Good evening and welcome.\n\nTonight we celebrate the people who made this season.';

function open(port: number, query: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?${query}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function report(ws: WebSocket, charIndex: number, scriptLength = SCRIPT.length): void {
  ws.send(JSON.stringify({ type: 'prompter_reading', charIndex, scriptLength }));
}

/** Poll the store until `pred` holds; the server applies reports asynchronously. */
async function until(store: StateStore, pred: (r: PrompterReadingState) => boolean): Promise<PrompterReadingState> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const r = store.getState().prompterReading;
    if (pred(r)) return r;
    if (Date.now() > deadline) throw new Error(`timed out; last state ${JSON.stringify(r)}`);
    await new Promise((res) => setTimeout(res, 10));
  }
}

const settle = () => new Promise((res) => setTimeout(res, 80));

describe('prompter reading position over WebSocket', () => {
  let srv: ReturnType<typeof createFullServer>;
  let store: StateStore;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    store = createStateStore();
    store.setState({ prompter: { ...store.getState().prompter, script: SCRIPT } });
    srv = createFullServer({ store, ...PINS, port: 0 });
    await srv.listen();
    port = (srv.httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.close();
    await srv.close();
  });

  async function display(query: string): Promise<WebSocket> {
    const ws = await open(port, query);
    sockets.push(ws);
    return ws;
  }

  it('publishes a report from a reading display', async () => {
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    report(ws, 27);
    const r = await until(store, (s) => s.charIndex === 27);
    expect(r.source).toBe('display');
  });

  it('broadcasts the published position to Companion as a state_patch', async () => {
    const companion = await display('companion=1');
    const seen = new Promise<PrompterReadingState>((resolve) => {
      companion.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string; payload?: { prompterReading?: PrompterReadingState } };
        if (msg.type === 'state_patch' && msg.payload?.prompterReading?.charIndex === 27) {
          resolve(msg.payload.prompterReading);
        }
      });
    });
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    report(ws, 27);
    expect((await seen).source).toBe('display');
  });

  it('ignores reports from a plain graphics socket that did not opt in', async () => {
    const ws = await display('graphics=1');
    await settle();
    report(ws, 27);
    await settle();
    expect(store.getState().prompterReading).toMatchObject({ charIndex: null, reporters: 0 });
  });

  it('drops reports computed from a different script', async () => {
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    report(ws, 3, SCRIPT.length + 10);
    await settle();
    expect(store.getState().prompterReading.charIndex).toBeNull();
  });

  it('drops oversized and malformed messages without closing the socket', async () => {
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    ws.send('not json');
    ws.send(JSON.stringify({ type: 'prompter_reading', charIndex: 5, scriptLength: SCRIPT.length, pad: 'x'.repeat(500) }));
    await settle();
    expect(store.getState().prompterReading.charIndex).toBeNull();
    report(ws, 5);
    await until(store, (r) => r.charIndex === 5);
  });

  it('prefers the primary display, and falls back when it closes', async () => {
    const tablet = await display('graphics=1&reading=1');
    const glass = await display('graphics=1&reading=1&primary=1');
    await until(store, (r) => r.reporters === 2);
    report(tablet, 10);
    report(glass, 52);
    await until(store, (r) => r.charIndex === 52 && r.source === 'primary');
    glass.close();
    const r = await until(store, (s) => s.reporters === 1);
    expect(r).toMatchObject({ charIndex: 10, source: 'display' });
  });

  it('forgets the position when a new script is loaded', async () => {
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    report(ws, 27);
    await until(store, (r) => r.charIndex === 27);
    store.setState({ prompter: { ...store.getState().prompter, script: 'A different script.' } });
    const r = await until(store, (s) => s.charIndex === null);
    expect(r.reporters).toBe(1);
  });

  it('counts reporters down to zero when every display disconnects', async () => {
    const ws = await display('graphics=1&reading=1');
    await until(store, (r) => r.reporters === 1);
    report(ws, 27);
    await until(store, (r) => r.charIndex === 27);
    ws.close();
    const r = await until(store, (s) => s.reporters === 0);
    expect(r.charIndex).toBeNull();
  });
});
