// Spec 25 §3.12 item 1 — external WebRTC sources (VDO.Ninja view links).
// Shared by the host (validation on save/assign) and tests. The /player/ shell
// repeats the origin check in its own ES5 script (src/main/player-shell/page.ts);
// tests/webrtc-sources-shell-parity.test.ts keeps the two in step.

export interface WebrtcSource {
  id: string;
  name: string;
  /** A VDO.Ninja *view* link, exactly as saved by the admin. */
  url: string;
}

/**
 * Origins a source may point at unless the admin changes the list. A
 * self-hosted instance (for example `http://192.168.1.22:8900`) is added by the
 * admin; no address is built in.
 */
export const DEFAULT_WEBRTC_ALLOWED_ORIGINS: readonly string[] = ['https://vdo.ninja'];

/** VDO.Ninja view parameters PConAir adds when absent (checked against VDO.Ninja's main.js). */
export const WEBRTC_CLEAN_PARAM = 'cleanoutput';
export const WEBRTC_NOAUDIO_PARAM = 'noaudio';
/** VDO.Ninja aliases that already mean the same thing. */
const CLEAN_ALIASES = ['cleanoutput', 'clean', 'cleanish'];
const NOAUDIO_ALIASES = ['noaudio', 'na', 'hideaudio'];

/** RFC 1918, 100.64/10 (Tailscale), loopback and `localhost`. Literals only; no DNS. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '[::1]' || h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

type Parsed = { ok: true; url: URL } | { ok: false; message: string };

function parseWebUrl(raw: unknown): Parsed {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, message: 'A URL is required' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: 'Not a valid absolute URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, message: 'Only http and https URLs are allowed' };
  if (url.username || url.password) return { ok: false, message: 'URLs with embedded credentials are not allowed' };
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    return { ok: false, message: 'Plain http is only allowed for localhost, private LAN and Tailscale addresses' };
  }
  return { ok: true, url };
}

export type OriginResult = { ok: true; origin: string } | { ok: false; message: string };

/** Reduce an admin-entered value to a canonical origin, enforcing the https/private rule. */
export function normalizeWebrtcOrigin(raw: unknown): OriginResult {
  const p = parseWebUrl(raw);
  if (!p.ok) return p;
  return { ok: true, origin: p.url.origin };
}

export type OriginsResult = { ok: true; origins: string[] } | { ok: false; message: string };

/** Validate the whole allowlist; de-duplicates, keeps order. */
export function parseWebrtcOrigins(raw: unknown): OriginsResult {
  if (!Array.isArray(raw)) return { ok: false, message: 'webrtcAllowedOrigins must be an array of origins' };
  const origins: string[] = [];
  for (const entry of raw) {
    const r = normalizeWebrtcOrigin(entry);
    if (!r.ok) return { ok: false, message: `${JSON.stringify(entry)}: ${r.message}` };
    if (!origins.includes(r.origin)) origins.push(r.origin);
  }
  return { ok: true, origins };
}

export type UrlCheck = { ok: true } | { ok: false; message: string };

/** Is `raw` a loadable link whose origin is on the allowlist? Used on save, on assign and by the hub. */
export function checkWebrtcUrl(raw: unknown, allowedOrigins: readonly string[]): UrlCheck {
  const p = parseWebUrl(raw);
  if (!p.ok) return p;
  if (!allowedOrigins.includes(p.url.origin)) {
    return { ok: false, message: `Origin ${p.url.origin} is not on the WebRTC origin allowlist` };
  }
  return { ok: true };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The link a player loads: the saved link plus `cleanoutput` and `noaudio` where absent. */
export function buildWebrtcPlayerUrl(saved: string): string {
  const hashAt = saved.indexOf('#');
  const hash = hashAt >= 0 ? saved.slice(hashAt) : '';
  let base = hashAt >= 0 ? saved.slice(0, hashAt) : saved;
  const qAt = base.indexOf('?');
  const query = qAt >= 0 ? base.slice(qAt + 1) : '';
  const keys = new Set(query.split('&').filter(Boolean).map((kv) => safeDecode(kv.split('=')[0]).toLowerCase()));
  const add: string[] = [];
  if (!CLEAN_ALIASES.some((k) => keys.has(k))) add.push(WEBRTC_CLEAN_PARAM);
  if (!NOAUDIO_ALIASES.some((k) => keys.has(k))) add.push(WEBRTC_NOAUDIO_PARAM);
  if (add.length === 0) return saved;
  base += (qAt >= 0 ? (query === '' || base.endsWith('&') ? '' : '&') : '?') + add.join('&');
  return base + hash;
}
