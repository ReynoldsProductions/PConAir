// Spec 25 §3.3/§3.4/§7 — output claims travel with the show profile (by playerId),
// survive export/import/backup, and never carry device credentials.
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import JSZip from 'jszip';
import { WebSocket } from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Express } from 'express';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { loadProfile, getActiveMarker, listBackupsForProfile } from '../src/main/profiles/bootstrap';
import { wireOutputClaimsPersistence } from '../src/main/profiles/output-claims-sync';
import {
  captureOutputClaims,
  outputClaimsPatch,
  validateOutputClaims,
} from '../src/main/profiles/output-claims';
import { computePlayerAssignments } from '../src/main/players/assignments';
import { fillOutputSelect, unpairedLabel } from '../src/renderer/shared/player-outputs';
import { PLAYER_WS_PROTOCOL, type HostMsg } from '../src/shared/players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };
const HELLO = {
  type: 'hello',
  tier: 'browser',
  outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }],
};

async function login(app: Express, role: 'admin' | 'operator'): Promise<string> {
  const res = await request(app).post(`/auth/${role}`).send({ pin: role === 'admin' ? PINS.adminPin : PINS.operatorPin });
  return res.headers['set-cookie'][0].split(';')[0];
}

function openPlayer(port: number, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?player=1`, [PLAYER_WS_PROTOCOL, `tok.${token}`]);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws.on('unexpected-response', () => reject(new Error('rejected')));
  });
}

function inbox(ws: WebSocket) {
  const msgs: HostMsg[] = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(String(raw))));
  return async (pred: (m: HostMsg) => boolean): Promise<HostMsg> => {
    const deadline = Date.now() + 3000;
    for (;;) {
      const i = msgs.findIndex(pred);
      if (i >= 0) return msgs.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error('timed out waiting for a host message');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
}

type Srv = ReturnType<typeof createFullServer>;
const servers: Srv[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const s of servers.splice(0)) await s.close();
});

async function makeServer(): Promise<{ srv: Srv; store: StateStore; app: Express; port: number }> {
  const store = createStateStore();
  const settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-claims-')), 'app-settings.json');
  const srv = createFullServer({ store, ...PINS, port: 0, appSettingsFile: settingsFile });
  await srv.listen();
  servers.push(srv);
  return { srv, store, app: srv.app, port: (srv.httpServer.address() as { port: number }).port };
}

/** Pair a box over the real REST contract; returns its device token. */
async function pairBox(app: Express, id: string): Promise<string> {
  const admin = await login(app, 'admin');
  const req = await request(app).post('/api/players/pair/request').send({ playerId: id, tier: 'browser', name: `${id}-pi` });
  await request(app).post('/api/admin/players/pair').set('Cookie', admin).send({ code: req.body.code, name: id });
  const status = await request(app).get(`/api/players/pair/status?requestId=${req.body.requestId}`);
  return status.body.token as string;
}

// Device-credential field names (spec 25 §3.4). tunnelSettings.token (ngrok) and the
// session-duration preferences are pre-existing, unrelated profile fields.
const DEVICE_CRED = /tokenhash|devicetoken|playertoken|sessiontoken|playersession|pairedplayers?$|^players$|pairingcode/i;
function tokenLikeKeys(value: unknown, trail = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => tokenLikeKeys(v, `${trail}[${i}]`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const here = trail ? `${trail}.${k}` : k;
    return [...(DEVICE_CRED.test(k) ? [here] : []), ...tokenLikeKeys(v, here)];
  });
}

describe('validateOutputClaims', () => {
  const ok = { render: { l3: { claimedOutput: 'player:lectern:0', bg: 'chroma', chromaColor: '#00b140' } }, prompter: 'display-2', packages: { p1: { r1: 'obs' } } };

  it('accepts well-formed claims, including players that are not paired anywhere', () => {
    const r = validateOutputClaims(ok);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.render.l3?.claimedOutput).toBe('player:lectern:0');
  });

  it.each([
    ['malformed player id', { prompter: 'player:Bad Id:0' }],
    ['player index out of range', { prompter: 'player:lectern:9' }],
    ['no index', { prompter: 'player:lectern' }],
    ['unknown render type', { render: { bogus: { claimedOutput: null, bg: 'opaque', chromaColor: '#000000' } } }],
    ['bad bg', { render: { l3: { claimedOutput: null, bg: 'neon', chromaColor: '#000000' } } }],
    ['bad chroma', { render: { l3: { claimedOutput: null, bg: 'chroma', chromaColor: 'green' } } }],
    ['non-string package output', { packages: { p1: { r1: 5 } } }],
    ['bad package output', { packages: { p1: { r1: 'player:x:y' } } }],
    ['not an object', 'nope'],
  ])('rejects %s', (_name, raw) => {
    expect(validateOutputClaims(raw).ok).toBe(false);
  });
});

describe('capture / patch', () => {
  it('round-trips claims and key settings, and reads nothing from players', () => {
    const store = createStateStore();
    store.setState({
      renderOutputs: { ...store.getState().renderOutputs, l3: { bg: 'chroma', chromaColor: '#112233', claimedOutput: 'player:lectern:0' } },
      prompter: { ...store.getState().prompter, claimedOutput: 'display-9' },
      packageOutputs: { p1: { r1: 'player:wall:1' } },
    });
    const claims = captureOutputClaims(store.getState());
    expect(JSON.stringify(claims)).not.toContain('tokenHash');
    const fresh = createStateStore();
    fresh.setState(outputClaimsPatch(fresh.getState(), claims));
    expect(fresh.getState().renderOutputs.l3).toEqual({ bg: 'chroma', chromaColor: '#112233', claimedOutput: 'player:lectern:0' });
    expect(fresh.getState().prompter.claimedOutput).toBe('display-9');
    expect(fresh.getState().packageOutputs).toEqual({ p1: { r1: 'player:wall:1' } });
  });

  it('an unpaired player claim yields no assignment target until the player exists', () => {
    const store = createStateStore();
    store.setState(outputClaimsPatch(store.getState(), { render: { l3: { claimedOutput: 'player:lectern:0', bg: 'transparent', chromaColor: '#00b140' } }, prompter: null, packages: {} }));
    expect(store.getState().players).toEqual({});
    // Nothing paired -> the hub has no socket to send to; the entry exists only for replay-on-connect.
    expect([...computePlayerAssignments(store.getState()).keys()]).toEqual(['lectern']);
  });
});

describe('persistence on change', () => {
  it('saves claims into the active profile as they change, and restores them at boot', async () => {
    const { srv, store, app } = await makeServer();
    const op = await login(app, 'operator');
    const id = getActiveMarker(srv.profilePaths)?.id ?? srv.activeProfileId;
    const backupsBefore = listBackupsForProfile(srv.profilePaths, id).length;

    await request(app).post('/api/render/l3/output').set('Cookie', op).send({ output: 'player:lectern:0' }).expect(400); // live endpoint still rejects unpaired
    store.setState(outputClaimsPatch(store.getState(), { render: { l3: { claimedOutput: 'display-3', bg: 'matte', chromaColor: '#00b140' } }, prompter: null, packages: {} }));
    const saved = loadProfile(srv.profilePaths, id)!;
    expect(saved.outputClaims?.render.l3).toEqual({ claimedOutput: 'display-3', bg: 'matte', chromaColor: '#00b140' });
    expect(listBackupsForProfile(srv.profilePaths, id).length).toBe(backupsBefore); // no backup churn

    // "Boot": a fresh store restores from the same profile.
    const rebooted = createStateStore();
    wireOutputClaimsPersistence({ store: rebooted, paths: srv.profilePaths, getActiveProfileId: () => id });
    expect(rebooted.getState().renderOutputs.l3).toMatchObject({ claimedOutput: 'display-3', bg: 'matte' });
  });

  it('keeps a restored unpaired player claim and a claim for a display that does not exist', async () => {
    const { srv } = await makeServer();
    const id = srv.activeProfileId;
    const p = loadProfile(srv.profilePaths, id)!;
    fs.writeFileSync(
      path.join(srv.profilePaths.profilesDir, `profile-${id}.json`),
      JSON.stringify({ ...p, outputClaims: { render: { l3: { claimedOutput: 'player:lectern:0', bg: 'opaque', chromaColor: '#00b140' } }, prompter: 'display-99', packages: {} } })
    );
    const store = createStateStore();
    wireOutputClaimsPersistence({ store, paths: srv.profilePaths, getActiveProfileId: () => id });
    expect(store.getState().renderOutputs.l3.claimedOutput).toBe('player:lectern:0');
    expect(store.getState().prompter.claimedOutput).toBe('display-99');
  });

  it('drops a malformed claims block on load instead of failing the profile', async () => {
    const { srv } = await makeServer();
    const id = srv.activeProfileId;
    const p = loadProfile(srv.profilePaths, id)!;
    fs.writeFileSync(path.join(srv.profilePaths.profilesDir, `profile-${id}.json`), JSON.stringify({ ...p, outputClaims: { prompter: 'player:!!:0' } }));
    const reloaded = loadProfile(srv.profilePaths, id);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.outputClaims).toBeUndefined();
  });
});

describe('export, import and backups', () => {
  it('exported bundle and backup carry claims by playerId and no token-like fields', async () => {
    const { srv, app } = await makeServer();
    await pairBox(app, 'lectern');
    const op = await login(app, 'operator');
    await request(app).post('/api/render/l3/output').set('Cookie', op).send({ output: 'player:lectern:0' }).expect(200);
    const admin = await login(app, 'admin');
    const id = srv.activeProfileId;

    const exp = await request(app).post(`/api/profiles/${id}/export`).set('Cookie', admin).send({}).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const zip = await JSZip.loadAsync(exp.body as Buffer);
    const text = await zip.file('profile.json')!.async('string');
    const json = JSON.parse(text);
    expect(json.outputClaims.render.l3.claimedOutput).toBe('player:lectern:0');
    expect(tokenLikeKeys(json)).toEqual([]);
    expect(text).not.toMatch(/sha256:/);
    expect(text).not.toContain('pairedAt');
    for (const name of Object.keys(zip.files)) {
      if (zip.files[name].dir) continue;
      expect(await zip.file(name)!.async('string')).not.toMatch(/sha256:[0-9a-f]{16}/);
    }

    // Backup envelopes (manual backup) obey the same rule.
    await request(app).post(`/api/profiles/${id}/backups`).set('Cookie', admin).send({ note: 'x' }).expect(201);
    for (const f of fs.readdirSync(srv.profilePaths.backupsDir)) {
      const raw = fs.readFileSync(path.join(srv.profilePaths.backupsDir, f), 'utf8');
      expect(tokenLikeKeys(JSON.parse(raw))).toEqual([]);
      expect(raw).not.toMatch(/sha256:/);
    }
    const manual = fs.readdirSync(srv.profilePaths.backupsDir).map((f) => JSON.parse(fs.readFileSync(path.join(srv.profilePaths.backupsDir, f), 'utf8')));
    expect(manual.some((e) => e.profile.outputClaims?.render.l3.claimedOutput === 'player:lectern:0')).toBe(true);
  });

  it('import rejects malformed claim values but accepts unpaired players', async () => {
    const { srv, app } = await makeServer();
    const admin = await login(app, 'admin');
    const base = loadProfile(srv.profilePaths, srv.activeProfileId)!;
    const bundle = async (outputClaims: unknown) => {
      const zip = new JSZip();
      zip.file('profile.json', JSON.stringify({ ...base, outputClaims }));
      return zip.generateAsync({ type: 'nodebuffer' });
    };

    const bad = await request(app).post('/api/profiles/import').set('Cookie', admin).attach('file', await bundle({ prompter: 'player:NOPE:0' }), 'b.zip');
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body.validation.errors)).toContain('not a valid player output');

    const good = await request(app).post('/api/profiles/import').set('Cookie', admin).attach('file', await bundle({ prompter: 'player:lectern:0' }), 'b.zip');
    expect(good.status).toBe(200);
    expect(good.body.validation.isValid).toBe(true);
  });

  it('PATCH /api/profiles/:id validates outputClaims', async () => {
    const { srv, app } = await makeServer();
    const admin = await login(app, 'admin');
    const r = await request(app).patch(`/api/profiles/${srv.activeProfileId}`).set('Cookie', admin).send({ outputClaims: { prompter: 'player:x:99' } });
    expect(r.status).toBe(400);
  });
});

describe('unpaired claims in the UI', () => {
  it('output selector labels a restored claim for an unpaired player', () => {
    expect(unpairedLabel('player:lectern:0')).toBe('lectern (not paired)');
    expect(unpairedLabel('player:lectern:1')).toBe('lectern output 1 (not paired)');
    expect(unpairedLabel('display-2')).toBe('display-2');
  });

  it('health lists the unpaired claim; the page script renders it', async () => {
    const { store, app } = await makeServer();
    store.setState(outputClaimsPatch(store.getState(), { render: { l3: { claimedOutput: 'player:lectern:0', bg: 'transparent', chromaColor: '#00b140' } }, prompter: null, packages: {} }));
    const admin = await login(app, 'admin');
    const res = await request(app).get('/api/health').set('Cookie', admin);
    expect(res.body.players).toEqual([]);
    expect(res.body.unpairedAssignments).toEqual([{ playerId: 'lectern', outputIndex: 0, assigned: expect.stringMatching(/^\/render\/l3/) }]);
    const js = await request(app).get('/admin/assets/health-dashboard.js');
    expect(js.text).toContain('not paired');
  });
});

describe('acceptance: profile exported from A works on B once the box is paired there', () => {
  it('l3 claimed on player:lectern:0 on A is delivered to lectern after pairing on B', async () => {
    const A = await makeServer();
    await pairBox(A.app, 'lectern');
    const opA = await login(A.app, 'operator');
    await request(A.app).post('/api/render/l3/output').set('Cookie', opA).send({ output: 'player:lectern:0' }).expect(200);
    await request(A.app).post('/api/render/l3/background').set('Cookie', opA).send({ bg: 'chroma', chromaColor: '#112233' }).expect(200);
    const adminA = await login(A.app, 'admin');
    const exp = await request(A.app).post(`/api/profiles/${A.srv.activeProfileId}/export`).set('Cookie', adminA).send({}).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

    const B = await makeServer();
    expect(B.store.getState().players).toEqual({});
    const adminB = await login(B.app, 'admin');
    const staged = await request(B.app).post('/api/profiles/import').set('Cookie', adminB).attach('file', exp.body as Buffer, 'bundle.zip');
    expect(staged.status).toBe(200);
    const done = await request(B.app).post('/api/profiles/import/confirm').set('Cookie', adminB).send({ bundleId: staged.body.bundleId, action: 'overwrite', switchToProfileAfter: true });
    expect(done.status).toBe(200);

    // Restart of B: the boot path restores the active profile's claims.
    wireOutputClaimsPersistence({ store: B.store, paths: B.srv.profilePaths, getActiveProfileId: () => getActiveMarker(B.srv.profilePaths)!.id });
    expect(B.store.getState().renderOutputs.l3).toMatchObject({ claimedOutput: 'player:lectern:0', bg: 'chroma', chromaColor: '#112233' });

    // The box is paired on B with a brand-new token but the same id.
    const tokenB = await pairBox(B.app, 'lectern');
    const ws = await openPlayer(B.port, tokenB);
    sockets.push(ws);
    const next = inbox(ws);
    ws.send(JSON.stringify(HELLO));
    const a = await next((m) => m.type === 'assign' && m.url !== null);
    if (a.type !== 'assign') throw new Error('unreachable');
    expect(a).toMatchObject({ index: 0, kind: 'page' });
    expect(a.url).toMatch(/^\/render\/l3\?bg=chroma&chroma=%23112233/);
  });
});

describe('WebRTC sources travel with the profile bundle', () => {
  it('a source saved on A is present on B after export/import', async () => {
    const A = await makeServer();
    const adminA = await login(A.app, 'admin');
    const created = await request(A.app).post('/api/admin/webrtc-sources').set('Cookie', adminA)
      .send({ name: 'Remote guest', url: 'https://vdo.ninja/?view=abc123' });
    expect(created.status).toBe(201);
    const exp = await request(A.app).post(`/api/profiles/${A.srv.activeProfileId}/export`).set('Cookie', adminA).send({}).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const zip = await JSZip.loadAsync(exp.body as Buffer);
    const exported = JSON.parse(await zip.file('profile.json')!.async('string'));
    expect(exported.webrtcSources).toEqual([expect.objectContaining({ name: 'Remote guest', url: 'https://vdo.ninja/?view=abc123' })]);

    const B = await makeServer();
    const adminB = await login(B.app, 'admin');
    const staged = await request(B.app).post('/api/profiles/import').set('Cookie', adminB).attach('file', exp.body as Buffer, 'bundle.zip');
    expect(staged.status).toBe(200);
    const done = await request(B.app).post('/api/profiles/import/confirm').set('Cookie', adminB).send({ bundleId: staged.body.bundleId, action: 'overwrite', switchToProfileAfter: true });
    expect(done.status).toBe(200);
    const active = getActiveMarker(B.srv.profilePaths)!.id;
    expect(loadProfile(B.srv.profilePaths, active)!.webrtcSources).toEqual([
      expect.objectContaining({ name: 'Remote guest', url: 'https://vdo.ninja/?view=abc123' }),
    ]);
  });

  it('rejects a bundle whose sources are malformed', async () => {
    const S = await makeServer();
    const admin = await login(S.app, 'admin');
    const exp = await request(S.app).post(`/api/profiles/${S.srv.activeProfileId}/export`).set('Cookie', admin).send({}).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const zip = await JSZip.loadAsync(exp.body as Buffer);
    const prof = JSON.parse(await zip.file('profile.json')!.async('string'));
    prof.webrtcSources = [{ id: 'x', name: 'Bad', url: 'javascript:alert(1)' }];
    zip.file('profile.json', JSON.stringify(prof));
    const bad = await zip.generateAsync({ type: 'nodebuffer' });
    const res = await request(S.app).post('/api/profiles/import').set('Cookie', admin).attach('file', bad, 'b.zip');
    expect(res.status).toBe(400);
  });
});

describe('PATCH /api/profiles/:id validates webrtcSources', () => {
  it('400 for a non-http source, 200 for a valid one', async () => {
    const S = await makeServer();
    const admin = await login(S.app, 'admin');
    const id = getActiveMarker(S.srv.profilePaths)?.id ?? S.srv.activeProfileId;
    const bad = await request(S.app).patch(`/api/profiles/${id}`).set('Cookie', admin).send({ webrtcSources: [{ id: 'a', name: 'A', url: 'file:///etc/passwd' }] });
    expect(bad.status).toBe(400);
    const good = await request(S.app).patch(`/api/profiles/${id}`).set('Cookie', admin).send({ webrtcSources: [{ id: 'a', name: 'A', url: 'https://vdo.ninja/?view=x' }] });
    expect(good.status).toBe(200);
  });
});
