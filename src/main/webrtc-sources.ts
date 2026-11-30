// Spec 25 §3.12 item 1 — the saved WebRTC (VDO.Ninja view link) sources.
// Follows the script-docs pattern: a Map-backed store with an onChange hook,
// persisted into the active show profile by the server wiring. Unlike script
// docs it also takes the origin allowlist, because a link whose origin isn't
// allowed must never be saved (the shell re-checks, but a bad entry would
// only surface later as a source that silently shows nothing).

import { randomUUID } from 'crypto';
import { checkWebrtcUrl, type WebrtcSource } from '../shared/webrtc-sources';

export class WebrtcSourceValidationError extends Error {
  constructor(message: string, readonly code: 'INVALID_URL' | 'WEBRTC_ORIGIN_NOT_ALLOWED' | 'INVALID_NAME') {
    super(message);
    this.name = 'WebrtcSourceValidationError';
  }
}

export interface WebrtcSourceInput {
  name?: unknown;
  url?: unknown;
}

const NAME_MAX = 64;

export function createWebrtcSourcesStore(opts: {
  getAllowedOrigins: () => readonly string[];
  onChange?: (list: WebrtcSource[]) => void;
}) {
  const sources = new Map<string, WebrtcSource>();

  function list(): WebrtcSource[] {
    return Array.from(sources.values()).map((s) => ({ ...s }));
  }

  function touch(): void {
    opts.onChange?.(list());
  }

  function validate(input: WebrtcSourceInput): { name: string; url: string } {
    if (typeof input.name !== 'string' || input.name.trim() === '' || input.name.trim().length > NAME_MAX) {
      throw new WebrtcSourceValidationError(`name is required (1-${NAME_MAX} characters)`, 'INVALID_NAME');
    }
    const url = typeof input.url === 'string' ? input.url.trim() : input.url;
    const check = checkWebrtcUrl(url, opts.getAllowedOrigins());
    if (!check.ok) {
      const notAllowed = check.message.includes('allowlist');
      throw new WebrtcSourceValidationError(check.message, notAllowed ? 'WEBRTC_ORIGIN_NOT_ALLOWED' : 'INVALID_URL');
    }
    return { name: input.name.trim(), url: url as string };
  }

  return {
    list,
    findById(id: string): WebrtcSource | null {
      const s = sources.get(id);
      return s ? { ...s } : null;
    },
    create(input: WebrtcSourceInput): WebrtcSource {
      const v = validate(input);
      const source: WebrtcSource = { id: randomUUID(), ...v };
      sources.set(source.id, source);
      touch();
      return { ...source };
    },
    update(id: string, input: WebrtcSourceInput): WebrtcSource | null {
      if (!sources.has(id)) return null;
      const source: WebrtcSource = { id, ...validate(input) };
      sources.set(id, source);
      touch();
      return { ...source };
    },
    remove(id: string): boolean {
      const ok = sources.delete(id);
      if (ok) touch();
      return ok;
    },
    /** Boot-time load from the profile. Not validated: a source whose origin left the allowlist stays listed (it just shows nothing). No onChange. */
    replaceAll(items: WebrtcSource[]): void {
      sources.clear();
      for (const s of items) {
        if (s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.url === 'string') {
          sources.set(s.id, { id: s.id, name: s.name, url: s.url });
        }
      }
    },
  };
}

export type WebrtcSourcesStore = ReturnType<typeof createWebrtcSourcesStore>;

/**
 * Shape check for sources arriving in an imported profile bundle. The origin
 * allowlist is a per-host app setting, so it isn't applied here: a source for
 * an origin this host doesn't allow is kept and refused at assignment time.
 */
export function validateImportedWebrtcSources(raw: unknown): { ok: true; value: WebrtcSource[] } | { ok: false; errors: string[] } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, errors: ['webrtcSources must be an array'] };
  const errors: string[] = [];
  const value: WebrtcSource[] = [];
  const ids = new Set<string>();
  raw.forEach((s, i) => {
    const r = s as Partial<WebrtcSource> | null;
    if (!r || typeof r !== 'object') { errors.push(`webrtcSources[${i}] is not an object`); return; }
    if (typeof r.id !== 'string' || r.id === '' || r.id.length > 64 || ids.has(r.id)) { errors.push(`webrtcSources[${i}].id is missing, too long or duplicated`); return; }
    if (typeof r.name !== 'string' || r.name.trim() === '' || r.name.trim().length > NAME_MAX) { errors.push(`webrtcSources[${i}].name is invalid`); return; }
    let proto = '';
    try { proto = typeof r.url === 'string' ? new URL(r.url).protocol : ''; } catch { proto = ''; }
    if (proto !== 'https:' && proto !== 'http:') { errors.push(`webrtcSources[${i}].url must be an http(s) URL`); return; }
    ids.add(r.id);
    value.push({ id: r.id, name: r.name.trim(), url: r.url as string });
  });
  return errors.length ? { ok: false, errors } : { ok: true, value };
}
