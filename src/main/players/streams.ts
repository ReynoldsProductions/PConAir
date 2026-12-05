// Spec 25 §3.12 item 2 — the host-stream coordinator. Electron-free.
//
// Three parties:
// - The **publisher**: a hidden host-side page (src/main/player-shell/
//   publisher-page.ts, opened by src/main/players/stream-capture-window.ts)
//   that captures host windows and holds one RTCPeerConnection per player
//   output. It connects on its own socket role, `/ws?publisher=1`, loopback
//   only, authenticated by a per-boot secret in Sec-WebSocket-Protocol.
// - **Players**, on their existing `?player=1` sockets (./hub.ts).
// - This coordinator, between them. It decides which windows to capture
//   (./stream-sources.ts), which player outputs get a peer, relays
//   offer/answer/ICE, and publishes `hostStreams` in AppState.
//
// Relay later: the publisher holds direct peers today (one encode each,
// capped by `maxDirectPeers`). An SFU (mediasoup) would replace only the
// publisher's per-peer connections: the coordinator's want/drop decisions and
// the player-side messages stay as they are.

import { randomBytes, timingSafeEqual } from 'crypto';
import type { RawData } from 'ws';
import {
  PUBLISHER_WS_PROTOCOL,
  PLAYER_TOKEN_PROTOCOL_PREFIX,
  STREAM_LIMITS,
  type HostMsg,
  type HostStreamInfo,
  type HostStreamsState,
  type PeerKey,
  type PlayerMsg,
  type PlayerStreamSettings,
  type PublisherHostMsg,
  type PublisherMsg,
} from '../../shared/players';
import type { AppState } from '../../shared/types';
import type { StateStore } from '../state';
import { parsePeerKey, parsePublisherMsg, peerKey } from './rtc-messages';
import { desiredCaptures, type CaptureRequest } from './stream-sources';

export const PUBLISHER_MAX_MESSAGE_BYTES = 64 * 1024;
/** Keep a capture this long after nobody wants it, so an A/B swap overlaps. */
export const STREAM_RELEASE_GRACE_MS = 5000;
/** A capture with no status from the publisher after this is treated as failed. */
export const STREAM_CAPTURE_TIMEOUT_MS = 10_000;
export const STREAM_RETRY_MS = 3000;
export const STREAM_STATE_THROTTLE_MS = 5000;
const TICK_MS = 1000;
const MAX_JUNK = 50;
const WS_OPEN = 1;

export type PublisherSocket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', fn: (data: RawData, isBinary: boolean) => void): unknown;
  on(event: 'close' | 'error', fn: () => void): unknown;
};

/** Supplied by the Electron side: a fresh media source id for a window (valid ~10 s), or null if that window isn't there. */
export interface CaptureProvider {
  mediaSourceId(req: CaptureRequest): string | null;
  /**
   * Make the source window paint a fresh frame. Capture is damage-driven, so
   * on a static slide a peer that has just connected would otherwise wait for
   * the next change before it sees a picture. Called when a peer connects.
   */
  refresh?(req: CaptureRequest): void;
}

export interface StreamCoordinatorDeps {
  store: StateStore;
  getSettings: () => PlayerStreamSettings;
  /** Send to a connected, helloed player; false if it isn't. */
  sendToPlayer: (playerId: string, msg: HostMsg) => boolean;
  now?: () => number;
  autoTick?: boolean;
  log?: (msg: string) => void;
  /** Per-boot publisher secret; generated when omitted. */
  secret?: string;
}

/** What the player hub calls. */
export interface StreamHubHooks {
  /** An assignment was delivered to this output (streamId null = not a stream). */
  onAssign(playerId: string, index: number, streamId: string | null): void;
  onPlayerGone(playerId: string): void;
  /** Operator "reload": a fresh peer connection for this output if it's streaming. */
  renegotiate(playerId: string, index: number): void;
  fromPlayer(playerId: string, msg: Extract<PlayerMsg, { type: 'rtc_answer' | 'rtc_ice' }>): void;
}

export interface StreamCoordinator extends StreamHubHooks {
  readonly secret: string;
  verifyPublisherSecret(header: string | string[] | undefined): boolean;
  attachPublisher(ws: PublisherSocket): void;
  isPublisherSocket(ws: unknown): boolean;
  setCaptureProvider(p: CaptureProvider | null): void;
  /** Re-read settings: mirror the non-secret ones into state, push config to the publisher. */
  applySettings(): void;
  tick(): void;
  dispose(): void;
}

interface Capture {
  req: CaptureRequest;
  phase: 'requested' | 'live' | 'failed';
  since: number;
  releaseAt: number | null;
}

export function extractPublisherSecret(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.includes(PUBLISHER_WS_PROTOCOL)) return null;
  const toks = entries.filter((e) => e.startsWith(PLAYER_TOKEN_PROTOCOL_PREFIX));
  if (toks.length !== 1) return null;
  const secret = toks[0].slice(PLAYER_TOKEN_PROTOCOL_PREFIX.length);
  return /^[A-Za-z0-9_-]{43}$/.test(secret) ? secret : null;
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

function isMajor(a: HostStreamInfo | undefined, b: HostStreamInfo | undefined): boolean {
  if (!a || !b) return a !== b;
  return a.live !== b.live || a.peers !== b.peers || a.error !== b.error || a.width !== b.width || a.height !== b.height;
}

function isMinor(a: HostStreamInfo, b: HostStreamInfo): boolean {
  return a.bitrateKbps !== b.bitrateKbps || a.fps !== b.fps;
}

export function createStreamCoordinator(deps: StreamCoordinatorDeps): StreamCoordinator {
  const { store, getSettings, sendToPlayer } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const secret = deps.secret ?? randomBytes(32).toString('base64url');
  const secretBuf = Buffer.from(secret, 'utf8');

  let publisher: PublisherSocket | null = null;
  let publisherReady = false;
  let junk = 0;
  const publisherSockets = new WeakSet<object>();
  let provider: CaptureProvider | null = null;
  const captures = new Map<string, Capture>();
  /** Every player output currently assigned a stream, whether or not it has a peer yet. */
  const assigned = new Map<PeerKey, string>();
  /** Peers the publisher has been asked to hold. */
  const wanted = new Map<PeerKey, string>();
  const infos = new Map<string, HostStreamInfo>();
  /** Last reported connection state per peer, to spot a peer that just connected. */
  const peerStates = new Map<PeerKey, string>();
  let published = new Map<string, HostStreamInfo>();
  let lastWriteAt = now();
  let reconciling = false;

  // ---- state -------------------------------------------------------------
  function hostStreams(): HostStreamsState {
    return store.getState().hostStreams;
  }

  function writeStreams(): void {
    published = new Map(Array.from(infos, ([k, v]) => [k, { ...v }]));
    lastWriteAt = now();
    store.setState({ hostStreams: { ...hostStreams(), publisherConnected: publisherReady, streams: Object.fromEntries(published) } });
  }

  function setInfo(id: string, next: HostStreamInfo | undefined): void {
    if (next) infos.set(id, next);
    else infos.delete(id);
    if (isMajor(published.get(id), next)) writeStreams();
  }

  function patchInfo(id: string, patch: Partial<HostStreamInfo>): void {
    const cur = infos.get(id);
    if (cur) setInfo(id, { ...cur, ...patch });
  }

  function freshInfo(req: CaptureRequest): HostStreamInfo {
    return {
      id: req.streamId, source: req.source, instance: req.instance, live: false,
      width: null, height: null, fps: null, peers: 0, bitrateKbps: null, error: null,
    };
  }

  // ---- publisher I/O -----------------------------------------------------
  function toPublisher(msg: PublisherHostMsg): void {
    if (publisher && publisherReady && publisher.readyState === WS_OPEN) publisher.send(JSON.stringify(msg));
  }

  function configMsg(): PublisherHostMsg {
    const s = getSettings();
    return {
      type: 'pub_config', iceServers: s.iceServers, maxBitrateKbps: s.maxBitrateKbps, fps: s.fps,
      maxWidth: STREAM_LIMITS.maxWidth, maxHeight: STREAM_LIMITS.maxHeight,
    };
  }

  // ---- captures ----------------------------------------------------------
  function requestCapture(req: CaptureRequest): boolean {
    if (!publisherReady || !provider) return false;
    let sourceId: string | null = null;
    try {
      sourceId = provider.mediaSourceId(req);
    } catch (err) {
      log(`[streams] media source for ${req.streamId} failed: ${(err as Error).message}`);
    }
    if (!sourceId) return false;
    const prev = captures.get(req.streamId);
    captures.set(req.streamId, { req, phase: 'requested', since: now(), releaseAt: null });
    toPublisher({ type: 'capture', streamId: req.streamId, sourceId });
    const info = infos.get(req.streamId);
    setInfo(req.streamId, info ? { ...info, live: prev?.phase === 'live' && info.live } : freshInfo(req));
    return true;
  }

  function release(streamId: string): void {
    captures.delete(streamId);
    toPublisher({ type: 'release', streamId });
    for (const [peer, sid] of Array.from(wanted)) {
      if (sid === streamId) wanted.delete(peer);
    }
    setInfo(streamId, undefined);
  }

  function reconcile(): void {
    if (reconciling) return;
    reconciling = true;
    try {
      const t = now();
      const desired = desiredCaptures(store.getState());
      const ids = new Set(desired.map((d) => d.streamId));
      for (const req of desired) {
        const c = captures.get(req.streamId);
        if (!c) {
          requestCapture(req);
        } else {
          c.releaseAt = null;
          if (c.phase === 'failed' && t - c.since >= STREAM_RETRY_MS) requestCapture(req);
        }
      }
      for (const [id, c] of captures) {
        if (ids.has(id)) continue;
        if (c.releaseAt === null) c.releaseAt = t + STREAM_RELEASE_GRACE_MS;
      }
    } finally {
      reconciling = false;
    }
  }

  // ---- peers -------------------------------------------------------------
  function want(peer: PeerKey, streamId: string): void {
    if (!publisherReady || captures.get(streamId)?.phase !== 'live') return;
    const cap = getSettings().maxDirectPeers;
    if (!wanted.has(peer) && wanted.size >= cap) {
      log(`[streams] direct-peer cap (${cap}) reached; ${peer} stays on the snapshot`);
      return;
    }
    wanted.set(peer, streamId);
    peerStates.delete(peer); // a fresh peer connection: its "connected" must trigger a refresh again
    toPublisher({ type: 'peer_want', peer, streamId });
  }

  function drop(peer: PeerKey): void {
    peerStates.delete(peer);
    if (wanted.delete(peer)) toPublisher({ type: 'peer_drop', peer });
  }

  function onStreamLive(streamId: string): void {
    for (const [peer, sid] of assigned) {
      if (sid === streamId) want(peer, streamId);
    }
  }

  // ---- publisher messages ------------------------------------------------
  function handlePublisher(msg: PublisherMsg): void {
    switch (msg.type) {
      case 'pub_hello':
        publisherReady = true;
        if (publisher?.readyState === WS_OPEN) publisher.send(JSON.stringify(configMsg()));
        writeStreams();
        reconcile();
        return;
      case 'stream_status': {
        const c = captures.get(msg.streamId);
        if (!c) return;
        if (msg.live) {
          c.phase = 'live';
          c.since = now();
          patchInfo(msg.streamId, { live: true, width: msg.width, height: msg.height, error: null });
          onStreamLive(msg.streamId);
        } else {
          c.phase = 'failed';
          c.since = now();
          for (const [peer, sid] of Array.from(wanted)) if (sid === msg.streamId) wanted.delete(peer);
          patchInfo(msg.streamId, { live: false, peers: 0, bitrateKbps: null, error: msg.error ?? 'capture ended' });
        }
        return;
      }
      case 'rtc_offer':
      case 'rtc_ice': {
        if (assigned.get(msg.peer) !== msg.streamId || wanted.get(msg.peer) !== msg.streamId) return;
        const addr = parsePeerKey(msg.peer)!;
        const out: HostMsg =
          msg.type === 'rtc_offer'
            ? { type: 'rtc_offer', index: addr.outputIndex, streamId: msg.streamId, sdp: msg.sdp, iceServers: getSettings().iceServers }
            : { type: 'rtc_ice', index: addr.outputIndex, streamId: msg.streamId, candidate: msg.candidate };
        sendToPlayer(addr.playerId, out);
        return;
      }
      case 'stream_stats': {
        for (const s of msg.streams) {
          const cur = infos.get(s.streamId);
          if (!cur || !cur.live) continue;
          let justConnected = false;
          for (const p of s.peers) {
            if (p.state === 'connected' && peerStates.get(p.peer) !== 'connected') justConnected = true;
            peerStates.set(p.peer, p.state);
          }
          const cap = captures.get(s.streamId);
          if (justConnected && cap && provider?.refresh) {
            try {
              provider.refresh(cap.req);
            } catch (err) {
              log(`[streams] refresh of ${s.streamId} failed: ${(err as Error).message}`);
            }
          }
          const connected = s.peers.filter((p) => p.state === 'connected');
          const kbps = connected.reduce((n, p) => n + (p.kbps ?? 0), 0);
          setInfo(s.streamId, {
            ...cur,
            width: s.width ?? cur.width,
            height: s.height ?? cur.height,
            fps: s.fps,
            peers: connected.length,
            bitrateKbps: connected.length ? Math.round(kbps) : null,
          });
        }
        return;
      }
    }
  }

  function onPublisherMessage(ws: PublisherSocket, data: RawData, isBinary: boolean): void {
    if (ws !== publisher) return;
    if (rawLength(data) > PUBLISHER_MAX_MESSAGE_BYTES) {
      ws.close(1009, 'message too big');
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
    const msg = parsePublisherMsg(parsed);
    if (!msg) {
      junk += 1;
      if (junk >= MAX_JUNK) ws.close(1008, 'protocol violation');
      return;
    }
    if (!publisherReady && msg.type !== 'pub_hello') return;
    handlePublisher(msg);
  }

  function onPublisherClose(ws: PublisherSocket): void {
    if (ws !== publisher) return;
    publisher = null;
    publisherReady = false;
    captures.clear();
    wanted.clear();
    peerStates.clear();
    for (const [id, info] of Array.from(infos)) infos.set(id, { ...info, live: false, peers: 0, bitrateKbps: null });
    writeStreams();
  }

  // ---- lifecycle ---------------------------------------------------------
  function tick(): void {
    const t = now();
    for (const [id, c] of Array.from(captures)) {
      if (c.releaseAt !== null && t >= c.releaseAt) {
        release(id);
        continue;
      }
      if (c.phase === 'requested' && t - c.since > STREAM_CAPTURE_TIMEOUT_MS) {
        c.phase = 'failed';
        c.since = t;
        patchInfo(id, { live: false, error: 'no response from the capture page' });
      }
    }
    reconcile();
    if (t - lastWriteAt >= STREAM_STATE_THROTTLE_MS) {
      for (const [id, info] of infos) {
        const prev = published.get(id);
        if (prev && isMinor(prev, info)) {
          writeStreams();
          break;
        }
      }
    }
  }

  function applySettings(): void {
    const s = getSettings();
    const cur = hostStreams();
    store.setState({
      hostStreams: { ...cur, enabled: s.enabled, maxDirectPeers: s.maxDirectPeers, maxBitrateKbps: s.maxBitrateKbps, fps: s.fps },
    });
    toPublisher(configMsg());
  }

  const RELEVANT: Array<keyof AppState> = ['slides', 'abState', 'renderOutputs', 'hostStreams'];
  const unsubscribe = store.subscribe((patch) => {
    if (RELEVANT.some((k) => k in patch)) reconcile();
  });
  const timer = deps.autoTick === false ? null : setInterval(tick, TICK_MS);
  timer?.unref?.();
  applySettings();

  return {
    secret,
    verifyPublisherSecret(header) {
      const got = extractPublisherSecret(header);
      if (!got) return false;
      const b = Buffer.from(got, 'utf8');
      return b.length === secretBuf.length && timingSafeEqual(b, secretBuf);
    },
    attachPublisher(ws) {
      const old = publisher;
      if (old) {
        onPublisherClose(old);
        old.close(4000, 'replaced by a newer publisher');
      }
      publisher = ws;
      publisherReady = false;
      junk = 0;
      publisherSockets.add(ws);
      ws.on('message', (data: RawData, isBinary: boolean) => onPublisherMessage(ws, data, isBinary));
      ws.on('close', () => onPublisherClose(ws));
      ws.on('error', () => {
        /* close follows */
      });
    },
    isPublisherSocket: (ws) => typeof ws === 'object' && ws !== null && publisherSockets.has(ws),
    setCaptureProvider(p) {
      provider = p;
      reconcile();
    },
    applySettings,
    onAssign(playerId, index, streamId) {
      const peer = peerKey(playerId, index);
      if (streamId === null) {
        assigned.delete(peer);
        drop(peer);
        return;
      }
      if (assigned.get(peer) !== streamId) drop(peer);
      assigned.set(peer, streamId);
      want(peer, streamId);
    },
    onPlayerGone(playerId) {
      for (const peer of Array.from(assigned.keys())) {
        if (parsePeerKey(peer)?.playerId !== playerId) continue;
        assigned.delete(peer);
        drop(peer);
      }
    },
    renegotiate(playerId, index) {
      const peer = peerKey(playerId, index);
      const sid = assigned.get(peer);
      if (sid) want(peer, sid);
    },
    fromPlayer(playerId, msg) {
      const peer = peerKey(playerId, msg.index);
      if (assigned.get(peer) !== msg.streamId || wanted.get(peer) !== msg.streamId) return;
      toPublisher(
        msg.type === 'rtc_answer'
          ? { type: 'rtc_answer', peer, streamId: msg.streamId, sdp: msg.sdp }
          : { type: 'rtc_ice', peer, streamId: msg.streamId, candidate: msg.candidate }
      );
    },
    tick,
    dispose() {
      if (timer) clearInterval(timer);
      unsubscribe();
    },
  };
}

/** The publisher page and socket are for this machine only. */
export function isLoopbackAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const v = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  return v === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v);
}
