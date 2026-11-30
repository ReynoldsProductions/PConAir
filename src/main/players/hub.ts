// Spec 25 §3.5 — the player hub: one socket per paired player, heartbeats,
// status, and assignment delivery. Implements PlayerHub (./types.ts).
//
// Status and RTT:
// - The player sends `heartbeat` every PLAYER_HEARTBEAT_MS; the hub acks with
//   `serverNow` (for the player's clock correction).
// - RTT is measured host-side with WebSocket ping/pong control frames, one
//   ping per heartbeat interval. Browsers and `ws` answer pings without any
//   page code, so RTT needs no protocol field and can't be faked upward by
//   a page that stops running JS (it would stop heartbeating instead).
// - `degraded`: no heartbeat for more than 2 intervals (+ half an interval of
//   jitter slack, i.e. > 5 s), or last RTT > 500 ms, or a ping unanswered
//   for > 500 ms. `offline`: socket closed, or no heartbeat for 10 s (the
//   socket is then terminated).
//
// AppState writes: operator-visible changes (status, name, address, outputs,
// what an output is showing) publish at once. fps, rttMs and lastSeenAt are
// published at most every PLAYER_STATE_THROTTLE_MS. Nothing secret is ever
// written: no tokens, hashes or tickets.

import type { RawData, WebSocket } from 'ws';
import {
  MAX_PLAYER_OUTPUTS,
  PLAYER_DEGRADED_MISSED_HEARTBEATS,
  PLAYER_DEGRADED_RTT_MS,
  PLAYER_HEARTBEAT_MS,
  PLAYER_OFFLINE_MS,
  type HostMsg,
  type PlayerInfo,
  type PlayerMsg,
  type PlayerOutput,
  type PlayerStatus,
  type PlayerTier,
  type PlayersState,
} from '../../shared/players';
import type { StateStore } from '../state';
import type { GetPlayerAssignments, PlayerAssignment, PlayerHub } from './types';
import type { PlayerRegistry } from './registry';
import type { OutputTicketStore } from './tickets';
import { checkWebrtcUrl } from '../../shared/webrtc-sources';
import { isSameOriginPath, parsePlayerMsg } from './messages';
import type { StreamHubHooks } from './streams';

export const PLAYER_MAX_MESSAGE_BYTES = 8 * 1024;
/** rtc_answer carries an SDP (spec 25 §3.12), so it alone may be larger. */
export const PLAYER_MAX_RTC_MESSAGE_BYTES = 20 * 1024;
export const PLAYER_STATE_THROTTLE_MS = 5000;
const TICK_MS = 1000;
const DEGRADED_SILENCE_MS = PLAYER_HEARTBEAT_MS * PLAYER_DEGRADED_MISSED_HEARTBEATS + PLAYER_HEARTBEAT_MS / 2;
/** Token bucket: bursts of 20, 10 messages/s sustained. A real player sends 0.5/s. */
const RATE_CAPACITY = 20;
const RATE_PER_MS = 10 / 1000;
const MAX_DROPPED = 50;
const MAX_JUNK = 20;
const IDENTIFY_DEFAULT_S = 5;
const IDENTIFY_MAX_S = 60;
const WS_OPEN = 1;

export const PLAYER_CLOSE = {
  replaced: 4000,
  helloTimeout: 4002,
  revoked: 4003,
  tooBig: 1009,
  policy: 1008,
} as const;

export type PlayerSocket = Pick<WebSocket, 'readyState' | 'send' | 'ping' | 'close' | 'terminate' | 'on'>;

export interface PlayerConnectionContext {
  playerId: string;
  /** Remote address as the operator should see it. */
  address: string;
}

export interface PlayerHubDeps {
  store: StateStore;
  registry: PlayerRegistry;
  tickets: OutputTicketStore;
  getAssignments: GetPlayerAssignments;
  now?: () => number;
  /** false = the caller drives tick() (tests). */
  autoTick?: boolean;
  log?: (msg: string) => void;
  /** After revoke or a hardware swap kicked the player: close its ticketed render sockets. */
  onPlayerKicked?: (playerId: string) => void;
  /** Host streams (spec 25 §3.12): told about stream assignments and given the players' WebRTC messages. */
  streams?: StreamHubHooks;
}

export interface PlayerHubInternal extends PlayerHub {
  /** Take over a socket that verifyClient authenticated for ctx.playerId. */
  attach(ws: PlayerSocket, ctx: PlayerConnectionContext): void;
  /** Hardware swap: kick the current socket and void its tickets, keep the player. */
  disconnect(playerId: string): void;
  /** Re-read names/ids from the registry after a pair or rename. */
  syncPaired(): void;
  info(playerId: string): PlayerInfo | null;
  rttMs(playerId: string): number | null;
  isPlayerSocket(ws: unknown): boolean;
  /** Send to a connected, helloed player (WebRTC signalling); false if it isn't. */
  sendToPlayer(playerId: string, msg: HostMsg): boolean;
  tick(): void;
  dispose(): void;
}

interface Conn {
  ws: PlayerSocket;
  playerId: string;
  address: string;
  connectedAt: number;
  helloed: boolean;
  tier: PlayerTier;
  appVersion: string | null;
  outputs: PlayerOutput[];
  known: Set<number>;
  lastHeartbeatAt: number;
  lastSeenAt: number;
  rttMs: number | null;
  pingSentAt: number | null;
  lastPingAt: number;
  bucket: number;
  bucketAt: number;
  dropped: number;
  junk: number;
}

function rawLength(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return data.length;
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

function sameOutputs(a: PlayerOutput[], b: PlayerOutput[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((o, i) => {
    const p = b[i];
    return o.index === p.index && o.label === p.label && o.width === p.width && o.height === p.height &&
      o.refreshHz === p.refreshHz && o.showing === p.showing;
  });
}

/** Changes the operator should see now (fps, RTT and lastSeenAt are throttled). */
function isMajorChange(a: PlayerInfo | undefined, b: PlayerInfo | undefined): boolean {
  if (!a || !b) return a !== b;
  return a.status !== b.status || a.name !== b.name || a.tier !== b.tier || a.address !== b.address ||
    a.appVersion !== b.appVersion || !sameOutputs(a.outputs, b.outputs);
}

function sameReceived(a: PlayerOutput['received'], b: PlayerOutput['received']): boolean {
  if (!a || !b) return (a ?? null) === (b ?? null);
  return a.width === b.width && a.height === b.height && a.fps === b.fps;
}

function isMinorChange(a: PlayerInfo, b: PlayerInfo): boolean {
  return a.rttMs !== b.rttMs || a.lastSeenAt !== b.lastSeenAt ||
    a.outputs.some((o, i) => o.fps !== b.outputs[i]?.fps || !sameReceived(o.received, b.outputs[i]?.received));
}

export function createPlayerHub(deps: PlayerHubDeps): PlayerHubInternal {
  const { store, registry, tickets, getAssignments } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const conns = new Map<string, Conn>();
  const playerSockets = new WeakSet<object>();
  const infos = new Map<string, PlayerInfo>();
  let published = new Map<string, PlayerInfo>();
  let lastWriteAt = now();

  function writeState(): void {
    const players: PlayersState = Object.fromEntries(infos);
    published = new Map(infos);
    lastWriteAt = now();
    store.setState({ players });
  }

  function setInfo(id: string, next: PlayerInfo | undefined): void {
    if (next) infos.set(id, next);
    else infos.delete(id);
    if (isMajorChange(published.get(id), next)) writeState();
  }

  function offlineInfo(id: string): PlayerInfo | undefined {
    const rec = registry.get(id);
    if (!rec) return undefined;
    const prev = infos.get(id);
    return {
      id,
      name: rec.name,
      tier: prev?.tier ?? rec.tier,
      status: 'offline',
      address: prev?.address ?? '',
      rttMs: prev?.rttMs ?? null,
      lastSeenAt: prev?.lastSeenAt ?? 0,
      appVersion: prev?.appVersion ?? null,
      outputs: prev?.outputs ?? [],
    };
  }

  function statusOf(c: Conn): PlayerStatus {
    if (!c.helloed) return 'offline';
    const t = now();
    const silent = t - c.lastHeartbeatAt;
    if (silent >= PLAYER_OFFLINE_MS) return 'offline';
    const pingAge = c.pingSentAt === null ? 0 : t - c.pingSentAt;
    if (silent > DEGRADED_SILENCE_MS || (c.rttMs ?? 0) > PLAYER_DEGRADED_RTT_MS || pingAge > PLAYER_DEGRADED_RTT_MS) {
      return 'degraded';
    }
    return 'online';
  }

  function refresh(c: Conn): void {
    const rec = registry.get(c.playerId);
    if (!rec || !c.helloed) return;
    setInfo(c.playerId, {
      id: c.playerId,
      name: rec.name,
      tier: c.tier,
      status: statusOf(c),
      address: c.address,
      rttMs: c.rttMs,
      lastSeenAt: c.lastSeenAt,
      appVersion: c.appVersion,
      outputs: c.outputs.map((o) => ({ ...o })),
    });
  }

  function send(c: Conn, msg: HostMsg): void {
    if (c.ws.readyState === WS_OPEN) c.ws.send(JSON.stringify(msg));
  }

  /** Send an assign, then tell the stream coordinator (after, so the offer follows the assign on the wire). */
  function deliver(c: Conn, index: number, msg: HostMsg): void {
    send(c, msg);
    if (msg.type === 'assign') deps.streams?.onAssign(c.playerId, index, msg.kind === 'stream' ? msg.streamId ?? null : null);
  }

  function buildAssign(playerId: string, index: number, a: PlayerAssignment | null): HostMsg {
    if (a && a.kind === 'page' && isSameOriginPath(a.url)) {
      return { type: 'assign', index, url: a.url, kind: 'page', ticket: tickets.issue(playerId, index, a.url) };
    }
    tickets.invalidateOutput(playerId, index);
    if (a && a.kind === 'webrtc-link' && typeof a.url === 'string') {
      // Cross-origin: no ticket. The shell re-checks the origin against this list (§3.12).
      const allowedOrigins = [...(store.getState().webrtcAllowedOrigins ?? [])];
      if (!checkWebrtcUrl(a.url, allowedOrigins).ok) return { type: 'assign', index, url: null };
      return { type: 'assign', index, url: a.url, kind: 'webrtc-link', allowedOrigins };
    }
    if (a && a.kind === 'stream' && typeof a.streamId === 'string') {
      return { type: 'assign', index, url: a.url ?? null, kind: 'stream', streamId: a.streamId };
    }
    return { type: 'assign', index, url: null };
  }

  function replay(c: Conn): void {
    let list: ReturnType<GetPlayerAssignments> = [];
    try {
      list = getAssignments(c.playerId);
    } catch (err) {
      log(`[players] assignment lookup failed for ${c.playerId}: ${(err as Error).message}`);
    }
    const covered = new Set<number>();
    for (const { index, assignment } of Array.isArray(list) ? list : []) {
      if (!Number.isInteger(index) || index < 0 || index >= MAX_PLAYER_OUTPUTS || covered.has(index)) continue;
      covered.add(index);
      deliver(c, index, buildAssign(c.playerId, index, assignment));
    }
    for (const o of c.outputs) {
      if (!covered.has(o.index)) deliver(c, o.index, buildAssign(c.playerId, o.index, null));
    }
  }

  function junk(c: Conn): void {
    c.junk += 1;
    if (c.junk >= MAX_JUNK) c.ws.close(PLAYER_CLOSE.policy, 'protocol violation');
  }

  function takeToken(c: Conn): boolean {
    const t = now();
    c.bucket = Math.min(RATE_CAPACITY, c.bucket + (t - c.bucketAt) * RATE_PER_MS);
    c.bucketAt = t;
    if (c.bucket < 1) return false;
    c.bucket -= 1;
    return true;
  }

  function handle(c: Conn, msg: PlayerMsg): void {
    const t = now();
    c.lastSeenAt = t;
    switch (msg.type) {
      case 'hello':
        c.helloed = true;
        c.tier = msg.tier;
        c.appVersion = msg.appVersion ?? null;
        c.outputs = msg.outputs
          .map((o) => ({ ...o, fps: null, showing: null }))
          .sort((a, b) => a.index - b.index);
        c.known = new Set(c.outputs.map((o) => o.index));
        c.lastHeartbeatAt = t;
        c.lastPingAt = t;
        refresh(c);
        replay(c);
        return;
      case 'heartbeat':
        c.lastHeartbeatAt = t;
        for (const r of msg.outputs) {
          c.outputs = c.outputs.map((o) => {
            if (o.index !== r.index) return o;
            const next: PlayerOutput = { ...o, fps: r.fps, showing: r.showing };
            if (r.received !== undefined) next.received = r.received;
            return next;
          });
        }
        send(c, { type: 'heartbeat_ack', seq: msg.seq, serverNow: t });
        refresh(c);
        return;
      case 'ready':
        c.outputs = c.outputs.map((o) => (o.index === msg.index ? { ...o, showing: msg.url } : o));
        refresh(c);
        return;
      case 'rtc_answer':
      case 'rtc_ice':
        deps.streams?.fromPlayer(c.playerId, msg);
        return;
      case 'error':
        log(`[players] ${c.playerId} output ${msg.index} reported: ${msg.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)}`);
        return;
    }
  }

  function onMessage(c: Conn, data: RawData, isBinary: boolean): void {
    if (conns.get(c.playerId) !== c) return;
    const length = rawLength(data);
    if (length > PLAYER_MAX_RTC_MESSAGE_BYTES) {
      c.ws.close(PLAYER_CLOSE.tooBig, 'message too big');
      return;
    }
    if (!takeToken(c)) {
      c.dropped += 1;
      if (c.dropped >= MAX_DROPPED) c.ws.close(PLAYER_CLOSE.policy, 'rate limit');
      return;
    }
    let parsed: unknown = null;
    if (!isBinary) {
      try {
        parsed = JSON.parse(rawText(data));
      } catch {
        parsed = null;
      }
    }
    const msg = parsePlayerMsg(parsed, c.helloed ? c.known : null);
    // Only an SDP answer may use the larger rtc cap.
    if (length > PLAYER_MAX_MESSAGE_BYTES && msg?.type !== 'rtc_answer') {
      c.ws.close(PLAYER_CLOSE.tooBig, 'message too big');
      return;
    }
    if (!msg) return junk(c);
    handle(c, msg);
  }

  function onClose(c: Conn): void {
    if (conns.get(c.playerId) !== c) return;
    conns.delete(c.playerId);
    deps.streams?.onPlayerGone(c.playerId);
    setInfo(c.playerId, offlineInfo(c.playerId));
  }

  function attach(ws: PlayerSocket, ctx: PlayerConnectionContext): void {
    if (!registry.has(ctx.playerId)) {
      ws.close(PLAYER_CLOSE.revoked, 'not paired');
      return;
    }
    const old = conns.get(ctx.playerId);
    if (old) {
      conns.delete(ctx.playerId);
      deps.streams?.onPlayerGone(ctx.playerId);
      old.ws.close(PLAYER_CLOSE.replaced, 'replaced by a newer connection');
    }
    const t = now();
    const rec = registry.get(ctx.playerId)!;
    const c: Conn = {
      ws,
      playerId: ctx.playerId,
      address: ctx.address,
      connectedAt: t,
      helloed: false,
      tier: rec.tier,
      appVersion: null,
      outputs: [],
      known: new Set(),
      lastHeartbeatAt: t,
      lastSeenAt: t,
      rttMs: null,
      pingSentAt: null,
      lastPingAt: t,
      bucket: RATE_CAPACITY,
      bucketAt: t,
      dropped: 0,
      junk: 0,
    };
    conns.set(ctx.playerId, c);
    playerSockets.add(ws);
    ws.on('message', (data: RawData, isBinary: boolean) => onMessage(c, data, isBinary));
    ws.on('pong', () => {
      if (conns.get(c.playerId) !== c || c.pingSentAt === null) return;
      c.rttMs = now() - c.pingSentAt;
      c.pingSentAt = null;
      refresh(c);
    });
    ws.on('close', () => onClose(c));
    ws.on('error', () => {
      /* close follows */
    });
  }

  function tick(): void {
    const t = now();
    for (const c of Array.from(conns.values())) {
      if (!c.helloed) {
        if (t - c.connectedAt > PLAYER_OFFLINE_MS) c.ws.close(PLAYER_CLOSE.helloTimeout, 'no hello');
        continue;
      }
      if (statusOf(c) === 'offline') {
        c.ws.terminate();
        if (conns.get(c.playerId) === c) onClose(c);
        continue;
      }
      refresh(c);
      if (c.pingSentAt === null && t - c.lastPingAt >= PLAYER_HEARTBEAT_MS && c.ws.readyState === WS_OPEN) {
        c.pingSentAt = t;
        c.lastPingAt = t;
        try {
          c.ws.ping();
        } catch {
          /* socket closing */
        }
      }
    }
    if (t - lastWriteAt >= PLAYER_STATE_THROTTLE_MS) {
      for (const [id, info] of infos) {
        const prev = published.get(id);
        if (prev && isMinorChange(prev, info)) {
          writeState();
          break;
        }
      }
    }
  }

  function syncPaired(): void {
    const ids = new Set(registry.list().map((r) => r.id));
    for (const id of Array.from(infos.keys())) {
      if (!ids.has(id)) infos.delete(id);
    }
    for (const id of Array.from(conns.keys())) {
      if (!ids.has(id)) dropConn(id, false);
    }
    for (const rec of registry.list()) {
      const c = conns.get(rec.id);
      if (c?.helloed) refresh(c);
      else infos.set(rec.id, offlineInfo(rec.id)!);
    }
    const changed =
      published.size !== infos.size || Array.from(infos).some(([id, info]) => isMajorChange(published.get(id), info));
    if (changed) writeState();
  }

  function dropConn(playerId: string, notify: boolean): void {
    const c = conns.get(playerId);
    if (!c) return;
    conns.delete(playerId);
    deps.streams?.onPlayerGone(playerId);
    if (notify) send(c, { type: 'revoked' });
    c.ws.close(PLAYER_CLOSE.revoked, 'revoked');
  }

  const timer = deps.autoTick === false ? null : setInterval(tick, TICK_MS);
  timer?.unref?.();
  syncPaired();

  const validIndex = (i: unknown): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < MAX_PLAYER_OUTPUTS;

  return {
    attach,
    assign(playerId, index, assignment) {
      if (!registry.has(playerId) || !validIndex(index)) return;
      const msg = buildAssign(playerId, index, assignment);
      const c = conns.get(playerId);
      if (c?.helloed) deliver(c, index, msg);
    },
    identify(playerId, seconds) {
      const c = conns.get(playerId);
      if (!c?.helloed) return;
      const s = Number.isFinite(seconds) ? Math.min(IDENTIFY_MAX_S, Math.max(1, Math.round(seconds))) : IDENTIFY_DEFAULT_S;
      const name = registry.get(playerId)?.name;
      send(c, name ? { type: 'identify', seconds: s, name } : { type: 'identify', seconds: s });
    },
    reload(playerId, index) {
      const c = conns.get(playerId);
      if (!c?.helloed || !validIndex(index)) return;
      send(c, { type: 'reload', index });
      deps.streams?.renegotiate(playerId, index);
    },
    revoke(playerId) {
      dropConn(playerId, true);
      registry.revoke(playerId);
      tickets.invalidatePlayer(playerId);
      setInfo(playerId, undefined);
      deps.onPlayerKicked?.(playerId);
    },
    disconnect(playerId) {
      dropConn(playerId, true);
      tickets.invalidatePlayer(playerId);
      setInfo(playerId, offlineInfo(playerId));
      deps.onPlayerKicked?.(playerId);
    },
    isOnline(playerId) {
      const c = conns.get(playerId);
      return Boolean(c?.helloed) && statusOf(c!) !== 'offline';
    },
    pairedIds: () => registry.list().map((r) => r.id),
    syncPaired,
    info: (playerId) => infos.get(playerId) ?? null,
    rttMs: (playerId) => conns.get(playerId)?.rttMs ?? null,
    isPlayerSocket: (ws) => typeof ws === 'object' && ws !== null && playerSockets.has(ws),
    sendToPlayer(playerId, msg) {
      const c = conns.get(playerId);
      if (!c?.helloed || c.ws.readyState !== WS_OPEN) return false;
      send(c, msg);
      return true;
    },
    tick,
    dispose() {
      if (timer) clearInterval(timer);
    },
  };
}
