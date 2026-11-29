import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import type { Session } from '../shared/types';

export interface AuthConfig {
  /** Plaintext pins (development / first boot). */
  operatorPin?: string;
  adminPin?: string;
  /** Bcrypt hashes from show profile (preferred when profiles are enabled). */
  operatorPinHash?: string;
  adminPinHash?: string;
  operatorSessionMs: number;
  adminSessionMs: number;
  maxFailures: number;
  /** Sliding window for counting failures (ms). */
  failureWindowMs: number;
  lockoutMs: number;
}

interface IpAuthState {
  /** Timestamps of failed attempts within the sliding window. */
  failureTimes: number[];
  lockedUntil: number | null;
}

function resolvePinHashes(config: AuthConfig): { operatorHash: string; adminHash: string } {
  if (config.operatorPinHash && config.adminPinHash) {
    return { operatorHash: config.operatorPinHash, adminHash: config.adminPinHash };
  }
  if (config.operatorPin && config.adminPin) {
    return {
      operatorHash: bcrypt.hashSync(config.operatorPin, 12),
      adminHash: bcrypt.hashSync(config.adminPin, 12),
    };
  }
  throw new Error('AuthConfig requires operatorPin+adminPin or operatorPinHash+adminPinHash');
}

function pruneFailures(rec: IpAuthState, now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  rec.failureTimes = rec.failureTimes.filter((t) => t > cutoff);
}

export interface FailureLimiterConfig {
  maxFailures: number;
  /** Sliding window for counting failures (ms). */
  windowMs: number;
  lockoutMs: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

/**
 * The PIN limiter: `maxFailures` within `windowMs` locks a key (an address)
 * out for `lockoutMs`. Exported so other unauthenticated surfaces (spec 25
 * pairing) can run their own instance without sharing the PIN lockout bucket.
 */
export function createFailureLimiter(config: FailureLimiterConfig) {
  const now = config.now ?? Date.now;
  const recs = new Map<string, IpAuthState>();

  function isLockedOut(key: string): boolean {
    const rec = recs.get(key);
    if (!rec || rec.lockedUntil === null) return false;
    if (now() < rec.lockedUntil) return true;
    recs.delete(key);
    return false;
  }

  function recordFailure(key: string): void {
    const t = now();
    let rec = recs.get(key);
    if (!rec) {
      rec = { failureTimes: [], lockedUntil: null };
      recs.set(key, rec);
    }
    if (rec.lockedUntil !== null && t < rec.lockedUntil) return;
    pruneFailures(rec, t, config.windowMs);
    rec.failureTimes.push(t);
    if (rec.failureTimes.length >= config.maxFailures) {
      rec.lockedUntil = t + config.lockoutMs;
      rec.failureTimes = [];
    }
  }

  function recordSuccess(key: string): void {
    recs.delete(key);
  }

  function getRemaining(key: string): number {
    if (isLockedOut(key)) return 0;
    const rec = recs.get(key);
    if (!rec) return config.maxFailures;
    pruneFailures(rec, now(), config.windowMs);
    return Math.max(0, config.maxFailures - rec.failureTimes.length);
  }

  function getRetryAfterSeconds(key: string): number | null {
    const rec = recs.get(key);
    if (!rec?.lockedUntil) return null;
    return Math.max(0, Math.ceil((rec.lockedUntil - now()) / 1000));
  }

  function getResetUnix(key: string): number | null {
    const rec = recs.get(key);
    if (!rec?.lockedUntil) return null;
    return Math.ceil(rec.lockedUntil / 1000);
  }

  return { isLockedOut, recordFailure, recordSuccess, getRemaining, getRetryAfterSeconds, getResetUnix };
}

export type FailureLimiter = ReturnType<typeof createFailureLimiter>;

export function createAuthManager(config: AuthConfig) {
  const { operatorHash, adminHash } = resolvePinHashes(config);
  const limiter = createFailureLimiter({
    maxFailures: config.maxFailures,
    windowMs: config.failureWindowMs,
    lockoutMs: config.lockoutMs,
  });

  const sessions = new Map<string, Session>();
  const isLockedOut = limiter.isLockedOut;
  const recordFailure = limiter.recordFailure;
  const recordSuccess = limiter.recordSuccess;

  async function createSession(
    role: 'operator' | 'admin',
    pin: string,
    ip: string
  ): Promise<Session | null> {
    if (isLockedOut(ip)) return null;

    const hash = role === 'operator' ? operatorHash : adminHash;
    const valid = await bcrypt.compare(pin, hash);

    if (!valid) {
      recordFailure(ip);
      return null;
    }

    recordSuccess(ip);
    const id = randomBytes(16).toString('base64');
    const now = Date.now();
    const durationMs =
      role === 'operator' ? config.operatorSessionMs : config.adminSessionMs;
    const session: Session = { id, role, createdAt: now, expiresAt: now + durationMs };
    sessions.set(id, session);
    return session;
  }

  function getSession(id: string): Session | null {
    const session = sessions.get(id);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      sessions.delete(id);
      return null;
    }
    return session;
  }

  function deleteSession(id: string): void {
    sessions.delete(id);
  }

  const getRemainingAttempts = limiter.getRemaining;
  const getRetryAfterSeconds = limiter.getRetryAfterSeconds;
  const getRateLimitResetUnix = limiter.getResetUnix;

  /** Creates a session without PIN verification — for trusted internal callers (Electron main process only). */
  function createTrustedSession(role: 'operator' | 'admin'): Session {
    const id = randomBytes(16).toString('base64');
    const now = Date.now();
    const durationMs = role === 'operator' ? config.operatorSessionMs : config.adminSessionMs;
    const session: Session = { id, role, createdAt: now, expiresAt: now + durationMs };
    sessions.set(id, session);
    return session;
  }

  async function verifyOperatorPin(pin: string): Promise<boolean> {
    return bcrypt.compare(pin, operatorHash);
  }

  async function verifyAdminPin(pin: string): Promise<boolean> {
    return bcrypt.compare(pin, adminHash);
  }

  /** Records a failed admin PIN attempt (unlock-admin) for rate limiting. */
  function recordAdminPinFailure(ip: string): void {
    recordFailure(ip);
  }

  /** Clears failure state after successful admin PIN verification outside createSession. */
  function recordAdminPinSuccess(ip: string): void {
    recordSuccess(ip);
  }

  return {
    createSession,
    createTrustedSession,
    getSession,
    deleteSession,
    isLockedOut,
    getRemainingAttempts,
    getRetryAfterSeconds,
    getRateLimitResetUnix,
    verifyOperatorPin,
    verifyAdminPin,
    recordAdminPinFailure,
    recordAdminPinSuccess,
  };
}

export type AuthManager = ReturnType<typeof createAuthManager>;
