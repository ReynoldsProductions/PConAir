// Spec 25 §3.12 phase 2, end to end on the integrated server with real
// sockets: a stand-in publisher on `/ws?publisher=1` and a player on
// `/ws?player=1`. Slides claimed for the player switch from the snapshot to
// the host stream once the capture is live, and offer/answer/ICE relay through
// the hub. (Real media between two real Chromium pages: docs/network-players.md.)
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { PLAYER_WS_PROTOCOL, PUBLISHER_WS_PROTOCOL } from '../src/shared/players';
import type { AppState } from '../src/shared/types';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const HELLO = { type: 'hello', tier: 'browser', outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }] };
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';

function open(port: number, query: string, protocols: string[] = []): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`, protocols);
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', () => { ws.terminate(); resolve(null); });
    ws.on('error', () => resolve(null));
  });
}

function inbox(ws: WebSocket) {
  const msgs: any[] = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(String(raw))));
  return {
    all: msgs,
    async next(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const i = msgs.findIndex(pred);
        if (i >= 0) return msgs.splice(i, 1)[0];
        if (Date.now() > deadline) throw new Error('timed out; have ' + JSON.stringify(msgs.map((m) => m.type)));
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

async function login(app: any, role: 'admin' | 'operator'): Promise<string> {
  const res = await request(app).post(`/auth/${role}`).send({ pin: role === 'admin' ? PINS.adminPin : PINS.operatorPin });
  return res.headers['set-cookie'][0].split(';')[0];
}

describe('host streams end to end', () => {
  let srv: ReturnType<typeof createFullServer>;
  let store: StateStore;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    store = createStateStore();
    const settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-stream-')), 'app-settings.json');
    srv = createFullServer({ store, ...PINS, port: 0, appSettingsFile: settingsFile });
    await srv.listen();
    port = (srv.httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await srv.close();
  });

  it('serves the publisher page to loopback and refuses a publisher socket without the secret', async () => {
    const page = await request(srv.app).get('/player/publisher');
    expect(page.status).toBe(200);
    expect(page.text).toContain('PConAirPublisher');
    expect(page.text).not.toContain(srv.streams.secret);
    const tunnel = await request(srv.app).get('/player/publisher').set('cf-connecting-ip', '1.2.3.4');
    expect(tunnel.status).toBe(404);
    expect(await open(port, 'publisher=1', [PUBLISHER_WS_PROTOCOL, `tok.${'x'.repeat(43)}`])).toBeNull();
    expect(await open(port, 'publisher=1')).toBeNull();
    expect(await open(port, 'publisher=1&render=1', [PUBLISHER_WS_PROTOCOL, `tok.${srv.streams.secret}`])).toBeNull();
  });

  it('slides claimed for a player: snapshot → stream when live, with signalling relayed both ways', async () => {
    const { token } = srv.players.registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' });
    srv.players.hub.syncPaired();
    srv.streams.setCaptureProvider({ mediaSourceId: (r) => `src:${r.streamId}` });

    const pubWs = await open(port, 'publisher=1', [PUBLISHER_WS_PROTOCOL, `tok.${srv.streams.secret}`]);
    expect(pubWs).not.toBeNull();
    sockets.push(pubWs!);
    const pub = inbox(pubWs!);
    pubWs!.send(JSON.stringify({ type: 'pub_hello' }));
    const cfg = await pub.next((m) => m.type === 'pub_config');
    expect(cfg).toMatchObject({ maxBitrateKbps: 6000, fps: 30, iceServers: [] });
    // the publisher socket receives no app state
    expect(pub.all.find((m) => m.type === 'state' || m.type === 'state_patch')).toBeUndefined();

    const playerWs = await open(port, 'player=1', [PLAYER_WS_PROTOCOL, `tok.${token}`]);
    sockets.push(playerWs!);
    const box = inbox(playerWs!);
    playerWs!.send(JSON.stringify(HELLO));
    await box.next((m) => m.type === 'assign');

    store.setState({ slides: { deckId: 'deck1', isLoading: false } as AppState['slides'] });
    const op = await login(srv.app, 'operator');
    expect((await request(srv.app).post('/api/render/slides/output').set('Cookie', op).send({ output: 'player:lectern:0' })).status).toBe(200);
    const snap = await box.next((m) => m.type === 'assign' && m.kind === 'page');
    expect(snap.url).toMatch(/^\/render\/slides/);

    const capture = await pub.next((m) => m.type === 'capture');
    expect(capture).toEqual({ type: 'capture', streamId: 'slides-a', sourceId: 'src:slides-a' });
    pubWs!.send(JSON.stringify({ type: 'stream_status', streamId: 'slides-a', live: true, width: 1920, height: 1080, error: null }));

    const streamAssign = await box.next((m) => m.type === 'assign' && m.kind === 'stream');
    expect(streamAssign).toEqual({ type: 'assign', index: 0, url: null, kind: 'stream', streamId: 'slides-a' });
    const want = await pub.next((m) => m.type === 'peer_want');
    expect(want).toEqual({ type: 'peer_want', peer: 'lectern:0', streamId: 'slides-a' });

    pubWs!.send(JSON.stringify({ type: 'rtc_offer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP }));
    expect(await box.next((m) => m.type === 'rtc_offer')).toEqual({ type: 'rtc_offer', index: 0, streamId: 'slides-a', sdp: SDP, iceServers: [] });
    playerWs!.send(JSON.stringify({ type: 'rtc_answer', index: 0, streamId: 'slides-a', sdp: SDP }));
    expect(await pub.next((m) => m.type === 'rtc_answer')).toEqual({ type: 'rtc_answer', peer: 'lectern:0', streamId: 'slides-a', sdp: SDP });
    const cand = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    playerWs!.send(JSON.stringify({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: cand }));
    expect(await pub.next((m) => m.type === 'rtc_ice')).toEqual({ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: cand });
    pubWs!.send(JSON.stringify({ type: 'rtc_ice', peer: 'lectern:0', streamId: 'slides-a', candidate: null }));
    expect(await box.next((m) => m.type === 'rtc_ice')).toEqual({ type: 'rtc_ice', index: 0, streamId: 'slides-a', candidate: null });

    // Health: stream, peers, received video
    pubWs!.send(JSON.stringify({ type: 'stream_stats', streams: [{ streamId: 'slides-a', width: 1920, height: 1080, fps: 30, peers: [{ peer: 'lectern:0', state: 'connected', kbps: 850 }] }] }));
    playerWs!.send(JSON.stringify({ type: 'heartbeat', seq: 1, outputs: [{ index: 0, fps: 30, showing: 'stream:slides-a', received: { width: 1920, height: 1080, fps: 29.7 } }] }));
    await expect.poll(() => store.getState().hostStreams.streams['slides-a']?.peers).toBe(1);
    const admin = await login(srv.app, 'admin');
    const health = await request(srv.app).get('/api/health').set('Cookie', admin);
    expect(health.body.streams).toMatchObject({
      enabled: true, publisherConnected: true, maxDirectPeers: 4,
      list: [{ id: 'slides-a', live: true, peers: 1, bitrateKbps: 850 }], warnings: [],
    });
    await expect.poll(async () => (await request(srv.app).get('/api/health').set('Cookie', admin)).body.players[0].outputs[0])
      .toMatchObject({ assigned: 'stream:slides-a', received: { width: 1920, height: 1080, fps: 29.7 } });

    // The publisher goes away: the output falls back to the snapshot.
    pubWs!.close();
    expect(await box.next((m) => m.type === 'assign' && m.kind === 'page')).toMatchObject({ url: expect.stringMatching(/^\/render\/slides/) });
  });

  it('stream settings: masked credentials on GET, kept on a round-trip PATCH, applied to state', async () => {
    const admin = await login(srv.app, 'admin');
    const put = await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({
      playerStreams: { maxDirectPeers: 2, maxBitrateKbps: 3000, iceServers: [{ urls: 'turn:coturn.example:3478', username: 'pc', credential: 'hunter2' }] },
    });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain('hunter2');
    expect(put.body.playerStreams).toMatchObject({ enabled: true, maxDirectPeers: 2, maxBitrateKbps: 3000, iceServers: [{ urls: 'turn:coturn.example:3478', username: 'pc', hasCredential: true }] });
    expect(store.getState().hostStreams).toMatchObject({ maxDirectPeers: 2, maxBitrateKbps: 3000 });
    expect(JSON.stringify(store.getState())).not.toContain('hunter2');

    const got = await request(srv.app).get('/api/app-settings').set('Cookie', admin);
    // round-trip the masked list (no credential): the stored one is kept
    await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ playerStreams: { enabled: false, iceServers: got.body.playerStreams.iceServers } });
    const after = await request(srv.app).get('/api/app-settings').set('Cookie', admin);
    expect(after.body.playerStreams).toMatchObject({ enabled: false, iceServers: [{ hasCredential: true }] });
    expect(store.getState().hostStreams.enabled).toBe(false);
  });
});
