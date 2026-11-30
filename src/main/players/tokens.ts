// Spec 25 §3.4 — device tokens.
//
// A token is 32 random bytes (256 bits), base64url. It is stored only as a
// SHA-256 digest and compared in constant time. PINs use bcrypt (spec 08
// §9.1) because a 4–8 digit PIN is guessable offline; a 256-bit random token
// is not, so a slow hash buys nothing and would cost one bcrypt per paired
// player on every unauthenticated WebSocket upgrade (the token alone does not
// say which player it belongs to), which is a CPU-exhaustion lever.

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { PLAYER_TOKEN_PROTOCOL_PREFIX, PLAYER_WS_PROTOCOL } from '../../shared/players';

export const PLAYER_TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HASH_PREFIX = 'sha256:';
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function generatePlayerToken(): string {
  return randomBytes(PLAYER_TOKEN_BYTES).toString('base64url');
}

export function isWellFormedPlayerToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_PATTERN.test(v);
}

export function hashPlayerToken(token: string): string {
  return HASH_PREFIX + createHash('sha256').update(token, 'utf8').digest('hex');
}

export function isPlayerTokenHash(v: unknown): v is string {
  return typeof v === 'string' && HASH_PATTERN.test(v);
}

/** Constant-time comparison of a presented token against a stored hash. */
export function playerTokenMatches(token: unknown, storedHash: string): boolean {
  if (!isWellFormedPlayerToken(token) || !isPlayerTokenHash(storedHash)) return false;
  const a = Buffer.from(hashPlayerToken(token), 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Pull the device token out of `Sec-WebSocket-Protocol: pconair-player, tok.<token>`.
 * Requires the player protocol to be offered and exactly one `tok.` entry.
 */
export function extractPlayerToken(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.includes(PLAYER_WS_PROTOCOL)) return null;
  const tokens = entries.filter((e) => e.startsWith(PLAYER_TOKEN_PROTOCOL_PREFIX));
  if (tokens.length !== 1) return null;
  const token = tokens[0].slice(PLAYER_TOKEN_PROTOCOL_PREFIX.length);
  return isWellFormedPlayerToken(token) ? token : null;
}

/**
 * `handleProtocols` for the WebSocket server: pick the player protocol when
 * offered, otherwise the first offer, and never echo a `tok.` entry back.
 */
export function selectSubprotocol(protocols: Set<string>): string | false {
  if (protocols.has(PLAYER_WS_PROTOCOL)) return PLAYER_WS_PROTOCOL;
  for (const p of protocols) {
    if (!p.startsWith(PLAYER_TOKEN_PROTOCOL_PREFIX)) return p;
  }
  return false;
}
