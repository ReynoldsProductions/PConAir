// Spec 25 phase 1, end to end on the integrated server: pair a player over the
// REST contract, open its session and socket, claim content for its output,
// and check the assignment, the ticketed render socket, reassignment and revoke.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Express } from 'express';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { loadProfile, writeProfile } from '../src/main/profiles/bootstrap';
import {
  PLAYER_SESSION_PATH,
  PLAYER_SESSION_TOKEN_HEADER,
  PLAYER_WS_PROTOCOL,
  type HostMsg,
} from '../src/shared/players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const HELLO = {
  type: 'hello',
  tier: 'browser',
  outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }],
};

async function login(app: Express, role: 'admin' | 'operator'): Promise<string> {
  const res = await request(app).post(`/auth/${role}`).send({ pin: role === 'admin' ? PINS.adminPin : PINS.operatorPin });
  return res.headers['set-cookie'][0].split(';')[0];
}

function open(port: number, query: string, protocols: string[] = []): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?${query}`, protocols);
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', () => { ws.terminate(); resolve(null); });
    ws.on('error', () => resolve(null));
  });
}

/** Collects every message from the moment the socket exists, so none are missed. */
function inbox(ws: WebSocket) {
  const msgs: HostMsg[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (raw) => { msgs.push(JSON.parse(String(raw))); waiters.splice(0).forEach((w) => w()); });
  return {
    async next(pred: (m: HostMsg) => boolean, timeoutMs = 3000): Promise<HostMsg> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const i = msgs.findIndex(pred);
        if (i >= 0) return msgs.splice(i, 1)[0];
        if (Date.now() > deadline) throw new Error('timed out waiting for a host message');
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 50); });
      }
    },
  };
}

describe('players end to end', () => {
  let srv: ReturnType<typeof createFullServer>;
  let store: StateStore;
  let app: Express;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    store = createStateStore();
    const settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-e2e-')), 'app-settings.json');
    srv = createFullServer({ store, ...PINS, port: 0, appSettingsFile: settingsFile });
    await srv.listen();
    app = srv.app;
    port = (srv.httpServer.address() as { port: number }).port;
  });

  function setAllowlist(enabled: boolean) {
    const profile = loadProfile(srv.profilePaths, srv.activeProfileId)!;
    writeProfile(srv.profilePaths, {
      ...profile,
      appPreferences: { ...profile.appPreferences, ipAllowlistEnabled: enabled, ipAllowlist: ['192.0.2.1'] },
    });
  }

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await srv.close();
  });

  it('pairs, connects, receives claimed content with a working ticket, follows reassignment, and is revoked', async () => {
    // 1. The box asks for a code with its own id.
    const req = await request(app).post('/api/players/pair/request').send({ playerId: 'lectern', tier: 'browser', name: 'lectern-pi' });
    expect(req.status).toBe(200);
    expect(req.body.playerId).toBe('lectern');

    // 2. The admin enters the code; 3. the box collects its token once.
    const admin = await login(app, 'admin');
    const paired = await request(app).post('/api/admin/players/pair').set('Cookie', admin).send({ code: req.body.code, name: 'Lectern' });
    expect(paired.status).toBe(200);
    const status = await request(app).get(`/api/players/pair/status?requestId=${req.body.requestId}`);
    expect(status.body.status).toBe('paired');
    const token: string = status.body.token;
    const again = await request(app).get(`/api/players/pair/status?requestId=${req.body.requestId}`);
    expect(again.body.token).toBeUndefined();

    // 4. Session cookie, then the player socket.
    const session = await request(app).post(PLAYER_SESSION_PATH).set(PLAYER_SESSION_TOKEN_HEADER, token);
    expect(session.status).toBe(200);
    const ws = await open(port, 'player=1', [PLAYER_WS_PROTOCOL, `tok.${token}`]);
    expect(ws).not.toBeNull();
    sockets.push(ws!);
    const box = inbox(ws!);
    ws!.send(JSON.stringify(HELLO));
    await expect.poll(() => store.getState().players.lectern?.status).toBe('online');

    // 5. The operator claims lower thirds for the player's output.
    const op = await login(app, 'operator');
    const claim = await request(app).post('/api/render/l3/output').set('Cookie', op).send({ output: 'player:lectern:0' });
    expect(claim.status).toBe(200);
    const a1 = await box.next((m) => m.type === 'assign' && m.url !== null);
    expect(a1).toMatchObject({ type: 'assign', index: 0, kind: 'page' });
    if (a1.type !== 'assign') throw new Error('unreachable');
    expect(a1.url).toMatch(/^\/render\/l3\?bg=/);
    expect(typeof a1.ticket).toBe('string');

    // 7. One output shows one thing: stills replaces l3, with a fresh ticket.
    const claim2 = await request(app).post('/api/render/stills/output').set('Cookie', op).send({ output: 'player:lectern:0' });
    expect(claim2.status).toBe(200);
    expect(store.getState().renderOutputs.l3.claimedOutput).toBeNull();
    const a2 = await box.next((m) => m.type === 'assign' && typeof m.url === 'string' && m.url.startsWith('/render/stills'));
    if (a2.type !== 'assign') throw new Error('unreachable');
    expect(a2.ticket).not.toBe(a1.ticket);

    // 6. With the allowlist shut to this address (as for a player on a VPN), only the
    //    current ticket opens a render socket, repeatedly (the page's own reconnects).
    setAllowlist(true);
    expect(await open(port, 'render=1')).toBeNull();
    expect(await open(port, `render=1&ticket=${encodeURIComponent(a1.ticket!)}`)).toBeNull();
    for (let i = 0; i < 2; i++) {
      const r = await open(port, `render=1&ticket=${encodeURIComponent(a2.ticket!)}`);
      expect(r).not.toBeNull();
      sockets.push(r!);
    }
    setAllowlist(false);

    // 8. Revoke: the box is told, its socket closes, and its token is dead.
    const revoked = await request(app).delete('/api/admin/players/lectern').set('Cookie', admin);
    expect(revoked.status).toBeLessThan(300);
    await box.next((m) => m.type === 'revoked');
    const dead = await request(app).post(PLAYER_SESSION_PATH).set(PLAYER_SESSION_TOKEN_HEADER, token);
    expect(dead.status).toBe(401);
    expect(await open(port, 'player=1', [PLAYER_WS_PROTOCOL, `tok.${token}`])).toBeNull();
  });

  it('replays the current assignment when a player reconnects', async () => {
    const { token } = srv.players.registry.pair({ id: 'lobby', name: 'Lobby', tier: 'browser' });
    srv.players.hub.syncPaired();
    const op = await login(app, 'operator');
    const claim = await request(app).post('/api/prompter/output').set('Cookie', op).send({ output: 'player:lobby:0' });
    expect(claim.status).toBe(200);

    for (let round = 0; round < 2; round++) {
      const ws = await open(port, 'player=1', [PLAYER_WS_PROTOCOL, `tok.${token}`]);
      expect(ws).not.toBeNull();
      sockets.push(ws!);
      const box = inbox(ws!);
      ws!.send(JSON.stringify(HELLO));
      const a = await box.next((m) => m.type === 'assign');
      expect(a).toMatchObject({ type: 'assign', index: 0, url: '/prompter' });
      ws!.terminate();
    }
  });

  it('assigns a saved WebRTC source: admin saves it, the operator claims it, the player gets a webrtc-link assign', async () => {
    const { token } = srv.players.registry.pair({ id: 'wall', name: 'Wall', tier: 'browser' });
    srv.players.hub.syncPaired();
    const admin = await login(app, 'admin');
    const op = await login(app, 'operator');

    // The admin allows a self-hosted VDO.Ninja on the LAN and saves a view link on it.
    const allow = await request(app).patch('/api/app-settings').set('Cookie', admin)
      .send({ webrtcAllowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900'] });
    expect(allow.status).toBe(200);
    const bad = await request(app).post('/api/admin/webrtc-sources').set('Cookie', admin).send({ name: 'Evil', url: 'https://evil.example/?view=x' });
    expect(bad.status).toBe(400);
    const saved = await request(app).post('/api/admin/webrtc-sources').set('Cookie', admin)
      .send({ name: 'Cam 1', url: 'http://192.168.1.22:8900/?view=cam1&room=show' });
    expect(saved.status).toBe(201);
    const id: string = saved.body.id;

    const ws = await open(port, 'player=1', [PLAYER_WS_PROTOCOL, `tok.${token}`]);
    expect(ws).not.toBeNull();
    sockets.push(ws!);
    const box = inbox(ws!);
    ws!.send(JSON.stringify(HELLO));

    const claim = await request(app).post(`/api/webrtc-sources/${id}/output`).set('Cookie', op).send({ output: 'player:wall:0' });
    expect(claim.status).toBe(200);
    const a = await box.next((m) => m.type === 'assign' && m.kind === 'webrtc-link');
    expect(a).toEqual({
      type: 'assign', index: 0, kind: 'webrtc-link',
      url: 'http://192.168.1.22:8900/?view=cam1&room=show&cleanoutput&noaudio',
      allowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900'],
    });

    // Narrowing the allowlist idles the output; the source stays saved but unusable.
    await request(app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: ['https://vdo.ninja'] });
    expect(await box.next((m) => m.type === 'assign')).toEqual({ type: 'assign', index: 0, url: null });
    const list = await request(app).get('/api/webrtc-sources').set('Cookie', op);
    expect(list.body.sources[0].allowed).toBe(false);

    // Restoring it brings the source back; claiming content over it displaces it.
    await request(app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: ['http://192.168.1.22:8900'] });
    await box.next((m) => m.type === 'assign' && m.kind === 'webrtc-link');
    await request(app).post('/api/prompter/output').set('Cookie', op).send({ output: 'player:wall:0' });
    expect(await box.next((m) => m.type === 'assign' && m.url === '/prompter')).toMatchObject({ kind: 'page' });
    expect(store.getState().sourceOutputs).toEqual({});
  });
});
