// Spec 25 — network outputs ("players"). Shared contract between the host,
// the /player/ shell, tier 2 player mode and the Companion module.
// See specs/25-network-outputs.md §3.3–§3.5 and §3.12.

export type PlayerTier = 'browser' | 'app';
export type PlayerStatus = 'online' | 'degraded' | 'offline';

export interface PlayerOutput {
  index: number;
  /** e.g. "HDMI-1" on tier 2, "Browser" on tier 1. */
  label: string;
  width: number;
  height: number;
  /** Measured, not configured: frames per second over the last 5 s. */
  fps: number | null;
  /** Configured refresh, tier 2 only; null when unknown. */
  refreshHz: number | null;
  /** Content currently showing, as the render URL path; null = idle. */
  showing: string | null;
  /**
   * Spec 25 §3.12, phase 2: what a streamed output is actually decoding, as
   * the player reports it. Absent or null when the output isn't showing a stream.
   */
  received?: ReceivedVideo | null;
}

/** Decoded video on a player output (reported in heartbeats). */
export interface ReceivedVideo {
  width: number;
  height: number;
  /** Decoded frames per second over the last heartbeat window; null = not measured yet. */
  fps: number | null;
}

export interface PlayerInfo {
  /** Device-owned id (spec 25 §3.3): the same on every host the box pairs with. */
  id: string;
  /** Display name, set per host by the operator. */
  name: string;
  tier: PlayerTier;
  status: PlayerStatus;
  /** Last remote address seen; operator-visible only. */
  address: string;
  /** Round-trip time of the last heartbeat, ms. */
  rttMs: number | null;
  lastSeenAt: number;
  appVersion: string | null;
  outputs: PlayerOutput[];
}

export type PlayersState = Record<string, PlayerInfo>;

// ---- Player ids and output addresses ----

/** A playerId is a lowercase slug: 1–32 chars of a-z, 0-9 and '-', not starting or ending with '-'. */
export const PLAYER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function isValidPlayerId(id: unknown): id is string {
  return typeof id === 'string' && PLAYER_ID_PATTERN.test(id);
}

/** Turn any string (e.g. a hostname) into a valid playerId, or null if nothing usable remains. */
export function slugifyPlayerId(input: string): string | null {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return isValidPlayerId(slug) ? slug : null;
}

export const PLAYER_OUTPUT_PREFIX = 'player:';
/** Tier 2 boxes expose one output per attached display; 8 is a generous ceiling. */
export const MAX_PLAYER_OUTPUTS = 8;

export interface PlayerOutputAddress {
  playerId: string;
  outputIndex: number;
}

/** `player:<playerId>:<outputIndex>`, the value stored in `claimedOutput`. */
export function formatPlayerOutputId(playerId: string, outputIndex: number): string {
  return `${PLAYER_OUTPUT_PREFIX}${playerId}:${outputIndex}`;
}

/** Parse a `claimedOutput` value; null if it isn't a well-formed player output address. */
export function parsePlayerOutputId(value: unknown): PlayerOutputAddress | null {
  if (typeof value !== 'string' || !value.startsWith(PLAYER_OUTPUT_PREFIX)) return null;
  const rest = value.slice(PLAYER_OUTPUT_PREFIX.length);
  const colon = rest.lastIndexOf(':');
  if (colon <= 0) return null;
  const playerId = rest.slice(0, colon);
  const indexText = rest.slice(colon + 1);
  if (!isValidPlayerId(playerId) || !/^\d$/.test(indexText)) return null;
  const outputIndex = Number(indexText);
  if (outputIndex >= MAX_PLAYER_OUTPUTS) return null;
  return { playerId, outputIndex };
}

// ---- WebSocket protocol (`/ws?player=1`, spec 25 §3.5) ----

/** Subprotocol the player offers first; the device token rides as a second entry, `tok.<token>`. */
export const PLAYER_WS_PROTOCOL = 'pconair-player';
export const PLAYER_TOKEN_PROTOCOL_PREFIX = 'tok.';
export const PLAYER_HEARTBEAT_MS = 2000;
export const PLAYER_DEGRADED_RTT_MS = 500;
export const PLAYER_DEGRADED_MISSED_HEARTBEATS = 2;
export const PLAYER_OFFLINE_MS = 10_000;
/**
 * Output tickets (§3.5): minted per assignment, bound to the player and the assigned URL,
 * accepted by verifyClient in place of the IP allowlist for that page's own render socket.
 * Valid while that assignment is current and the player is still paired (so the page's
 * automatic reconnects keep working), and invalidated on reassignment or revoke. This TTL
 * caps a ticket that was never used to open a socket.
 */
export const OUTPUT_TICKET_TTL_MS = 60_000;

export type PlayerHelloOutput = Omit<PlayerOutput, 'showing' | 'fps'>;

export interface PlayerHeartbeatOutput {
  index: number;
  fps: number | null;
  showing: string | null;
  /** Phase 2 (additive): decoded stream size and frame rate, only while showing a stream. */
  received?: ReceivedVideo | null;
}

/** An ICE candidate as `RTCIceCandidate.toJSON()` gives it; null = end of candidates. */
export interface RtcIceCandidateInit {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type PlayerMsg =
  | { type: 'hello'; tier: PlayerTier; appVersion?: string; outputs: PlayerHelloOutput[] }
  | { type: 'heartbeat'; seq: number; outputs: PlayerHeartbeatOutput[] }
  /** The page assigned to this output has loaded and rendered. For a stream: `stream:<streamId>`, after the first decoded frame. */
  | { type: 'ready'; index: number; url: string }
  | { type: 'error'; index: number; message: string }
  // Phase 2 (§3.12), additive: WebRTC answer and trickle ICE for a host stream.
  | { type: 'rtc_answer'; index: number; streamId: string; sdp: string }
  | { type: 'rtc_ice'; index: number; streamId: string; candidate: RtcIceCandidateInit | null };

/**
 * What an output shows. `page` is a same-origin PConAir render URL (phase 1).
 * `webrtc-link` is a cross-origin VDO.Ninja view link (§3.12 item 1); `stream` is a host stream.
 * A phase 1 shell treats both as idle.
 */
export type AssignKind = 'page' | 'webrtc-link' | 'stream';

export type HostMsg =
  | {
      type: 'assign';
      index: number;
      /** null = go idle. For kind 'page': a same-origin path such as `/render/l3?bg=black`. */
      url: string | null;
      kind?: AssignKind;
      /** Output ticket for the page's own render socket; the shell appends `ticket=<t>` to the iframe URL. */
      ticket?: string;
      /** kind 'stream' only. */
      streamId?: string;
      /**
       * kind 'webrtc-link' only: origins the shell may frame (the admin allowlist). The shell
       * refuses a url whose origin isn't listed, whatever the host sent. Additive in phase 2.
       */
      allowedOrigins?: string[];
    }
  | { type: 'heartbeat_ack'; seq: number; serverNow: number }
  /** Flash name + output index full-screen, for "which box is this?". */
  | { type: 'identify'; seconds: number; name?: string }
  | { type: 'reload'; index: number }
  | { type: 'revoked' }
  // Phase 2 (§3.12), additive: the host offers a stream to one output. Every
  // offer is a fresh peer connection; the shell keeps showing the previous
  // one's last frame until the new one decodes its first frame.
  | { type: 'rtc_offer'; index: number; streamId: string; sdp: string; iceServers: RtcIceServer[] }
  | { type: 'rtc_ice'; index: number; streamId: string; candidate: RtcIceCandidateInit | null };

// ---- Host streams (spec 25 §3.12 item 2, phase 2) ----
// The host captures its own Slides and URL windows and sends them to players
// as WebRTC video. Signalling rides the player socket (rtc_offer / rtc_answer
// / rtc_ice above); the publisher is a hidden host-side page on its own
// loopback-only socket role (`/ws?publisher=1`, PublisherMsg below).

/** `slides-a`, `slides-b`, `url-a`, `url-b`: one stream per window instance. */
export const STREAM_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export function isValidStreamId(v: unknown): v is string {
  return typeof v === 'string' && STREAM_ID_PATTERN.test(v);
}

export type HostStreamSource = 'slides' | 'url';
export type HostStreamInstance = 'A' | 'B';

export function hostStreamId(source: HostStreamSource, instance: HostStreamInstance): string {
  return `${source}-${instance.toLowerCase()}`;
}

/** What `showing` / `ready.url` say for a streamed output. */
export const STREAM_SHOWING_PREFIX = 'stream:';

/** An ICE server as RTCPeerConnection takes it. Configured by the admin; never in AppState (TURN credentials). */
export interface RtcIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** Admin settings for host streams (app settings, `playerStreams`). */
export interface PlayerStreamSettings {
  /** Stream Slides and URLs to players; off = the snapshot / banner pages. */
  enabled: boolean;
  /** Per peer connection, kbps. */
  maxBitrateKbps: number;
  fps: number;
  /** Direct peer connections across all streams (one encode each). Beyond this, outputs get the snapshot. */
  maxDirectPeers: number;
  /** Empty = host candidates only (LAN, Tailscale). Add a TURN server for the open internet. */
  iceServers: RtcIceServer[];
}

export const DEFAULT_PLAYER_STREAM_SETTINGS: PlayerStreamSettings = Object.freeze({
  enabled: true,
  maxBitrateKbps: 6000,
  fps: 30,
  maxDirectPeers: 4,
  iceServers: [],
}) as PlayerStreamSettings;

export const STREAM_LIMITS = {
  minBitrateKbps: 250,
  maxBitrateKbps: 50_000,
  minFps: 1,
  maxFps: 60,
  minPeers: 0,
  maxPeers: 32,
  maxIceServers: 8,
  /** Capture size ceiling; the window is captured at its own size up to this. */
  maxWidth: 1920,
  maxHeight: 1080,
} as const;

export interface HostStreamInfo {
  id: string;
  source: HostStreamSource;
  instance: HostStreamInstance;
  /** The publisher has a live capture track for it. Only live streams are assigned. */
  live: boolean;
  width: number | null;
  height: number | null;
  /** Capture frame rate as the publisher measures it. */
  fps: number | null;
  /** Peer connections currently connected. */
  peers: number;
  /** Sum of the send bitrate over all peers, kbps. */
  bitrateKbps: number | null;
  error: string | null;
}

export interface HostStreamsState {
  enabled: boolean;
  maxDirectPeers: number;
  maxBitrateKbps: number;
  fps: number;
  /** The capture page is connected (false outside Electron, or while it restarts). */
  publisherConnected: boolean;
  streams: Record<string, HostStreamInfo>;
}

export function makeHostStreamsState(): HostStreamsState {
  const d = DEFAULT_PLAYER_STREAM_SETTINGS;
  return {
    enabled: d.enabled,
    maxDirectPeers: d.maxDirectPeers,
    maxBitrateKbps: d.maxBitrateKbps,
    fps: d.fps,
    publisherConnected: false,
    streams: {},
  };
}

/** Publisher socket: `/ws?publisher=1`, subprotocols `pconair-publisher, tok.<per-boot secret>`, loopback only. */
export const PUBLISHER_WS_PROTOCOL = 'pconair-publisher';
export const PUBLISHER_PAGE_PATH = '/player/publisher';

/** A peer is one player output: `<playerId>:<index>`. */
export type PeerKey = string;

export interface PublisherStreamStats {
  streamId: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  peers: { peer: PeerKey; state: string; kbps: number | null }[];
}

/** Publisher → host. */
export type PublisherMsg =
  | { type: 'pub_hello' }
  | { type: 'stream_status'; streamId: string; live: boolean; width: number | null; height: number | null; error: string | null }
  | { type: 'rtc_offer'; peer: PeerKey; streamId: string; sdp: string }
  | { type: 'rtc_ice'; peer: PeerKey; streamId: string; candidate: RtcIceCandidateInit | null }
  | { type: 'stream_stats'; streams: PublisherStreamStats[] };

/** Host → publisher. */
export type PublisherHostMsg =
  | { type: 'pub_config'; iceServers: RtcIceServer[]; maxBitrateKbps: number; fps: number; maxWidth: number; maxHeight: number }
  /** Start capturing a window. `sourceId` is a WebContents media source id, valid for 10 s. */
  | { type: 'capture'; streamId: string; sourceId: string }
  | { type: 'release'; streamId: string }
  /** (Re)create the peer connection for one player output and send an offer. */
  | { type: 'peer_want'; peer: PeerKey; streamId: string }
  | { type: 'peer_drop'; peer: PeerKey }
  | { type: 'rtc_answer'; peer: PeerKey; streamId: string; sdp: string }
  | { type: 'rtc_ice'; peer: PeerKey; streamId: string; candidate: RtcIceCandidateInit | null };

// ---- Pairing REST contract (spec 25 §3.4) ----
// POST /api/players/pair/request            (no auth, rate-limited)
//   body PairRequestBody → PairRequestResponse
// GET  /api/players/pair/status?requestId=… (no auth) → PairStatusResponse; the token is returned exactly once
// POST /api/admin/players/pair              (requireAdmin, refused under Show Lock)
//   body AdminPairBody → { player: PlayerInfo }; 409 PLAYER_ID_TAKEN unless replace === true
// PATCH  /api/admin/players/:id { name }    (requireAdmin)
// DELETE /api/admin/players/:id             (requireAdmin) revoke: closes the socket, deletes the token
// POST   /api/admin/players/:id/identify { seconds? } (operator)

export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const PAIRING_CODE_LENGTH = 6;

export interface PairRequestBody {
  /** Device-owned id; tier 1 passes `?id=` from its kiosk URL. Omitted = the host generates one. */
  playerId?: string;
  tier: PlayerTier;
  /** Suggested display name, e.g. the hostname. */
  name?: string;
}

export interface PairRequestResponse {
  code: string;
  requestId: string;
  playerId: string;
  expiresAt: number;
}

export type PairStatusResponse =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'paired'; playerId: string; token: string };

export interface AdminPairBody {
  code: string;
  name: string;
  /** Hardware swap: revoke the existing token for this id and take over its assignments. */
  replace?: boolean;
}

export function makePlayersState(): PlayersState {
  return {};
}

// ---- Player HTTP session (spec 25 §3.5, IP allowlist) ----
// When the admin enables the IP allowlist, a player on a VPN still needs to
// load its render pages over HTTP. After pairing (and on every boot), the
// shell exchanges its device token for an HttpOnly, SameSite=Strict session
// cookie:
//   POST PLAYER_SESSION_PATH  with header PLAYER_SESSION_TOKEN_HEADER: <token>, no body
//   → 200 PlayerSessionResponse + Set-Cookie PLAYER_SESSION_COOKIE; 401 bad token; 429 rate-limited
// The cookie lets read-only GETs of render content past the allowlist
// (render pages, prompter page, package renders and their assets, theme CSS,
// logos, media downloads, slide thumbnails, /graphics, /vendor). Nothing
// operator, admin or control. Revoking the player ends the session at once.
// `GET /player/…` and the pairing endpoints are exempt without a cookie.
export const PLAYER_SESSION_PATH = '/api/players/session';
export const PLAYER_SESSION_TOKEN_HEADER = 'x-pconair-player-token';
export const PLAYER_SESSION_COOKIE = 'pconair_player_session';
export const PLAYER_SESSION_TTL_MS = 12 * 60 * 60_000;

export interface PlayerSessionResponse {
  playerId: string;
  expiresAt: number;
}
