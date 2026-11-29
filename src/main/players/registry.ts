// Spec 25 §3.4 — paired players. Persisted in the show-independent app
// settings (never in a show profile, so an exported profile carries no device
// credentials). Records are frozen snapshots; every change replaces them.

import type { PlayerTier } from '../../shared/players';
import { isValidPlayerId } from '../../shared/players';
import { generatePlayerToken, hashPlayerToken, isPlayerTokenHash, isWellFormedPlayerToken, playerTokenMatches } from './tokens';

export interface PairedPlayerRecord {
  id: string;
  name: string;
  tier: PlayerTier;
  /** `sha256:<hex>` of the device token; the token itself is never stored. */
  tokenHash: string;
  pairedAt: number;
}

export interface PlayerRegistryPersistence {
  load(): unknown;
  save(records: PairedPlayerRecord[]): void;
}

export const PLAYER_NAME_MAX = 64;
const TIERS: ReadonlySet<string> = new Set<PlayerTier>(['browser', 'app']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isPlayerTier(v: unknown): v is PlayerTier {
  return typeof v === 'string' && TIERS.has(v);
}

/** Trimmed display name, 1–64 chars, no control characters; null if unusable. */
export function sanitizePlayerName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > PLAYER_NAME_MAX || CONTROL_CHARS.test(name)) return null;
  return name;
}

function parseRecord(v: unknown): PairedPlayerRecord | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const name = sanitizePlayerName(o.name);
  if (!isValidPlayerId(o.id) || name === null || !isPlayerTier(o.tier) || !isPlayerTokenHash(o.tokenHash)) return null;
  if (typeof o.pairedAt !== 'number' || !Number.isFinite(o.pairedAt)) return null;
  return Object.freeze({ id: o.id, name, tier: o.tier, tokenHash: o.tokenHash, pairedAt: o.pairedAt });
}

/** Tolerant parse: malformed entries and duplicate ids are dropped. */
export function parsePairedPlayerRecords(raw: unknown): PairedPlayerRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PairedPlayerRecord[] = [];
  for (const entry of raw) {
    const rec = parseRecord(entry);
    if (!rec || seen.has(rec.id)) continue;
    seen.add(rec.id);
    out.push(rec);
  }
  return out;
}

export function createMemoryPlayerPersistence(initial: unknown = []): PlayerRegistryPersistence {
  let stored: unknown = initial;
  return {
    load: () => stored,
    save: (records) => {
      stored = records.map((r) => ({ ...r }));
    },
  };
}

export interface PlayerRegistryOptions {
  now?: () => number;
}

export function createPlayerRegistry(persistence: PlayerRegistryPersistence, opts: PlayerRegistryOptions = {}) {
  const now = opts.now ?? Date.now;
  let records: readonly PairedPlayerRecord[] = Object.freeze(parsePairedPlayerRecords(persistence.load()));

  function commit(next: PairedPlayerRecord[]): void {
    records = Object.freeze(next);
    persistence.save([...records]);
  }

  function get(id: string): PairedPlayerRecord | null {
    return records.find((r) => r.id === id) ?? null;
  }

  /** Create or replace (hardware swap): a new token either way; the old one stops working. */
  function pair(input: { id: string; name: string; tier: PlayerTier }): { record: PairedPlayerRecord; token: string } {
    const name = sanitizePlayerName(input.name);
    if (!isValidPlayerId(input.id) || name === null || !isPlayerTier(input.tier)) {
      throw new Error('invalid player record');
    }
    const token = generatePlayerToken();
    const record: PairedPlayerRecord = Object.freeze({
      id: input.id,
      name,
      tier: input.tier,
      tokenHash: hashPlayerToken(token),
      pairedAt: now(),
    });
    commit([...records.filter((r) => r.id !== input.id), record]);
    return { record, token };
  }

  function rename(id: string, rawName: string): PairedPlayerRecord | null {
    const name = sanitizePlayerName(rawName);
    const existing = get(id);
    if (!existing || name === null) return null;
    const next = Object.freeze({ ...existing, name });
    commit(records.map((r) => (r.id === id ? next : r)));
    return next;
  }

  function revoke(id: string): boolean {
    if (!get(id)) return false;
    commit(records.filter((r) => r.id !== id));
    return true;
  }

  /** The record whose token this is, or null. Checks every record (no early exit) in constant time each. */
  function verifyToken(token: unknown): PairedPlayerRecord | null {
    if (!isWellFormedPlayerToken(token)) return null;
    let match: PairedPlayerRecord | null = null;
    for (const r of records) {
      if (playerTokenMatches(token, r.tokenHash)) match = r;
    }
    return match;
  }

  return {
    list: (): readonly PairedPlayerRecord[] => records,
    get,
    has: (id: string): boolean => get(id) !== null,
    pair,
    rename,
    revoke,
    verifyToken,
  };
}

export type PlayerRegistry = ReturnType<typeof createPlayerRegistry>;
