// Spec 25 §3.12 phase 2 — strict parsing for host-stream signalling: the
// WebRTC messages a player sends on its socket, every message the publisher
// page sends on its socket, and the admin's stream settings. Same posture as
// ./messages.ts: anything off-schema returns null, unknown keys are never
// copied.

import {
  DEFAULT_PLAYER_STREAM_SETTINGS,
  MAX_PLAYER_OUTPUTS,
  STREAM_LIMITS,
  isValidPlayerId,
  isValidStreamId,
  type PeerKey,
  type PlayerMsg,
  type PlayerStreamSettings,
  type PublisherMsg,
  type PublisherStreamStats,
  type RtcIceCandidateInit,
  type RtcIceServer,
} from '../../shared/players';

/** A Chromium video-only offer is ~4–6 KB, an answer ~2–3 KB. */
export const MAX_SDP_CHARS = 16 * 1024;
export const MAX_CANDIDATE_CHARS = 1024;
const MAX_MID_CHARS = 64;
const MAX_STATUS_ERROR_CHARS = 300;
const MAX_STATS_STREAMS = 16;
const MAX_STATS_PEERS = 64;
const MAX_DIMENSION = 16384;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// SDP is CRLF-separated text; nothing else below 0x20 is legal.
// eslint-disable-next-line no-control-regex
const SDP_BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_PLAYER_OUTPUTS;
const isDim = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_DIMENSION;
const isRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000;

export function peerKey(playerId: string, index: number): PeerKey {
  return `${playerId}:${index}`;
}

export function parsePeerKey(v: unknown): { playerId: string; outputIndex: number } | null {
  if (typeof v !== 'string') return null;
  const m = /^(.+):(\d)$/.exec(v);
  if (!m || !isValidPlayerId(m[1])) return null;
  const outputIndex = Number(m[2]);
  return outputIndex < MAX_PLAYER_OUTPUTS ? { playerId: m[1], outputIndex } : null;
}

export function parseSdp(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_SDP_CHARS || SDP_BAD_CHARS.test(v)) return null;
  return v;
}

/** undefined = invalid; null = end-of-candidates. */
export function parseRtcCandidate(v: unknown): RtcIceCandidateInit | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const c = v.candidate;
  if (typeof c !== 'string' || c.length > MAX_CANDIDATE_CHARS || CONTROL_CHARS.test(c)) return undefined;
  const mid = v.sdpMid === undefined ? null : v.sdpMid;
  if (mid !== null && (typeof mid !== 'string' || mid.length > MAX_MID_CHARS || CONTROL_CHARS.test(mid))) return undefined;
  const line = v.sdpMLineIndex === undefined ? null : v.sdpMLineIndex;
  if (line !== null && !(Number.isInteger(line) && (line as number) >= 0 && (line as number) < 64)) return undefined;
  return { candidate: c, sdpMid: mid as string | null, sdpMLineIndex: line as number | null };
}

/** rtc_answer / rtc_ice from a player (called by parsePlayerMsg after hello). */
export function parseRtcPlayerMsg(o: Obj, known: ReadonlySet<number>): PlayerMsg | null {
  if (!isIndex(o.index) || !known.has(o.index) || !isValidStreamId(o.streamId)) return null;
  if (o.type === 'rtc_answer') {
    const sdp = parseSdp(o.sdp);
    return sdp === null ? null : { type: 'rtc_answer', index: o.index, streamId: o.streamId, sdp };
  }
  if (o.type === 'rtc_ice') {
    if (!('candidate' in o)) return null;
    const candidate = parseRtcCandidate(o.candidate);
    return candidate === undefined ? null : { type: 'rtc_ice', index: o.index, streamId: o.streamId, candidate };
  }
  return null;
}

function nullableDim(v: unknown): number | null | undefined {
  if (v === undefined || v === null) return null;
  return isDim(v) ? v : undefined;
}

function nullableRate(v: unknown): number | null | undefined {
  if (v === undefined || v === null) return null;
  return isRate(v) ? v : undefined;
}

function parseStats(v: unknown): PublisherStreamStats | null {
  if (!isObj(v) || !isValidStreamId(v.streamId) || !Array.isArray(v.peers) || v.peers.length > MAX_STATS_PEERS) return null;
  const width = nullableDim(v.width);
  const height = nullableDim(v.height);
  const fps = nullableRate(v.fps);
  if (width === undefined || height === undefined || fps === undefined) return null;
  const peers: PublisherStreamStats['peers'] = [];
  for (const p of v.peers) {
    if (!isObj(p) || !parsePeerKey(p.peer) || typeof p.state !== 'string' || p.state.length > 32 || CONTROL_CHARS.test(p.state)) return null;
    const kbps = p.kbps === null || p.kbps === undefined ? null : p.kbps;
    if (kbps !== null && !(typeof kbps === 'number' && Number.isFinite(kbps) && kbps >= 0 && kbps <= 1_000_000)) return null;
    peers.push({ peer: p.peer as string, state: p.state, kbps: kbps as number | null });
  }
  return { streamId: v.streamId, width, height, fps, peers };
}

export function parsePublisherMsg(v: unknown): PublisherMsg | null {
  if (!isObj(v) || typeof v.type !== 'string') return null;
  switch (v.type) {
    case 'pub_hello':
      return { type: 'pub_hello' };
    case 'stream_status': {
      if (!isValidStreamId(v.streamId) || typeof v.live !== 'boolean') return null;
      const width = nullableDim(v.width);
      const height = nullableDim(v.height);
      if (width === undefined || height === undefined) return null;
      let error: string | null = null;
      if (v.error !== undefined && v.error !== null) {
        if (typeof v.error !== 'string') return null;
        error = v.error.replace(CONTROL_CHARS, ' ').slice(0, MAX_STATUS_ERROR_CHARS);
      }
      return { type: 'stream_status', streamId: v.streamId, live: v.live, width, height, error };
    }
    case 'rtc_offer': {
      const sdp = parseSdp(v.sdp);
      if (!parsePeerKey(v.peer) || !isValidStreamId(v.streamId) || sdp === null) return null;
      return { type: 'rtc_offer', peer: v.peer as string, streamId: v.streamId, sdp };
    }
    case 'rtc_ice': {
      if (!parsePeerKey(v.peer) || !isValidStreamId(v.streamId) || !('candidate' in v)) return null;
      const candidate = parseRtcCandidate(v.candidate);
      if (candidate === undefined) return null;
      return { type: 'rtc_ice', peer: v.peer as string, streamId: v.streamId, candidate };
    }
    case 'stream_stats': {
      if (!Array.isArray(v.streams) || v.streams.length > MAX_STATS_STREAMS) return null;
      const streams: PublisherStreamStats[] = [];
      for (const s of v.streams) {
        const parsed = parseStats(s);
        if (!parsed) return null;
        streams.push(parsed);
      }
      return { type: 'stream_stats', streams };
    }
    default:
      return null;
  }
}

const ICE_URL = /^(stun|stuns|turn|turns):[^\s]{1,250}$/;

function parseIceServer(v: unknown): RtcIceServer | null {
  if (!isObj(v)) return null;
  const urls = v.urls;
  const list = Array.isArray(urls) ? urls : [urls];
  if (list.length === 0 || list.length > 4 || !list.every((u) => typeof u === 'string' && ICE_URL.test(u))) return null;
  const out: RtcIceServer = { urls: Array.isArray(urls) ? [...(urls as string[])] : (urls as string) };
  for (const key of ['username', 'credential'] as const) {
    if (v[key] === undefined) continue;
    const s = v[key];
    if (typeof s !== 'string' || s.length > 256 || CONTROL_CHARS.test(s)) return null;
    out[key] = s;
  }
  return out;
}

/** Admin-configured ICE servers; invalid entries are dropped. */
export function parseIceServers(v: unknown): RtcIceServer[] {
  if (!Array.isArray(v)) return [];
  const out: RtcIceServer[] = [];
  for (const raw of v) {
    const s = parseIceServer(raw);
    if (s) out.push(s);
    if (out.length >= STREAM_LIMITS.maxIceServers) break;
  }
  return out;
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  if (!Number.isInteger(v)) return dflt;
  return Math.min(hi, Math.max(lo, v as number));
}

export function parsePlayerStreamSettings(v: unknown, base: PlayerStreamSettings = DEFAULT_PLAYER_STREAM_SETTINGS): PlayerStreamSettings {
  const o = isObj(v) ? v : {};
  const L = STREAM_LIMITS;
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : base.enabled,
    maxBitrateKbps: clampInt(o.maxBitrateKbps, L.minBitrateKbps, L.maxBitrateKbps, base.maxBitrateKbps),
    fps: clampInt(o.fps, L.minFps, L.maxFps, base.fps),
    maxDirectPeers: clampInt(o.maxDirectPeers, L.minPeers, L.maxPeers, base.maxDirectPeers),
    iceServers: Array.isArray(o.iceServers) ? parseIceServers(o.iceServers) : base.iceServers.map((s) => ({ ...s })),
  };
}

/** For GET /api/app-settings: never send a TURN credential back over the wire, only whether one is set. */
export function maskStreamSettings(s: PlayerStreamSettings): Omit<PlayerStreamSettings, 'iceServers'> & {
  iceServers: Array<Omit<RtcIceServer, 'credential'> & { hasCredential: boolean }>;
} {
  return {
    ...s,
    iceServers: s.iceServers.map(({ credential, ...rest }) => ({ ...rest, hasCredential: typeof credential === 'string' && credential.length > 0 })),
  };
}

function sameUrls(a: RtcIceServer['urls'], b: RtcIceServer['urls']): boolean {
  const x = Array.isArray(a) ? a : [a];
  const y = Array.isArray(b) ? b : [b];
  return x.length === y.length && x.every((u, i) => u === y[i]);
}

/**
 * PATCH round-trip: the admin UI never sees stored credentials, so an entry
 * sent back without one keeps the stored credential of the same server
 * (same urls and username).
 */
export function keepIceCredentials(incoming: unknown[], current: RtcIceServer[]): unknown[] {
  return incoming.map((raw) => {
    if (!isObj(raw) || raw.credential !== undefined) return raw;
    const match = current.find((c) => sameUrls(c.urls, raw.urls as RtcIceServer['urls']) && c.username === raw.username);
    const { hasCredential: _ignored, ...rest } = raw;
    void _ignored;
    return match?.credential !== undefined ? { ...rest, credential: match.credential } : rest;
  });
}
