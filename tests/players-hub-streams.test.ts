// Spec 25 §3.12 phase 2 — the player hub's side of host streams: stream
// assignments notify the coordinator after the assign is on the wire, players'
// WebRTC messages reach it, and the larger size cap applies to rtc_answer only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createStateStore, type StateStore } from '../src/main/state';
import { createPlayerHub, PLAYER_MAX_MESSAGE_BYTES, type PlayerHubInternal } from '../src/main/players/hub';
import { createPlayerRegistry, createMemoryPlayerPersistence } from '../src/main/players/registry';
import { createOutputTicketStore } from '../src/main/players/tickets';
import type { StreamHubHooks } from '../src/main/players/streams';
import type { PlayerOutputAssignment } from '../src/main/players/types';
import type { HostMsg } from '../src/shared/players';

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: HostMsg[] = [];
  closed: number | null = null;
  send(d: string) { this.sent.push(JSON.parse(d)); }
  ping() {}
  close(code?: number) { if (this.closed !== null) return; this.closed = code ?? 1000; this.readyState = 3; this.emit('close'); }
  terminate() { this.close(1006); }
  msg(o: unknown) { this.emit('message', Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)), false); }
}

const HELLO = { type: 'hello', tier: 'browser', outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }] };

describe('player hub with host streams', () => {
  let store: StateStore;
  let hub: PlayerHubInternal;
  let hooks: { [K in keyof StreamHubHooks]: ReturnType<typeof vi.fn> };
  let assignments: Record<string, PlayerOutputAssignment[]>;
  let order: string[];

  beforeEach(() => {
    store = createStateStore();
    const registry = createPlayerRegistry(createMemoryPlayerPersistence());
    registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    order = [];
    hooks = {
      onAssign: vi.fn(() => order.push('hook')),
      onPlayerGone: vi.fn(),
      renegotiate: vi.fn(),
      fromPlayer: vi.fn(),
    };
    assignments = {};
    hub = createPlayerHub({
      store, registry, tickets: createOutputTicketStore(),
      getAssignments: (id) => assignments[id] ?? [], autoTick: false, streams: hooks as unknown as StreamHubHooks,
    });
  });

  function connect(): FakeSocket {
    const ws = new FakeSocket();
    const send = ws.send.bind(ws);
    ws.send = (d: string) => { order.push('send:' + JSON.parse(d).type); send(d); };
    hub.attach(ws as never, { playerId: 'lectern', address: '10.0.0.5' });
    ws.msg(HELLO);
    return ws;
  }

  it('replays a stream assignment and tells the coordinator after the assign is sent', () => {
    assignments.lectern = [{ index: 0, assignment: { kind: 'stream', url: null, streamId: 'slides-a' } }];
    const ws = connect();
    expect(ws.sent.find((m) => m.type === 'assign')).toEqual({ type: 'assign', index: 0, url: null, kind: 'stream', streamId: 'slides-a' });
    expect(hooks.onAssign).toHaveBeenCalledWith('lectern', 0, 'slides-a');
    expect(order.indexOf('send:assign')).toBeLessThan(order.indexOf('hook'));
    hub.assign('lectern', 0, { kind: 'page', url: '/render/slides?bg=opaque' });
    expect(hooks.onAssign).toHaveBeenLastCalledWith('lectern', 0, null);
  });

  it('does not notify for an offline player (nothing was delivered)', () => {
    hub.assign('lectern', 0, { kind: 'stream', url: null, streamId: 'slides-a' });
    expect(hooks.onAssign).not.toHaveBeenCalled();
  });

  it('forwards rtc_answer and rtc_ice, and accepts an answer larger than the normal cap', () => {
    const sdp = 'v=0\r\n' + 'a=x\r\n'.repeat(Math.ceil((PLAYER_MAX_MESSAGE_BYTES + 2000) / 5));
    const sock = connect();
    sock.msg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp });
    expect(sock.closed).toBeNull();
    expect(hooks.fromPlayer).toHaveBeenCalledWith('lectern', { type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp });
    sock.msg({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null });
    expect(hooks.fromPlayer).toHaveBeenLastCalledWith('lectern', { type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null });
  });

  it('still closes a non-rtc message over the normal cap', () => {
    const sock = connect();
    sock.msg({ type: 'error', index: 0, message: 'x'.repeat(PLAYER_MAX_MESSAGE_BYTES + 10) });
    expect(sock.closed).toBe(1009);
  });

  it('player gone on close and on replacement; reload asks for a fresh peer', () => {
    const a = connect();
    hub.reload('lectern', 0);
    expect(hooks.renegotiate).toHaveBeenCalledWith('lectern', 0);
    connect(); // replaces a
    expect(a.closed).toBe(4000);
    expect(hooks.onPlayerGone).toHaveBeenCalledTimes(1);
    hub.revoke('lectern');
    expect(hooks.onPlayerGone).toHaveBeenCalledTimes(2);
  });

  it('sendToPlayer only reaches a helloed player', () => {
    const msg: HostMsg = { type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null };
    expect(hub.sendToPlayer('lectern', msg)).toBe(false);
    const ws = connect();
    expect(hub.sendToPlayer('lectern', msg)).toBe(true);
    expect(ws.sent.at(-1)).toEqual(msg);
  });

  it('stores received video from heartbeats on the output', () => {
    const ws = connect();
    ws.msg({ type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: 'stream:slides-a', received: { width: 1920, height: 1080, fps: 29.8 } }] });
    expect(hub.info('lectern')!.outputs[0]).toMatchObject({ showing: 'stream:slides-a', received: { width: 1920, height: 1080, fps: 29.8 } });
  });
});
