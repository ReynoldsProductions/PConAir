import { describe, expect, it } from 'vitest';
import {
  formatPlayerOutputId,
  isValidPlayerId,
  parsePlayerOutputId,
  slugifyPlayerId,
} from '../src/shared/players';
import { createStateStore } from '../src/main/state';

describe('player ids', () => {
  it('accepts lowercase slugs up to 32 chars', () => {
    expect(isValidPlayerId('lectern')).toBe(true);
    expect(isValidPlayerId('pi5-lobby-2')).toBe(true);
    expect(isValidPlayerId('a')).toBe(true);
    expect(isValidPlayerId('a'.repeat(32))).toBe(true);
  });

  it('rejects anything else', () => {
    for (const bad of ['', 'Lectern', '-x', 'x-', 'a b', 'a:b', 'a'.repeat(33), 'é', null, 3]) {
      expect(isValidPlayerId(bad)).toBe(false);
    }
  });

  it('slugifies hostnames', () => {
    expect(slugifyPlayerId('Lobby-Pi5.local')).toBe('lobby-pi5-local');
    expect(slugifyPlayerId('  ***  ')).toBeNull();
    expect(slugifyPlayerId('x'.repeat(31) + '-yy')).toBe('x'.repeat(31));
  });
});

describe('player output addresses', () => {
  it('round-trips', () => {
    expect(formatPlayerOutputId('lectern', 0)).toBe('player:lectern:0');
    expect(parsePlayerOutputId('player:lectern:1')).toEqual({ playerId: 'lectern', outputIndex: 1 });
  });

  it('rejects malformed values', () => {
    for (const bad of ['obs', '12345', 'player:', 'player:lectern', 'player::0', 'player:Lectern:0', 'player:lectern:8', 'player:lectern:01', 'player:lectern:-1', null]) {
      expect(parsePlayerOutputId(bad)).toBeNull();
    }
  });
});

describe('players state', () => {
  it('starts empty', () => {
    expect(createStateStore().getState().players).toEqual({});
  });
});

describe('GET /api/status hides player addresses', () => {
  it('blanks address but keeps the rest of PlayerInfo', async () => {
    const { createFullServer } = await import('./_test-server');
    const request = (await import('supertest')).default;
    const store = createStateStore();
    store.setState({ players: { lectern: { id: 'lectern', name: 'Lectern', tier: 'browser', status: 'online', address: '100.64.1.2', rttMs: 3, lastSeenAt: 1, appVersion: null, outputs: [] } } });
    const srv = createFullServer({ store, operatorPin: '1234', adminPin: 'supersecret', port: 0 });
    await srv.listen();
    try {
      const res = await request(srv.app).get('/api/status');
      expect(res.status).toBe(200);
      expect(res.body.players.lectern.address).toBe('');
      expect(res.body.players.lectern.name).toBe('Lectern');
      expect(store.getState().players.lectern.address).toBe('100.64.1.2');
    } finally {
      await srv.close();
    }
  });
});
