// Spec 25 §3.4 — pairing REST contract (src/shared/players.ts) over the real router stack.
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Express } from 'express';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { loadAppSettings } from '../src/main/app-settings';
import { loadProfile, writeProfile } from '../src/main/profiles/bootstrap';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };

async function login(app: Express, role: 'admin' | 'operator'): Promise<string> {
  const res = await request(app).post(`/auth/${role}`).send({ pin: role === 'admin' ? PINS.adminPin : PINS.operatorPin });
  return res.headers['set-cookie'][0].split(';')[0];
}

describe('player pairing routes', () => {
  let srv: ReturnType<typeof createFullServer>;
  let app: Express;
  let store: StateStore;
  let admin: string;
  let settingsFile: string;

  beforeEach(async () => {
    store = createStateStore();
    settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-pr-')), 'app-settings.json');
    srv = createFullServer({ store, ...PINS, appSettingsFile: settingsFile });
    app = srv.app;
    admin = await login(app, 'admin');
  });

  async function requestCode(body: Record<string, unknown> = { playerId: 'lectern', tier: 'browser', name: 'lectern' }) {
    const res = await request(app).post('/api/players/pair/request').send(body);
    expect(res.status).toBe(200);
    return res.body as { code: string; requestId: string; playerId: string; expiresAt: number };
  }

  async function pairWith(code: string, extra: Record<string, unknown> = {}) {
    return request(app).post('/api/admin/players/pair').set('Cookie', admin).send({ code, name: 'Lectern', ...extra });
  }

  it('full flow: request, admin pair, token once, persisted hashed, in AppState', async () => {
    const req = await requestCode();
    expect(req.playerId).toBe('lectern');
    const pending = await request(app).get('/api/players/pair/status').query({ requestId: req.requestId });
    expect(pending.body).toEqual({ status: 'pending' });

    const paired = await pairWith(req.code);
    expect(paired.status).toBe(200);
    expect(paired.body.player).toMatchObject({ id: 'lectern', name: 'Lectern', tier: 'browser', status: 'offline' });

    const st = await request(app).get('/api/players/pair/status').query({ requestId: req.requestId });
    expect(st.body.status).toBe('paired');
    expect(st.body.playerId).toBe('lectern');
    const token = st.body.token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const again = await request(app).get('/api/players/pair/status').query({ requestId: req.requestId });
    expect(again.body).toEqual({ status: 'expired' });

    const onDisk = fs.readFileSync(settingsFile, 'utf-8');
    expect(onDisk).not.toContain(token);
    expect(loadAppSettings(settingsFile).players.map((p) => p.id)).toEqual(['lectern']);

    expect(store.getState().players.lectern.name).toBe('Lectern');
    expect(JSON.stringify(store.getState())).not.toContain(token);
  });

  it('pairing requires an admin session', async () => {
    const req = await requestCode();
    const none = await request(app).post('/api/admin/players/pair').send({ code: req.code, name: 'x' });
    expect(none.status).toBe(401);
    const op = await login(app, 'operator');
    const asOperator = await request(app).post('/api/admin/players/pair').set('Cookie', op).send({ code: req.code, name: 'x' });
    expect(asOperator.status).toBe(403);
    // The code is still good for the admin.
    expect((await pairWith(req.code)).status).toBe(200);
  });

  it('pairing is refused under Show Lock', async () => {
    const req = await requestCode();
    const arm = await request(app).post('/api/show-lock').set('Cookie', admin).send({ action: 'lock' });
    await request(app).post('/api/show-lock').set('Cookie', admin).send({ action: 'lock', confirmationToken: arm.body.confirmationToken });
    const locked = await pairWith(req.code);
    expect(locked.status).toBe(403);
    expect(locked.body.error.code).toBe('FORBIDDEN');
    expect(srv.players.registry.has('lectern')).toBe(false);
    await request(app).post('/api/show-lock').set('Cookie', admin).send({ action: 'unlock' });
    expect((await pairWith(req.code)).status).toBe(200);
  });

  it('409 PLAYER_ID_TAKEN unless replace, and replace swaps the token', async () => {
    const first = await requestCode();
    await pairWith(first.code);
    const firstToken = (await request(app).get('/api/players/pair/status').query({ requestId: first.requestId })).body.token;

    const second = await requestCode();
    const taken = await pairWith(second.code);
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('PLAYER_ID_TAKEN');
    expect(srv.players.registry.verifyToken(firstToken)?.id).toBe('lectern');

    const replaced = await pairWith(second.code, { replace: true });
    expect(replaced.status).toBe(200);
    const secondToken = (await request(app).get('/api/players/pair/status').query({ requestId: second.requestId })).body.token;
    expect(srv.players.registry.verifyToken(firstToken)).toBeNull();
    expect(srv.players.registry.verifyToken(secondToken)?.id).toBe('lectern');
  });

  it('wrong and reused codes are 404, malformed is 400', async () => {
    const req = await requestCode();
    const wrong = req.code === '000000' ? '111111' : '000000';
    expect((await pairWith(wrong)).status).toBe(404);
    expect((await pairWith('12')).status).toBe(400);
    expect((await pairWith(req.code)).status).toBe(200);
    const reused = await pairWith(req.code);
    expect(reused.status).toBe(404);
    expect(reused.body.error.code).toBe('PAIRING_CODE_INVALID');
  });

  it('wrong codes lock the admin address out (429)', async () => {
    const req = await requestCode();
    const wrong = req.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await pairWith(wrong)).status).toBe(404);
    expect((await pairWith(req.code)).status).toBe(429);
  });

  it('code requests are rate-limited per address', async () => {
    let last = 200;
    for (let i = 0; i < 40 && last === 200; i++) {
      last = (await request(app).post('/api/players/pair/request').send({ tier: 'browser' })).status;
    }
    expect(last).toBe(429);
  });

  it('a bad request body is 400', async () => {
    const res = await request(app).post('/api/players/pair/request').send({ tier: 'toaster' });
    expect(res.status).toBe(400);
  });

  it('pairing endpoints are refused through the tunnel unless allowed', async () => {
    const tunnel = await request(app).post('/api/players/pair/request').set('cf-ray', 'abc').send({ tier: 'browser' });
    expect(tunnel.status).toBe(403);
    const st = await request(app).get('/api/players/pair/status').set('cf-ray', 'abc').query({ requestId: 'x' });
    expect(st.status).toBe(403);

    const patch = await request(app).patch('/api/app-settings').set('Cookie', admin).send({ allowPlayersViaTunnel: true });
    expect(patch.status).toBe(200);
    expect(patch.body.allowPlayersViaTunnel).toBe(true);
    const get = await request(app).get('/api/app-settings').set('Cookie', admin);
    expect(get.body.allowPlayersViaTunnel).toBe(true);
    expect(get.body.players).toBeUndefined(); // token hashes stay server-side
    const ok = await request(app).post('/api/players/pair/request').set('cf-ray', 'abc').send({ tier: 'browser' });
    expect(ok.status).toBe(200);
  });

  it('pairing requests bypass the IP allowlist (players on a VPN)', async () => {
    const profile = loadProfile(srv.profilePaths, srv.activeProfileId)!;
    writeProfile(srv.profilePaths, {
      ...profile,
      appPreferences: { ...profile.appPreferences, ipAllowlistEnabled: true, ipAllowlist: ['192.0.2.1'] },
    });
    // Everything else from this address is refused...
    expect((await request(app).get('/api/displays')).status).toBe(403);
    // ...but a player can still ask for a code and poll for its token.
    const res = await request(app).post('/api/players/pair/request').send({ tier: 'browser' });
    expect(res.status).toBe(200);
    const st = await request(app).get('/api/players/pair/status').query({ requestId: res.body.requestId });
    expect(st.status).toBe(200);
    // Admin routes are not exempt.
    expect((await request(app).post('/api/admin/players/pair').set('Cookie', admin).send({ code: res.body.code, name: 'x' })).status).toBe(403);
  });

  describe('admin management', () => {
    beforeEach(async () => {
      const req = await requestCode();
      await pairWith(req.code);
    });

    it('lists paired players without token hashes', async () => {
      const res = await request(app).get('/api/admin/players').set('Cookie', admin);
      expect(res.status).toBe(200);
      expect(res.body.players).toEqual([expect.objectContaining({ id: 'lectern', name: 'Lectern', tier: 'browser', online: false })]);
      expect(JSON.stringify(res.body)).not.toContain('sha256');
    });

    it('renames', async () => {
      const res = await request(app).patch('/api/admin/players/lectern').set('Cookie', admin).send({ name: 'FOH' });
      expect(res.status).toBe(200);
      expect(res.body.player.name).toBe('FOH');
      expect(store.getState().players.lectern.name).toBe('FOH');
      expect(loadAppSettings(settingsFile).players[0].name).toBe('FOH');
      expect((await request(app).patch('/api/admin/players/lectern').set('Cookie', admin).send({ name: '' })).status).toBe(400);
      expect((await request(app).patch('/api/admin/players/ghost').set('Cookie', admin).send({ name: 'x' })).status).toBe(404);
      expect((await request(app).patch('/api/admin/players/lectern').send({ name: 'x' })).status).toBe(401);
    });

    it('revokes', async () => {
      expect((await request(app).delete('/api/admin/players/lectern')).status).toBe(401);
      const res = await request(app).delete('/api/admin/players/lectern').set('Cookie', admin);
      expect(res.status).toBe(200);
      expect(srv.players.registry.has('lectern')).toBe(false);
      expect(store.getState().players.lectern).toBeUndefined();
      expect(loadAppSettings(settingsFile).players).toEqual([]);
      expect((await request(app).delete('/api/admin/players/lectern').set('Cookie', admin)).status).toBe(404);
    });

    it('identify is operator-gated', async () => {
      expect((await request(app).post('/api/admin/players/lectern/identify').send({})).status).toBe(401);
      const op = await login(app, 'operator');
      const res = await request(app).post('/api/admin/players/lectern/identify').set('Cookie', op).send({ seconds: 3 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, online: false });
      expect((await request(app).post('/api/admin/players/ghost/identify').set('Cookie', op).send({})).status).toBe(404);
      expect((await request(app).post('/api/admin/players/lectern/identify').set('Cookie', op).send({ seconds: 'x' })).status).toBe(400);
    });
  });
});
