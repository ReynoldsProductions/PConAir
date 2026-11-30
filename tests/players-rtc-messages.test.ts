// Spec 25 §3.12 phase 2: strict parsing of the WebRTC signalling messages on
// the player socket and the publisher socket, and of the admin stream settings.
import { describe, it, expect } from 'vitest';
import {
  MAX_SDP_CHARS,
  MAX_CANDIDATE_CHARS,
  parseIceServers,
  parsePlayerStreamSettings,
  parsePublisherMsg,
  parseRtcCandidate,
  peerKey,
  parsePeerKey,
} from '../src/main/players/rtc-messages';
import { parsePlayerMsg } from '../src/main/players/messages';
import { DEFAULT_PLAYER_STREAM_SETTINGS } from '../src/shared/players';

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
const CAND = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 };
const known = new Set([0]);

describe('player rtc messages', () => {
  it('accepts a well-formed rtc_answer for a known output', () => {
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP }, known)).toEqual({
      type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP,
    });
  });

  it('rejects rtc messages before hello, for unknown outputs, bad stream ids and oversize or binary-ish sdp', () => {
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP }, null)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 1, streamId: 'slides-a', sdp: SDP }, known)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'Slides A', sdp: SDP }, known)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: '' }, known)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: 'x'.repeat(MAX_SDP_CHARS + 1) }, known)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: 'v=0\u0000' }, known)).toBeNull();
    expect(parsePlayerMsg({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: 42 }, known)).toBeNull();
  });

  it('accepts trickle ICE candidates and end-of-candidates, rejects junk candidates', () => {
    expect(parsePlayerMsg({ type: 'rtc_ice', index: 0, streamId: 'url-b', candidate: CAND }, known)).toEqual({
      type: 'rtc_ice', index: 0, streamId: 'url-b', candidate: CAND,
    });
    expect(parsePlayerMsg({ type: 'rtc_ice', index: 0, streamId: 'url-b', candidate: null }, known)).toEqual({
      type: 'rtc_ice', index: 0, streamId: 'url-b', candidate: null,
    });
    expect(parsePlayerMsg({ type: 'rtc_ice', index: 0, streamId: 'url-b' }, known)).toBeNull();
    expect(parseRtcCandidate({ ...CAND, candidate: 'x'.repeat(MAX_CANDIDATE_CHARS + 1) })).toBeUndefined();
    expect(parseRtcCandidate({ ...CAND, candidate: 'a\nb' })).toBeUndefined();
    expect(parseRtcCandidate({ ...CAND, sdpMLineIndex: -1 })).toBeUndefined();
    expect(parseRtcCandidate({ ...CAND, sdpMid: 5 })).toBeUndefined();
    // missing optional fields normalise to null; extra keys are not copied
    expect(parseRtcCandidate({ candidate: 'candidate:1', extra: 'x' })).toEqual({ candidate: 'candidate:1', sdpMid: null, sdpMLineIndex: null });
  });

  it('heartbeat may carry received video, validated', () => {
    const hb = (received: unknown) => parsePlayerMsg({ type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: 'stream:slides-a', received }] }, known);
    expect(hb({ width: 1920, height: 1080, fps: 29.5 })).toEqual({
      type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: 'stream:slides-a', received: { width: 1920, height: 1080, fps: 29.5 } }],
    });
    expect(hb(null)).toMatchObject({ outputs: [{ received: null }] });
    expect(hb({ width: -1, height: 1080, fps: 30 })).toBeNull();
    expect(hb({ width: 1920, height: 1080, fps: 'fast' })).toBeNull();
    // absent stays absent (phase 1 players)
    expect(parsePlayerMsg({ type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: null }] }, known)).toEqual({
      type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: null }],
    });
  });
});

describe('peer keys', () => {
  it('round-trips and rejects malformed keys', () => {
    expect(peerKey('lectern', 0)).toBe('lectern:0');
    expect(parsePeerKey('lectern:0')).toEqual({ playerId: 'lectern', outputIndex: 0 });
    expect(parsePeerKey('lectern')).toBeNull();
    expect(parsePeerKey('Lectern:0')).toBeNull();
    expect(parsePeerKey('lectern:9')).toBeNull();
    expect(parsePeerKey(7)).toBeNull();
  });
});

describe('publisher messages', () => {
  it('parses each publisher message type', () => {
    expect(parsePublisherMsg({ type: 'pub_hello' })).toEqual({ type: 'pub_hello' });
    expect(parsePublisherMsg({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null })).toEqual({
      type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null,
    });
    expect(parsePublisherMsg({ type: 'stream_status', streamId: 'slides-a', live: false, error: 'capture failed' })).toEqual({
      type: 'stream_status', streamId: 'slides-a', live: false, width: null, height: null, error: 'capture failed',
    });
    expect(parsePublisherMsg({ type: 'rtc_offer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP })).toEqual({
      type: 'rtc_offer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP,
    });
    expect(parsePublisherMsg({ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: CAND })).toMatchObject({ candidate: CAND });
    expect(parsePublisherMsg({
      type: 'stream_stats',
      streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 812.4 }] }],
    })).toEqual({
      type: 'stream_stats',
      streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 812.4 }] }],
    });
  });

  it('rejects malformed publisher messages', () => {
    expect(parsePublisherMsg(null)).toBeNull();
    expect(parsePublisherMsg({ type: 'capture', streamId: 'slides-a', sourceId: 'x' })).toBeNull(); // host → publisher only
    expect(parsePublisherMsg({ type: 'rtc_offer', peer: 'nope', streamId: 'slides-a', sdp: SDP })).toBeNull();
    expect(parsePublisherMsg({ type: 'stream_status', streamId: 'slides-a', live: 'yes' })).toBeNull();
    expect(parsePublisherMsg({ type: 'stream_stats', streams: 'x' })).toBeNull();
    expect(parsePublisherMsg({ type: 'stream_stats', streams: new Array(17).fill({ streamId: 'a', width: null, height: null, fps: null, peers: [] }) })).toBeNull();
    expect(parsePublisherMsg({ type: 'stream_stats', streams: [{ streamId: 'a', width: null, height: null, fps: null, peers: [{ peer: 'x', state: 'connected', kbps: 1 }] }] })).toBeNull();
  });
});

describe('ICE servers and stream settings', () => {
  it('keeps only stun:/turn:/turns: servers with string credentials', () => {
    expect(parseIceServers([
      { urls: 'turn:turn.example.net:3478', username: 'u', credential: 'p' },
      { urls: ['stun:stun.example.net', 'turns:turn.example.net:5349'] },
      { urls: 'http://evil.example' },
      { urls: 'turn:x', username: 5 },
      'junk',
    ])).toEqual([
      { urls: 'turn:turn.example.net:3478', username: 'u', credential: 'p' },
      { urls: ['stun:stun.example.net', 'turns:turn.example.net:5349'] },
    ]);
    expect(parseIceServers(undefined)).toEqual([]);
    expect(parseIceServers(new Array(20).fill({ urls: 'stun:a' }))).toHaveLength(8);
  });

  it('defaults and clamps stream settings', () => {
    expect(parsePlayerStreamSettings(undefined)).toEqual(DEFAULT_PLAYER_STREAM_SETTINGS);
    expect(parsePlayerStreamSettings({ enabled: false, maxBitrateKbps: 1_000_000, fps: 0, maxDirectPeers: 2.5, iceServers: [] })).toEqual({
      enabled: false, maxBitrateKbps: 50_000, fps: 1, maxDirectPeers: 4, iceServers: [],
    });
    expect(parsePlayerStreamSettings({ maxDirectPeers: 2 })).toMatchObject({ enabled: true, maxDirectPeers: 2 });
  });
});
