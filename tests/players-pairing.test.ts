// Spec 25 §3.4 — pairing codes: 6 digits, 10-minute TTL, single use, rate-limited.
import { describe, it, expect, beforeEach } from 'vitest';
import { createPairingService, type PairingService } from '../src/main/players/pairing';
import { createPlayerRegistry, createMemoryPlayerPersistence, type PlayerRegistry } from '../src/main/players/registry';
import { createFailureLimiter } from '../src/main/auth';
import { PAIRING_CODE_TTL_MS } from '../src/shared/players';

const IP = '10.0.0.5';

describe('pairing service', () => {
  let now: number;
  let registry: PlayerRegistry;
  let pairing: PairingService;
  let paired: Array<{ id: string; replaced: boolean }>;

  beforeEach(() => {
    now = 1_000_000;
    registry = createPlayerRegistry(createMemoryPlayerPersistence(), { now: () => now });
    paired = [];
    pairing = createPairingService({
      registry,
      now: () => now,
      onPaired: (record, info) => paired.push({ id: record.id, replaced: info.replaced }),
    });
  });

  function request(body: unknown, ip = IP) {
    const r = pairing.request(body, ip);
    if (!r.ok) throw new Error(`request failed: ${r.code}`);
    return r.response;
  }

  it('issues a 6-digit code with a 10-minute expiry', () => {
    const res = request({ playerId: 'lectern', tier: 'browser', name: 'Lectern' });
    expect(res.code).toMatch(/^\d{6}$/);
    expect(res.requestId).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(res.playerId).toBe('lectern');
    expect(res.expiresAt).toBe(now + PAIRING_CODE_TTL_MS);
    expect(pairing.status(res.requestId)).toEqual({ status: 'pending' });
  });

  it('validates the request body', () => {
    for (const bad of [null, 'x', {}, { tier: 'device' }, { tier: 'browser', playerId: 'Bad Id' }, { tier: 'browser', name: 5 }]) {
      const r = pairing.request(bad, IP);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(400);
    }
  });

  it('generates an id from the name, else a random one, avoiding taken ids', () => {
    expect(request({ tier: 'browser', name: 'Lobby Pi.local' }).playerId).toBe('lobby-pi-local');
    const random = request({ tier: 'browser' }).playerId;
    expect(random).toMatch(/^player-[a-z0-9]+$/);
    registry.pair({ id: 'stage', name: 'Stage', tier: 'browser' });
    const generated = request({ tier: 'browser', name: 'Stage' }).playerId;
    expect(generated).not.toBe('stage');
    expect(generated.startsWith('stage-')).toBe(true);
  });

  it('accepts a request for an already-paired id (the admin decides)', () => {
    registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    expect(request({ playerId: 'lectern', tier: 'browser' }).playerId).toBe('lectern');
  });

  it('admin pairing delivers the token exactly once', () => {
    const res = request({ playerId: 'lectern', tier: 'browser' });
    const r = pairing.adminPair({ code: res.code, name: 'FOH Lectern' }, IP);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record).toMatchObject({ id: 'lectern', name: 'FOH Lectern', tier: 'browser' });
    expect(paired).toEqual([{ id: 'lectern', replaced: false }]);

    const st = pairing.status(res.requestId);
    expect(st.status).toBe('paired');
    if (st.status !== 'paired') throw new Error('unreachable');
    expect(registry.verifyToken(st.token)?.id).toBe('lectern');
    // Second read: gone.
    expect(pairing.status(res.requestId)).toEqual({ status: 'expired' });
  });

  it('a code is single use', () => {
    const res = request({ playerId: 'a', tier: 'browser' });
    expect(pairing.adminPair({ code: res.code, name: 'A' }, IP).ok).toBe(true);
    const again = pairing.adminPair({ code: res.code, name: 'A' }, IP);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.status).toBe(404);
  });

  it('an expired code is refused and its request reports expired', () => {
    const res = request({ playerId: 'a', tier: 'browser' });
    now += PAIRING_CODE_TTL_MS + 1;
    const r = pairing.adminPair({ code: res.code, name: 'A' }, IP);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('PAIRING_CODE_INVALID');
    expect(pairing.status(res.requestId)).toEqual({ status: 'expired' });
    expect(registry.has('a')).toBe(false);
  });

  it('unknown and malformed request ids read as expired', () => {
    expect(pairing.status('nope')).toEqual({ status: 'expired' });
    expect(pairing.status(undefined)).toEqual({ status: 'expired' });
  });

  it('refuses an already-paired id without replace, and keeps the code usable', () => {
    const old = registry.pair({ id: 'lectern', name: 'Old', tier: 'browser' });
    const res = request({ playerId: 'lectern', tier: 'browser' });
    const r = pairing.adminPair({ code: res.code, name: 'New' }, IP);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(409);
      expect(r.code).toBe('PLAYER_ID_TAKEN');
    }
    expect(registry.verifyToken(old.token)?.id).toBe('lectern');
    expect(pairing.status(res.requestId)).toEqual({ status: 'pending' });

    const replaced = pairing.adminPair({ code: res.code, name: 'New', replace: true }, IP);
    expect(replaced.ok).toBe(true);
    expect(registry.verifyToken(old.token)).toBeNull();
    expect(paired).toEqual([{ id: 'lectern', replaced: true }]);
  });

  it('validates the admin body', () => {
    for (const bad of [null, {}, { code: '12345' }, { code: 'abcdef' }, { code: 123456 }, { code: '123456', replace: 'yes' }]) {
      const r = pairing.adminPair(bad, IP);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(400);
    }
  });

  it('locks out an address after repeated wrong codes', () => {
    const res = request({ playerId: 'a', tier: 'browser' });
    const wrong = res.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = pairing.adminPair({ code: wrong, name: 'A' }, IP);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(404);
    }
    const blocked = pairing.adminPair({ code: res.code, name: 'A' }, IP);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.status).toBe(429);
    // Another address is unaffected.
    expect(pairing.adminPair({ code: res.code, name: 'A' }, '10.0.0.9').ok).toBe(true);
  });

  it('rate-limits code requests per address', () => {
    const limited = createPairingService({
      registry,
      now: () => now,
      requestLimiter: createFailureLimiter({ maxFailures: 3, windowMs: 60_000, lockoutMs: 60_000, now: () => now }),
    });
    for (let i = 0; i < 3; i++) expect(limited.request({ tier: 'browser' }, IP).ok).toBe(true);
    const r = limited.request({ tier: 'browser' }, IP);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(429);
      expect(r.code).toBe('RATE_LIMITED');
    }
    expect(limited.request({ tier: 'browser' }, '10.0.0.77').ok).toBe(true);
    now += 61_000;
    expect(limited.request({ tier: 'browser' }, IP).ok).toBe(true);
  });

  it('caps the number of pending requests', () => {
    const capped = createPairingService({ registry, now: () => now, maxPending: 2 });
    expect(capped.request({ tier: 'browser' }, '1.1.1.1').ok).toBe(true);
    expect(capped.request({ tier: 'browser' }, '1.1.1.2').ok).toBe(true);
    const r = capped.request({ tier: 'browser' }, '1.1.1.3');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(503);
    now += PAIRING_CODE_TTL_MS + 1; // expired entries are swept
    expect(capped.request({ tier: 'browser' }, '1.1.1.3').ok).toBe(true);
  });

  it('pending codes are unique', () => {
    const codes = new Set<string>();
    const big = createPairingService({ registry, now: () => now, maxPending: 500, requestLimiter: null });
    for (let i = 0; i < 300; i++) {
      const r = big.request({ tier: 'browser' }, IP);
      if (!r.ok) throw new Error(r.code);
      codes.add(r.response.code);
    }
    expect(codes.size).toBe(300);
  });
});
