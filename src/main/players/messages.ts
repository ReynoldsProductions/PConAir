// Spec 25 §3.5 — strict parsing of player → host messages. Anything that
// doesn't match the schema exactly is junk and returns null. Unknown extra
// keys are ignored (never read or copied), so later phases can add fields.

import {
  MAX_PLAYER_OUTPUTS,
  type PlayerHeartbeatOutput,
  type PlayerHelloOutput,
  type PlayerMsg,
  type PlayerTier,
  type ReceivedVideo,
} from '../../shared/players';
import { parseRtcPlayerMsg } from './rtc-messages';
import { isPlayerTier } from './registry';

export const MAX_LABEL_CHARS = 64;
export const MAX_APP_VERSION_CHARS = 64;
export const MAX_URL_CHARS = 2048;
export const MAX_ERROR_CHARS = 1000;
const MAX_DIMENSION = 16384;
const MAX_RATE = 1000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_PLAYER_OUTPUTS;
const isIntIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const isNumIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

function cleanString(v: unknown, max: number, allowEmpty = false): string | null {
  if (typeof v !== 'string' || v.length > max || CONTROL_CHARS.test(v)) return null;
  if (!allowEmpty && v.length === 0) return null;
  return v;
}

function parseHelloOutput(v: unknown): PlayerHelloOutput | null {
  if (!isObj(v)) return null;
  const label = cleanString(v.label, MAX_LABEL_CHARS);
  if (!isIndex(v.index) || label === null) return null;
  if (!isIntIn(v.width, 0, MAX_DIMENSION) || !isIntIn(v.height, 0, MAX_DIMENSION)) return null;
  const refreshHz = v.refreshHz === undefined || v.refreshHz === null ? null : v.refreshHz;
  if (refreshHz !== null && !isNumIn(refreshHz, 1, MAX_RATE)) return null;
  return { index: v.index, label, width: v.width, height: v.height, refreshHz };
}

function parseHello(o: Obj): PlayerMsg | null {
  if (!isPlayerTier(o.tier)) return null;
  let appVersion: string | undefined;
  if (o.appVersion !== undefined) {
    const v = cleanString(o.appVersion, MAX_APP_VERSION_CHARS);
    if (v === null) return null;
    appVersion = v;
  }
  if (!Array.isArray(o.outputs) || o.outputs.length < 1 || o.outputs.length > MAX_PLAYER_OUTPUTS) return null;
  const outputs: PlayerHelloOutput[] = [];
  const seen = new Set<number>();
  for (const raw of o.outputs) {
    const out = parseHelloOutput(raw);
    if (!out || seen.has(out.index)) return null;
    seen.add(out.index);
    outputs.push(out);
  }
  const tier: PlayerTier = o.tier;
  return appVersion === undefined ? { type: 'hello', tier, outputs } : { type: 'hello', tier, appVersion, outputs };
}

function parseHeartbeat(o: Obj, known: ReadonlySet<number>): PlayerMsg | null {
  if (!Number.isSafeInteger(o.seq) || (o.seq as number) < 0) return null;
  if (!Array.isArray(o.outputs) || o.outputs.length > MAX_PLAYER_OUTPUTS) return null;
  const outputs: PlayerHeartbeatOutput[] = [];
  const seen = new Set<number>();
  for (const raw of o.outputs) {
    if (!isObj(raw) || !isIndex(raw.index) || !known.has(raw.index) || seen.has(raw.index)) return null;
    const fps = raw.fps === null ? null : raw.fps;
    if (fps !== null && !isNumIn(fps, 0, MAX_RATE)) return null;
    const showing = raw.showing === null ? null : cleanString(raw.showing, MAX_URL_CHARS);
    if (raw.showing !== null && showing === null) return null;
    seen.add(raw.index);
    const out: PlayerHeartbeatOutput = { index: raw.index, fps, showing };
    if (raw.received !== undefined) {
      const received = parseReceived(raw.received);
      if (received === undefined) return null;
      out.received = received;
    }
    outputs.push(out);
  }
  return { type: 'heartbeat', seq: o.seq as number, outputs };
}

/** undefined = invalid. */
function parseReceived(v: unknown): ReceivedVideo | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isIntIn(v.width, 0, MAX_DIMENSION) || !isIntIn(v.height, 0, MAX_DIMENSION)) return undefined;
  const fps = v.fps === null || v.fps === undefined ? null : v.fps;
  if (fps !== null && !isNumIn(fps, 0, MAX_RATE)) return undefined;
  return { width: v.width, height: v.height, fps };
}

/**
 * Parse one decoded JSON message. `known` is the set of output indexes the
 * player declared in its hello; null before hello, when only hello is valid.
 */
export function parsePlayerMsg(v: unknown, known: ReadonlySet<number> | null): PlayerMsg | null {
  if (!isObj(v) || typeof v.type !== 'string') return null;
  if (v.type === 'hello') return parseHello(v);
  if (known === null) return null;
  switch (v.type) {
    case 'heartbeat':
      return parseHeartbeat(v, known);
    case 'ready': {
      const url = cleanString(v.url, MAX_URL_CHARS);
      if (!isIndex(v.index) || !known.has(v.index) || url === null) return null;
      return { type: 'ready', index: v.index, url };
    }
    case 'error': {
      if (!isIndex(v.index) || !known.has(v.index)) return null;
      if (typeof v.message !== 'string' || v.message.length > MAX_ERROR_CHARS) return null;
      return { type: 'error', index: v.index, message: v.message };
    }
    case 'rtc_answer':
    case 'rtc_ice':
      return parseRtcPlayerMsg(v, known);
    default:
      return null;
  }
}

/** A same-origin path such as `/render/l3?bg=black`; never `//host`, a scheme, or a backslash. */
export function isSameOriginPath(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_CHARS) return false;
  if (!url.startsWith('/') || url.startsWith('//') || url.includes('\\') || /[\s\u0000-\u001f\u007f]/.test(url)) return false;
  try {
    return new URL(url, 'http://pconair.invalid').origin === 'http://pconair.invalid';
  } catch {
    return false;
  }
}
