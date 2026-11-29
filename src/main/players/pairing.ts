// Spec 25 §3.4 — pairing codes. Contract: src/shared/players.ts (Pairing REST contract).
//
// A player asks for a code (no auth), shows it on its own output, and polls
// its requestId. An admin types the code into Admin; the host issues a device
// token and hands it to the poll exactly once. Pending requests are in memory
// only: a host restart simply makes the player ask again.

import { randomBytes, randomInt } from 'crypto';
import {
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MS,
  isValidPlayerId,
  slugifyPlayerId,
  type PairRequestResponse,
  type PairStatusResponse,
  type PlayerTier,
} from '../../shared/players';
import { createFailureLimiter, type FailureLimiter } from '../auth';
import { isPlayerTier, sanitizePlayerName, type PairedPlayerRecord, type PlayerRegistry } from './registry';

/** Code requests per address: generous enough for a site of players behind one NAT. */
export const PAIR_REQUEST_LIMIT = { maxFailures: 20, windowMs: 10 * 60_000, lockoutMs: 5 * 60_000 };
/** Wrong codes per admin address, same budget as wrong PINs. */
export const PAIR_CODE_LIMIT = { maxFailures: 5, windowMs: 5 * 60_000, lockoutMs: 5 * 60_000 };
export const MAX_PENDING_PAIR_REQUESTS = 100;

interface PendingRequest {
  requestId: string;
  code: string | null; // null once consumed
  playerId: string;
  tier: PlayerTier;
  suggestedName: string | null;
  expiresAt: number;
  token: string | null;
}

export type PairingFailure = { ok: false; status: number; code: string; message: string; retryAfter?: number };

export interface PairingServiceDeps {
  registry: PlayerRegistry;
  now?: () => number;
  /** null disables request rate limiting (tests only). */
  requestLimiter?: FailureLimiter | null;
  codeLimiter?: FailureLimiter;
  maxPending?: number;
  /** Called after a successful admin pairing (the hub kicks a replaced box here). */
  onPaired?: (record: PairedPlayerRecord, info: { replaced: boolean }) => void;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const CODE_PATTERN = new RegExp(`^\\d{${PAIRING_CODE_LENGTH}}$`);

function fail(status: number, code: string, message: string, retryAfter?: number): PairingFailure {
  return retryAfter === undefined ? { ok: false, status, code, message } : { ok: false, status, code, message, retryAfter };
}

export function createPairingService(deps: PairingServiceDeps) {
  const { registry } = deps;
  const now = deps.now ?? Date.now;
  const requestLimiter =
    deps.requestLimiter === undefined ? createFailureLimiter({ ...PAIR_REQUEST_LIMIT, now }) : deps.requestLimiter;
  const codeLimiter = deps.codeLimiter ?? createFailureLimiter({ ...PAIR_CODE_LIMIT, now });
  const maxPending = deps.maxPending ?? MAX_PENDING_PAIR_REQUESTS;
  const byRequestId = new Map<string, PendingRequest>();
  const byCode = new Map<string, PendingRequest>();

  function sweep(): void {
    const t = now();
    for (const [id, p] of byRequestId) {
      if (t > p.expiresAt) {
        byRequestId.delete(id);
        if (p.code) byCode.delete(p.code);
      }
    }
  }

  function newCode(): string {
    for (;;) {
      const code = String(randomInt(0, 10 ** PAIRING_CODE_LENGTH)).padStart(PAIRING_CODE_LENGTH, '0');
      if (!byCode.has(code)) return code;
    }
  }

  function idTaken(id: string): boolean {
    if (registry.has(id)) return true;
    for (const p of byRequestId.values()) if (p.playerId === id) return true;
    return false;
  }

  function generateId(name: string | null): string {
    const base = name ? slugifyPlayerId(name) : null;
    if (base && !idTaken(base)) return base;
    for (;;) {
      const suffix = randomBytes(3).toString('hex');
      const id = base ? `${base.slice(0, 32 - suffix.length - 1).replace(/-+$/, '')}-${suffix}` : `player-${suffix}`;
      if (isValidPlayerId(id) && !idTaken(id)) return id;
    }
  }

  function request(body: unknown, ip: string): { ok: true; response: PairRequestResponse } | PairingFailure {
    sweep();
    if (requestLimiter) {
      if (requestLimiter.isLockedOut(ip)) {
        return fail(429, 'RATE_LIMITED', 'Too many pairing requests; try again later.', requestLimiter.getRetryAfterSeconds(ip) ?? undefined);
      }
      requestLimiter.recordFailure(ip); // every request spends budget
    }
    if (typeof body !== 'object' || body === null) return fail(400, 'INVALID_MODE', 'Body must be a JSON object');
    const b = body as Record<string, unknown>;
    if (!isPlayerTier(b.tier)) return fail(400, 'INVALID_MODE', "tier must be 'browser' or 'app'");
    if (b.playerId !== undefined && !isValidPlayerId(b.playerId)) {
      return fail(400, 'INVALID_MODE', 'playerId must be a lowercase slug of 1-32 characters');
    }
    if (b.name !== undefined && typeof b.name !== 'string') return fail(400, 'INVALID_MODE', 'name must be a string');
    const suggestedName = b.name === undefined ? null : sanitizePlayerName(b.name);
    if (byRequestId.size >= maxPending) return fail(503, 'RATE_LIMITED', 'Too many pending pairing requests; try again later.');

    const explicitId = typeof b.playerId === 'string' ? b.playerId : null;
    const pending: PendingRequest = {
      requestId: randomBytes(16).toString('base64url'),
      code: newCode(),
      playerId: explicitId ?? generateId(suggestedName),
      tier: b.tier,
      suggestedName,
      expiresAt: now() + PAIRING_CODE_TTL_MS,
      token: null,
    };
    byRequestId.set(pending.requestId, pending);
    byCode.set(pending.code!, pending);
    return {
      ok: true,
      response: { code: pending.code!, requestId: pending.requestId, playerId: pending.playerId, expiresAt: pending.expiresAt },
    };
  }

  function status(requestId: unknown): PairStatusResponse {
    sweep();
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) return { status: 'expired' };
    const p = byRequestId.get(requestId);
    if (!p) return { status: 'expired' };
    if (p.token === null) return { status: 'pending' };
    // Delivered exactly once.
    byRequestId.delete(requestId);
    const token = p.token;
    p.token = null;
    return { status: 'paired', playerId: p.playerId, token };
  }

  function adminPair(body: unknown, ip: string): { ok: true; record: PairedPlayerRecord; replaced: boolean } | PairingFailure {
    sweep();
    if (typeof body !== 'object' || body === null) return fail(400, 'INVALID_MODE', 'Body must be a JSON object');
    const b = body as Record<string, unknown>;
    if (typeof b.code !== 'string' || !CODE_PATTERN.test(b.code)) {
      return fail(400, 'INVALID_MODE', `code must be ${PAIRING_CODE_LENGTH} digits`);
    }
    if (b.replace !== undefined && typeof b.replace !== 'boolean') return fail(400, 'INVALID_MODE', 'replace must be a boolean');
    if (b.name !== undefined && typeof b.name !== 'string') return fail(400, 'INVALID_MODE', 'name must be a string');
    if (codeLimiter.isLockedOut(ip)) {
      return fail(429, 'RATE_LIMITED', 'Too many wrong pairing codes; try again later.', codeLimiter.getRetryAfterSeconds(ip) ?? undefined);
    }
    const p = byCode.get(b.code);
    if (!p) {
      codeLimiter.recordFailure(ip);
      return fail(404, 'PAIRING_CODE_INVALID', 'No pending player with that code (it may have expired or been used)');
    }
    const exists = registry.has(p.playerId);
    if (exists && b.replace !== true) {
      return fail(409, 'PLAYER_ID_TAKEN', `A player with id '${p.playerId}' is already paired. Choose Replace to swap the hardware.`);
    }
    const name = (typeof b.name === 'string' ? sanitizePlayerName(b.name) : null) ?? p.suggestedName ?? p.playerId;
    const { record, token } = registry.pair({ id: p.playerId, name, tier: p.tier });
    codeLimiter.recordSuccess(ip);
    byCode.delete(b.code);
    p.code = null;
    p.token = token;
    // The player has one more TTL to collect its token.
    p.expiresAt = now() + PAIRING_CODE_TTL_MS;
    deps.onPaired?.(record, { replaced: exists });
    return { ok: true, record, replaced: exists };
  }

  return { request, status, adminPair, pendingCount: () => byRequestId.size };
}

export type PairingService = ReturnType<typeof createPairingService>;
