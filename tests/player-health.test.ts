import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createStateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { applyClaim } from '../src/main/players/claims';

describe('health dashboard players', () => {
  it('/api/health lists a row per player with outputs, assignment and last seen; page script renders it', async () => {
    const store = createStateStore();
    store.setState({
      players: {
        lectern: {
          id: 'lectern', name: 'Lectern', tier: 'app', status: 'degraded', address: '192.168.1.40', rttMs: 620,
          lastSeenAt: 1000, appVersion: '1.0.0',
          outputs: [{ index: 0, label: 'HDMI-1', width: 1920, height: 1080, fps: 29.9, refreshHz: 60, showing: '/prompter' }],
        },
      },
    });
    store.setState(applyClaim(store.getState(), { kind: 'prompter' }, 'player:lectern:0').patch);
    const { app } = createFullServer({ store, operatorPin: '1234', adminPin: 'supersecret' });
    const login = await request(app).post('/auth/admin').send({ pin: 'supersecret' });
    const cookie = login.headers['set-cookie'][0].split(';')[0];

    const res = await request(app).get('/api/health').set('Cookie', cookie);
    expect(res.body.players).toEqual([
      {
        id: 'lectern', name: 'Lectern', tier: 'app', status: 'degraded', address: '192.168.1.40', rttMs: 620, lastSeenAt: 1000,
        outputs: [{ index: 0, label: 'HDMI-1', fps: 29.9, showing: '/prompter', assigned: '/prompter' }],
      },
    ]);

    const js = await request(app).get('/admin/assets/health-dashboard.js');
    expect(js.text).toContain('players');
  });
});
