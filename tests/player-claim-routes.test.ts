import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import type { PlayerInfo } from '../src/shared/players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };

const lectern: PlayerInfo = {
  id: 'lectern', name: 'Lectern', tier: 'app', status: 'offline', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
  outputs: [{ index: 0, label: 'HDMI-1', width: 1920, height: 1080, fps: null, refreshHz: null, showing: null }],
};

describe('player output claims over HTTP', () => {
  let root: string;
  let store: StateStore;
  let app: ReturnType<typeof createFullServer>['app'];
  let cookie: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-claims-'));
    const dir = path.join(root, 'hoops');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      id: 'hoops', name: 'H', version: '1', renders: [{ id: 'scorebug', label: 'S', file: 'render.html' }], stateSchema: { a: 'number' },
    }));
    fs.writeFileSync(path.join(dir, 'render.html'), '<html></html>');
    store = createStateStore();
    store.setState({ players: { lectern } });
    ({ app } = createFullServer({ store, ...PINS, packagesRoot: root }));
    const login = await request(app).post('/auth/operator').send({ pin: PINS.operatorPin });
    cookie = login.headers['set-cookie'][0].split(';')[0];
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const post = (url: string, output: unknown) => request(app).post(url).set('Cookie', cookie).send({ output });

  it('requires operator auth', async () => {
    expect((await request(app).post('/api/prompter/output').send({ output: 'display-1' })).status).toBe(401);
    expect((await request(app).post('/api/packages/hoops/render/scorebug/output').send({ output: null })).status).toBe(401);
  });

  it('rejects unknown players, bad ids and unknown outputs with 400', async () => {
    for (const url of ['/api/render/l3/output', '/api/prompter/output', '/api/packages/hoops/render/scorebug/output']) {
      expect((await post(url, 'player:ghost:0')).status).toBe(400);
      expect((await post(url, 'player:lectern')).status).toBe(400);
      expect((await post(url, 'player:lectern:3')).status).toBe(400);
    }
    expect(store.getState().prompter.claimedOutput).toBeNull();
  });

  it('claims the prompter and a package render, and 404s unknown packages', async () => {
    const p = await post('/api/prompter/output', 'player:lectern:0');
    expect(p.status).toBe(200);
    expect(store.getState().prompter.claimedOutput).toBe('player:lectern:0');
    const k = await post('/api/packages/hoops/render/scorebug/output', 'display-1');
    expect(k.status).toBe(200);
    expect(store.getState().packageOutputs).toEqual({ hoops: { scorebug: 'display-1' } });
    expect((await post('/api/packages/nope/render/x/output', 'display-1')).status).toBe(404);
    expect((await post('/api/packages/hoops/render/nope/output', 'display-1')).status).toBe(404);
    expect((await post('/api/packages/hoops/render/scorebug/output', null)).status).toBe(200);
    expect(store.getState().packageOutputs).toEqual({});
  });

  it('one output shows one thing: reports and clears the replaced claim', async () => {
    await post('/api/prompter/output', 'player:lectern:0');
    const r = await post('/api/render/l3/output', 'player:lectern:0');
    expect(r.status).toBe(200);
    expect(r.body.replaced).toEqual(['prompter']);
    expect(store.getState().prompter.claimedOutput).toBeNull();
    const k = await post('/api/packages/hoops/render/scorebug/output', 'player:lectern:0');
    expect(k.body.replaced).toEqual(['l3']);
    expect(store.getState().renderOutputs.l3.claimedOutput).toBeNull();
  });

  it('keeps warn-not-block for display ids', async () => {
    await post('/api/prompter/output', 'display-1');
    const r = await post('/api/render/url/output', 'display-1');
    expect(r.body.warning).toContain('prompter');
    expect(r.body.replaced).toEqual([]);
    expect(store.getState().prompter.claimedOutput).toBe('display-1');
  });
});
