import { describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import { createStateStore } from '../src/main/state';
import { createFullServer } from './_test-server';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('touchWebSocketClientCount debounce', () => {
  it('collapses a burst of connects into one trailing state write', async () => {
    const store = createStateStore();
    const server = createFullServer({ store, operatorPin: '1234', adminPin: 'supersecret', port: 0 });
    await server.listen();
    const port = (server.httpServer.address() as { port: number }).port;
    let writes = 0;
    let last = -1;
    store.subscribe((s) => {
      if (s.connectionStatus.webSocketClients !== last) { last = s.connectionStatus.webSocketClients; writes++; }
    });
    const socks: WebSocket[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?render=1`);
        socks.push(ws);
        await new Promise((r) => ws.once('open', r));
      }
      await wait(200);
      expect(writes).toBe(0);
      await wait(1100);
      expect(writes).toBe(1);
      expect(store.getState().connectionStatus.webSocketClients).toBe(5);
    } finally {
      socks.forEach((w) => w.terminate());
      await server.close();
    }
  });

  it('close() cancels a pending write', async () => {
    const store = createStateStore();
    const server = createFullServer({ store, operatorPin: '1234', adminPin: 'supersecret', port: 0 });
    await server.listen();
    const port = (server.httpServer.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?render=1`);
    await new Promise((r) => ws.once('open', r));
    await server.close();
    const before = store.getState().connectionStatus.webSocketClients;
    await wait(1300);
    expect(store.getState().connectionStatus.webSocketClients).toBe(before);
  });
});
