import { describe, it, expect } from 'vitest';
import {
  playerVariableDefinitions,
  playerVariableValues,
  playerIdsSnapshot,
} from '../packages/companion-module-pconair/src/players';
import { buildFeedbacks } from '../packages/companion-module-pconair/src/feedbacks';
import type { PcoState } from '../packages/companion-module-pconair/src/client';

const players = {
  lectern: {
    id: 'lectern', name: 'Lectern', status: 'online',
    outputs: [{ index: 0, showing: '/render/l3?bg=black' }, { index: 1, showing: null }],
  },
  wall: { id: 'wall', name: 'Wall', status: 'offline', outputs: [] },
} as unknown as NonNullable<PcoState['players']>;

describe('companion players', () => {
  it('defines status and showing variables per paired player', () => {
    expect(playerVariableDefinitions(players).map((d) => d.variableId)).toEqual([
      'player_lectern_status', 'player_lectern_showing', 'player_wall_status', 'player_wall_showing',
    ]);
    expect(playerVariableDefinitions(players)[0].name).toContain('Lectern');
  });

  it('computes values; idle outputs read "idle"', () => {
    expect(playerVariableValues(players)).toEqual({
      player_lectern_status: 'online',
      player_lectern_showing: '/render/l3?bg=black, idle',
      player_wall_status: 'offline',
      player_wall_showing: 'idle',
    });
  });

  it('snapshot changes only when the set of players or names changes', () => {
    const a = playerIdsSnapshot(players);
    expect(playerIdsSnapshot({ ...players, lectern: { ...players.lectern, status: 'offline' } })).toBe(a);
    expect(playerIdsSnapshot({ wall: players.wall })).not.toBe(a);
  });

  it('player_online feedback follows status; degraded counts as online', async () => {
    let app: Partial<PcoState> = { players };
    const fb = buildFeedbacks(() => app, () => true).player_online as {
      callback: (f: { options: Record<string, unknown> }, c: unknown) => Promise<boolean>
    };
    const ctx = { parseVariablesInString: async (s: string) => s };
    expect(await fb.callback({ options: { player: 'lectern' } }, ctx)).toBe(true);
    expect(await fb.callback({ options: { player: 'wall' } }, ctx)).toBe(false);
    expect(await fb.callback({ options: { player: 'ghost' } }, ctx)).toBe(false);
    app = { players: { lectern: { ...players.lectern, status: 'degraded' } } as never };
    expect(await fb.callback({ options: { player: 'lectern' } }, ctx)).toBe(true);
  });
});
