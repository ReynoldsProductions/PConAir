import type { PrompterReadingState } from '../../shared/types';
import { makePrompterReadingState } from '../../shared/types';

/**
 * Reading position, reported by prompter displays.
 *
 * The prompter's scroll position is in pixels of whichever display renders
 * it, so the same offset sits on different words at different font sizes or
 * margins. Only a display that has laid the script out knows which words are
 * on its reading marker, so each `/prompter/` page reports the character
 * offset of the line on its marker over its WebSocket, and this tracker
 * publishes one of those reports as `AppState.prompterReading`.
 *
 * Which report wins: a primary display (the app's own output window, or a
 * browser display opened with `?primary=1`) beats any other; among equals,
 * the one that connected first. Reports are advisory and come from
 * unauthenticated read-only sockets, so they can only ever change what an
 * operator sees on Companion, never what the talent reads.
 */

/** Per-socket message budget. A display sends a few per second at most. */
export const READING_MAX_MESSAGES_PER_SEC = 20;

interface Reporter {
  primary: boolean;
  connectedAt: number;
  charIndex: number | null;
  windowStart: number;
  windowCount: number;
}

export interface ReadingTracker {
  add(id: symbol, opts: { primary: boolean }, now: number): void;
  remove(id: symbol, now: number): void;
  report(id: symbol, charIndex: number, now: number): void;
  /** A new script was loaded: every stored position is stale. */
  clearReports(now: number): void;
  /** Rate limiter: false when this socket has used its budget for the current second. */
  allow(id: symbol, now: number): boolean;
  current(): PrompterReadingState;
}

/**
 * Validate a `{type:'prompter_reading', charIndex, scriptLength}` message
 * against the script currently loaded. `scriptLength` must match, so a report
 * computed from the previous script's layout (in flight while a new one
 * loads) is dropped instead of pointing into the wrong text.
 */
export function parseReadingMessage(msg: unknown, script: string): number | null {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return null;
  const m = msg as { type?: unknown; charIndex?: unknown; scriptLength?: unknown };
  if (m.type !== 'prompter_reading') return null;
  if (typeof m.charIndex !== 'number' || !Number.isInteger(m.charIndex)) return null;
  if (m.scriptLength !== script.length) return null;
  if (m.charIndex < 0 || m.charIndex > script.length) return null;
  return m.charIndex;
}

export function createReadingTracker(onChange: (state: PrompterReadingState) => void): ReadingTracker {
  const reporters = new Map<symbol, Reporter>();
  let published: PrompterReadingState = makePrompterReadingState();

  function choose(): Reporter | null {
    let best: Reporter | null = null;
    for (const r of reporters.values()) {
      if (r.charIndex === null) continue;
      if (
        best === null ||
        (r.primary && !best.primary) ||
        (r.primary === best.primary && r.connectedAt < best.connectedAt)
      ) {
        best = r;
      }
    }
    return best;
  }

  function recompute(now: number): void {
    const chosen = choose();
    const charIndex = chosen ? chosen.charIndex : null;
    const source: PrompterReadingState['source'] = chosen ? (chosen.primary ? 'primary' : 'display') : null;
    const count = reporters.size;
    if (charIndex === published.charIndex && source === published.source && count === published.reporters) return;
    published = { charIndex, source, reporters: count, updatedAt: now };
    onChange(published);
  }

  return {
    add(id, opts, now) {
      reporters.set(id, { primary: opts.primary, connectedAt: now, charIndex: null, windowStart: now, windowCount: 0 });
      recompute(now);
    },
    remove(id, now) {
      if (!reporters.delete(id)) return;
      recompute(now);
    },
    report(id, charIndex, now) {
      const r = reporters.get(id);
      if (!r) return;
      r.charIndex = charIndex;
      recompute(now);
    },
    clearReports(now) {
      for (const r of reporters.values()) r.charIndex = null;
      recompute(now);
    },
    allow(id, now) {
      const r = reporters.get(id);
      if (!r) return false;
      if (now - r.windowStart >= 1000) {
        r.windowStart = now;
        r.windowCount = 0;
      }
      r.windowCount += 1;
      return r.windowCount <= READING_MAX_MESSAGES_PER_SEC;
    },
    current() {
      return published;
    },
  };
}
