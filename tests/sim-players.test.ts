// Spec 25 phase 0: the simulated-player load script's core, run in-process for a
// few seconds. Bounds are generous: this proves the harness and the host's
// pairing -> session -> socket -> assign -> ticketed render socket path hold up
// for 6 players; the real 24-player / 30-minute check is scripts/sim-players.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStateStore } from '../src/main/state';
import { createFullServer } from './_test-server';
import { computeStats, parseDuration, runSim, summariseMemory, verdict, type SimResult } from '../scripts/sim-players';

const PINS = { operatorPin: '1234', adminPin: 'supersecret' };

describe('sim-players helpers', () => {
  it('parses durations', () => {
    expect(parseDuration('500ms')).toBe(500);
    expect(parseDuration('10s')).toBe(10_000);
    expect(parseDuration('30m')).toBe(1_800_000);
    expect(() => parseDuration('soon')).toThrow();
  });

  it('computes nearest-rank percentiles', () => {
    expect(computeStats([])).toEqual({ count: 0, p50: 0, p95: 0, max: 0 });
    const s = computeStats(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(s).toMatchObject({ count: 100, p50: 50, p95: 95, max: 100 });
  });

  it('measures heap growth between a warm baseline and the tail', () => {
    const samples = Array.from({ length: 10 }, (_, i) => ({ t: i, heapMb: i === 0 ? 10 : 100 + (i > 7 ? 5 : 0), rssMb: null }));
    const m = summariseMemory(samples);
    expect(m.baselineMb).toBe(100);
    expect(m.growthPct).toBeCloseTo(5, 5);
  });

  it('fails the verdict on slow state, lost players or heap growth', () => {
    const good: SimResult = {
      players: 2, paired: 2, online: 2, changes: 1, assignMisses: 0, patchMisses: 0, reconnects: 0, errors: [],
      assignLatency: { count: 1, p50: 5, p95: 5, max: 5 }, patchLatency: { count: 2, p50: 5, p95: 8, max: 9 },
      memory: { samples: [], baselineMb: 50, finalMb: 52, growthPct: 4 }, bursts: [],
      broadcasts: { total: 0, connectionStatus: 0, players: 0, renderOutputs: 0, other: 0 },
    };
    expect(verdict(good).pass).toBe(true);
    expect(verdict({ ...good, patchLatency: { ...good.patchLatency, p95: 120 } }).pass).toBe(false);
    expect(verdict({ ...good, online: 1 }).pass).toBe(false);
    expect(verdict({ ...good, memory: { ...good.memory, growthPct: 12 } }).pass).toBe(false);
  });
});

describe('sim-players in-process run', () => {
  let srv: ReturnType<typeof createFullServer>;
  let host: string;
  const store = createStateStore();

  beforeAll(async () => {
    const settings = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-sim-')), 'app-settings.json');
    srv = createFullServer({ store, ...PINS, port: 0, appSettingsFile: settings });
    await srv.listen();
    host = `http://127.0.0.1:${(srv.httpServer.address() as { port: number }).port}`;
  });
  afterAll(async () => { await srv.close(); });

  it('pairs 6 players, keeps them online and delivers claims fast on loopback', async () => {
    const result = await runSim({
      host, players: 6, durationMs: 5000, churn: false, reportEveryMs: 1000, ...PINS, changeEveryMs: 500,
    });

    expect(result.paired).toBe(6);
    expect(result.online).toBe(6);
    // (the run stops the players on exit, so check the server's view of what it saw: all six paired)
    expect(Object.keys(store.getState().players)).toHaveLength(6);
    expect(result.changes).toBeGreaterThanOrEqual(3);
    expect(result.assignMisses).toBe(0);
    expect(result.assignLatency.count).toBe(result.changes);
    expect(result.assignLatency.p95).toBeLessThan(250);
    expect(result.patchLatency.count).toBeGreaterThan(0);
    expect(result.patchLatency.p95).toBeLessThan(100);
    expect(result.memory.samples.length).toBeGreaterThan(0);
  }, 15_000);
});
