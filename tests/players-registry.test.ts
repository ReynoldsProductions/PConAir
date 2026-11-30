// Spec 25 §3.4 — device tokens and the paired-player registry.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  generatePlayerToken,
  hashPlayerToken,
  playerTokenMatches,
  extractPlayerToken,
  selectSubprotocol,
  isPlayerTokenHash,
} from '../src/main/players/tokens';
import {
  createPlayerRegistry,
  createMemoryPlayerPersistence,
  parsePairedPlayerRecords,
  sanitizePlayerName,
} from '../src/main/players/registry';
import { loadAppSettings, saveAppSettings, DEFAULT_APP_SETTINGS } from '../src/main/app-settings';
import { PLAYER_WS_PROTOCOL } from '../src/shared/players';

describe('device tokens', () => {
  it('are 32 random bytes, base64url', () => {
    const a = generatePlayerToken();
    const b = generatePlayerToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it('hash is not the token and matches only the right token', () => {
    const t = generatePlayerToken();
    const h = hashPlayerToken(t);
    expect(h).not.toContain(t);
    expect(isPlayerTokenHash(h)).toBe(true);
    expect(playerTokenMatches(t, h)).toBe(true);
    expect(playerTokenMatches(generatePlayerToken(), h)).toBe(false);
    expect(playerTokenMatches('', h)).toBe(false);
    expect(playerTokenMatches(t, 'garbage')).toBe(false);
  });

  it('extracts the token from the subprotocol header only alongside the player protocol', () => {
    const t = generatePlayerToken();
    expect(extractPlayerToken(`${PLAYER_WS_PROTOCOL}, tok.${t}`)).toBe(t);
    expect(extractPlayerToken(`tok.${t}, ${PLAYER_WS_PROTOCOL}`)).toBe(t);
    expect(extractPlayerToken(`tok.${t}`)).toBeNull(); // player protocol missing
    expect(extractPlayerToken(`other, tok.${t}`)).toBeNull();
    expect(extractPlayerToken(PLAYER_WS_PROTOCOL)).toBeNull(); // no token
    expect(extractPlayerToken(undefined)).toBeNull();
    expect(extractPlayerToken(`${PLAYER_WS_PROTOCOL}, tok.short`)).toBeNull();
    // Two tokens is ambiguous: refuse.
    expect(extractPlayerToken(`${PLAYER_WS_PROTOCOL}, tok.${t}, tok.${generatePlayerToken()}`)).toBeNull();
  });

  it('never selects a token as the negotiated subprotocol', () => {
    const t = generatePlayerToken();
    expect(selectSubprotocol(new Set([`tok.${t}`, PLAYER_WS_PROTOCOL]))).toBe(PLAYER_WS_PROTOCOL);
    expect(selectSubprotocol(new Set([`tok.${t}`]))).toBe(false);
    expect(selectSubprotocol(new Set(['chat']))).toBe('chat');
  });
});

describe('player names', () => {
  it('trims, caps length and rejects control characters', () => {
    expect(sanitizePlayerName('  Lectern  ')).toBe('Lectern');
    expect(sanitizePlayerName('')).toBeNull();
    expect(sanitizePlayerName('a\u0000b')).toBeNull();
    expect(sanitizePlayerName(42)).toBeNull();
    expect(sanitizePlayerName('x'.repeat(65))).toBeNull();
    expect(sanitizePlayerName('x'.repeat(64))).toBe('x'.repeat(64));
  });
});

describe('player registry', () => {
  it('pairs, verifies, renames and revokes', () => {
    const persistence = createMemoryPlayerPersistence();
    const reg = createPlayerRegistry(persistence, { now: () => 1000 });
    const { record, token } = reg.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    expect(record).toEqual({ id: 'lectern', name: 'Lectern', tier: 'browser', tokenHash: hashPlayerToken(token), pairedAt: 1000 });
    expect(reg.verifyToken(token)?.id).toBe('lectern');
    expect(reg.verifyToken(generatePlayerToken())).toBeNull();
    expect(reg.verifyToken('nope')).toBeNull();
    expect(reg.verifyToken(undefined)).toBeNull();

    // Persisted, but never the plaintext token.
    expect(JSON.stringify(persistence.load())).not.toContain(token);

    expect(reg.rename('lectern', 'FOH lectern')?.name).toBe('FOH lectern');
    expect(reg.rename('ghost', 'x')).toBeNull();
    expect(reg.verifyToken(token)?.name).toBe('FOH lectern');

    expect(reg.revoke('lectern')).toBe(true);
    expect(reg.revoke('lectern')).toBe(false);
    expect(reg.verifyToken(token)).toBeNull();
    expect(reg.has('lectern')).toBe(false);
  });

  it('re-pairing (replace) keeps the id but invalidates the old token', () => {
    const reg = createPlayerRegistry(createMemoryPlayerPersistence());
    const first = reg.pair({ id: 'lobby', name: 'Lobby', tier: 'browser' });
    const second = reg.pair({ id: 'lobby', name: 'Lobby 2', tier: 'app' });
    expect(reg.verifyToken(first.token)).toBeNull();
    expect(reg.verifyToken(second.token)?.id).toBe('lobby');
    expect(reg.list()).toHaveLength(1);
    expect(reg.get('lobby')?.tier).toBe('app');
  });

  it('records are immutable snapshots', () => {
    const reg = createPlayerRegistry(createMemoryPlayerPersistence());
    reg.pair({ id: 'a', name: 'A', tier: 'browser' });
    const before = reg.get('a')!;
    reg.rename('a', 'B');
    expect(before.name).toBe('A');
    expect(Object.isFrozen(before)).toBe(true);
  });

  it('reloads from persistence and drops malformed entries', () => {
    const good = { id: 'ok', name: 'Ok', tier: 'browser', tokenHash: hashPlayerToken(generatePlayerToken()), pairedAt: 5 };
    const raw = [
      good,
      { ...good, id: 'Bad Id' },
      { ...good, id: 'b', tokenHash: 'plaintext' },
      { ...good, id: 'c', tier: 'device' },
      { ...good, id: 'd', name: '' },
      { ...good, id: 'ok' }, // duplicate id
      null,
      'x',
    ];
    expect(parsePairedPlayerRecords(raw)).toEqual([good]);
    expect(parsePairedPlayerRecords('nope')).toEqual([]);
    const reg = createPlayerRegistry(createMemoryPlayerPersistence(raw));
    expect(reg.list().map((r) => r.id)).toEqual(['ok']);
  });
});

describe('app settings: players', () => {
  function tmpFile(): string {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-players-')), 'app-settings.json');
  }

  it('defaults: no players, tunnel access off', () => {
    expect(DEFAULT_APP_SETTINGS.players).toEqual([]);
    expect(DEFAULT_APP_SETTINGS.allowPlayersViaTunnel).toBe(false);
    const s = loadAppSettings(tmpFile());
    expect(s.players).toEqual([]);
    expect(s.allowPlayersViaTunnel).toBe(false);
  });

  it('round-trips paired players and the tunnel flag', () => {
    const file = tmpFile();
    const rec = { id: 'lectern', name: 'Lectern', tier: 'browser' as const, tokenHash: hashPlayerToken(generatePlayerToken()), pairedAt: 9 };
    saveAppSettings(file, { players: [rec], allowPlayersViaTunnel: true });
    const s = loadAppSettings(file);
    expect(s.players).toEqual([rec]);
    expect(s.allowPlayersViaTunnel).toBe(true);
  });

  it('a bad players patch keeps the stored list', () => {
    const file = tmpFile();
    const rec = { id: 'a', name: 'A', tier: 'app' as const, tokenHash: hashPlayerToken(generatePlayerToken()), pairedAt: 1 };
    saveAppSettings(file, { players: [rec] });
    saveAppSettings(file, { players: 'junk' as unknown as [] });
    expect(loadAppSettings(file).players).toEqual([rec]);
  });

  it('registry persistence through app settings survives a reload', () => {
    const file = tmpFile();
    const persistence = {
      load: () => loadAppSettings(file).players,
      save: (players: ReturnType<typeof parsePairedPlayerRecords>) => {
        saveAppSettings(file, { players });
      },
    };
    const reg = createPlayerRegistry(persistence);
    const { token } = reg.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    expect(fs.readFileSync(file, 'utf-8')).not.toContain(token);
    const reloaded = createPlayerRegistry(persistence);
    expect(reloaded.verifyToken(token)?.id).toBe('lectern');
  });
});
