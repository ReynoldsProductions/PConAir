// Spec 25 — which HTTP requests a network player may make from outside the
// IP allowlist, and the player session that unlocks render content.
//
// Exempt without credentials: the /player/ shell (GET) and the pairing and
// session endpoints (they carry no content and are rate-limited).
// With a valid player session cookie: read-only GETs of render content only.

import { randomBytes } from 'crypto';
import { PLAYER_SESSION_PATH, PLAYER_SESSION_TTL_MS } from '../../shared/players';

const READ_METHODS = new Set(['GET', 'HEAD']);

/** Allowed from any address, no credentials. */
export function isPlayerPublicRequest(method: string, path: string): boolean {
  if (method === 'POST' && (path === '/api/players/pair/request' || path === PLAYER_SESSION_PATH)) return true;
  if (!READ_METHODS.has(method)) return false;
  return path === '/api/players/pair/status' || path === '/player' || path.startsWith('/player/');
}

const SEG = '[^/]+';
const RENDER_CONTENT: RegExp[] = [
  new RegExp(`^/render/${SEG}$`),
  /^\/prompter\/?$/,
  /^\/api\/prompter\/view$/,
  new RegExp(`^/packages/${SEG}/render(?:/${SEG})?$`),
  new RegExp(`^/packages/${SEG}/assets/.+$`),
  /^\/packages\/_runtime\/.+$/,
  new RegExp(`^/api/l3/themes/${SEG}/css$`),
  new RegExp(`^/api/l3/logos/${SEG}/file$`),
  new RegExp(`^/api/media-library/${SEG}/download$`),
  /^\/api\/slides\/thumbnail\/.+$/,
  /^\/graphics\/.+$/,
  /^\/vendor\/.+$/,
];

/** Read-only render content a player session may fetch from outside the allowlist. */
export function isPlayerRenderContentRequest(method: string, path: string): boolean {
  if (!READ_METHODS.has(method) || path.includes('..')) return false;
  if (/^\/packages\/_runtime\//.test(path)) return true;
  if (/^\/packages\/[^/]+\/control/.test(path)) return false;
  return RENDER_CONTENT.some((re) => re.test(path));
}

export interface PlayerSessionStoreOptions {
  now?: () => number;
  ttlMs?: number;
  /** Still paired? Checked on every lookup. */
  isPaired: (playerId: string) => boolean;
}

export function createPlayerSessionStore(opts: PlayerSessionStoreOptions) {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? PLAYER_SESSION_TTL_MS;
  const sessions = new Map<string, { playerId: string; expiresAt: number }>();

  function sweep(): void {
    const t = now();
    for (const [id, s] of sessions) if (t > s.expiresAt) sessions.delete(id);
  }

  function create(playerId: string): { id: string; expiresAt: number } {
    sweep();
    const id = randomBytes(32).toString('base64url');
    const expiresAt = now() + ttlMs;
    sessions.set(id, { playerId, expiresAt });
    return { id, expiresAt };
  }

  /** The session's playerId, or null if unknown, expired, or the player was revoked. */
  function verify(id: unknown): string | null {
    if (typeof id !== 'string' || id.length !== 43) return null;
    const s = sessions.get(id);
    if (!s) return null;
    if (now() > s.expiresAt || !opts.isPaired(s.playerId)) {
      sessions.delete(id);
      return null;
    }
    return s.playerId;
  }

  function revokePlayer(playerId: string): void {
    for (const [id, s] of sessions) if (s.playerId === playerId) sessions.delete(id);
  }

  return { create, verify, revokePlayer, size: () => sessions.size };
}

export type PlayerSessionStore = ReturnType<typeof createPlayerSessionStore>;
