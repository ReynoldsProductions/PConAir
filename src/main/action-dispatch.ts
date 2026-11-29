import type { StateStore } from './state';
import type { AuthManager } from './auth';
import type { TransportEngine } from './packages/transport';
import type { PresetsStore } from './presets';
import type { L3CueStore } from './l3/cue-store';
import type { L3LogoStore } from './l3/logo-store';
import type { MediaLibraryStore } from './media-library/item-store';
import type { SlideshowEngine } from './media-library/slideshow';
import type { SlidesWindowManager } from './slides/window-manager';
import type { Mode, SlideshowTransition, ScoreboardState, LowerThirdState, LowerThirdsState, LowerThirdTheme, LowerThirdAnimationStyle, PrompterState, PrompterTextAlign, DocErrorCode } from '../shared/types';
import { PROMPTER_TEXT_ALIGNS, makePrompterState } from '../shared/types';
import { extractDocId } from './prompter/doc-source';
import type { DocFetchResult } from './prompter/doc-source';
import type { ScriptDocsStore } from './prompter/script-docs';
import { slideNextOp, slidePrevOp, slideGotoOp, slideReloadOp, slideLoadOp, slideOfflineModeOp } from './services/slide-ops';
import { urlLoadOp, urlReloadOp, setDisplayTargetOp } from './services/url-ops';
import { claimWebrtcSource } from './players/webrtc-claim';
import { fanOutSlideCommand } from './services/backup-fanout';
import type { AppSettings } from './app-settings';
import { stillsTakeOp, stillsClearOp } from './media-library/stills-ops';
import { forwardToExternalPrompter } from './prompter/forward';
import {
  start as prompterStart,
  stop as prompterStop,
  toggle as prompterToggle,
  rewind as prompterRewind,
  nudgePosition as prompterNudgePosition,
  scrollLines as prompterScrollLines,
  setSpeed as prompterSetSpeed,
  nudgeSpeed as prompterNudgeSpeed,
  setFontSize as prompterSetFontSize,
  nudgeFontSize as prompterNudgeFontSize,
  setScript as prompterSetScript,
  setMirror as prompterSetMirror,
  setSidePadding as prompterSetSidePadding,
  setTextAlign as prompterSetTextAlign,
  nudgeSidePadding as prompterNudgeSidePadding,
  setMarkerPosition as prompterSetMarkerPosition,
  nudgeMarkerPosition as prompterNudgeMarkerPosition,
  setMarkerVisible as prompterSetMarkerVisible,
  SPEED_STEP as PROMPTER_SPEED_STEP,
  FONT_SIZE_STEP as PROMPTER_FONT_SIZE_STEP,
  MARKER_POSITION_STEP as PROMPTER_MARKER_POSITION_STEP,
  SIDE_PADDING_STEP as PROMPTER_SIDE_PADDING_STEP,
} from './prompter/transport';

const LOWER_THIRD_THEMES: LowerThirdTheme[] = [
  'default', 'dark', 'dark_alt',
  'bright', 'bright_insider', 'bright_warm', 'bright_info',
  'palette_olive', 'palette_teal', 'palette_terracotta',
  'palette_plum', 'palette_copper', 'palette_sage',
];

const DEFAULT_SCOREBOARD: ScoreboardState = {
  teamA: 'HME',
  teamB: 'AWY',
  scoreA: 0,
  scoreB: 0,
  quarter: 'Q1',
  gameClock: '12:00',
  gameClockRunning: false,
  shotClock: 24,
  shotClockRunning: false,
  possession: null,
  foulsA: 0,
  foulsB: 0,
  timeoutsA: 7,
  timeoutsB: 7,
};

export type ActionResult =
  | { ok: true; body: unknown }
  | { ok: false; status: number; error: { code: string; message: string } };

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const LOWER_THIRD_ANIMATION_STYLES: LowerThirdAnimationStyle[] = [
  'fade', 'wipe', 'grow', 'slide-up', 'slide-down', 'zoom', 'flip',
];
const LOWER_THIRD_FADE_MS_MIN = 0;
// The operator UI's slider tops out at 5000ms, but the paired number input
// allows typing a larger custom value — this is the server-side ceiling for
// that, not the slider's suggested range.
const LOWER_THIRD_FADE_MS_MAX = 60000;
const LOWER_THIRD_DEFAULT_FADE_MS = 550;

export function createActionDispatcher(deps: {
  store: StateStore;
  auth: AuthManager;
  presets: PresetsStore;
  cues: L3CueStore;
  /** L3 logo asset store — enables the logoAssetId param on lower_third_apply. */
  logos?: L3LogoStore;
  /** Media library — enables stills_take / stills_clear / slideshow actions. */
  media?: MediaLibraryStore;
  /** Slideshow engine — must be the same instance the media-library router uses. */
  slideshow?: SlideshowEngine;
  /** Slides window manager — enables notes scroll/zoom actions. */
  windowManager?: SlidesWindowManager;
  /** Returns the active prompter base URL (empty string when not configured). */
  getPrompterHost?: () => string;
  /** Returns whether prompter proxy is enabled. */
  isPrompterEnabled?: () => boolean;
  /** Returns the current backup fan-out settings (primary mode only). */
  getBackupSettings?: () => { operationMode: AppSettings['operationMode']; backupIps: string[]; port: number };
  /**
   * Returns the live graphics-transport engine, or null when packages are
   * disabled. A thunk rather than a value: server.ts constructs the engine
   * (alongside the package hub) only inside createServer(), which in both
   * index.ts and tests/_test-server.ts runs AFTER this dispatcher is built.
   * Reading through a closure lets the caller wire the real engine in once
   * it exists, without reordering construction. Used by `panic`, which must
   * reach the *same* engine instance the HTTP transport routes use — a
   * second engine over the same hub would leave its pending setTimeouts
   * uncancelled and able to resurrect a "cleared" render later.
   */
  getTransportEngine?: () => TransportEngine | null;
  /**
   * Saved Google Doc script library (design doc
   * 2026-09-21-prompter-drive-scripts-design.md, section 6). Absent in a
   * context that never wires up script docs; the doc actions become
   * `unavailable()` rather than throwing.
   */
  scriptDocsStore?: ScriptDocsStore;
  /** `fetchDocText` bound to a real (or, in tests, fake) `DocTransport`. */
  fetchDoc?: (docId: string) => Promise<DocFetchResult>;
}) {
  const { store, presets, cues, logos, media, slideshow, windowManager, getPrompterHost, isPrompterEnabled, getBackupSettings, getTransportEngine, scriptDocsStore, fetchDoc } = deps;

  const reloadTimers = new Map<'A' | 'B', ReturnType<typeof setTimeout>>();

  /**
   * Apply a prompter transport op. The built-in display at `/prompter` follows
   * store state, so the op always lands locally; a third-party prompter
   * service, when one is configured, is mirrored best-effort on top.
   */
  async function prompterApply(
    next: PrompterState,
    forward: Record<string, unknown> | null
  ): Promise<ActionResult> {
    store.setState({ prompter: next });
    const forwarded = forward
      ? await forwardToExternalPrompter(
          { host: getPrompterHost?.() ?? '', enabled: isPrompterEnabled?.() ?? false },
          forward
        )
      : 'off';
    return { ok: true, body: { forwarded } };
  }

  function fanOut(endpoint: string, body: Record<string, unknown>): void {
    if (!getBackupSettings) return;
    const { operationMode, backupIps, port } = getBackupSettings();
    if (operationMode !== 'primary' || backupIps.length === 0) return;
    void fanOutSlideCommand(backupIps, port, endpoint, body, (msg) => console.warn(msg));
  }

  function unavailable(what: string): ActionResult {
    return { ok: false, status: 501, error: { code: 'INVALID_MODE', message: `${what} is not available on this server` } };
  }

  // ---- Google Doc script source (design doc section 6 — Companion) --------
  // Mirrors `src/main/routes/prompter.ts`'s `/api/prompter/doc/*` handlers
  // exactly (same safety invariant: a failed load/refresh, or a
  // staged-but-untaken refresh, never touches `script` or `doc.loadedHash`).
  // Companion reaches this dispatcher over the cookie-less WS/`/api/action`
  // path rather than those HTTP routes, which stay session-gated for the
  // Admin SPA.

  /** 400 for a bad request that never reached the network; 422 for a fetch that succeeded but the content is unusable; 502 for anything that failed to reach or read Google Docs. */
  function docErrorStatus(code: DocErrorCode): number {
    switch (code) {
      case 'INVALID_DOC_URL':
        return 400;
      case 'DOC_EMPTY':
      case 'DOC_TOO_LARGE':
        return 422;
      case 'DOC_UNREACHABLE':
      case 'DOC_NOT_READABLE':
        return 502;
      default:
        return 502;
    }
  }

  function patchDoc(fields: Partial<PrompterState['doc']>): PrompterState {
    const next: PrompterState = { ...store.getState().prompter, doc: { ...store.getState().prompter.doc, ...fields } };
    store.setState({ prompter: next });
    return next;
  }

  return async function executeAction(actionId: string, params: Record<string, unknown>): Promise<ActionResult> {
    const p = params ?? {};

    switch (actionId) {
      case 'slides_next': {
        const r = slideNextOp(store);
        if (r.ok) fanOut('/api/next-slide', {});
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_prev': {
        const r = slidePrevOp(store);
        if (r.ok) fanOut('/api/previous-slide', {});
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_goto': {
        const n = p.slide_number;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'slide_number must be a positive integer' } };
        }
        const r = slideGotoOp(store, n - 1);
        if (r.ok) fanOut('/api/go-to-slide', { slide: n });
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_reload': {
        const r = slideReloadOp(store);
        if (r.ok) fanOut('/api/reload-presentation', {});
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_load': {
        const deckUrl = str(p.deck_url);
        if (!deckUrl) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'deck_url is required' } };
        }
        const inst = str(p.instance);
        const r = slideLoadOp(store, deckUrl, inst === 'A' || inst === 'B' ? inst : undefined, str(p.backup_url));
        if (r.ok) fanOut('/api/open-presentation', { url: deckUrl });
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_goto_first': {
        const r = slideGotoOp(store, 0);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_goto_last': {
        const slides = store.getState().slides;
        if (!slides || slides.slideCount < 1) {
          return { ok: false, status: 409, error: { code: 'NO_ACTIVE_DECK', message: 'No deck is loaded' } };
        }
        const r = slideGotoOp(store, slides.slideCount - 1);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'slides_offline_mode': {
        // enabled omitted = toggle (Companion "toggle offline mode" button).
        const enabled = typeof p.enabled === 'boolean' ? p.enabled : !(store.getState().slides?.offlineMode ?? false);
        const r = slideOfflineModeOp(store, enabled);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'url_switch_ab':
      case 'slides_switch_ab':
      case 'ab_switch': {
        const state = store.getState();
        const next = state.abState.activeInstance === 'A' ? 'B' : 'A';
        store.setState({ abState: { ...state.abState, activeInstance: next } });
        return { ok: true, body: { abState: { activeInstance: next } } };
      }
      case 'load_url': {
        const url = str(p.url);
        if (!url) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'url is required' } };
        }
        const display = str(p.display);
        const r = urlLoadOp(store, url, display);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'load_url_preset': {
        const name = str(p.preset);
        if (!name) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'preset is required' } };
        }
        const list = presets.list();
        const found = list.find((x) => x.name === name) ?? list.find((x) => x.id === name);
        if (!found) {
          return { ok: false, status: 404, error: { code: 'PRESET_NOT_FOUND', message: `Preset '${name}' not found` } };
        }
        // Precedence: an explicit caller choice, then the preset's own target,
        // then the Admin -> Monitors default. A blank `display` is the UI's
        // "Default" option, not a choice — it must not shadow the preset.
        const explicit = str(p.display);
        const display = (explicit || undefined) ?? found.displayTarget ?? undefined;
        const r = urlLoadOp(store, found.url, display);
        if (!r.ok) return { ok: false, status: r.status, error: r.error };
        store.setState({ currentPreset: { id: found.id, name: found.name } });
        const s = store.getState();
        return {
          ok: true,
          body: {
            currentMode: s.currentMode,
            currentUrl: s.currentUrl,
            currentPreset: s.currentPreset,
            abState: s.abState,
          },
        };
      }
      case 'reload_url': {
        const r = urlReloadOp(store);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'reload_url_offair': {
        const inst = str(p.instance);
        const r = urlReloadOp(store, inst === 'A' || inst === 'B' ? inst : undefined);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'url_switch_to': {
        const instance = str(p.instance);
        if (instance !== 'A' && instance !== 'B') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'instance must be A or B' } };
        }
        const state = store.getState();
        store.setState({ abState: { ...state.abState, activeInstance: instance } });
        return { ok: true, body: { abState: { activeInstance: instance } } };
      }
      case 'set_mode': {
        const mode = str(p.mode) as Mode | undefined;
        const allowed: Mode[] = ['slides', 'url', 'media-library', 'camera', 'idle'];
        if (!mode || !allowed.includes(mode)) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: `mode must be one of: ${allowed.join(', ')}` } };
        }
        store.setState({ currentMode: mode });
        return { ok: true, body: { currentMode: mode } };
      }
      case 'set_display': {
        // An explicit null or empty string clears the override so the instance
        // follows the Admin -> Monitors default; an absent param is still a
        // caller mistake, not a request for the default.
        if (p.display === undefined) {
          return { ok: false, status: 400, error: { code: 'MISSING_PARAM', message: 'display is required' } };
        }
        const display = p.display === null ? null : str(p.display);
        if (display === undefined) {
          return { ok: false, status: 400, error: { code: 'MISSING_PARAM', message: 'display must be a string or null' } };
        }
        const inst = str(p.instance);
        const target = inst === 'A' || inst === 'B' ? inst : undefined;
        const r = setDisplayTargetOp(store, display, target);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'stills_take': {
        if (!media) return unavailable('Still store');
        const idOrName = str(p.item) ?? str(p.item_id);
        if (!idOrName) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'item (id or name) is required' } };
        }
        const r = stillsTakeOp(store, media, idOrName);
        return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status, error: r.error };
      }
      case 'stills_clear': {
        return { ok: true, body: stillsClearOp(store).body };
      }
      case 'stills_slideshow_play': {
        if (!slideshow || !media) return unavailable('Slideshow');
        const show = store.getState().mediaLibrary?.slideshow ?? null;
        const requestedIds = Array.isArray(p.item_ids)
          ? (p.item_ids as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        // No items given: resume a paused show, else restart the loaded list,
        // else play the whole library in upload order.
        if (requestedIds.length === 0 && show?.running && show.paused) {
          slideshow.resume();
          return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
        }
        const itemIds =
          requestedIds.length > 0
            ? requestedIds
            : show?.itemIds.length
              ? show.itemIds
              : media
                  .list() // newest-first; re-sort ascending for upload order
                  .slice()
                  .sort((x, y) => x.uploadedAt - y.uploadedAt)
                  .map((it) => it.id);
        const intervalSec =
          typeof p.interval_sec === 'number' && p.interval_sec >= 1 ? p.interval_sec : show?.intervalSec ?? 5;
        const transition: SlideshowTransition = p.transition === 'fade' ? 'fade' : p.transition === 'cut' ? 'cut' : show?.transition ?? 'cut';
        const r = slideshow.play({ itemIds, intervalSec, transition });
        if (!r.ok) {
          return { ok: false, status: 400, error: { code: 'ITEM_NOT_FOUND', message: r.error } };
        }
        return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
      }
      case 'stills_slideshow_pause': {
        if (!slideshow) return unavailable('Slideshow');
        if (!slideshow.pause()) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'No slideshow running' } };
        }
        return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
      }
      case 'stills_slideshow_resume': {
        if (!slideshow) return unavailable('Slideshow');
        if (!slideshow.resume()) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'No slideshow running' } };
        }
        return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
      }
      case 'stills_slideshow_stop': {
        if (!slideshow) return unavailable('Slideshow');
        slideshow.stop();
        return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
      }
      case 'stills_slideshow_next':
      case 'stills_slideshow_prev': {
        if (!slideshow) return unavailable('Slideshow');
        const moved = actionId === 'stills_slideshow_next' ? slideshow.next() : slideshow.prev();
        if (!moved) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'No slideshow loaded' } };
        }
        return { ok: true, body: { mediaLibrary: store.getState().mediaLibrary } };
      }
      case 'slides_notes_scroll_up': {
        windowManager?.scrollNotesUp();
        return { ok: true, body: {} };
      }
      case 'slides_notes_scroll_down': {
        windowManager?.scrollNotesDown();
        return { ok: true, body: {} };
      }
      case 'slides_notes_zoom_in': {
        windowManager?.zoomInNotes();
        return { ok: true, body: {} };
      }
      case 'slides_notes_zoom_out': {
        windowManager?.zoomOutNotes();
        return { ok: true, body: {} };
      }
      case 'prompter_start':
      case 'prompter_stop':
      case 'prompter_toggle': {
        const now = Date.now();
        const tp = store.getState().prompter;
        const next =
          actionId === 'prompter_start' ? prompterStart(tp, now)
          : actionId === 'prompter_stop' ? prompterStop(tp, now)
          : prompterToggle(tp, now);
        return prompterApply(next, { scrolling: next.scrolling });
      }
      case 'prompter_scroll_faster':
      case 'prompter_scroll_slower': {
        const delta = actionId === 'prompter_scroll_faster' ? PROMPTER_SPEED_STEP : -PROMPTER_SPEED_STEP;
        const next = prompterNudgeSpeed(store.getState().prompter, delta, Date.now());
        return prompterApply(next, { speed: next.speed });
      }
      case 'prompter_font_size_in':
      case 'prompter_font_size_out': {
        const delta = actionId === 'prompter_font_size_in' ? PROMPTER_FONT_SIZE_STEP : -PROMPTER_FONT_SIZE_STEP;
        const next = prompterNudgeFontSize(store.getState().prompter, delta);
        return prompterApply(next, { font_size: next.fontSize });
      }
      case 'prompter_set_speed': {
        const speed = num(p.speed);
        if (speed === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'speed must be a number' } };
        }
        const next = prompterSetSpeed(store.getState().prompter, speed, Date.now());
        return prompterApply(next, { speed: next.speed });
      }
      case 'prompter_set_font_size': {
        const fontSize = num(p.font_size) ?? num(p.fontSize);
        if (fontSize === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'font_size must be a number' } };
        }
        const next = prompterSetFontSize(store.getState().prompter, fontSize);
        return prompterApply(next, { font_size: next.fontSize });
      }
      case 'prompter_load_script': {
        const text = str(p.text) ?? str(p.script);
        if (text === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'text is required' } };
        }
        const next = prompterSetScript(store.getState().prompter, text, Date.now());
        return prompterApply(next, { script: text });
      }
      case 'prompter_rewind': {
        return prompterApply(prompterRewind(store.getState().prompter, Date.now()), null);
      }
      case 'prompter_jump': {
        const delta = num(p.delta) ?? num(p.px);
        if (delta === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'delta must be a number' } };
        }
        return prompterApply(prompterNudgePosition(store.getState().prompter, delta, Date.now()), null);
      }
      // A jog step, for a rotary that scrolls the script while it is parked.
      // One line rather than a fixed pixel count, so the feel holds at any
      // type size. Playing-vs-stopped routing lives in the Companion button.
      case 'prompter_line_forward':
      case 'prompter_line_back': {
        const lines = actionId === 'prompter_line_forward' ? 1 : -1;
        const next = prompterScrollLines(store.getState().prompter, lines, Date.now());
        return prompterApply(next, null);
      }
      case 'prompter_mirror': {
        const axis = str(p.axis) ?? 'x';
        if (axis !== 'x' && axis !== 'y') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'axis must be "x" or "y"' } };
        }
        const mode = str(p.mode) ?? 'toggle';
        if (mode !== 'toggle' && mode !== 'on' && mode !== 'off') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'mode must be "toggle", "on", or "off"' } };
        }
        const tp = store.getState().prompter;
        const currentAxis = axis === 'x' ? tp.mirrorX : tp.mirrorY;
        const value = mode === 'toggle' ? !currentAxis : mode === 'on';
        return prompterApply(prompterSetMirror(tp, { [axis]: value }), null);
      }
      case 'prompter_marker_up':
      case 'prompter_marker_down': {
        // "Up" is towards the top of the screen, so it subtracts percent.
        const delta = actionId === 'prompter_marker_down'
          ? PROMPTER_MARKER_POSITION_STEP
          : -PROMPTER_MARKER_POSITION_STEP;
        const next = prompterNudgeMarkerPosition(store.getState().prompter, delta);
        return prompterApply(next, { marker_position: next.markerPosition });
      }
      case 'prompter_set_marker': {
        const position = num(p.position) ?? num(p.marker_position);
        if (position === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'position must be a number' } };
        }
        const next = prompterSetMarkerPosition(store.getState().prompter, position);
        return prompterApply(next, { marker_position: next.markerPosition });
      }
      case 'prompter_marker_toggle': {
        const mode = str(p.mode) ?? 'toggle';
        if (mode !== 'toggle' && mode !== 'on' && mode !== 'off') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'mode must be "toggle", "on", or "off"' } };
        }
        const tp = store.getState().prompter;
        const visible = mode === 'toggle' ? !tp.markerVisible : mode === 'on';
        const next = prompterSetMarkerVisible(tp, visible);
        return prompterApply(next, { marker_visible: next.markerVisible });
      }
      case 'prompter_set_text_align': {
        const align = str(p.align) ?? str(p.text_align);
        if (align === undefined || !PROMPTER_TEXT_ALIGNS.includes(align as PrompterTextAlign)) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: `align must be one of ${PROMPTER_TEXT_ALIGNS.join(', ')}` } };
        }
        const next = prompterSetTextAlign(store.getState().prompter, align as PrompterTextAlign);
        return prompterApply(next, { text_align: next.textAlign });
      }
      case 'prompter_text_align_cycle': {
        // Cycles the three readable alignments; justify is deliberately left out
        // of the rotation, being a setting you pick rather than step through.
        const ROTATION: PrompterTextAlign[] = ['left', 'center', 'right'];
        const tp = store.getState().prompter;
        const idx = ROTATION.indexOf(tp.textAlign);
        const next = prompterSetTextAlign(tp, ROTATION[(idx + 1) % ROTATION.length]);
        return prompterApply(next, { text_align: next.textAlign });
      }
      case 'prompter_margin_wider':
      case 'prompter_margin_narrower': {
        const delta = actionId === 'prompter_margin_wider'
          ? PROMPTER_SIDE_PADDING_STEP
          : -PROMPTER_SIDE_PADDING_STEP;
        const next = prompterNudgeSidePadding(store.getState().prompter, delta);
        return prompterApply(next, { side_padding: next.sidePadding });
      }
      case 'prompter_set_margin': {
        const sidePadding = num(p.side_padding) ?? num(p.sidePadding);
        if (sidePadding === undefined) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'side_padding must be a number' } };
        }
        const next = prompterSetSidePadding(store.getState().prompter, sidePadding);
        return prompterApply(next, { side_padding: next.sidePadding });
      }
      case 'prompter_load_doc': {
        if (!scriptDocsStore || !fetchDoc) return unavailable('Google Doc script loading');
        const url = str(p.url);
        const presetId = str(p.presetId);
        let docId: string | null = null;
        let name: string | null = null;
        let sourceUrl: string | null = null;

        if (presetId) {
          const entry = scriptDocsStore.findById(presetId);
          if (!entry) {
            return { ok: false, status: 400, error: { code: 'INVALID_DOC_URL', message: `No saved script matches id '${presetId}'.` } };
          }
          docId = extractDocId(entry.docUrl);
          name = entry.name;
          sourceUrl = entry.docUrl;
        } else if (url) {
          docId = extractDocId(url);
          sourceUrl = url;
        }

        if (!docId || !sourceUrl) {
          return { ok: false, status: 400, error: { code: 'INVALID_DOC_URL', message: 'A url or presetId resolving to a Google Docs document is required.' } };
        }

        const outcome = await fetchDoc(docId);
        if (!outcome.ok) {
          patchDoc({ status: 'error', error: { code: outcome.code, message: outcome.message } });
          return { ok: false, status: docErrorStatus(outcome.code), error: { code: outcome.code, message: outcome.message } };
        }

        const now = Date.now();
        const next: PrompterState = {
          ...prompterSetScript(store.getState().prompter, outcome.text, now),
          doc: {
            ...store.getState().prompter.doc,
            url: sourceUrl,
            docId,
            name,
            loadedAt: now,
            loadedHash: outcome.hash,
            staged: null,
            status: 'ready',
            error: null,
          },
        };
        return prompterApply(next, { script: outcome.text });
      }
      case 'prompter_refresh_doc': {
        if (!fetchDoc) return unavailable('Google Doc script loading');
        const doc = store.getState().prompter.doc;
        if (!doc.docId) {
          return { ok: false, status: 409, error: { code: 'NO_DOC_CONFIGURED', message: 'No Google Doc is loaded. Load one before refreshing.' } };
        }

        const outcome = await fetchDoc(doc.docId);
        if (!outcome.ok) {
          patchDoc({ status: 'error', error: { code: outcome.code, message: outcome.message } });
          return { ok: false, status: docErrorStatus(outcome.code), error: { code: outcome.code, message: outcome.message } };
        }

        const now = Date.now();
        const next = patchDoc({
          staged: { text: outcome.text, hash: outcome.hash, words: outcome.words, fetchedAt: now },
          status: 'ready',
          error: null,
        });
        return { ok: true, body: { prompter: next } };
      }
      case 'prompter_take_doc': {
        const staged = store.getState().prompter.doc.staged;
        if (!staged) {
          return { ok: false, status: 409, error: { code: 'NOTHING_STAGED', message: 'No refreshed text is staged to take.' } };
        }

        const now = Date.now();
        const next: PrompterState = {
          ...prompterSetScript(store.getState().prompter, staged.text, now),
          doc: { ...store.getState().prompter.doc, loadedHash: staged.hash, loadedAt: now, staged: null },
        };
        return prompterApply(next, { script: staged.text });
      }
      case 'prompter_clear_doc': {
        // Detaches the source only. The text currently on the glass
        // (`script`) is left exactly as it is.
        const next = patchDoc(makePrompterState().doc);
        return { ok: true, body: { prompter: next } };
      }
      case 'panic': {
        const action = str(p.action) ?? 'toggle';
        if (action !== 'toggle' && action !== 'on' && action !== 'off') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'action must be "toggle", "on", or "off"' } };
        }
        const rel = store.getState().reliability;
        const next = action === 'toggle' ? !rel.panicActive : action === 'on';
        store.setState({ reliability: { panicActive: next, panicSlate: rel.panicSlate } });
        if (next) {
          // Panic that blanks the program window but leaves a graphic in
          // `holding` is a lie the operator will act on — clear every
          // transport-managed render in every loaded package.
          getTransportEngine?.()?.clearAllPackages();
        }
        return {
          ok: true,
          body: {
            panicActive: next,
            message: next ? 'Panic activated — output hidden' : 'Panic cleared — output restored',
          },
        };
      }
      case 'reload_instance': {
        const instance = str(p.instance);
        if (instance !== 'A' && instance !== 'B') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'instance must be "A" or "B"' } };
        }
        const state = store.getState();
        if (instance === state.abState.activeInstance) {
          return {
            ok: false,
            status: 400,
            error: { code: 'INVALID_INSTANCE', message: 'Cannot reload on-air instance; use off-air instance for safe reload.' },
          };
        }
        const key = instance === 'A' ? 'instanceA' : 'instanceB';
        const prevT = reloadTimers.get(instance);
        if (prevT) clearTimeout(prevT);
        store.setState({
          abState: { ...state.abState, [key]: { ...state.abState[key], isLoading: true, isReady: false } },
        });
        /** Simulated async completion, matching POST /api/reload-instance. */
        const delayMs = 50;
        const t = setTimeout(() => {
          const s = store.getState();
          store.setState({
            abState: { ...s.abState, [key]: { ...s.abState[key], isLoading: false, isReady: true } },
          });
          reloadTimers.delete(instance);
        }, delayMs);
        reloadTimers.set(instance, t);
        return { ok: true, body: { status: 'reloading', instance } };
      }
      case 'graphics_scoreboard_set': {
        const existing = store.getState().graphics?.scoreboard ?? { ...DEFAULT_SCOREBOARD };
        const patch: Partial<ScoreboardState> = {};
        if (typeof p.teamA === 'string') patch.teamA = p.teamA;
        if (typeof p.teamB === 'string') patch.teamB = p.teamB;
        if (typeof p.scoreA === 'number') patch.scoreA = p.scoreA;
        if (typeof p.scoreB === 'number') patch.scoreB = p.scoreB;
        if (typeof p.quarter === 'string') patch.quarter = p.quarter;
        if (typeof p.gameClock === 'string') patch.gameClock = p.gameClock;
        if (typeof p.gameClockRunning === 'boolean') patch.gameClockRunning = p.gameClockRunning;
        if (typeof p.shotClock === 'number') patch.shotClock = p.shotClock;
        if (typeof p.shotClockRunning === 'boolean') patch.shotClockRunning = p.shotClockRunning;
        if (p.possession === 'a' || p.possession === 'b' || p.possession === null) patch.possession = p.possession;
        if (typeof p.foulsA === 'number') patch.foulsA = p.foulsA;
        if (typeof p.foulsB === 'number') patch.foulsB = p.foulsB;
        if (typeof p.timeoutsA === 'number') patch.timeoutsA = p.timeoutsA;
        if (typeof p.timeoutsB === 'number') patch.timeoutsB = p.timeoutsB;
        const scoreboard: ScoreboardState = { ...existing, ...patch };
        store.setState({ graphics: { ...store.getState().graphics, scoreboard } });
        return { ok: true, body: { graphics: { scoreboard } } };
      }
      case 'graphics_score_bump': {
        const team = p.team;
        const delta = p.delta;
        if (team !== 'a' && team !== 'b') {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'team must be "a" or "b"' } };
        }
        if (typeof delta !== 'number' || !Number.isInteger(delta)) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'delta must be an integer' } };
        }
        const existing = store.getState().graphics?.scoreboard ?? { ...DEFAULT_SCOREBOARD };
        const scoreboard: ScoreboardState = { ...existing };
        if (team === 'a') {
          scoreboard.scoreA = Math.max(0, existing.scoreA + delta);
        } else {
          scoreboard.scoreB = Math.max(0, existing.scoreB + delta);
        }
        store.setState({ graphics: { ...store.getState().graphics, scoreboard } });
        return { ok: true, body: { graphics: { scoreboard } } };
      }
      case 'lower_third_apply': {
        const sideRaw = str(p.side);
        const side: 'left' | 'right' = sideRaw === 'right' ? 'right' : 'left';
        const lowerThirds: LowerThirdsState = store.getState().graphics?.lowerThirds ?? { left: null, right: null };
        const existing = lowerThirds[side];
        const cueId = str(p.cue_id) ?? str(p.cueId);
        let name = str(p.name);
        let title = str(p.title);
        let subtitle = str(p.subtitle);

        if (cueId) {
          const cue = cues.findById(cueId); // read-only — never writes back to the cue store
          if (!cue) {
            return { ok: false, status: 404, error: { code: 'CUE_NOT_FOUND', message: `Cue '${cueId}' not found` } };
          }
          name = name ?? cue.name;
          title = title ?? cue.title;
          // Only prefill from the cue when the caller omitted subtitle entirely
          // (e.g. a bare {cueId} call) — an explicit '' means "no subtitle" and
          // must not be overridden, otherwise it can never be cleared.
          if (subtitle === undefined) subtitle = cue.subtitle ?? undefined;
        }

        if (!name || !name.trim()) {
          return { ok: false, status: 400, error: { code: 'INVALID_MODE', message: 'name is required' } };
        }

        const themeRaw = str(p.theme);
        const theme: LowerThirdTheme = (themeRaw && (LOWER_THIRD_THEMES as string[]).includes(themeRaw))
          ? (themeRaw as LowerThirdTheme)
          : (existing?.theme ?? 'default');

        const animationStyleRaw = str(p.animationStyle) ?? str(p.animation_style);
        const animationStyle: LowerThirdAnimationStyle =
          (animationStyleRaw && (LOWER_THIRD_ANIMATION_STYLES as string[]).includes(animationStyleRaw))
            ? (animationStyleRaw as LowerThirdAnimationStyle)
            : (existing?.animationStyle ?? 'fade');

        const fadeEnabled = bool(p.fadeEnabled) ?? bool(p.fade_enabled) ?? existing?.fadeEnabled ?? true;

        const fadeMsRaw = num(p.fadeMs) ?? num(p.fade_ms);
        const fadeMs = fadeMsRaw !== undefined
          ? Math.min(LOWER_THIRD_FADE_MS_MAX, Math.max(LOWER_THIRD_FADE_MS_MIN, Math.round(fadeMsRaw)))
          : (existing?.fadeMs ?? LOWER_THIRD_DEFAULT_FADE_MS);

        const logoEnabled = bool(p.logoEnabled) ?? bool(p.logo_enabled) ?? existing?.logoEnabled ?? false;
        const logoAssetIdRaw = str(p.logoAssetId) ?? str(p.logo_asset_id);
        const logoAssetId = logoAssetIdRaw !== undefined
          ? (logos?.findById(logoAssetIdRaw) ? logoAssetIdRaw : null)
          : (existing?.logoAssetId ?? null);

        const next: LowerThirdState = {
          visible: true,
          name: name.trim(),
          title: (title ?? existing?.title ?? '').trim(),
          // subtitle !== undefined means the caller explicitly specified it (even
          // as '' to clear it) — that's authoritative. Only truly omitting the
          // field falls back to whatever was already applied.
          subtitle: subtitle !== undefined ? (subtitle.trim() || null) : (existing?.subtitle ?? null),
          theme,
          sourceCueId: cueId ?? null,
          fadeEnabled,
          fadeMs,
          animationStyle,
          logoEnabled,
          logoAssetId,
        };
        const nextLowerThirds: LowerThirdsState = { ...lowerThirds, [side]: next };
        store.setState({ graphics: { ...store.getState().graphics, lowerThirds: nextLowerThirds } });
        return { ok: true, body: { graphics: { lowerThirds: nextLowerThirds } } };
      }
      case 'lower_third_hide': {
        const sideRaw = str(p.side);
        const side: 'left' | 'right' = sideRaw === 'right' ? 'right' : 'left';
        const lowerThirds: LowerThirdsState = store.getState().graphics?.lowerThirds ?? { left: null, right: null };
        const existing = lowerThirds[side];
        if (!existing) {
          return { ok: true, body: { graphics: { lowerThirds } } };
        }
        const nextLowerThirds: LowerThirdsState = { ...lowerThirds, [side]: { ...existing, visible: false } };
        store.setState({ graphics: { ...store.getState().graphics, lowerThirds: nextLowerThirds } });
        return { ok: true, body: { graphics: { lowerThirds: nextLowerThirds } } };
      }
      // Spec 25 §3.12: send a saved WebRTC source (id or name) to a player output; blank output releases.
      case 'webrtc_source_to_output': {
        const ref = str(p.source);
        const sources = store.getState().webrtcSources;
        const source = ref ? (sources.find((x) => x.id === ref) ?? sources.find((x) => x.name === ref)) : undefined;
        if (!source) {
          return { ok: false, status: 400, error: { code: 'ITEM_NOT_FOUND', message: `No saved WebRTC source matches '${ref ?? ''}'.` } };
        }
        const outcome = claimWebrtcSource(store, source.id, str(p.output));
        if (!outcome.ok) return { ok: false, status: outcome.status, error: { code: outcome.code, message: outcome.message } };
        return { ok: true, body: { sourceOutputs: store.getState().sourceOutputs, replaced: outcome.replaced } };
      }
      default:
        return {
          ok: false,
          status: 400,
          error: { code: 'UNKNOWN_ACTION', message: `Unknown action_id: ${actionId}` },
        };
    }
  };
}

export type ActionDispatcher = ReturnType<typeof createActionDispatcher>;
