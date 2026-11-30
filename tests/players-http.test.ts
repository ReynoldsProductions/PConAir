// Spec 25 — HTTP access for players outside the IP allowlist: the /player/
// shell and pairing are open; render content needs a player session cookie.
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createStateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { loadProfile, writeProfile } from '../src/main/profiles/bootstrap';
import { isPlayerPublicRequest, isPlayerRenderContentRequest, createPlayerSessionStore } from '../src/main/players/http-access';
import { PLAYER_SESSION_COOKIE, PLAYER_SESSION_PATH, PLAYER_SESSION_TOKEN_HEADER } from '../src/shared/players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };

describe('player HTTP access rules', () => {
  it('public: shell, pairing and session exchange only', () => {
    expect(isPlayerPublicRequest('GET', '/player/')).toBe(true);
    expect(isPlayerPublicRequest('GET', '/player/shell.js')).toBe(true);
    expect(isPlayerPublicRequest('POST', '/api/players/pair/request')).toBe(true);
    expect(isPlayerPublicRequest('GET', '/api/players/pair/status')).toBe(true);
    expect(isPlayerPublicRequest('POST', PLAYER_SESSION_PATH)).toBe(true);
    expect(isPlayerPublicRequest('POST', '/player/')).toBe(false);
    expect(isPlayerPublicRequest('GET', '/players')).toBe(false);
    expect(isPlayerPublicRequest('POST', '/api/admin/players/pair')).toBe(false);
  });

  it('render content: read-only render surfaces only', () => {
    for (const p of [
      '/render/l3',
      '/prompter',
      '/prompter/',
      '/api/prompter/view',
      '/packages/hoops/render',
      '/packages/hoops/render/main',
      '/packages/hoops/assets/logo.png',
      '/packages/_runtime/pconair.js',
      '/api/l3/themes/clean/css',
      '/api/l3/logos/abc/file',
      '/api/media-library/abc/download',
      '/api/slides/thumbnail/current',
      '/graphics/_fonts/inter-latin-400.woff2',
      '/vendor/react.js',
    ]) {
      expect(isPlayerRenderContentRequest('GET', p), p).toBe(true);
    }
    for (const [m, p] of [
      ['POST', '/render/l3'],
      ['POST', '/api/packages/hoops/state'],
      ['GET', '/packages/hoops/control'],
      ['GET', '/operator/'],
      ['GET', '/admin/'],
      ['GET', '/api/displays'],
      ['GET', '/api/l3/cues'],
      ['GET', '/api/prompter/status'],
      ['GET', '/render/l3/../../admin'],
      ['GET', '/api/app-settings'],
    ]) {
      expect(isPlayerRenderContentRequest(m, p), `${m} ${p}`).toBe(false);
    }
  });

  it('sessions expire and die with the player', () => {
    let now = 0;
    let paired = true;
    const s = createPlayerSessionStore({ now: () => now, ttlMs: 1000, isPaired: () => paired });
    const a = s.create('lectern');
    expect(s.verify(a.id)).toBe('lectern');
    expect(s.verify('x'.repeat(43))).toBeNull();
    expect(s.verify(undefined)).toBeNull();
    now = 1001;
    expect(s.verify(a.id)).toBeNull();
    const b = s.create('lectern');
    s.revokePlayer('lectern');
    expect(s.verify(b.id)).toBeNull();
    const c = s.create('lectern');
    paired = false;
    expect(s.verify(c.id)).toBeNull();
  });
});

describe('player HTTP session over the allowlist', () => {
  let srv: ReturnType<typeof createFullServer>;
  let app: Express;
  let token: string;

  beforeEach(() => {
    srv = createFullServer({ store: createStateStore(), ...PINS });
    app = srv.app;
    token = srv.players.registry.pair({ id: 'lectern', name: 'Lectern', tier: 'browser' }).token;
    srv.players.hub.syncPaired();
  });

  function lockDownAllowlist(): void {
    const profile = loadProfile(srv.profilePaths, srv.activeProfileId)!;
    writeProfile(srv.profilePaths, {
      ...profile,
      appPreferences: { ...profile.appPreferences, ipAllowlistEnabled: true, ipAllowlist: ['192.0.2.1'] },
    });
  }

  async function session(t: string | null = token): Promise<string | null> {
    const req = request(app).post(PLAYER_SESSION_PATH);
    const res = t === null ? await req : await req.set(PLAYER_SESSION_TOKEN_HEADER, t);
    if (res.status !== 200) return null;
    expect(res.body.playerId).toBe('lectern');
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith(`${PLAYER_SESSION_COOKIE}=`))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    return cookie.split(';')[0];
  }

  it('the session endpoint needs a valid token in the header', async () => {
    lockDownAllowlist();
    expect((await request(app).post(PLAYER_SESSION_PATH)).status).toBe(401);
    expect((await request(app).post(PLAYER_SESSION_PATH).set(PLAYER_SESSION_TOKEN_HEADER, 'A'.repeat(43))).status).toBe(401);
    expect((await request(app).post(`${PLAYER_SESSION_PATH}?token=${token}`)).status).toBe(401);
    expect(await session()).not.toBeNull();
  });

  it('bad tokens are rate-limited per address', async () => {
    let last = 401;
    for (let i = 0; i < 30 && last === 401; i++) {
      last = (await request(app).post(PLAYER_SESSION_PATH).set(PLAYER_SESSION_TOKEN_HEADER, 'A'.repeat(43))).status;
    }
    expect(last).toBe(429);
  });

  it('refused through the tunnel unless allowed', async () => {
    const res = await request(app).post(PLAYER_SESSION_PATH).set('cf-ray', 'x').set(PLAYER_SESSION_TOKEN_HEADER, token);
    expect(res.status).toBe(403);
  });

  it('no cookie: render pages are 403 outside the allowlist; the shell is reachable', async () => {
    lockDownAllowlist();
    expect((await request(app).get('/render/l3')).status).toBe(403);
    expect((await request(app).get('/prompter')).status).toBe(403);
    expect((await request(app).get('/player/')).status).not.toBe(403);
  });

  it('cookie: render GETs pass; operator, admin and writes stay 403', async () => {
    const cookie = (await session())!;
    lockDownAllowlist();
    expect((await request(app).get('/render/l3').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/prompter').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/packages/_runtime/pconair.js').set('Cookie', cookie)).status).toBe(200);
    for (const path of ['/operator/', '/admin/', '/api/displays', '/api/app-settings', '/api/l3/cues']) {
      expect((await request(app).get(path).set('Cookie', cookie)).status, path).toBe(403);
    }
    expect((await request(app).post('/api/action/panic').set('Cookie', cookie).send({})).status).toBe(403);
    expect((await request(app).post('/api/render/l3/output').set('Cookie', cookie).send({ output: null })).status).toBe(403);
  });

  it('the player cookie is not an operator session', async () => {
    const cookie = (await session())!;
    expect((await request(app).get('/api/displays').set('Cookie', cookie)).status).toBe(401);
  });

  it('revoke ends the session at once', async () => {
    const cookie = (await session())!;
    lockDownAllowlist();
    expect((await request(app).get('/render/l3').set('Cookie', cookie)).status).toBe(200);
    srv.players.hub.revoke('lectern');
    expect((await request(app).get('/render/l3').set('Cookie', cookie)).status).toBe(403);
    expect(await session()).toBeNull();
  });

  it('a hardware swap (replace) ends the old box session', async () => {
    const cookie = (await session())!;
    lockDownAllowlist();
    srv.players.hub.disconnect('lectern');
    expect((await request(app).get('/render/l3').set('Cookie', cookie)).status).toBe(403);
  });
});
