// Spec 25 §3.5 — the player hub: message validation, heartbeats, status, assignments.
// Uses an in-memory socket so status timing can be driven from a fake clock;
// tests/players-ws.test.ts covers the same hub over real sockets.
import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createStateStore, type StateStore } from '../src/main/state';
import { createPlayerHub, PLAYER_MAX_MESSAGE_BYTES, PLAYER_STATE_THROTTLE_MS, type PlayerHubInternal } from '../src/main/players/hub';
import { createPlayerRegistry, createMemoryPlayerPersistence, type PlayerRegistry } from '../src/main/players/registry';
import { createOutputTicketStore, type OutputTicketStore } from '../src/main/players/tickets';
import type { PlayerOutputAssignment } from '../src/main/players/types';
import type { HostMsg, PlayersState } from '../src/shared/players';
import { PLAYER_HEARTBEAT_MS, PLAYER_OFFLINE_MS } from '../src/shared/players';

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: HostMsg[] = [];
  pings = 0;
  closed: { code?: number; reason?: string } | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data) as HostMsg);
  }
  ping(): void {
    this.pings++;
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.close(1006, 'terminated');
  }
  msg(obj: unknown): void {
    this.emit('message', Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)), false);
  }
  of<T extends HostMsg['type']>(type: T): Extract<HostMsg, { type: T }>[] {
    return this.sent.filter((m) => m.type === type) as Extract<HostMsg, { type: T }>[];
  }
}

const HELLO = {
  type: 'hello',
  tier: 'browser',
  appVersion: 'shell-1',
  outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }],
};

describe('player hub', () => {
  let now: number;
  let store: StateStore;
  let registry: PlayerRegistry;
  let tickets: OutputTicketStore;
  let assignments: Record<string, PlayerOutputAssignment[]>;
  let hub: PlayerHubInternal;
  let writes: number;

  beforeEach(() => {
    now = 1_000_000;
    store = createStateStore();
    registry = createPlayerRegistry(createMemoryPlayerPersistence(), { now: () => now });
    registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    tickets = createOutputTicketStore({ now: () => now });
    assignments = {};
    hub = createPlayerHub({
      store,
      registry,
      tickets,
      getAssignments: (id) => assignments[id] ?? [],
      now: () => now,
      autoTick: false,
    });
    writes = 0;
    store.subscribe((patch) => {
      if (patch.players) writes++;
    });
  });

  const players = (): PlayersState => store.getState().players;

  function connect(id = 'lectern'): FakeSocket {
    const ws = new FakeSocket();
    hub.attach(ws as never, { playerId: id, address: '10.0.0.5' });
    return ws;
  }

  it('lists paired players as offline before they connect, without secrets', () => {
    expect(players().lectern).toMatchObject({ id: 'lectern', name: 'Lectern', status: 'offline', outputs: [] });
    expect(JSON.stringify(players())).not.toMatch(/sha256|token/i);
    expect(hub.pairedIds()).toEqual(['lectern']);
    expect(hub.isOnline('lectern')).toBe(false);
  });

  it('goes online on hello and replays assignments with tickets', () => {
    assignments.lectern = [{ index: 0, assignment: { kind: 'page', url: '/render/l3?bg=black' } }];
    const ws = connect();
    expect(hub.isOnline('lectern')).toBe(false); // nothing before hello
    ws.msg(HELLO);
    expect(hub.isOnline('lectern')).toBe(true);
    expect(players().lectern).toMatchObject({
      status: 'online',
      address: '10.0.0.5',
      appVersion: 'shell-1',
      tier: 'browser',
      outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, fps: null, refreshHz: null, showing: null }],
    });
    const [assign] = ws.of('assign');
    expect(assign).toMatchObject({ index: 0, url: '/render/l3?bg=black', kind: 'page' });
    expect(tickets.consume(assign.ticket)).toEqual({ playerId: 'lectern', index: 0, url: '/render/l3?bg=black' });
  });

  it('replays idle for outputs without an assignment, and survives a throwing callback', () => {
    const ws = connect();
    ws.msg(HELLO);
    expect(ws.of('assign')).toEqual([{ type: 'assign', index: 0, url: null }]);

    const throwing = createPlayerHub({
      store,
      registry,
      tickets,
      getAssignments: () => {
        throw new Error('boom');
      },
      now: () => now,
      autoTick: false,
    });
    const ws2 = new FakeSocket();
    throwing.attach(ws2 as never, { playerId: 'lectern', address: 'x' });
    ws2.msg(HELLO);
    expect(throwing.isOnline('lectern')).toBe(true);
    throwing.dispose();
  });

  it('assign() pushes to an online player and is a no-op offline', () => {
    hub.assign('lectern', 0, { kind: 'page', url: '/render/l3' }); // offline: nothing to send to
    const ws = connect();
    ws.msg(HELLO);
    ws.sent = [];
    hub.assign('lectern', 0, { kind: 'page', url: '/prompter/' });
    expect(ws.of('assign')[0]).toMatchObject({ index: 0, url: '/prompter/', kind: 'page' });
    hub.assign('lectern', 0, null);
    expect(ws.of('assign')[1]).toEqual({ type: 'assign', index: 0, url: null });
    hub.assign('ghost', 0, { kind: 'page', url: '/render/l3' }); // unknown: ignored
  });

  it('reassignment invalidates the previous ticket', () => {
    const ws = connect();
    ws.msg(HELLO);
    hub.assign('lectern', 0, { kind: 'page', url: '/render/l3' });
    const first = ws.of('assign').at(-1)!.ticket!;
    expect(tickets.consume(first)).not.toBeNull();
    hub.assign('lectern', 0, { kind: 'page', url: '/render/stills' });
    const second = ws.of('assign').at(-1)!.ticket!;
    expect(tickets.consume(first)).toBeNull();
    expect(tickets.consume(second)).not.toBeNull();
    hub.assign('lectern', 0, null);
    expect(tickets.consume(second)).toBeNull();
  });

  it('refuses non-same-origin page URLs and never tickets other kinds', () => {
    const ws = connect();
    ws.msg(HELLO);
    ws.sent = [];
    hub.assign('lectern', 0, { kind: 'page', url: 'https://evil.example/' });
    hub.assign('lectern', 0, { kind: 'page', url: '//evil.example/x' });
    expect(ws.of('assign').map((m) => m.url)).toEqual([null, null]);
    hub.assign('lectern', 0, { kind: 'webrtc-link', url: 'https://vdo.ninja/?view=x' });
    expect(ws.of('assign').at(-1)).toEqual({
      type: 'assign', index: 0, url: 'https://vdo.ninja/?view=x', kind: 'webrtc-link', allowedOrigins: ['https://vdo.ninja'],
    });
  });

  it('sends the current allowlist with a webrtc-link and refuses a link outside it', () => {
    const ws = connect();
    ws.msg(HELLO);
    ws.sent = [];
    store.setState({ webrtcAllowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900'] });
    hub.assign('lectern', 0, { kind: 'webrtc-link', url: 'http://192.168.1.22:8900/?view=x' });
    expect(ws.of('assign').at(-1)).toMatchObject({
      kind: 'webrtc-link', url: 'http://192.168.1.22:8900/?view=x', allowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900'],
    });
    hub.assign('lectern', 0, { kind: 'webrtc-link', url: 'https://evil.example/?view=x' });
    expect(ws.of('assign').at(-1)).toEqual({ type: 'assign', index: 0, url: null });
  });

  it('acks heartbeats with the server clock', () => {
    const ws = connect();
    ws.msg(HELLO);
    ws.msg({ type: 'heartbeat', seq: 7, outputs: [{ index: 0, fps: 59.9, showing: '/render/l3' }] });
    expect(ws.of('heartbeat_ack')).toEqual([{ type: 'heartbeat_ack', seq: 7, serverNow: now }]);
  });

  it('heartbeats before hello are ignored', () => {
    const ws = connect();
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [] });
    expect(ws.sent).toEqual([]);
  });

  it('showing changes publish at once; fps and RTT are throttled', () => {
    const ws = connect();
    ws.msg(HELLO);
    const base = writes;
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 60, showing: '/render/l3' }] });
    expect(writes).toBe(base + 1); // showing changed: operator-visible
    expect(players().lectern.outputs[0].showing).toBe('/render/l3');

    for (let i = 2; i < 10; i++) {
      now += PLAYER_HEARTBEAT_MS / 4;
      ws.msg({ type: 'heartbeat', seq: i, outputs: [{ index: 0, fps: 50 + i, showing: '/render/l3' }] });
      hub.tick();
      ws.emit('pong'); // answer pings promptly so status stays online
    }
    expect(writes).toBe(base + 1); // only fps moved, inside the throttle window
    now += PLAYER_STATE_THROTTLE_MS;
    ws.msg({ type: 'heartbeat', seq: 10, outputs: [{ index: 0, fps: 42, showing: '/render/l3' }] });
    hub.tick();
    expect(writes).toBe(base + 2);
    expect(players().lectern.outputs[0].fps).toBe(42);
  });

  it('measures RTT from ping/pong and degrades over 500 ms', () => {
    const ws = connect();
    ws.msg(HELLO);
    now += PLAYER_HEARTBEAT_MS;
    hub.tick();
    expect(ws.pings).toBe(1);
    now += 40;
    ws.emit('pong');
    expect(hub.rttMs('lectern')).toBe(40);

    now += PLAYER_HEARTBEAT_MS;
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [] });
    hub.tick();
    expect(ws.pings).toBe(2);
    now += 600;
    ws.emit('pong');
    ws.msg({ type: 'heartbeat', seq: 2, outputs: [] });
    hub.tick();
    expect(players().lectern.status).toBe('degraded');
    expect(players().lectern.rttMs).toBe(600);
  });

  it('an unanswered ping over 500 ms degrades the player', () => {
    const ws = connect();
    ws.msg(HELLO);
    now += PLAYER_HEARTBEAT_MS;
    hub.tick(); // ping sent
    now += 501;
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [] });
    hub.tick();
    expect(players().lectern.status).toBe('degraded');
  });

  it('degrades after two missed heartbeats, recovers, and goes offline after 10 s', () => {
    const ws = connect();
    ws.msg(HELLO);
    const pong = () => ws.emit('pong');
    now += PLAYER_HEARTBEAT_MS * 2; // one late, still online
    hub.tick();
    pong();
    expect(players().lectern.status).toBe('online');
    now += PLAYER_HEARTBEAT_MS; // two missed
    hub.tick();
    pong();
    expect(players().lectern.status).toBe('degraded');
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [] });
    hub.tick();
    expect(players().lectern.status).toBe('online');
    now += PLAYER_OFFLINE_MS;
    hub.tick();
    expect(players().lectern.status).toBe('offline');
    expect(ws.closed).not.toBeNull(); // a silent socket is dropped
    expect(hub.isOnline('lectern')).toBe(false);
  });

  it('a closed socket is offline at once but keeps its outputs for the selector', () => {
    const ws = connect();
    ws.msg(HELLO);
    ws.close(1000, 'bye');
    expect(players().lectern.status).toBe('offline');
    expect(players().lectern.outputs).toHaveLength(1);
  });

  it('does not write state on a steady heartbeat', () => {
    const ws = connect();
    ws.msg(HELLO);
    ws.msg({ type: 'heartbeat', seq: 0, outputs: [{ index: 0, fps: 60, showing: null }] });
    now += PLAYER_STATE_THROTTLE_MS;
    hub.tick();
    const base = writes;
    for (let i = 1; i < 30; i++) {
      now += PLAYER_HEARTBEAT_MS;
      ws.msg({ type: 'heartbeat', seq: i, outputs: [{ index: 0, fps: 60, showing: null }] });
      ws.emit('pong');
      hub.tick();
    }
    // lastSeenAt moves, so at most one throttled write per window.
    expect(writes - base).toBeLessThanOrEqual(Math.ceil((29 * PLAYER_HEARTBEAT_MS) / PLAYER_STATE_THROTTLE_MS));
  });

  it('a second connection for the same player replaces the first', () => {
    const a = connect();
    a.msg(HELLO);
    const b = connect();
    expect(a.closed?.code).toBe(4000);
    b.msg(HELLO);
    expect(hub.isOnline('lectern')).toBe(true);
    a.emit('close'); // late close of the old socket must not knock the new one offline
    expect(hub.isOnline('lectern')).toBe(true);
  });

  it('refuses an attach for an unpaired id', () => {
    const ws = connect('ghost');
    expect(ws.closed?.code).toBe(4003);
  });

  it('closes a socket that never says hello', () => {
    const ws = connect();
    now += PLAYER_OFFLINE_MS + 1;
    hub.tick();
    expect(ws.closed).not.toBeNull();
  });

  describe('message validation', () => {
    let ws: FakeSocket;
    beforeEach(() => {
      ws = connect();
      ws.msg(HELLO);
      ws.sent = [];
    });

    it('drops malformed messages without replying', () => {
      const junk: unknown[] = [
        'not json',
        '[]',
        'null',
        { type: 'nope' },
        { type: 'heartbeat' },
        { type: 'heartbeat', seq: -1, outputs: [] },
        { type: 'heartbeat', seq: 1.5, outputs: [] },
        { type: 'heartbeat', seq: 1, outputs: 'x' },
        { type: 'heartbeat', seq: 1, outputs: [{ index: 5, fps: 1, showing: null }] }, // unknown output
        { type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 'fast', showing: null }] },
        { type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 1, showing: 'a\u0000b' }] },
        { type: 'ready', index: 0 },
        { type: 'error', index: 0, message: 5 },
        { type: 'action', action_id: 'panic' }, // operator actions are never honoured here
        { type: 'subscribe', namespace: 'package:x' },
      ];
      for (const j of junk) ws.msg(j);
      expect(ws.sent).toEqual([]);
      expect(ws.closed).toBeNull();
    });

    it('rejects a bad hello', () => {
      const fresh = connect();
      const bads = [
        { ...HELLO, tier: 'device' },
        { ...HELLO, outputs: [] },
        { ...HELLO, outputs: Array.from({ length: 9 }, (_, i) => ({ ...HELLO.outputs[0], index: i })) },
        { ...HELLO, outputs: [HELLO.outputs[0], HELLO.outputs[0]] }, // duplicate index
        { ...HELLO, outputs: [{ ...HELLO.outputs[0], width: -1 }] },
        { ...HELLO, outputs: [{ ...HELLO.outputs[0], label: 'x'.repeat(65) }] },
        { ...HELLO, appVersion: 'x'.repeat(200) },
      ];
      for (const b of bads) fresh.msg(b);
      expect(hub.isOnline('lectern')).toBe(false);
    });

    it('closes on an oversized message', () => {
      ws.msg('x'.repeat(PLAYER_MAX_MESSAGE_BYTES + 1));
      expect(ws.closed?.code).toBe(1009);
    });

    it('drops binary frames', () => {
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', seq: 1, outputs: [] })), true);
      expect(ws.sent).toEqual([]);
    });

    it('caps the message rate, then closes a flooding socket', () => {
      for (let i = 0; i < 500; i++) ws.msg({ type: 'heartbeat', seq: i, outputs: [] });
      const acks = ws.of('heartbeat_ack').length;
      expect(acks).toBeGreaterThan(0);
      expect(acks).toBeLessThan(50);
      expect(ws.closed?.code).toBe(1008);
    });

    it('closes after persistent junk', () => {
      for (let i = 0; i < 100; i++) ws.msg('junk');
      expect(ws.closed?.code).toBe(1008);
    });

    it('ready sets what an output is showing', () => {
      ws.msg({ type: 'ready', index: 0, url: '/render/stills' });
      expect(players().lectern.outputs[0].showing).toBe('/render/stills');
    });
  });

  it('identify and reload go to the player socket', () => {
    const ws = connect();
    ws.msg(HELLO);
    hub.identify('lectern', 999);
    hub.identify('lectern', Number.NaN);
    hub.reload('lectern', 0);
    expect(ws.of('identify')).toEqual([
      { type: 'identify', seconds: 60, name: 'Lectern' },
      { type: 'identify', seconds: 5, name: 'Lectern' },
    ]);
    expect(ws.of('reload')).toEqual([{ type: 'reload', index: 0 }]);
  });

  it('revoke sends revoked, closes, deletes the token and removes the player', () => {
    const ws = connect();
    ws.msg(HELLO);
    hub.assign('lectern', 0, { kind: 'page', url: '/render/l3' });
    const ticket = ws.of('assign').at(-1)!.ticket!;
    hub.revoke('lectern');
    expect(ws.of('revoked')).toHaveLength(1);
    expect(ws.closed?.code).toBe(4003);
    expect(registry.has('lectern')).toBe(false);
    expect(players().lectern).toBeUndefined();
    expect(tickets.consume(ticket)).toBeNull();
    expect(hub.pairedIds()).toEqual([]);
  });

  it('disconnect (hardware swap) kicks the old socket but keeps the player', () => {
    const ws = connect();
    ws.msg(HELLO);
    hub.disconnect('lectern');
    expect(ws.of('revoked')).toHaveLength(1);
    expect(players().lectern.status).toBe('offline');
    expect(registry.has('lectern')).toBe(true);
  });

  it('syncPaired picks up renames and new pairings', () => {
    registry.rename('lectern', 'FOH');
    registry.pair({ id: 'lobby', name: 'Lobby', tier: 'app' });
    hub.syncPaired();
    expect(players().lectern.name).toBe('FOH');
    expect(players().lobby).toMatchObject({ status: 'offline', tier: 'app' });
  });
});
