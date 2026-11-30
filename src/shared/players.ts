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

export type PlayerMsg =
  | { type: 'hello'; tier: PlayerTier; appVersion?: string; outputs: PlayerHelloOutput[] }
  | { type: 'heartbeat'; seq: number; outputs: { index: number; fps: number | null; showing: string | null }[] }
  /** The page assigned to this output has loaded and rendered. */
  | { type: 'ready'; index: number; url: string }
  | { type: 'error'; index: number; message: string };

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
  | { type: 'revoked' };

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
