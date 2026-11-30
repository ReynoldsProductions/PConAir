// Spec 25 §3.12 phase 2: Slides and URL claimed for a player output become a
// host stream when one is live, with the snapshot page as the fallback, and a
// cap on direct peers.
import { describe, it, expect, vi } from 'vitest';
import { createStateStore } from '../src/main/state';
import { applyClaim } from '../src/main/players/claims';
import { computePlayerAssignments, streamCapOverflow, watchPlayerAssignments } from '../src/main/players/assignments';
import { desiredCaptures, streamForContent } from '../src/main/players/stream-sources';
import type { PlayerHub } from '../src/main/players/types';
import type { AppState } from '../src/shared/types';
import type { HostStreamInfo, PlayerInfo } from '../src/shared/players';

function player(id: string, outputs = [0]): PlayerInfo {
  return {
    id, name: id, tier: 'browser', status: 'online', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
    outputs: outputs.map((index) => ({ index, label: 'Browser', width: 1920, height: 1080, fps: null, refreshHz: null, showing: null })),
  };
}

function live(id: string, isLive = true): HostStreamInfo {
  const [source, inst] = id.split('-');
  return {
    id, source: source as 'slides' | 'url', instance: inst.toUpperCase() as 'A' | 'B', live: isLive,
    width: 1920, height: 1080, fps: 30, peers: 0, bitrateKbps: null, error: null,
  };
}

function setup() {
  const store = createStateStore();
  store.setState({ players: { lectern: player('lectern'), wall: player('wall'), lobby: player('lobby') } });
  const claim = (target: Parameters<typeof applyClaim>[1], out: string | null) =>
    store.setState(applyClaim(store.getState(), target, out).patch);
  const streams = (list: HostStreamInfo[], extra: Partial<AppState['hostStreams']> = {}) =>
    store.setState({ hostStreams: { ...store.getState().hostStreams, ...extra, streams: Object.fromEntries(list.map((s) => [s.id, s])) } });
  const at = (id: string) => computePlayerAssignments(store.getState()).get(id)![0].assignment;
  return { store, claim, streams, at };
}

describe('stream assignments', () => {
  it('slides on a player output streams the active instance when it is live', () => {
    const { claim, streams, at } = setup();
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    expect(at('lectern')).toEqual({ kind: 'page', url: '/render/slides?bg=opaque' }); // nothing live yet: snapshot
    streams([live('slides-a')]);
    expect(at('lectern')).toEqual({ kind: 'stream', url: null, streamId: 'slides-a' });
  });

  it('follows an A/B swap only once the new instance is live (no gap through the snapshot)', () => {
    const { store, claim, streams, at } = setup();
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    streams([live('slides-a')]);
    store.setState({ abState: { ...store.getState().abState, activeInstance: 'B' } });
    expect(at('lectern')).toEqual({ kind: 'stream', url: null, streamId: 'slides-a' });
    streams([live('slides-a'), live('slides-b')]);
    expect(at('lectern')).toEqual({ kind: 'stream', url: null, streamId: 'slides-b' });
  });

  it('url streams its own instance; a stream that is not live is not assigned', () => {
    const { claim, streams, at } = setup();
    claim({ kind: 'render', type: 'url' }, 'player:wall:0');
    streams([live('url-a', false), live('slides-a')]);
    expect(at('wall')).toEqual({ kind: 'page', url: '/render/url?bg=opaque' });
    streams([live('url-a')]);
    expect(at('wall')).toEqual({ kind: 'stream', url: null, streamId: 'url-a' });
  });

  it('streaming disabled keeps the snapshot even with a live stream; other content is unaffected', () => {
    const { claim, streams, at } = setup();
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    claim({ kind: 'render', type: 'l3' }, 'player:wall:0');
    streams([live('slides-a')], { enabled: false });
    expect(at('lectern')).toEqual({ kind: 'page', url: '/render/slides?bg=opaque' });
    expect(at('wall')).toEqual({ kind: 'page', url: '/render/l3?bg=transparent' });
  });

  it('caps direct peers: outputs beyond the cap get the snapshot, in a stable order, and are reported', () => {
    const { claim, streams, at, store } = setup();
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    claim({ kind: 'render', type: 'url' }, 'player:wall:0');
    streams([live('slides-a'), live('url-a')], { maxDirectPeers: 1 });
    // claims are listed slides before url, so slides keeps the peer
    expect(at('lectern')).toEqual({ kind: 'stream', url: null, streamId: 'slides-a' });
    expect(at('wall')).toEqual({ kind: 'page', url: '/render/url?bg=opaque' });
    expect(streamCapOverflow(store.getState())).toEqual(['player:wall:0']);
    streams([live('slides-a'), live('url-a')], { maxDirectPeers: 4 });
    expect(streamCapOverflow(store.getState())).toEqual([]);
  });

  it('watchPlayerAssignments pushes the switch from snapshot to stream', () => {
    const { store, claim, streams } = setup();
    const hub: PlayerHub = { assign: vi.fn(), identify: vi.fn(), reload: vi.fn(), revoke: vi.fn(), isOnline: () => true, pairedIds: () => [] };
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    const stop = watchPlayerAssignments(store, hub);
    streams([live('slides-a')]);
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, { kind: 'stream', url: null, streamId: 'slides-a' });
    streams([]);
    expect(hub.assign).toHaveBeenLastCalledWith('lectern', 0, { kind: 'page', url: '/render/slides?bg=opaque' });
    stop();
  });
});

describe('desiredCaptures', () => {
  function base() {
    const { store, claim } = setup();
    store.setState({
      slides: { ...(store.getState().slides ?? {}), deckId: 'deck1', isLoading: false } as AppState['slides'],
      abState: { ...store.getState().abState, instanceA: { ...store.getState().abState.instanceA, url: 'https://example.com/', isLoading: false } },
    });
    return { store, claim };
  }

  it('captures only content claimed for a player output, on the active instance', () => {
    const { store, claim } = base();
    expect(desiredCaptures(store.getState())).toEqual([]);
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    expect(desiredCaptures(store.getState())).toEqual([{ streamId: 'slides-a', source: 'slides', instance: 'A' }]);
    claim({ kind: 'render', type: 'url' }, 'player:wall:0');
    expect(desiredCaptures(store.getState()).map((d) => d.streamId)).toEqual(['slides-a', 'url-a']);
    // a local display claim doesn't need a capture
    claim({ kind: 'render', type: 'url' }, 'display-1');
    expect(desiredCaptures(store.getState()).map((d) => d.streamId)).toEqual(['slides-a']);
  });

  it('nothing to capture without a deck, while loading, with no url, or with streaming off', () => {
    const { store, claim } = base();
    claim({ kind: 'render', type: 'slides' }, 'player:lectern:0');
    claim({ kind: 'render', type: 'url' }, 'player:wall:0');
    store.setState({ abState: { ...store.getState().abState, activeInstance: 'B' } }); // B has no url
    expect(desiredCaptures(store.getState()).map((d) => d.streamId)).toEqual(['slides-b']);
    store.setState({ slides: { ...store.getState().slides!, isLoading: true } });
    expect(desiredCaptures(store.getState())).toEqual([]);
    store.setState({ slides: { ...store.getState().slides!, isLoading: false }, hostStreams: { ...store.getState().hostStreams, enabled: false } });
    expect(desiredCaptures(store.getState())).toEqual([]);
  });

  it('streamForContent prefers the active instance and falls back to the other live one', () => {
    const { store } = base();
    const s = store.getState();
    const withStreams = (ids: string[]): AppState => ({ ...s, hostStreams: { ...s.hostStreams, streams: Object.fromEntries(ids.map((i) => [i, live(i)])) } });
    expect(streamForContent(withStreams([]), 'slides')).toBeNull();
    expect(streamForContent(withStreams(['slides-b']), 'slides')).toBe('slides-b');
    expect(streamForContent(withStreams(['slides-a', 'slides-b']), 'slides')).toBe('slides-a');
    expect(streamForContent(withStreams(['slides-a']), 'l3' as never)).toBeNull();
  });
});
