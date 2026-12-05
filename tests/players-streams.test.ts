// Spec 25 §3.12 item 2 — the host-stream coordinator: which windows the
// publisher captures, which player outputs get a peer connection, and the
// signalling relay between the publisher socket and player sockets.
import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createStateStore, type StateStore } from '../src/main/state';
import { applyClaim } from '../src/main/players/claims';
import {
  createStreamCoordinator,
  extractPublisherSecret,
  PUBLISHER_MAX_MESSAGE_BYTES,
  STREAM_RELEASE_GRACE_MS,
  STREAM_CAPTURE_TIMEOUT_MS,
  type StreamCoordinator,
} from '../src/main/players/streams';
import {
  DEFAULT_PLAYER_STREAM_SETTINGS,
  PUBLISHER_WS_PROTOCOL,
  type HostMsg,
  type PlayerStreamSettings,
  type PublisherHostMsg,
} from '../src/shared/players';
import type { AppState } from '../src/shared/types';

class FakePub extends EventEmitter {
  readyState = 1;
  sent: PublisherHostMsg[] = [];
  closed: number | null = null;
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close(code?: number) { if (this.closed !== null) return; this.closed = code ?? 1000; this.readyState = 3; this.emit('close'); }
  terminate() { this.close(1006); }
  msg(o: unknown) { this.emit('message', Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)), false); }
  of<T extends PublisherHostMsg['type']>(t: T) { return this.sent.filter((m) => m.type === t) as Extract<PublisherHostMsg, { type: T }>[]; }
}

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const CAND = { candidate: 'candidate:1 1 udp 1 192.168.1.20 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };

describe('stream coordinator', () => {
  let now: number;
  let store: StateStore;
  let settings: PlayerStreamSettings;
  let toPlayers: Array<{ playerId: string; msg: HostMsg }>;
  let online: Set<string>;
  let sources: string[];
  let co: StreamCoordinator;

  beforeEach(() => {
    now = 1_000_000;
    store = createStateStore();
    settings = { ...DEFAULT_PLAYER_STREAM_SETTINGS, iceServers: [{ urls: 'turn:turn.example.net', username: 'u', credential: 'secret-cred' }] };
    toPlayers = [];
    online = new Set(['lectern', 'wall']);
    sources = [];
    co = createStreamCoordinator({
      store,
      getSettings: () => settings,
      sendToPlayer: (playerId, msg) => {
        if (!online.has(playerId)) return false;
        toPlayers.push({ playerId, msg });
        return true;
      },
      now: () => now,
      autoTick: false,
      secret: 'S'.repeat(43),
    });
    co.setCaptureProvider({ mediaSourceId: (req) => { sources.push(req.streamId); return `web-contents-media-stream://${req.streamId}`; } });
  });

  function deck() {
    store.setState({ slides: { deckId: 'deck1', isLoading: false } as AppState['slides'] });
  }
  function claimSlides(output: string | null = 'player:lectern:0') {
    store.setState(applyClaim(store.getState(), { kind: 'render', type: 'slides' }, output).patch);
  }
  function connect(): FakePub {
    const pub = new FakePub();
    co.attachPublisher(pub);
    pub.msg({ type: 'pub_hello' });
    return pub;
  }
  const streams = () => store.getState().hostStreams.streams;

  it('verifies the publisher secret from the subprotocol header only', () => {
    expect(extractPublisherSecret(`${PUBLISHER_WS_PROTOCOL}, tok.${'S'.repeat(43)}`)).toBe('S'.repeat(43));
    expect(extractPublisherSecret('tok.abc')).toBeNull();
    expect(co.verifyPublisherSecret(`${PUBLISHER_WS_PROTOCOL}, tok.${'S'.repeat(43)}`)).toBe(true);
    expect(co.verifyPublisherSecret(`${PUBLISHER_WS_PROTOCOL}, tok.${'T'.repeat(43)}`)).toBe(false);
    expect(co.verifyPublisherSecret(undefined)).toBe(false);
  });

  it('sends config on hello and captures a claimed slides deck with a fresh media source id', () => {
    const pub = connect();
    expect(pub.of('pub_config')[0]).toMatchObject({ maxBitrateKbps: 6000, fps: 30, maxWidth: 1920, maxHeight: 1080 });
    expect(pub.of('pub_config')[0].iceServers).toEqual(settings.iceServers);
    expect(store.getState().hostStreams.publisherConnected).toBe(true);
    deck();
    expect(pub.of('capture')).toEqual([]); // not claimed for a player
    claimSlides();
    expect(pub.of('capture')).toEqual([{ type: 'capture', streamId: 'slides-a', sourceId: 'web-contents-media-stream://slides-a' }]);
    expect(streams()['slides-a']).toMatchObject({ live: false, source: 'slides', instance: 'A' });
    // ICE credentials never reach AppState
    expect(JSON.stringify(store.getState())).not.toContain('secret-cred');
  });

  it('marks a stream live on status, then wants a peer for the assigned output and relays signalling both ways', () => {
    const pub = connect();
    deck(); claimSlides();
    co.onAssign('lectern', 0, 'slides-a'); // assignment arrives before the stream is live: no peer yet
    expect(pub.of('peer_want')).toEqual([]);
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    expect(streams()['slides-a']).toMatchObject({ live: true, width: 1920, height: 1080 });
    expect(pub.of('peer_want')).toEqual([{ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' }]);

    pub.msg({ type: 'rtc_offer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP });
    expect(toPlayers.at(-1)).toEqual({
      playerId: 'lectern',
      msg: { type: 'rtc_offer', index: 0, streamId: 'slides-a', sdp: SDP, iceServers: settings.iceServers },
    });
    pub.msg({ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: CAND });
    expect(toPlayers.at(-1)!.msg).toEqual({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: CAND });

    co.fromPlayer('lectern', { type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP });
    expect(pub.of('rtc_answer')).toEqual([{ type: 'rtc_answer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP }]);
    co.fromPlayer('lectern', { type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null });
    expect(pub.of('rtc_ice')).toEqual([{ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: null }]);
  });

  it('drops signalling that does not match the current assignment', () => {
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    co.onAssign('lectern', 0, 'slides-a');
    pub.msg({ type: 'rtc_offer', peer: 'wall:0', streamId: 'slides-a', sdp: SDP }); // not assigned
    pub.msg({ type: 'rtc_offer', peer: 'lectern:0', streamId: 'url-a', sdp: SDP }); // wrong stream
    expect(toPlayers).toEqual([]);
    co.fromPlayer('lectern', { type: 'rtc_answer', index: 0, streamId: 'slides-b', sdp: SDP });
    co.fromPlayer('wall', { type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP });
    expect(pub.of('rtc_answer')).toEqual([]);
  });

  it('peer_drop when the output is reassigned or the player goes away; renegotiate re-wants', () => {
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    co.onAssign('lectern', 0, 'slides-a');
    co.onAssign('lectern', 0, null);
    expect(pub.of('peer_drop')).toEqual([{ type: 'peer_drop', peer: 'lectern:0' }]);
    co.onAssign('lectern', 0, 'slides-a');
    co.renegotiate('lectern', 0);
    expect(pub.of('peer_want')).toHaveLength(3);
    co.onPlayerGone('lectern');
    expect(pub.of('peer_drop')).toHaveLength(2);
    co.renegotiate('lectern', 0); // no longer assigned: nothing
    expect(pub.of('peer_want')).toHaveLength(3);
  });

  it('enforces the direct-peer cap as a backstop', () => {
    settings = { ...settings, maxDirectPeers: 1 };
    co.applySettings();
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    co.onAssign('lectern', 0, 'slides-a');
    co.onAssign('wall', 0, 'slides-a');
    expect(pub.of('peer_want').map((m) => m.peer)).toEqual(['lectern:0']);
  });

  it('releases a capture only after a grace period, so an A/B swap overlaps', () => {
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    store.setState({ abState: { ...store.getState().abState, activeInstance: 'B' } });
    expect(pub.of('capture').map((m) => m.streamId)).toEqual(['slides-a', 'slides-b']);
    co.tick();
    expect(pub.of('release')).toEqual([]);
    expect(streams()['slides-a'].live).toBe(true);
    now += STREAM_RELEASE_GRACE_MS + 1;
    co.tick();
    expect(pub.of('release')).toEqual([{ type: 'release', streamId: 'slides-a' }]);
    expect(streams()['slides-a']).toBeUndefined();
  });

  it('keeps a capture that is wanted again inside the grace period', () => {
    const pub = connect();
    deck(); claimSlides();
    claimSlides(null);
    now += 1000; co.tick();
    claimSlides();
    now += STREAM_RELEASE_GRACE_MS; co.tick();
    expect(pub.of('release')).toEqual([]);
    expect(pub.of('capture')).toHaveLength(1);
  });

  it('retries a capture that failed or never answered', () => {
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: false, error: 'getUserMedia failed' });
    expect(streams()['slides-a']).toMatchObject({ live: false, error: 'getUserMedia failed' });
    co.tick();
    expect(pub.of('capture')).toHaveLength(1);
    now += 5000; co.tick();
    expect(pub.of('capture')).toHaveLength(2);
    now += STREAM_CAPTURE_TIMEOUT_MS + 1; co.tick(); // no status at all
    expect(streams()['slides-a'].error).toMatch(/no response/);
    now += 5000; co.tick();
    expect(pub.of('capture')).toHaveLength(3);
  });

  it('no capture without a provider source; streams go not-live when the publisher disconnects, and come back on reconnect', () => {
    co.setCaptureProvider({ mediaSourceId: () => null });
    let pub = connect();
    deck(); claimSlides();
    expect(pub.of('capture')).toEqual([]);
    co.setCaptureProvider({ mediaSourceId: (r) => `id-${r.streamId}` });
    expect(pub.of('capture')).toHaveLength(1);
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1280, height: 720, error: null });
    pub.close();
    expect(store.getState().hostStreams.publisherConnected).toBe(false);
    expect(streams()['slides-a']?.live ?? false).toBe(false);
    pub = connect();
    expect(pub.of('capture')).toEqual([{ type: 'capture', streamId: 'slides-a', sourceId: 'id-slides-a' }]);
  });

  it('a second publisher replaces the first; junk and oversize messages are dropped or close the socket', () => {
    const a = connect();
    const b = connect();
    expect(a.closed).not.toBeNull();
    expect(co.isPublisherSocket(b)).toBe(true);
    expect(co.isPublisherSocket(a)).toBe(true); // still recognised so it never gets broadcasts
    b.msg('not json');
    b.msg({ type: 'rtc_offer', peer: 'x', sdp: 1 });
    expect(b.closed).toBeNull();
    b.emit('message', Buffer.alloc(PUBLISHER_MAX_MESSAGE_BYTES + 1, 0x20), false);
    expect(b.closed).toBe(1009);
  });

  it('stats update peers and bitrate, throttled for minor changes', () => {
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    pub.msg({ type: 'stream_stats', streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 900 }] }] });
    expect(streams()['slides-a']).toMatchObject({ peers: 1, bitrateKbps: 900, fps: 30 }); // peer count change: published now
    pub.msg({ type: 'stream_stats', streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 120 }] }] });
    expect(streams()['slides-a'].bitrateKbps).toBe(900);
    now += 6000; co.tick();
    expect(streams()['slides-a'].bitrateKbps).toBe(120);
  });

  it('asks the provider for a fresh frame when a peer first reports connected (static slides)', () => {
    const refreshed: string[] = [];
    co.setCaptureProvider({ mediaSourceId: (r) => `id-${r.streamId}`, refresh: (r) => refreshed.push(r.streamId) });
    const pub = connect();
    deck(); claimSlides();
    pub.msg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null });
    co.onAssign('lectern', 0, 'slides-a');
    const stats = (state: string) => pub.msg({ type: 'stream_stats', streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state, kbps: 10 }] }] });
    stats('connecting');
    expect(refreshed).toEqual([]);
    stats('connected');
    stats('connected');
    expect(refreshed).toEqual(['slides-a']);
    co.renegotiate('lectern', 0); // a fresh peer connection connects again
    stats('connected');
    expect(refreshed).toEqual(['slides-a', 'slides-a']);
  });

  it('applySettings mirrors the non-secret settings into state and re-sends config', () => {
    const pub = connect();
    settings = { ...settings, enabled: false, maxBitrateKbps: 3000, maxDirectPeers: 2 };
    co.applySettings();
    expect(store.getState().hostStreams).toMatchObject({ enabled: false, maxBitrateKbps: 3000, maxDirectPeers: 2 });
    expect(pub.of('pub_config').at(-1)).toMatchObject({ maxBitrateKbps: 3000 });
  });
});
