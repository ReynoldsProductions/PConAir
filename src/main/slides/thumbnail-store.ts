/**
 * Host-side slide thumbnail holder (spec 25 §3.6).
 *
 * Thumbnails used to live in AppState as data URLs, so every slide change
 * pushed a ~1280px image to every WebSocket client. Now the bytes live here,
 * are served from GET /api/slides/thumbnail/{current|next}?rev=N, and AppState
 * carries only the per-image revision numbers.
 */

export type ThumbnailKind = 'current' | 'next';

export type StoredThumbnail =
  | { kind: 'image'; mime: string; data: Buffer; rev: number }
  | { kind: 'redirect'; url: string; rev: number };

interface Entry {
  source: string | null;
  thumb: StoredThumbnail | null;
  rev: number;
}

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is;
const REMOTE_URL = /^https?:\/\//i;

export function createSlideThumbnailStore() {
  const entries: Record<ThumbnailKind, Entry> = {
    current: { source: null, thumb: null, rev: 0 },
    next: { source: null, thumb: null, rev: 0 },
  };

  /** Store a new image (data URL or remote http(s) URL) or null to clear. Returns the new rev, or null if unchanged/rejected. */
  function set(kind: ThumbnailKind, source: string | null): number | null {
    const e = entries[kind];
    if (source === e.source) return null;
    let parsed: { kind: 'image'; mime: string; data: Buffer } | { kind: 'redirect'; url: string } | null = null;
    if (source !== null) {
      const m = DATA_URL.exec(source);
      if (m) parsed = { kind: 'image', mime: m[1].toLowerCase(), data: Buffer.from(m[2], 'base64') };
      else if (REMOTE_URL.test(source)) parsed = { kind: 'redirect', url: source };
      else return null;
    }
    e.rev += 1;
    e.source = source;
    e.thumb = parsed ? ({ ...parsed, rev: e.rev } as StoredThumbnail) : null;
    return e.rev;
  }

  return {
    set,
    get: (kind: ThumbnailKind): StoredThumbnail | null => entries[kind].thumb,
    rev: (kind: ThumbnailKind): number => entries[kind].rev,
    /** The original string as captured (data URL or remote URL), for the legacy /thumbnails endpoint. */
    legacy: (kind: ThumbnailKind): string | null => entries[kind].source,
  };
}

export type SlideThumbnailStore = ReturnType<typeof createSlideThumbnailStore>;
