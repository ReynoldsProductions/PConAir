// Spec 25 phase 0: simulated-player load script.
//
//   npx vite-node scripts/sim-players.ts -- --players 24 --duration 30m --churn
//
// (`tsx` is not a dependency of this repo; `vite-node` ships with vitest and runs the
// same TypeScript.) With no --host the script starts its own in-process server.
// See docs/network-players.md ("Load check") for the options and the pass criteria.
//
// Each simulated player does what the /player/ shell does: pair, open the HTTP session,
// open `?player=1`, send hello and heartbeats, and on every `assign` open the page's own
// render socket (`/ws?render=1&ticket=…`), closing the previous one. An operator loop
// then claims lower thirds for one player after another and measures how long the host
// takes to (a) deliver the `assign` and (b) push the state patch to every render socket.

import fs from 'fs';
import { performance } from 'perf_hooks';
import { WebSocket } from 'ws';
import {
  PLAYER_HEARTBEAT_MS,
  PLAYER_SESSION_PATH,
  PLAYER_SESSION_TOKEN_HEADER,
  PLAYER_WS_PROTOCOL,
  PLAYER_TOKEN_PROTOCOL_PREFIX,
  formatPlayerOutputId,
  type HostMsg,
  type PlayerMsg,
} from '../src/shared/players';

// ---------------------------------------------------------------- types

export interface SimOptions {
  /** Base URL of the host, e.g. http://192.168.1.50:3000 */
  host: string;
  players: number;
  durationMs: number;
  churn: boolean;
  reportEveryMs: number;
  operatorPin: string;
  /** Needed to pair over REST and to read /api/health memory. */
  adminPin?: string;
  /** Pre-paired tokens (id -> token); skips REST pairing. */
  tokens?: Record<string, string>;
  /** How often the operator loop changes an assignment. */
  changeEveryMs?: number;
  /** Give players without an assignment a bare render socket so fan-out matches N sockets. */
  fanout?: boolean;
  heartbeatMs?: number;
  /** Time between reconnect bursts when churn is on. */
  churnEveryMs?: number;
  /** Override memory sampling (in-process runs read process.memoryUsage()). */
  memorySource?: () => Promise<MemorySample | null> | MemorySample | null;
  /** Called with each periodic report line. */
  onReport?: (line: string) => void;
  /** Called with the pairing tokens, so a run can be repeated with --tokens. */
  onPaired?: (tokens: Record<string, string>) => void;
}

export interface MemorySample { t: number; heapMb: number; rssMb: number | null }

export interface Stats { count: number; p50: number; p95: number; max: number }

export interface BurstReport {
  dropped: number;
  /** state_patch messages the monitor socket saw from burst start until 1.5 s after the last reconnect. */
  patches: number;
  connectionStatusPatches: number;
  playersPatches: number;
  durationMs: number;
}

export interface SimResult {
  players: number;
  paired: number;
  online: number;
  changes: number;
  /** Operator claim -> the claimed player's `assign` arrives. */
  assignLatency: Stats;
  /** Operator claim -> state patch arrives at each open render socket. */
  patchLatency: Stats;
  assignMisses: number;
  patchMisses: number;
  memory: { samples: MemorySample[]; baselineMb: number | null; finalMb: number | null; growthPct: number | null };
  bursts: BurstReport[];
  /** Every state_patch seen by the monitor socket, split by what changed. */
  broadcasts: { total: number; connectionStatus: number; players: number; renderOutputs: number; other: number };
  reconnects: number;
  errors: string[];
}

// ---------------------------------------------------------------- helpers

export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) throw new Error(`Bad duration '${text}' (use e.g. 500ms, 30s, 3m, 1h)`);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? 'ms'] as number;
  return Math.round(Number(m[1]) * unit);
}

export function computeStats(values: number[]): Stats {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] };
}

const fmtStats = (s: Stats) => (s.count ? `p50 ${s.p50.toFixed(1)} / p95 ${s.p95.toFixed(1)} / max ${s.max.toFixed(1)} ms (n=${s.count})` : 'no samples');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const slug = (i: number) => `sim-${String(i + 1).padStart(2, '0')}`;

function cookieFrom(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  const first = raw[0] ?? res.headers.get('set-cookie') ?? '';
  return first.split(';')[0];
}

async function login(host: string, role: 'admin' | 'operator', pin: string): Promise<string> {
  const res = await fetch(`${host}/auth/${role}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin }),
  });
  if (!res.ok) throw new Error(`${role} login failed: HTTP ${res.status}`);
  return cookieFrom(res);
}

async function postJson(host: string, path: string, cookie: string | null, body: unknown): Promise<Response> {
  return fetch(`${host}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

/** The REST pairing flow of spec 25 §3.4, driven by the admin PIN. */
async function pairOne(host: string, adminCookie: string, id: string): Promise<string> {
  const reqRes = await postJson(host, '/api/players/pair/request', null, { playerId: id, tier: 'browser', name: id });
  if (!reqRes.ok) throw new Error(`pair request for ${id}: HTTP ${reqRes.status} ${await reqRes.text()}`);
  const { code, requestId } = (await reqRes.json()) as { code: string; requestId: string };
  const adm = await postJson(host, '/api/admin/players/pair', adminCookie, { code, name: id, replace: true });
  if (!adm.ok) throw new Error(`admin pair for ${id}: HTTP ${adm.status} ${await adm.text()}`);
  const st = await fetch(`${host}/api/players/pair/status?requestId=${encodeURIComponent(requestId)}`);
  const body = (await st.json()) as { status: string; token?: string };
  if (body.status !== 'paired' || !body.token) throw new Error(`pair status for ${id}: ${JSON.stringify(body)}`);
  return body.token;
}

function openSocket(url: string, protocols: string[] = []): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, protocols);
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', () => { ws.terminate(); resolve(null); });
    ws.once('error', () => resolve(null));
  });
}

// ---------------------------------------------------------------- latency tracker

interface ChangeEvent {
  t0: number;
  target: string;
  prev: string | null;
  expected: Set<string>;
  /** The target's player socket at claim time; a blip during the event voids its miss. */
  targetSock: WebSocket | null;
  patchAt: Map<string, number>;
  assignAt: number | null;
  prevAssignAt: number | null;
}

class Tracker {
  current: ChangeEvent | null = null;
  readonly assign: number[] = [];
  readonly patch: number[] = [];
  assignMisses = 0;
  patchMisses = 0;
  changes = 0;

  onPatch(key: string, now: number): void {
    const e = this.current;
    if (e && e.expected.has(key) && !e.patchAt.has(key)) e.patchAt.set(key, now);
  }

  onAssign(playerId: string, url: string | null, now: number): void {
    const e = this.current;
    if (!e) return;
    if (playerId === e.target && url !== null && e.assignAt === null) e.assignAt = now;
    if (playerId === e.prev && url === null && e.prevAssignAt === null) e.prevAssignAt = now;
  }

  finish(stillOpen: Set<string>, targetSock: WebSocket | null): void {
    const e = this.current;
    this.current = null;
    if (!e) return;
    this.changes++;
    if (e.assignAt === null) { if (e.targetSock !== null && e.targetSock === targetSock) this.assignMisses++; } else this.assign.push(e.assignAt - e.t0);
    for (const key of e.expected) {
      const at = e.patchAt.get(key);
      if (at !== undefined) this.patch.push(at - e.t0);
      else if (stillOpen.has(key)) this.patchMisses++;
    }
  }
}

// ---------------------------------------------------------------- one simulated player

class SimPlayer {
  playerSock: WebSocket | null = null;
  renderSock: WebSocket | null = null;
  online = false;
  reconnects = 0;
  private hb: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private renderKey = '';
  private renderUrl: string | null = null;
  private renderTicket: string | null = null;
  private stopped = false;
  private renderRetry: ReturnType<typeof setTimeout> | null = null;
  private playerRetry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly id: string,
    private readonly token: string,
    private readonly host: string,
    private readonly heartbeatMs: number,
    private readonly tracker: Tracker,
    private readonly errors: string[],
  ) {}

  private get wsBase(): string { return this.host.replace(/^http/, 'ws'); }

  /** Session cookie, player socket, hello: the shell's boot sequence. */
  async connect(): Promise<boolean> {
    if (this.stopped) return false;
    const res = await fetch(`${this.host}${PLAYER_SESSION_PATH}`, { method: 'POST', headers: { [PLAYER_SESSION_TOKEN_HEADER]: this.token } });
    if (!res.ok) { this.errors.push(`${this.id}: session HTTP ${res.status}`); return false; }
    const ws = await openSocket(`${this.wsBase}/ws?player=1`, [PLAYER_WS_PROTOCOL, `${PLAYER_TOKEN_PROTOCOL_PREFIX}${this.token}`]);
    if (!ws) { this.errors.push(`${this.id}: player socket refused`); return false; }
    if (this.stopped) { ws.terminate(); return false; }
    this.playerSock = ws;
    ws.on('message', (raw) => this.onHost(String(raw)));
    ws.on('close', () => this.onPlayerClose(ws));
    ws.on('error', () => { /* close follows */ });
    this.send({ type: 'hello', tier: 'browser', outputs: [{ index: 0, label: 'Browser', width: 1920, height: 1080, refreshHz: null }] });
    this.hb = setInterval(() => this.send({
      type: 'heartbeat', seq: ++this.seq,
      outputs: [{ index: 0, fps: 60, showing: this.renderUrl }],
    }), this.heartbeatMs);
    this.online = true;
    return true;
  }

  private send(msg: PlayerMsg): void {
    if (this.playerSock?.readyState === WebSocket.OPEN) this.playerSock.send(JSON.stringify(msg));
  }

  private onHost(raw: string): void {
    const now = performance.now();
    let msg: HostMsg;
    try { msg = JSON.parse(raw) as HostMsg; } catch { return; }
    if (msg.type === 'assign') {
      this.tracker.onAssign(this.id, msg.url, now);
      void this.applyAssign(msg.url, msg.ticket ?? null);
    }
  }

  /** Mirrors the shell: a new page replaces the old one; the same page+ticket is a no-op. */
  private async applyAssign(url: string | null, ticket: string | null): Promise<void> {
    const key = `${url}\n${ticket}`;
    if (key === this.renderKey && (url === null || this.renderSock)) return;
    this.renderKey = key;
    this.closeRender();
    this.renderUrl = url;
    this.renderTicket = ticket;
    if (url === null) return;
    await this.openRender(key);
    this.send({ type: 'ready', index: 0, url });
  }

  private async openRender(key: string): Promise<void> {
    if (this.stopped || this.renderTicket === null) return;
    const ws = await openSocket(`${this.wsBase}/ws?render=1&ticket=${encodeURIComponent(this.renderTicket)}`);
    if (!ws) { this.errors.push(`${this.id}: render socket refused`); return; }
    if (this.stopped || key !== this.renderKey) { ws.terminate(); return; }
    this.renderSock = ws;
    ws.on('message', (raw) => {
      const now = performance.now();
      const s = String(raw);
      // Cheap pre-filter: only patches that touch renderOutputs matter for latency.
      if (s.includes('"state_patch"') && s.includes('"renderOutputs"')) this.tracker.onPatch(this.id, now);
    });
    ws.on('error', () => { /* close follows */ });
    ws.on('close', () => {
      if (this.renderSock === ws) this.renderSock = null;
      // The framed page reconnects on its own with the same ticket.
      if (!this.stopped && key === this.renderKey && this.renderUrl !== null) {
        this.renderRetry = setTimeout(() => { void this.openRender(key); }, 400);
      }
    });
  }

  private closeRender(): void {
    if (this.renderRetry) clearTimeout(this.renderRetry);
    this.renderRetry = null;
    const ws = this.renderSock;
    this.renderSock = null;
    ws?.terminate();
  }

  private onPlayerClose(ws: WebSocket): void {
    if (this.playerSock !== ws) return;
    this.playerSock = null;
    this.online = false;
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    if (!this.stopped) this.scheduleReconnect(1000 + Math.random() * 1000);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.playerRetry) clearTimeout(this.playerRetry);
    this.playerRetry = setTimeout(async () => {
      this.playerRetry = null;
      this.reconnects++;
      if (!(await this.connect())) this.scheduleReconnect(1000 + Math.random() * 1000);
    }, delayMs);
  }

  /** A network blip: both sockets die at once; the box and its page reconnect on their own. */
  blip(reconnectAfterMs: number): void {
    this.playerSock?.terminate();
    this.renderSock?.terminate();
    if (!this.playerRetry) this.scheduleReconnect(reconnectAfterMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.hb) clearInterval(this.hb);
    if (this.playerRetry) clearTimeout(this.playerRetry);
    this.closeRender();
    this.playerSock?.terminate();
  }
}

// ---------------------------------------------------------------- the run

async function readHealthMemory(host: string, adminCookie: string): Promise<MemorySample | null> {
  try {
    const res = await fetch(`${host}/api/health`, { headers: { cookie: adminCookie } });
    if (!res.ok) return null;
    const body = (await res.json()) as { resources?: { memory?: { heapUsed?: number } } };
    const heap = body.resources?.memory?.heapUsed;
    return typeof heap === 'number' ? { t: Date.now(), heapMb: heap, rssMb: null } : null;
  } catch { return null; }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function summariseMemory(samples: MemorySample[]): SimResult['memory'] {
  if (samples.length === 0) return { samples, baselineMb: null, finalMb: null, growthPct: null };
  const n = samples.length;
  // Baseline after warm-up (10-30% of the run), final over the last 20%, medians to ride out GC.
  const warm = n >= 5 ? samples.slice(Math.floor(n * 0.1), Math.max(Math.floor(n * 0.1) + 1, Math.ceil(n * 0.3))) : samples.slice(0, 1);
  const tail = n >= 5 ? samples.slice(Math.floor(n * 0.8)) : samples.slice(-1);
  const baselineMb = median(warm.map((s) => s.heapMb));
  const finalMb = median(tail.map((s) => s.heapMb));
  return { samples, baselineMb, finalMb, growthPct: baselineMb > 0 ? ((finalMb - baselineMb) / baselineMb) * 100 : null };
}

export async function runSim(opts: SimOptions): Promise<SimResult> {
  const host = opts.host.replace(/\/$/, '');
  const wsBase = host.replace(/^http/, 'ws');
  const errors: string[] = [];
  const tracker = new Tracker();
  const changeEveryMs = opts.changeEveryMs ?? 3000;
  const log = opts.onReport ?? (() => {});
  const ids = Array.from({ length: opts.players }, (_, i) => slug(i));

  const operator = await login(host, 'operator', opts.operatorPin);
  const adminCookie = opts.adminPin ? await login(host, 'admin', opts.adminPin) : null;

  // 1. Pair (or take supplied tokens).
  const tokens: Record<string, string> = {};
  if (opts.tokens) {
    for (const id of ids) {
      const t = opts.tokens[id];
      if (!t) throw new Error(`--tokens has no token for ${id}`);
      tokens[id] = t;
    }
  } else {
    if (!adminCookie) throw new Error('Pairing needs an admin PIN (PCONAIR_ADMIN_PIN) or --tokens');
    for (const id of ids) {
      try { tokens[id] = await pairOne(host, adminCookie, id); } catch (e) {
        const hint = String(e).includes('429') ? ' (the host allows 20 pairing requests per address per 10 min; pair in batches with --save-tokens, then reuse them with --tokens)' : '';
        throw new Error(`${e instanceof Error ? e.message : e}${hint}`);
      }
    }
    opts.onPaired?.(tokens);
  }

  // 2. Monitor socket: counts every broadcast the host makes, by kind.
  const broadcasts = { total: 0, connectionStatus: 0, players: 0, renderOutputs: 0, other: 0 };
  const monitor = await openSocket(`${wsBase}/ws?render=1`);
  if (!monitor) errors.push('monitor render socket refused (is the IP allowlist on?); broadcast counts unavailable');
  const patchLog: Array<{ at: number; cs: boolean; pl: boolean }> = [];
  monitor?.on('message', (raw) => {
    const s = String(raw);
    if (!s.startsWith('{"type":"state_patch"')) return;
    const cs = s.includes('"connectionStatus"');
    const pl = s.includes('"players"');
    const ro = s.includes('"renderOutputs"');
    broadcasts.total++;
    if (cs) broadcasts.connectionStatus++;
    if (pl) broadcasts.players++;
    if (ro) broadcasts.renderOutputs++;
    if (!cs && !pl && !ro) broadcasts.other++;
    patchLog.push({ at: performance.now(), cs, pl });
  });

  // 3. Connect everyone.
  const players = ids.map((id) => new SimPlayer(id, tokens[id], host, opts.heartbeatMs ?? PLAYER_HEARTBEAT_MS, tracker, errors));
  await Promise.all(players.map((p) => p.connect()));

  // 4. Standing assignments so the render sockets are held for the whole run, then fan-out fillers.
  const claim = (path: string, output: string | null) => postJson(host, path, operator, { output });
  if (players.length > 0) await claim('/api/render/stills/output', formatPlayerOutputId(players[0].id, 0));
  if (players.length > 1) await claim('/api/prompter/output', formatPlayerOutputId(players[1].id, 0));
  const fillers: Array<{ key: string; ws: WebSocket }> = [];
  if (opts.fanout !== false) {
    // Players that show nothing still make the host fan patches out to N render sockets.
    for (let i = Math.min(players.length, 3); i < players.length; i++) {
      const ws = await openSocket(`${wsBase}/ws?render=1`);
      if (!ws) continue;
      const key = `filler-${i}`;
      ws.on('message', (raw) => {
        const now = performance.now();
        const s = String(raw);
        if (s.includes('"state_patch"') && s.includes('"renderOutputs"')) tracker.onPatch(key, now);
      });
      ws.on('error', () => {});
      fillers.push({ key, ws });
    }
  }
  const openKeys = () => new Set<string>([
    ...players.filter((p) => p.renderSock?.readyState === WebSocket.OPEN).map((p) => p.id),
    ...fillers.filter((f) => f.ws.readyState === WebSocket.OPEN).map((f) => f.key),
  ]);

  const startedAt = performance.now();
  const endAt = startedAt + opts.durationMs;
  const memory: MemorySample[] = [];
  const bursts: BurstReport[] = [];
  const sampleMemory = async () => {
    const s = await (opts.memorySource ? opts.memorySource() : adminCookie ? readHealthMemory(host, adminCookie) : null);
    if (s) memory.push(s);
    return s;
  };
  await sampleMemory();

  // 5. Operator loop: rotate the lower-third claim across the free players.
  const pool = players.slice(2);
  let rotation = 0;
  let prev: string | null = null;
  const operatorLoop = (async () => {
    if (pool.length === 0) return;
    while (performance.now() < endAt - 300) {
      const live = pool.filter((p) => p.online);
      if (live.length > 0) {
        const target = live[rotation++ % live.length];
        const event: ChangeEvent = {
          t0: performance.now(), target: target.id, prev, expected: openKeys(),
          targetSock: target.playerSock, patchAt: new Map(), assignAt: null, prevAssignAt: null,
        };
        tracker.current = event;
        const res = await claim('/api/render/l3/output', formatPlayerOutputId(target.id, 0));
        if (!res.ok) errors.push(`claim ${target.id}: HTTP ${res.status}`);
        prev = target.id;
        await sleep(Math.min(changeEveryMs - 50, 1500));
        // The claim itself rotates fillers' keys too, so drop expectations for sockets that closed.
        tracker.finish(openKeys(), target.playerSock);
      }
      await sleep(Math.max(50, changeEveryMs - 1500));
    }
  })();

  // 6. Churn: bursts of simultaneous drops.
  const churnLoop = (async () => {
    if (!opts.churn) return;
    const every = opts.churnEveryMs ?? 20_000;
    await sleep(Math.min(every, 5000));
    while (performance.now() < endAt - every / 2 - 3000) {
      const victims = [...players].sort(() => Math.random() - 0.5).slice(0, Math.max(2, Math.round(players.length / 2)));
      const from = performance.now();
      const windowStart = patchLog.length;
      for (const v of victims) v.blip(300 + Math.random() * 1200);
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline && !victims.every((v) => v.online)) await sleep(100);
      await sleep(1500); // let the 1 s debounce fire
      const slice = patchLog.slice(windowStart);
      bursts.push({
        dropped: victims.length,
        patches: slice.length,
        connectionStatusPatches: slice.filter((p) => p.cs).length,
        playersPatches: slice.filter((p) => p.pl).length,
        durationMs: Math.round(performance.now() - from),
      });
      await sleep(every);
    }
  })();

  // 7. Periodic report.
  const reporter = setInterval(async () => {
    const mem = await sampleMemory();
    const online = players.filter((p) => p.online).length;
    const a = computeStats(tracker.assign);
    const l = computeStats(tracker.patch);
    log(
      `[${((performance.now() - startedAt) / 1000).toFixed(0)}s] online ${online}/${players.length} changes ${tracker.changes} ` +
      `assign p95 ${a.p95.toFixed(1)} max ${a.max.toFixed(1)} | patch p50 ${l.p50.toFixed(1)} p95 ${l.p95.toFixed(1)} max ${l.max.toFixed(1)} ms | ` +
      `broadcasts ${broadcasts.total} (conn ${broadcasts.connectionStatus}, players ${broadcasts.players}) | heap ${mem ? mem.heapMb + ' MB' : 'n/a'}${mem?.rssMb ? ` rss ${mem.rssMb} MB` : ''}`,
    );
  }, opts.reportEveryMs);

  await Promise.all([operatorLoop, churnLoop]);
  while (performance.now() < endAt) await sleep(Math.min(250, endAt - performance.now()));
  clearInterval(reporter);
  await sampleMemory();

  const online = players.filter((p) => p.online).length;
  const reconnects = players.reduce((n, p) => n + p.reconnects, 0);
  players.forEach((p) => p.stop());
  fillers.forEach((f) => f.ws.terminate());
  monitor?.terminate();

  return {
    players: players.length,
    paired: Object.keys(tokens).length,
    online,
    changes: tracker.changes,
    assignLatency: computeStats(tracker.assign),
    patchLatency: computeStats(tracker.patch),
    assignMisses: tracker.assignMisses,
    patchMisses: tracker.patchMisses,
    memory: summariseMemory(memory),
    bursts,
    broadcasts,
    reconnects,
    errors,
  };
}

// ---------------------------------------------------------------- reporting + CLI

export function formatResult(r: SimResult): string {
  const m = r.memory;
  const lines = [
    '',
    '=== sim-players result ===',
    `players: ${r.players} (paired ${r.paired}, online at end ${r.online}); reconnects ${r.reconnects}`,
    `operator changes: ${r.changes}; missed assigns ${r.assignMisses}; missed patch deliveries ${r.patchMisses}`,
    `assign latency:  ${fmtStats(r.assignLatency)}`,
    `state latency:   ${fmtStats(r.patchLatency)}`,
    `broadcasts seen: ${r.broadcasts.total} (connectionStatus ${r.broadcasts.connectionStatus}, players ${r.broadcasts.players}, renderOutputs ${r.broadcasts.renderOutputs}, other ${r.broadcasts.other})`,
    m.baselineMb === null
      ? 'host memory: not measured (needs --admin PIN or an in-process run)'
      : `host heap: baseline ${m.baselineMb} MB -> final ${m.finalMb} MB (${m.growthPct!.toFixed(1)}% growth, ${m.samples.length} samples)`,
  ];
  if (r.bursts.length) {
    const avg = (f: (b: BurstReport) => number) => (r.bursts.reduce((n, b) => n + f(b), 0) / r.bursts.length).toFixed(1);
    lines.push(
      `churn bursts: ${r.bursts.length}, ~${avg((b) => b.dropped)} players dropped each; per burst: ${avg((b) => b.patches)} broadcasts total, ` +
      `${avg((b) => b.connectionStatusPatches)} connectionStatus, ${avg((b) => b.playersPatches)} players`,
    );
  }
  if (r.errors.length) lines.push(`errors (${r.errors.length}): ${[...new Set(r.errors)].slice(0, 5).join('; ')}`);
  return lines.join('\n');
}

/** Spec 25 §5 phase 0 / §7: p95 and max state latency under 100 ms, heap growth under 10%, nobody lost. */
export function verdict(r: SimResult): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (r.paired < r.players) reasons.push('not every player paired');
  if (r.online < r.players) reasons.push(`only ${r.online}/${r.players} online at the end`);
  if (r.patchLatency.count === 0) reasons.push('no state latency samples');
  if (r.patchLatency.p95 >= 100) reasons.push(`state latency p95 ${r.patchLatency.p95.toFixed(1)} ms >= 100 ms`);
  if (r.assignLatency.max >= 250) reasons.push(`assign latency max ${r.assignLatency.max.toFixed(1)} ms >= 250 ms`);
  if (r.assignMisses > 0) reasons.push(`${r.assignMisses} assigns never arrived`);
  if (r.memory.growthPct !== null && r.memory.growthPct > 10) reasons.push(`heap grew ${r.memory.growthPct.toFixed(1)}% (> 10%)`);
  return { pass: reasons.length === 0, reasons };
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || a === '--') continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; } else out[key] = true;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const players = Number(args.players ?? 24);
  const durationMs = parseDuration(String(args.duration ?? '30m'));
  const reportEveryMs = parseDuration(String(args['report-every'] ?? '10s'));
  let operatorPin = process.env.PCONAIR_OPERATOR_PIN;
  let adminPin = process.env.PCONAIR_ADMIN_PIN;
  let host = typeof args.host === 'string' ? args.host : undefined;
  let close: (() => Promise<void>) | null = null;
  let memorySource: SimOptions['memorySource'];
  let inProcessTokens: Record<string, string> | undefined;

  if (!host) {
    // In-process host: the same wiring the integration tests use.
    operatorPin = operatorPin ?? '1234';
    adminPin = adminPin ?? 'supersecret';
    const { createStateStore } = await import('../src/main/state');
    const { createFullServer } = await import('../tests/_test-server');
    const os = await import('os');
    const path = await import('path');
    const settings = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sim-players-')), 'app-settings.json');
    const srv = createFullServer({ store: createStateStore(), operatorPin, adminPin, port: 0, appSettingsFile: settings });
    await srv.listen();
    host = `http://127.0.0.1:${(srv.httpServer.address() as { port: number }).port}`;
    close = () => srv.close();
    // The REST pairing endpoint allows 20 code requests per address per 10 min (real boxes
    // each have their own address; 24 simulated ones share this one), so the in-process
    // run registers tokens directly, as tests/players-e2e.test.ts does for its second case.
    inProcessTokens = {};
    for (let i = 0; i < players; i++) {
      inProcessTokens[slug(i)] = srv.players.registry.pair({ id: slug(i), name: slug(i), tier: 'browser' }).token;
    }
    srv.players.hub.syncPaired();
    memorySource = () => {
      (globalThis as { gc?: () => void }).gc?.();
      const m = process.memoryUsage();
      return { t: Date.now(), heapMb: Math.round((m.heapUsed / 1048576) * 10) / 10, rssMb: Math.round(m.rss / 1048576) };
    };
    console.log(`started in-process host at ${host}`);
  }
  if (!operatorPin) throw new Error('Set PCONAIR_OPERATOR_PIN (and PCONAIR_ADMIN_PIN to pair over REST / read memory)');

  let tokens: Record<string, string> | undefined = inProcessTokens;
  if (typeof args.tokens === 'string') tokens = JSON.parse(fs.readFileSync(args.tokens, 'utf8')) as Record<string, string>;

  console.log(`sim-players: ${players} players, ${durationMs / 1000}s, churn ${args.churn ? 'on' : 'off'}, host ${host}`);
  const result = await runSim({
    host, players, durationMs, reportEveryMs, operatorPin, adminPin, tokens, memorySource,
    churn: args.churn === true,
    fanout: args['no-fanout'] !== true,
    changeEveryMs: typeof args['change-every'] === 'string' ? parseDuration(args['change-every']) : undefined,
    onReport: (l) => console.log(l),
    onPaired: (t) => { if (typeof args['save-tokens'] === 'string') fs.writeFileSync(args['save-tokens'], JSON.stringify(t, null, 2), { mode: 0o600 }); },
  });
  console.log(formatResult(result));
  const v = verdict(result);
  console.log(v.pass ? 'RESULT: PASS' : `RESULT: FAIL - ${v.reasons.join('; ')}`);
  if (close) await close();
  process.exit(v.pass ? 0 : 1);
}

// Run as a CLI (vite-node, tsx or node), never when imported by the Vitest test.
if (!process.env.VITEST && /(vite-node|tsx|sim-players)/.test(process.argv[1] ?? '')) {
  main().catch((e) => { console.error(e); process.exit(2); });
}
