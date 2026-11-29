import { describe, it, expect, vi } from 'vitest';
import { createStateStore } from '../src/main/state';
import { applyClaim } from '../src/main/players/claims';
import {
  computePlayerAssignments,
  createGetPlayerAssignments,
  watchPlayerAssignments,
} from '../src/main/players/assignments';
import type { PlayerHub } from '../src/main/players/types';
import type { PlayerInfo } from '../src/shared/players';

function player(id: string, outputs = [0]): PlayerInfo {
  return {
    id, name: id, tier: 'app', status: 'online', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
    outputs: outputs.map((index) => ({ index, label: `H${index}`, width: 1920, height: 1080, fps: null, refreshHz: null, showing: null })),
  };
}

function fakeHub(): PlayerHub & { assign: ReturnType<typeof vi.fn> } {
  return { assign: vi.fn(), identify: vi.fn(), reload: vi.fn(), revoke: vi.fn(), isOnline: () => true, pairedIds: () => [] };
}

function setup() {
  const store = createStateStore();
  store.setState({ players: { lectern: player('lectern', [0, 1]), wall: player('wall') } });
  const claim = (target: Parameters<typeof applyClaim>[1], out: string | null) =>
    store.setState(applyClaim(store.getState(), target, out).patch);
  return { store, claim };
}

describe('computePlayerAssignments', () => {
  it('lists every known output, idle by default', () => {
    const { store } = setup();
    const m = computePlayerAssignments(store.getState());
    expect(m.get('lectern')).toEqual([{ index: 0, assignment: null }, { index: 1, assignment: null }]);
    expect(m.get('wall')).toEqual([{ index: 0, assignment: null }]);
  });

  it('derives render urls from the type bg settings', () => {
    const { store, claim } = setup();
    claim({ kind: 'render', type: 'l3' }, 'player:lectern:0');
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:1');
    store.setState({ renderOutputs: { ...store.getState().renderOutputs, slides: { bg: 'chroma', chromaColor: '#00b140', claimedOutput: 'player:lectern:1' } } });
    const a = computePlayerAssignments(store.getState()).get('lectern')!;
    expect(a[0].assignment).toEqual({ kind: 'page', url: '/render/l3?bg=transparent' });
    expect(a[1].assignment).toEqual({ kind: 'page', url: '/render/slides?bg=chroma&chroma=%2300b140' });
  });

  it('derives prompter and package urls', () => {
    const { store, claim } = setup();
    claim({ kind: 'prompter' }, 'player:lectern:0');
    claim({ kind: 'package', packageId: 'hoops', renderId: 'score bug' }, 'player:wall:0');
    const m = computePlayerAssignments(store.getState());
    expect(m.get('lectern')![0].assignment).toEqual({ kind: 'page', url: '/prompter' });
    expect(m.get('wall')![0].assignment).toEqual({ kind: 'page', url: '/packages/hoops/render/score%20bug' });
  });

  it('ignores display claims and keeps claims on unknown outputs of offline-unlisted players', () => {
    const { store, claim } = setup();
    claim({ kind: 'render', type: 'url' }, 'display-1');
    store.setState({ renderOutputs: { ...store.getState().renderOutputs, url: { ...store.getState().renderOutputs.url, claimedOutput: 'player:gone:0' } } });
    const m = computePlayerAssignments(store.getState());
    expect(m.get('gone')).toEqual([{ index: 0, assignment: { kind: 'page', url: '/render/url?bg=opaque' } }]);
    expect(m.get('lectern')!.every((o) => o.assignment === null)).toBe(true);
  });

  it('GetPlayerAssignments reads live state; unknown player yields []', () => {
    const { store, claim } = setup();
    const get = createGetPlayerAssignments(store);
    expect(get('nobody')).toEqual([]);
    claim({ kind: 'prompter' }, 'player:wall:0');
    expect(get('wall')[0].assignment?.url).toBe('/prompter');
  });
});

describe('watchPlayerAssignments', () => {
  it('assigns only what changed, including clears, and stops on unsubscribe', () => {
    const { store, claim } = setup();
    const hub = fakeHub();
    const stop = watchPlayerAssignments(store, hub);
    expect(hub.assign).not.toHaveBeenCalled();

    claim({ kind: 'render', type: 'l3' }, 'player:lectern:0');
    expect(hub.assign).toHaveBeenCalledTimes(1);
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, { kind: 'page', url: '/render/l3?bg=transparent' });

    // unrelated state change: nothing
    store.setState({ currentUrl: 'https://x' });
    store.setState({ prompter: { ...store.getState().prompter, speed: 10 } });
    expect(hub.assign).toHaveBeenCalledTimes(1);

    // bg change reassigns
    store.setState({ renderOutputs: { ...store.getState().renderOutputs, l3: { ...store.getState().renderOutputs.l3, bg: 'black' } } });
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, { kind: 'page', url: '/render/l3?bg=black' });

    // replacement: prompter takes over l3's output
    claim({ kind: 'prompter' }, 'player:lectern:0');
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, { kind: 'page', url: '/prompter' });
    expect(hub.assign).toHaveBeenCalledTimes(3);

    // clear
    claim({ kind: 'prompter' }, null);
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, null);

    stop();
    claim({ kind: 'prompter' }, 'player:wall:0');
    expect(hub.assign).toHaveBeenCalledTimes(4);
  });

  it('clears an output whose player was removed', () => {
    const { store, claim } = setup();
    claim({ kind: 'prompter' }, 'player:wall:0');
    const hub = fakeHub();
    watchPlayerAssignments(store, hub);
    store.setState({ players: { lectern: player('lectern', [0, 1]) } });
    // claim still names wall:0; its url is unchanged, so nothing to do
    expect(hub.assign).not.toHaveBeenCalled();
    claim({ kind: 'prompter' }, null);
    expect(hub.assign).toHaveBeenLastCalledWith('wall', 0, null);
  });
});
