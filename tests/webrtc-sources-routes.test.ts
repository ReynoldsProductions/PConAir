// Spec 25 §3.12 item 1: named WebRTC sources over HTTP, the origin allowlist
// setting, claims, persistence in the show profile, and the per-request CSP.
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { loadProfile } from '../src/main/profiles/bootstrap';
import type { PlayerInfo } from '../src/shared/players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const lectern: PlayerInfo = {
  id: 'lectern', name: 'Lectern', tier: 'browser', status: 'offline', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
  outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, fps: null, refreshHz: null, showing: null }],
};

describe('webrtc sources over HTTP', () => {
  let store: StateStore;
  let srv: ReturnType<typeof createFullServer>;
  let admin: string;
  let op: string;

  beforeEach(async () => {
    store = createStateStore();
    store.setState({ players: { lectern } });
    const settings = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-wrtc-')), 'app-settings.json');
    srv = createFullServer({ store, ...PINS, appSettingsFile: settings });
    const a = await request(srv.app).post('/auth/admin').send({ pin: PINS.adminPin });
    admin = a.headers['set-cookie'][0].split(';')[0];
    const o = await request(srv.app).post('/auth/operator').send({ pin: PINS.operatorPin });
    op = o.headers['set-cookie'][0].split(';')[0];
  });

  const save = (body: unknown) => request(srv.app).post('/api/admin/webrtc-sources').set('Cookie', admin).send(body as object);

  it('gates management behind admin and listing behind operator', async () => {
    expect((await request(srv.app).get('/api/webrtc-sources')).status).toBe(401);
    expect((await request(srv.app).post('/api/admin/webrtc-sources').set('Cookie', op).send({ name: 'x', url: 'https://vdo.ninja/?view=a' })).status).toBe(403);
    expect((await request(srv.app).delete('/api/admin/webrtc-sources/x').set('Cookie', op)).status).toBe(403);
    expect((await request(srv.app).get('/api/webrtc-sources').set('Cookie', op)).status).toBe(200);
  });

  it('saves, lists, updates and deletes sources; mirrors them into state and the profile', async () => {
    const created = await save({ name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1' });
    const id = created.body.id as string;

    const list = await request(srv.app).get('/api/webrtc-sources').set('Cookie', op);
    expect(list.body.allowedOrigins).toEqual(['https://vdo.ninja']);
    expect(list.body.sources).toEqual([{ id, name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1', allowed: true }]);
    expect(store.getState().webrtcSources.map((s) => s.id)).toEqual([id]);
    expect(loadProfile(srv.profilePaths, srv.activeProfileId)!.webrtcSources).toEqual([
      { id, name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1' },
    ]);

    const updated = await save({ id, name: 'Cam One', url: 'https://vdo.ninja/?view=cam1b' });
    expect(updated.status).toBe(200);
    expect(store.getState().webrtcSources[0].name).toBe('Cam One');
    expect((await save({ id: 'nope', name: 'x', url: 'https://vdo.ninja/?view=a' })).status).toBe(404);

    expect((await request(srv.app).delete(`/api/admin/webrtc-sources/${id}`).set('Cookie', admin)).status).toBe(200);
    expect(store.getState().webrtcSources).toEqual([]);
    expect(loadProfile(srv.profilePaths, srv.activeProfileId)!.webrtcSources).toEqual([]);
    expect((await request(srv.app).delete(`/api/admin/webrtc-sources/${id}`).set('Cookie', admin)).status).toBe(404);
  });

  it('refuses a source whose origin is not allowed, or that is malformed', async () => {
    const bad = await save({ name: 'Evil', url: 'https://evil.example/?view=a' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('WEBRTC_ORIGIN_NOT_ALLOWED');
    expect((await save({ name: 'Plain', url: 'http://vdo.ninja/?view=a' })).status).toBe(400);
    expect((await save({ name: 'JS', url: 'javascript:alert(1)' })).body.error.code).toBe('INVALID_URL');
    expect((await save({ name: '', url: 'https://vdo.ninja/?view=a' })).status).toBe(400);
    expect((await save({ name: 'x' })).status).toBe(400);
    expect(store.getState().webrtcSources).toEqual([]);
  });

  it('manages the origin allowlist through app settings, and applies it to saves', async () => {
    const get = await request(srv.app).get('/api/app-settings').set('Cookie', admin);
    expect(get.body.webrtcAllowedOrigins).toEqual(['https://vdo.ninja']);

    const patch = (origins: unknown) => request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: origins });
    expect((await patch(['https://vdo.ninja', 'http://example.com'])).status).toBe(400);
    expect((await patch('nope')).status).toBe(400);
    const ok = await patch(['https://vdo.ninja/', 'http://192.168.1.22:8900']);
    expect(ok.status).toBe(200);
    expect(ok.body.webrtcAllowedOrigins).toEqual(['https://vdo.ninja', 'http://192.168.1.22:8900']);
    expect(store.getState().webrtcAllowedOrigins).toEqual(['https://vdo.ninja', 'http://192.168.1.22:8900']);

    expect((await save({ name: 'Local', url: 'http://192.168.1.22:8900/?view=x' })).status).toBe(201);
    expect((await save({ name: 'Other port', url: 'http://192.168.1.22:9000/?view=x' })).status).toBe(400);
  });

  it('claims a source for a player output, refuses disallowed sources, and releases on delete', async () => {
    const id = (await save({ name: 'Cam 1', url: 'https://vdo.ninja/?view=cam1' })).body.id as string;
    const claim = (output: unknown, sid = id) => request(srv.app).post(`/api/webrtc-sources/${sid}/output`).set('Cookie', op).send({ output });
    expect((await request(srv.app).post(`/api/webrtc-sources/${id}/output`).send({ output: 'player:lectern:0' })).status).toBe(401);

    expect((await claim('player:ghost:0')).status).toBe(400);
    expect((await claim('display-1')).status).toBe(400); // players only
    expect((await claim('player:lectern:0', 'nope')).status).toBe(404);

    const ok = await claim('player:lectern:0');
    expect(ok.status).toBe(200);
    expect(store.getState().sourceOutputs).toEqual({ [id]: 'player:lectern:0' });

    // one output shows one thing
    await request(srv.app).post('/api/prompter/output').set('Cookie', op).send({ output: 'player:lectern:0' });
    expect(store.getState().sourceOutputs).toEqual({});

    await claim('player:lectern:0');
    // allowlist shrinks: claiming is now refused
    await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: [] });
    expect((await claim('player:lectern:0')).body.error.code).toBe('WEBRTC_ORIGIN_NOT_ALLOWED');
    expect((await claim(null)).status).toBe(200); // releasing is always fine
    expect(store.getState().sourceOutputs).toEqual({});

    await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: ['https://vdo.ninja'] });
    await claim('player:lectern:0');
    await request(srv.app).delete(`/api/admin/webrtc-sources/${id}`).set('Cookie', admin);
    expect(store.getState().sourceOutputs).toEqual({});
  });

  it('builds the /player/ CSP frame-src from the current allowlist', async () => {
    const csp = async () => (await request(srv.app).get('/player/')).headers['content-security-policy'] as string;
    expect(await csp()).toContain("frame-src 'self' https://vdo.ninja;");
    await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900'] });
    expect(await csp()).toContain("frame-src 'self' https://vdo.ninja http://192.168.1.22:8900;");
    await request(srv.app).patch('/api/app-settings').set('Cookie', admin).send({ webrtcAllowedOrigins: [] });
    expect(await csp()).toContain("frame-src 'self';");
  });
});
