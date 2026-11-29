import { describe, it, expect } from 'vitest';
import { createStateStore } from '../src/main/state';
import { validatePlayerClaim, applyClaim, listClaims } from '../src/main/players/claims';
import type { PlayerInfo } from '../src/shared/players';

function player(id: string, outputs = [0]): PlayerInfo {
  return {
    id, name: id, tier: 'app', status: 'offline', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
    outputs: outputs.map((index) => ({ index, label: `HDMI-${index}`, width: 1920, height: 1080, fps: null, refreshHz: null, showing: null })),
  };
}

function stateWith(players: PlayerInfo[]) {
  const store = createStateStore();
  store.setState({ players: Object.fromEntries(players.map((p) => [p.id, p])) });
  return store.getState();
}

describe('validatePlayerClaim', () => {
  const s = stateWith([player('lectern', [0, 1])]);
  it('passes non-player outputs through', () => {
    expect(validatePlayerClaim(s, 'display-1')).toBeNull();
    expect(validatePlayerClaim(s, 'obs')).toBeNull();
  });
  it('accepts known outputs, offline included', () => {
    expect(validatePlayerClaim(s, 'player:lectern:1')).toBeNull();
  });
  it('accepts index 0 for a player with no known outputs', () => {
    expect(validatePlayerClaim(stateWith([player('x', [])]), 'player:x:0')).toBeNull();
  });
  it('rejects malformed, unpaired and unknown output', () => {
    expect(validatePlayerClaim(s, 'player:lectern')).toMatch(/player/i);
    expect(validatePlayerClaim(s, 'player:nobody:0')).toMatch(/not paired/i);
    expect(validatePlayerClaim(s, 'player:lectern:5')).toMatch(/output/i);
  });
});

describe('applyClaim', () => {
  it('clears a previous claim on the same player output across kinds', () => {
    const store = createStateStore();
    store.setState({ players: { lectern: player('lectern') } });
    let r = applyClaim(store.getState(), { kind: 'render', type: 'l3' }, 'player:lectern:0');
    store.setState(r.patch);
    r = applyClaim(store.getState(), { kind: 'prompter' }, 'player:lectern:0');
    store.setState(r.patch);
    expect(r.replaced).toEqual(['l3']);
    expect(store.getState().renderOutputs.l3.claimedOutput).toBeNull();
    r = applyClaim(store.getState(), { kind: 'package', packageId: 'hoops', renderId: 'scorebug' }, 'player:lectern:0');
    store.setState(r.patch);
    expect(r.replaced).toEqual(['prompter']);
    expect(store.getState().prompter.claimedOutput).toBeNull();
    r = applyClaim(store.getState(), { kind: 'render', type: 'url' }, 'player:lectern:0');
    store.setState(r.patch);
    expect(r.replaced).toEqual(['package:hoops/scorebug']);
    expect(store.getState().packageOutputs).toEqual({});
    expect(listClaims(store.getState())).toEqual([
      { target: { kind: 'render', type: 'url' }, output: 'player:lectern:0' },
    ]);
  });

  it('does not replace local display claims', () => {
    const store = createStateStore();
    store.setState(applyClaim(store.getState(), { kind: 'render', type: 'l3' }, 'display-1').patch);
    const r = applyClaim(store.getState(), { kind: 'render', type: 'url' }, 'display-1');
    expect(r.replaced).toEqual([]);
    expect(r.conflicts).toEqual(['l3']);
  });

  it('null releases a claim', () => {
    const store = createStateStore();
    store.setState(applyClaim(store.getState(), { kind: 'package', packageId: 'a', renderId: 'b' }, 'display-1').patch);
    store.setState(applyClaim(store.getState(), { kind: 'package', packageId: 'a', renderId: 'b' }, null).patch);
    expect(store.getState().packageOutputs).toEqual({});
  });
});
