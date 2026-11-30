// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { playerOutputOptions, fillOutputSelect } from '../src/renderer/shared/player-outputs';
import type { PlayerInfo } from '../src/shared/players';

function player(id: string, name: string, status: PlayerInfo['status'], labels: string[]): PlayerInfo {
  return {
    id, name, tier: 'app', status, address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
    outputs: labels.map((label, index) => ({ index, label, width: 1, height: 1, fps: null, refreshHz: null, showing: null })),
  };
}

const players = {
  wall: player('wall', 'Wall', 'offline', ['HDMI-1']),
  lectern: player('lectern', 'Lectern', 'online', ['HDMI-1', 'HDMI-2']),
  fresh: player('fresh', 'Fresh', 'online', []),
};

describe('playerOutputOptions', () => {
  it('lists every output as player:<id>:<n>, sorted by name, offline flagged', () => {
    expect(playerOutputOptions(players)).toEqual([
      { value: 'player:fresh:0', label: 'Fresh — Output 0', offline: false },
      { value: 'player:lectern:0', label: 'Lectern — HDMI-1', offline: false },
      { value: 'player:lectern:1', label: 'Lectern — HDMI-2', offline: false },
      { value: 'player:wall:0', label: 'Wall — HDMI-1 (offline)', offline: true },
    ]);
  });
});

describe('fillOutputSelect', () => {
  it('keeps the current value selected, greys offline options, and preserves foreign values', () => {
    const select = document.createElement('select');
    fillOutputSelect(select, players, 'player:wall:0');
    expect(select.value).toBe('player:wall:0');
    const wall = [...select.options].find((o) => o.value === 'player:wall:0')!;
    expect(wall.style.color).not.toBe('');
    expect(select.options[0].value).toBe('');

    fillOutputSelect(select, players, 'display-2');
    expect(select.value).toBe('display-2');
    fillOutputSelect(select, players, null);
    expect(select.value).toBe('');
  });
});
