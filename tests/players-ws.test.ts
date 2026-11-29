// Spec 25 §3.5 — the `?player=1` WebSocket role and output tickets, over real sockets.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { saveAppSettings } from '../src/main/app-settings';
import { loadProfile, writeProfile } from '../src/main/profiles/bootstrap';
import { PLAYER_WS_PROTOCOL, type HostMsg } from '../src/shared/players';
import type { PlayerOutputAssignment } from '../src/main/players/types';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const HELLO = {
  type: 'hello',
  tier: 'browser',
  outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }],
};
const TUNNEL = { 'cf-ray': 'abc123', 'cf-connecting-ip': '203.0.113.9' };

type Outcome = { ok: true; ws: WebSocket; received: Array<{ type: string }> } | { ok: false; status: number | null };

function connect(port: number, query: string, opts: { protocols?: string[]; headers?: Record<string, string> } = {}): Promise<Outcome> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?${query}`, opts.protocols ?? [], { headers: opts.headers });
    const received: Array<{ type: string }> = [];
    ws.on('message', (raw) => received.push(JSON.parse(String(raw))));
    ws.on('open', () => resolve({ ok: true, ws, received }));
    ws.on('unexpected-response', (_req, res) => {
      resolve({ ok: false, status: res.statusCode ?? null });
      ws.terminate();
    });
    ws.on('error', () => resolve({ ok: false, status: null }));
  });
}

function nextMsg(ws: WebSocket, pred: (m: HostMsg) => boolean = () => true, timeoutMs = 3000): Promise<HostMsg> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
    const onMsg = (raw: Buffer) => {
      const m = JSON.parse(String(raw)) as HostMsg;
      if (pred(m)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(m);
      }
    };
    ws.on('message', onMsg);
  });
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) resolve({ code: -1, reason: '' });
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

describe('player WebSocket role', () => {
  let srv: ReturnType<typeof createFullServer>;
  let store: StateStore;
  let port: number;
  let settingsFile: string;
  let assignments: Record<string, PlayerOutputAssignment[]>;
  let token: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    store = createStateStore();
    settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-pws-')), 'app-settings.json');
    assignments = {};
    srv = createFullServer({
      store,
      ...PINS,
      port: 0,
      appSettingsFile: settingsFile,
      getPlayerAssignments: (id) => assignments[id] ?? [],
    });
    await srv.listen();
    port = (srv.httpServer.address() as { port: number }).port;
    token = srv.players.registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' }).token;
    srv.players.hub.syncPaired();
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await srv.close();
  });

  async function player(t = token, headers?: Record<string, string>): Promise<Outcome> {
    const out = await connect(port, 'player=1', { protocols: [PLAYER_WS_PROTOCOL, `tok.${t}`], headers });
    if (out.ok) sockets.push(out.ws);
    return out;
  }

  async function online(): Promise<WebSocket> {
    const out = await player();
    if (!out.ok) throw new Error(`player refused: ${out.status}`);
    out.ws.send(JSON.stringify(HELLO));
    return out.ws;
  }

  it('accepts a valid token and negotiates only the player protocol', async () => {
    const out = await player();
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.ws.protocol).toBe(PLAYER_WS_PROTOCOL);
  });

  it('refuses a missing, wrong, malformed or revoked token', async () => {
    expect((await connect(port, 'player=1')).ok).toBe(false);
    expect((await connect(port, 'player=1', { protocols: [PLAYER_WS_PROTOCOL] })).ok).toBe(false);
    expect((await player('A'.repeat(43))).ok).toBe(false);
    expect((await player('short')).ok).toBe(false);
    // Token offered without the player protocol.
    expect((await connect(port, 'player=1', { protocols: [`tok.${token}`] })).ok).toBe(false);
    // Token in the URL is never read.
    expect((await connect(port, `player=1&token=${token}`, { protocols: [PLAYER_WS_PROTOCOL] })).ok).toBe(false);
    srv.players.hub.revoke('lectern');
    const after = await player();
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.status).toBe(401);
  });

  it('a player token does not open any other role', async () => {
    const protocols = [PLAYER_WS_PROTOCOL, `tok.${token}`];
    // Mixing roles is refused outright.
    expect((await connect(port, 'player=1&companion=1', { protocols })).ok).toBe(false);
    expect((await connect(port, 'player=1&render=1', { protocols })).ok).toBe(false);
    // A bare (cookie) connection with a token gets no session: closed 4001.
    const bare = await connect(port, '', { protocols });
    if (bare.ok) {
      sockets.push(bare.ws);
      expect((await closed(bare.ws)).code).toBe(4001);
    }
  });

  it('is refused through the tunnel unless the admin setting allows it', async () => {
    const refused = await player(token, TUNNEL);
    expect(refused.ok).toBe(false);
    saveAppSettings(settingsFile, { allowPlayersViaTunnel: true });
    const allowed = await player(token, TUNNEL);
    expect(allowed.ok).toBe(true);
  });

  it('is accepted from an address outside the IP allowlist', async () => {
    const profile = loadProfile(srv.profilePaths, srv.activeProfileId)!;
    writeProfile(srv.profilePaths, {
      ...profile,
      appPreferences: { ...profile.appPreferences, ipAllowlistEnabled: true, ipAllowlist: ['192.0.2.1'] },
    });
    expect((await connect(port, 'render=1')).ok).toBe(false);
    expect((await player()).ok).toBe(true);
  });

  it('hello → online, replayed assignment with a ticket, heartbeat ack', async () => {
    assignments.lectern = [{ index: 0, assignment: { kind: 'page', url: '/render/l3?bg=black' } }];
    const ws = await online();
    const assign = (await nextMsg(ws, (m) => m.type === 'assign')) as Extract<HostMsg, { type: 'assign' }>;
    expect(assign).toMatchObject({ index: 0, url: '/render/l3?bg=black', kind: 'page' });
    expect(assign.ticket).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(store.getState().players.lectern.status).toBe('online');

    const before = Date.now();
    ws.send(JSON.stringify({ type: 'heartbeat', seq: 3, outputs: [{ index: 0, fps: 60, showing: '/render/l3?bg=black' }] }));
    const ack = (await nextMsg(ws, (m) => m.type === 'heartbeat_ack')) as Extract<HostMsg, { type: 'heartbeat_ack' }>;
    expect(ack.seq).toBe(3);
    expect(ack.serverNow).toBeGreaterThanOrEqual(before);
  });

  it('the player socket carries no content state', async () => {
    const ws = await online();
    const seen: string[] = [];
    ws.on('message', (raw) => seen.push(JSON.parse(String(raw)).type));
    await nextMsg(ws, (m) => m.type === 'assign');
    store.setState({ prompter: { ...store.getState().prompter, script: 'secret script' } });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).not.toContain('state');
    expect(seen).not.toContain('state_patch');
  });

  it('ignores operator actions sent on the player socket', async () => {
    const ws = await online();
    await nextMsg(ws, (m) => m.type === 'assign');
    const seen: unknown[] = [];
    ws.on('message', (raw) => seen.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ type: 'action', action_id: 'panic', params: {} }));
    ws.send(JSON.stringify({ type: 'subscribe', namespace: 'package:x' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual([]);
  });

  it('closes on an oversized message', async () => {
    const ws = await online();
    ws.send('x'.repeat(64 * 1024));
    expect((await closed(ws)).code).toBe(1009);
  });

  it('revoke closes the socket immediately and it cannot reconnect', async () => {
    const ws = await online();
    await nextMsg(ws, (m) => m.type === 'assign');
    const revokedMsg = nextMsg(ws, (m) => m.type === 'revoked');
    const done = closed(ws);
    srv.players.hub.revoke('lectern');
    await revokedMsg;
    expect((await done).code).toBe(4003);
    expect((await player()).ok).toBe(false);
  });

  describe('output tickets', () => {
    async function ticketFor(url: string): Promise<{ ws: WebSocket; ticket: string }> {
      assignments.lectern = [{ index: 0, assignment: { kind: 'page', url } }];
      const ws = await online();
      const assign = (await nextMsg(ws, (m) => m.type === 'assign')) as Extract<HostMsg, { type: 'assign' }>;
      return { ws, ticket: assign.ticket! };
    }

    function lockDownAllowlist(): void {
      const profile = loadProfile(srv.profilePaths, srv.activeProfileId)!;
      writeProfile(srv.profilePaths, {
        ...profile,
        appPreferences: { ...profile.appPreferences, ipAllowlistEnabled: true, ipAllowlist: ['192.0.2.1'] },
      });
    }

    it('a ticket opens a render socket in place of the allowlist, repeatedly', async () => {
      const { ticket } = await ticketFor('/render/l3?bg=black');
      lockDownAllowlist();
      expect((await connect(port, 'render=1')).ok).toBe(false);
      const a = await connect(port, `render=1&ticket=${ticket}`);
      expect(a.ok).toBe(true);
      if (a.ok) {
        sockets.push(a.ws);
        const deadline = Date.now() + 3000;
        while (a.received.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        expect(a.received[0]?.type).toBe('state');
        a.ws.close();
      }
      // The page's automatic reconnect keeps working.
      const b = await connect(port, `render=1&ticket=${ticket}`);
      expect(b.ok).toBe(true);
      if (b.ok) sockets.push(b.ws);
    });

    it('a ticket is refused after reassignment', async () => {
      const { ws, ticket } = await ticketFor('/render/l3');
      lockDownAllowlist();
      const next = nextMsg(ws, (m) => m.type === 'assign');
      srv.players.hub.assign('lectern', 0, { kind: 'page', url: '/render/stills' });
      const reassigned = (await next) as Extract<HostMsg, { type: 'assign' }>;
      expect((await connect(port, `render=1&ticket=${ticket}`)).ok).toBe(false);
      const fresh = await connect(port, `render=1&ticket=${reassigned.ticket}`);
      expect(fresh.ok).toBe(true);
      if (fresh.ok) sockets.push(fresh.ws);
    });

    it('a ticket is refused after revoke, and revoke closes ticketed sockets', async () => {
      const { ticket } = await ticketFor('/render/l3');
      lockDownAllowlist();
      const r = await connect(port, `render=1&ticket=${ticket}`);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      sockets.push(r.ws);
      const done = closed(r.ws);
      srv.players.hub.revoke('lectern');
      await done;
      expect((await connect(port, `render=1&ticket=${ticket}`)).ok).toBe(false);
    });

    it('a ticket does not open any other socket role', async () => {
      const { ticket } = await ticketFor('/render/l3');
      lockDownAllowlist();
      for (const q of [`control=1&ticket=${ticket}`, `companion=1&ticket=${ticket}`, `render=1&control=1&ticket=${ticket}`]) {
        expect((await connect(port, q)).ok, q).toBe(false);
      }
      const bare = await connect(port, `ticket=${ticket}`);
      if (bare.ok) {
        sockets.push(bare.ws);
        expect((await closed(bare.ws)).code).toBe(4001);
      }
      // And it is not a player credential.
      expect((await connect(port, 'player=1', { protocols: [PLAYER_WS_PROTOCOL, `tok.${ticket}`] })).ok).toBe(false);
    });

    it('a forged ticket is refused', async () => {
      await ticketFor('/render/l3');
      lockDownAllowlist();
      expect((await connect(port, `render=1&ticket=${'A'.repeat(32)}`)).ok).toBe(false);
    });

    it('ticketed render sockets through the tunnel follow the tunnel setting', async () => {
      const { ticket } = await ticketFor('/render/l3');
      expect((await connect(port, `render=1&ticket=${ticket}`, { headers: TUNNEL })).ok).toBe(false);
      saveAppSettings(settingsFile, { allowPlayersViaTunnel: true });
      const ok = await connect(port, `render=1&ticket=${ticket}`, { headers: TUNNEL });
      expect(ok.ok).toBe(true);
      if (ok.ok) sockets.push(ok.ws);
      // Without a ticket the tunnel still refuses cookie-less roles.
      expect((await connect(port, 'render=1', { headers: TUNNEL })).ok).toBe(false);
    });
  });
});
