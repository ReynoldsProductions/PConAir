// Spec 25 §3.12 item 1: a saved WebRTC source claims a player output through
// the same claims model as every other content type.
import { describe, it, expect } from 'vitest';
import { createStateStore } from '../src/main/state';
import { applyClaim, listClaims, describeTarget } from '../src/main/players/claims';
import { computePlayerAssignments } from '../src/main/players/assignments';
import type { PlayerInfo } from '../src/shared/players';

function player(id: string): PlayerInfo {
  return {
    id, name: id, tier: 'browser', status: 'online', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
    outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, fps: null, refreshHz: null, showing: null }],
  };
}

function setup() {
  const store = createStateStore();
  store.setState({
    players: { lectern: player('lectern') },
    webrtcAllowedOrigins: ['https://vdo.ninja'],
    webrtcSources: [
      { id: 's1', name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1' },
      { id: 's2', name: 'Evil', url: 'https://evil.example/?view=x' },
    ],
  });
  const claim = (target: Parameters<typeof applyClaim>[1], out: string | null) =>
    store.setState(applyClaim(store.getState(), target, out).patch);
  return { store, claim };
}

describe('source claims', () => {
  it('lists and describes a source claim', () => {
    const { store, claim } = setup();
    claim({ kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    expect(store.getState().sourceOutputs).toEqual({ s1: 'player:lectern:0' });
    expect(listClaims(store.getState())).toEqual([{ target: { kind: 'source', sourceId: 's1' }, output: 'player:lectern:0' }]);
    expect(describeTarget({ kind: 'source', sourceId: 's1' })).toBe('source:s1');
  });

  it('one output shows one thing, across sources and other content', () => {
    const { store, claim } = setup();
    claim({ kind: 'render', type: 'l3' }, 'player:lectern:0');
    const r = applyClaim(store.getState(), { kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    expect(r.replaced).toEqual(['l3']);
    store.setState(r.patch);
    expect(store.getState().renderOutputs.l3.claimedOutput).toBeNull();
    // and back: l3 displaces the source
    const back = applyClaim(store.getState(), { kind: 'render', type: 'l3' }, 'player:lectern:0');
    expect(back.replaced).toEqual(['source:s1']);
    store.setState(back.patch);
    expect(store.getState().sourceOutputs).toEqual({});
  });

  it('null releases', () => {
    const { store, claim } = setup();
    claim({ kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    claim({ kind: 'source', sourceId: 's1' }, null);
    expect(store.getState().sourceOutputs).toEqual({});
  });
});

describe('source assignments', () => {
  it('derives a webrtc-link assignment with cleanoutput and noaudio added', () => {
    const { store, claim } = setup();
    claim({ kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    expect(computePlayerAssignments(store.getState()).get('lectern')![0].assignment).toEqual({
      kind: 'webrtc-link',
      url: 'https://vdo.ninja/?view=cam1&cleanoutput&noaudio',
    });
  });

  it('shows nothing for a source whose origin is not allowed, or that was deleted', () => {
    const { store, claim } = setup();
    claim({ kind: 'source', sourceId: 's2' }, 'player:lectern:0');
    expect(computePlayerAssignments(store.getState()).get('lectern')![0].assignment).toBeNull();
    claim({ kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    store.setState({ webrtcSources: [] });
    expect(computePlayerAssignments(store.getState()).get('lectern')![0].assignment).toBeNull();
  });

  it('follows the allowlist when it changes', () => {
    const { store, claim } = setup();
    claim({ kind: 'source', sourceId: 's1' }, 'player:lectern:0');
    store.setState({ webrtcAllowedOrigins: [] });
    expect(computePlayerAssignments(store.getState()).get('lectern')![0].assignment).toBeNull();
  });
});
