// AppState — the single source of truth for all runtime state.
// Matches specs/02-api-state-contract.md §1.1
import type { HostStreamsState, PlayersState } from './players';
import type { WebrtcSource } from './webrtc-sources';

export type Mode = 'slides' | 'url' | 'media-library' | 'camera' | 'idle';
export type ABInstance = 'A' | 'B';
/**
 * Backdrop behind PConAir's own output windows.
 * - `solid`  — flat fill.
 * - `luma`   — flat fill intended to be luma-keyed downstream.
 * - `transparent` — no backdrop; the window keys straight through. Use when an
 *   external switcher supplies the background.
 */
export type BackgroundType = 'luma' | 'solid' | 'transparent';
export type SessionMode = 'persistent' | 'ephemeral';

export interface Preset {
  id: string;
  name: string;
}

export type SlidesContentKind = 'slides' | 'url' | 'none';

export interface SlidesState {
  deckId: string;
  deckTitle: string;
  slideIndex: number; // 0-based
  slideCount: number;
  isLoading: boolean;
  /** Original deck URL as loaded (for status display / reload). */
  deckUrl: string | null;
  /** A/B failover: backup deck loaded alongside the primary. */
  backupDeckId: string | null;
  backupDeckUrl: string | null;
  backupLoaded: boolean;
  /** Current slide's speaker notes (normalized; '' when none). */
  notes: string;
  /** Google's presenter-notes popup is open (capture source). */
  notesOpen: boolean;
  /**
   * Revision counters for the current/next slide preview images (0 = none captured).
   * The images themselves are NOT in state (they would be re-broadcast to every
   * socket on each slide change); they live host-side and are fetched from
   * GET /api/slides/thumbnail/current|next?rev=N. A rev change means "refetch".
   */
  thumbnailCurrentRev: number;
  thumbnailNextRev: number;
  /** Offline mode toggle (cache-warm plumbing; Google blocks true offline presenting). */
  offlineMode: boolean;
  cacheWarmed: boolean;
  contentKind: SlidesContentKind;
}

/** Build a full SlidesState from the core fields plus optional overrides. */
export function makeSlidesState(
  init: Pick<SlidesState, 'deckId' | 'deckTitle' | 'slideIndex' | 'slideCount' | 'isLoading'> & Partial<SlidesState>
): SlidesState {
  return {
    deckUrl: null,
    backupDeckId: null,
    backupDeckUrl: null,
    backupLoaded: false,
    notes: '',
    notesOpen: false,
    thumbnailCurrentRev: 0,
    thumbnailNextRev: 0,
    offlineMode: false,
    cacheWarmed: false,
    contentKind: 'slides',
    ...init,
  };
}


export type SlideshowTransition = 'cut' | 'fade';

/** Still-store slideshow runtime state (Companion-first: flat, named fields). */
export interface SlideshowState {
  running: boolean;
  paused: boolean;
  /** Play order. Already shuffled when `shuffle` is set. */
  itemIds: string[];
  /** 0-based index into itemIds. */
  position: number;
  intervalSec: number;
  transition: SlideshowTransition;
  /** Play in random order, reshuffling each time the show wraps. */
  shuffle: boolean;
}

export interface MediaLibraryState {
  activeItemId: string | null;
  activeItemName: string | null;
  /** MIME of the active item — the render page needs it to pick <img> vs <video>. */
  activeItemMime?: string | null;
  /** Video only: playback length in ms, when it could be determined. */
  activeItemDurationMs?: number | null;
  /**
   * `updatedAt` of the active item. Re-uploading a name replaces it in place
   * and keeps the id, so without a version the render page would short-circuit
   * on an unchanged key and keep the previous bytes on screen.
   */
  activeItemVersion?: number | null;
  /**
   * Transition for the item currently on screen. Lives here rather than only on
   * `slideshow` so a plain take honours it too — previously the render page read
   * it exclusively from the slideshow, so every manual take was a hard cut no
   * matter what the operator had selected.
   */
  transition?: SlideshowTransition;
  slideshow: SlideshowState | null;
}

export interface BackgroundState {
  presetId: string | null;
  presetName: string | null;
  type: BackgroundType;
  value: string; // hex color e.g. "#000000" or luma key value
}

export interface Display {
  id: string;
  name: string;
  isPrimary: boolean;
}

export interface InstanceState {
  url: string | null;
  isLoading: boolean;
  isReady: boolean;
  displayTarget: string | null; // display ID or null for default
  sessionMode: SessionMode;
}

export interface ABState {
  activeInstance: ABInstance;
  instanceA: InstanceState;
  instanceB: InstanceState;
}

export interface ConnectionStatus {
  webSocketClients: number;
  companionConnected: boolean;
  /** Show-mode admin lock (in-memory; cleared on restart). */
  adminShowLocked: boolean;
}

/** Spec 09 — panic slate on Program output (server state; broadcast to clients). */
export interface PanicSlateState {
  type: 'color';
  value: string;
}

export interface ReliabilityRuntimeState {
  panicActive: boolean;
  panicSlate: PanicSlateState;
}

/** Spec 09 §6.2 / §6.3 / §6.5 — watchdog runtime state. */
export interface WatchdogState {
  programUnresponsive: boolean;
  programUnresponsiveSecs: number;
  memoryPressure: boolean;
  memoryPressurePct: number;
  memoryHeapUsedGb: number;
  memoryHeapTotalGb: number;
  lastRendererCrashAt: string | null;
}

// ---- Software output path (render pages) ----

export type RenderContentType = 'slides' | 'l3' | 'stills' | 'url';
export type RenderBg = 'transparent' | 'black' | 'white' | 'chroma' | 'opaque' | 'matte';

export interface RenderOutputState {
  bg: RenderBg;
  /** Used when bg === 'chroma'. */
  chromaColor: string;
  /** Output claimed for this content type: display id, 'obs', `player:<id>:<n>` (spec 25), or null (unassigned). */
  claimedOutput: string | null;
}

/** packageId -> renderId -> claimed output. */
export type PackageOutputsState = Record<string, Record<string, string>>;

export type RenderOutputsState = Record<RenderContentType, RenderOutputState>;

export type TunnelStatus = 'inactive' | 'starting' | 'active' | 'error';

/** Cloudflare tunnel runtime state (Companion-first: all operator-relevant fields named). */
export interface TunnelState {
  enabled: boolean;
  status: TunnelStatus;
  /** Public URL — trycloudflare.com quick-tunnel URL or the configured custom domain. */
  url: string | null;
  /** A tunnel PIN is configured (tunnel clients must enter it). */
  pinRequired: boolean;
  /** Last error message when status === 'error'. */
  lastError: string | null;
}

export type StageTimerOverlayPosition = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';

/**
 * Stagetimer.io overlay runtime state (Companion-first). The overlay window
 * floats over the speaker-notes display; the stagetimer API key is config,
 * never state — only whether one is set is exposed.
 */
export interface StageTimerState {
  overlayEnabled: boolean;
  overlayPosition: StageTimerOverlayPosition;
  /** Overlay size as percent of the notes display (1–100). */
  overlaySize: number;
  /** Stagetimer.io room id; null when not configured. */
  roomId: string | null;
  /** Room id + API key are both set — the overlay can actually connect. */
  configured: boolean;
}

export type PrompterTextAlign = 'left' | 'center' | 'right' | 'justify';

export const PROMPTER_TEXT_ALIGNS: PrompterTextAlign[] = ['left', 'center', 'right', 'justify'];

/**
 * Why a Google Doc script fetch failed. Defined here rather than in the
 * fetch layer (`src/main/prompter/doc-source.ts`, which re-exports it) purely
 * to keep the dependency arrow pointing one way: `src/shared` is bundled into
 * the renderer, and importing a main-process module that pulls in node's
 * `crypto` would drag it across that boundary. The fetch layer owns the
 * semantics; this file only owns the names.
 */
export type DocErrorCode =
  | 'INVALID_DOC_URL'
  | 'DOC_UNREACHABLE'
  | 'DOC_NOT_READABLE'
  | 'DOC_EMPTY'
  | 'DOC_TOO_LARGE';

export const DOC_ERROR_CODES: DocErrorCode[] = [
  'INVALID_DOC_URL',
  'DOC_UNREACHABLE',
  'DOC_NOT_READABLE',
  'DOC_EMPTY',
  'DOC_TOO_LARGE',
];

/** Text fetched from the doc but not yet put on the glass. */
export interface PrompterStagedDoc {
  text: string;
  hash: string;
  words: number;
  fetchedAt: number;
}

/**
 * The Google Doc (if any) backing the prompter script.
 *
 * `staged` is deliberately separate from `PrompterState.script`: nothing a
 * producer types reaches the talent display until an operator takes it, and
 * `viewState()` omits `staged` entirely so that property is structural rather
 * than a matter of remembering to check a flag.
 */
export interface PrompterDocState {
  /** Source doc URL as entered; '' when no doc source is attached. */
  url: string;
  /** Doc id parsed out of `url`; '' when no doc source is attached. */
  docId: string;
  /** Library entry name when loaded from the saved library; null for ad-hoc URLs. */
  name: string | null;
  /** Epoch ms the text currently on the glass was fetched; null when none. */
  loadedAt: number | null;
  /** Content hash of the text currently on the glass. Change detection compares hashes. */
  loadedHash: string;
  /** A newer fetch awaiting a deliberate Take. Never exposed to the talent view. */
  staged: PrompterStagedDoc | null;
  status: 'idle' | 'fetching' | 'ready' | 'error';
  error: { code: DocErrorCode; message: string } | null;
  /** Epoch ms of the last poll, successful or not; null before the first. */
  lastCheckedAt: number | null;
}

/**
 * Built-in prompter. PConAir serves the talent-facing view itself (see
 * `/prompter`), so this state is the source of truth for what that display
 * shows; `enabled`/`host` only add optional forwarding to a third-party
 * prompter service alongside it.
 *
 * Scroll position is stored as an anchor (`offset` px at the moment
 * `startedAt` was stamped) rather than a live number, so every viewer —
 * including one that joins mid-run — derives the same position from the same
 * state instead of being driven frame by frame.
 */
export interface PrompterState {
  /** Also forward transport commands to an external prompter service. */
  enabled: boolean;
  /** Base URL of that external service; empty when there isn't one. */
  host: string;
  scrolling: boolean;
  /** Scroll rate in px/sec, unbounded; negative crawls the script backwards. */
  speed: number;
  /** Script text size in px (24–200). */
  fontSize: number;
  /** Line height as a multiple of the font size (1–3). */
  lineHeight: number;
  /** The script the prompter display is showing. */
  script: string;
  /** Scroll position in px at the instant `startedAt` was stamped. */
  offset: number;
  /** Epoch ms the current run started; null while parked. */
  startedAt: number | null;
  /** Flip left-to-right for a beam-splitter (glass) prompter rig. */
  mirrorX: boolean;
  /** Flip top-to-bottom for a ceiling-mounted display. */
  mirrorY: boolean;
  /**
   * Gap between the script and each side of the screen, in vw. Relative rather
   * than a px line-width cap so a step stays proportional to the display and
   * the operator gets fine control at any font size.
   */
  sidePadding: number;
  /**
   * How each line sits within the margins. `left` is how the prompter has
   * always read; `center` gives symmetric whitespace on a wide rig, at the
   * cost of a left edge that moves line to line.
   */
  textAlign: PrompterTextAlign;
  /** Reading marker's distance from the top of the screen, as a percent (0–100). */
  markerPosition: number;
  /**
   * Draw the reading marker. Hiding it leaves `markerPosition` alone, so the
   * script keeps sitting where it did and nothing jumps mid-show.
   */
  markerVisible: boolean;
  /** Google Doc source backing the script, when one is attached. */
  doc: PrompterDocState;
  /** Output claimed for the prompter: display id, `player:<id>:<n>`, or null (unassigned). Spec 25 §3.3. */
  claimedOutput: string | null;
}

export function makePrompterState(): PrompterState {
  return {
    enabled: false,
    host: '',
    scrolling: false,
    speed: 48,
    fontSize: 56,
    lineHeight: 1.4,
    script: '',
    offset: 0,
    startedAt: null,
    mirrorX: false,
    mirrorY: false,
    sidePadding: 6,
    textAlign: 'left',
    markerPosition: 38,
    markerVisible: true,
    doc: {
      url: '',
      docId: '',
      name: null,
      loadedAt: null,
      loadedHash: '',
      staged: null,
      status: 'idle',
      error: null,
      lastCheckedAt: null,
    },
    claimedOutput: null,
  };
}

export interface ScoreboardState {
  teamA: string;
  teamB: string;
  scoreA: number;
  scoreB: number;
  quarter: string;
  gameClock: string;
  gameClockRunning: boolean;
  shotClock: number;
  shotClockRunning: boolean;
  possession: 'a' | 'b' | null;
  foulsA: number;
  foulsB: number;
  timeoutsA: number;
  timeoutsB: number;
}

export type LowerThirdTheme =
  | 'default' | 'dark' | 'dark_alt'
  | 'bright' | 'bright_insider' | 'bright_warm' | 'bright_info'
  | 'palette_olive' | 'palette_teal' | 'palette_terracotta'
  | 'palette_plum' | 'palette_copper' | 'palette_sage';

export type LowerThirdAnimationStyle =
  | 'fade' | 'wipe' | 'grow' | 'slide-up' | 'slide-down' | 'zoom' | 'flip';

export interface LowerThirdState {
  visible: boolean;
  name: string;
  title: string;
  subtitle: string | null;
  theme: LowerThirdTheme;
  /** Traceability only — which L3 cue (if any) this was prefilled from. Never used to mutate the cue store. */
  sourceCueId: string | null;
  /** When false, the lower third cuts in/out instantly with no transition. */
  fadeEnabled: boolean;
  /** Entrance/exit transition duration in ms, applied when fadeEnabled is true. */
  fadeMs: number;
  /** Entrance/exit transition style, applied when fadeEnabled is true. */
  animationStyle: LowerThirdAnimationStyle;
  /** Whether the logo chip (logoAssetId) is shown alongside the text. */
  logoEnabled: boolean;
  /** Id of an uploaded logo from the shared L3 logo library, or null. */
  logoAssetId: string | null;
}

/** Independent left/right lower thirds — either, both, or neither can be on air at once. */
export interface LowerThirdsState {
  left: LowerThirdState | null;
  right: LowerThirdState | null;
}

export interface GraphicsState {
  scoreboard: ScoreboardState | null;
  lowerThirds: LowerThirdsState;
}

// ---- Camera mode (spec 24, Phase 1) ----

export type CameraPermissionStatus = 'unknown' | 'granted' | 'denied' | 'restricted';
export type CameraConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Phase 3's eventual output router target; mutually exclusive, persisted. */
export type CameraOutputMode = 'ndi' | 'local-display';

/** A UVC device as enumerated by Track 1A. */
export interface CameraDevice {
  id: string;
  label: string;
}

/**
 * NDI sender config. `sourceName` follows the `PConAir — <ROOM> <ROLE>`
 * convention (spec 24, Decisions item 2), e.g. `PConAir — SF AH Stage`.
 * Default-generated from the show profile once that field exists;
 * operator-editable in admin settings either way.
 */
export interface NdiConfig {
  sourceName: string;
}

/**
 * Camera mode state (spec 24, Phase 1B contract). Unlike `slides` or
 * `mediaLibrary`, this is never null and is not cleared on a mode switch:
 * device selection, output mode and the NDI source name must survive both
 * switching away from camera mode and an app restart (spec 24 non-negotiable
 * 4), so it behaves like `background`/`tunnel`/`stageTimer` rather than
 * per-mode scratch state that only matters while that mode is active.
 *
 * Track 1A owns device enumeration/hotplug/persistence; Track 1C owns the
 * operator UI (device picker, preview, output toggle, status). This shape is
 * only the contract both read and write against.
 */
export interface CameraState {
  /** Device the operator has chosen; null when none selected yet. */
  selectedDevice: CameraDevice | null;
  /** OS media-capture (getUserMedia) permission for the camera. */
  permissionStatus: CameraPermissionStatus;
  /** Live connection/hotplug status of `selectedDevice`. */
  connectionStatus: CameraConnectionStatus;
  /** Human-readable detail when connectionStatus === 'error'; null otherwise. */
  lastError: string | null;
  outputMode: CameraOutputMode;
  /** Target display for outputMode === 'local-display'; null in ndi mode or when unset. */
  outputDisplayId: string | null;
  ndi: NdiConfig;
}

export function makeCameraState(): CameraState {
  return {
    selectedDevice: null,
    permissionStatus: 'unknown',
    connectionStatus: 'disconnected',
    lastError: null,
    // NDI is the MVP's primary output (spec 24 "MVP scope").
    outputMode: 'ndi',
    outputDisplayId: null,
    ndi: { sourceName: '' },
  };
}

/**
 * Where the talent is reading, as a position in the script text rather than
 * in pixels. Pixel offsets depend on each display's font, width and margins,
 * so only a display that has laid the script out can say which words sit on
 * the reading marker; it reports that back, and the server publishes the one
 * report it trusts. Consumers without a layout of their own (Companion button
 * text, character displays) read this. Runtime only, never persisted.
 */
export interface PrompterReadingState {
  /** Offset into `prompter.script` of the line on the reading marker; null when no display is reporting. */
  charIndex: number | null;
  /** 'primary' = the app's output window or a `?primary=1` display; 'display' = any other prompter display. */
  source: 'primary' | 'display' | null;
  /** Prompter displays currently connected and reporting. */
  reporters: number;
  /** Epoch ms of the last change; null before the first report. */
  updatedAt: number | null;
}

export function makePrompterReadingState(): PrompterReadingState {
  return { charIndex: null, source: null, reporters: 0, updatedAt: null };
}

export interface AppState {
  currentMode: Mode;
  currentPreset: Preset | null;
  currentUrl: string | null;
  slides: SlidesState | null;
  mediaLibrary: MediaLibraryState | null;
  background: BackgroundState;
  displays: Display[];
  abState: ABState;
  connectionStatus: ConnectionStatus;
  reliability: ReliabilityRuntimeState;
  watchdog: WatchdogState;
  tunnel: TunnelState;
  renderOutputs: RenderOutputsState;
  /**
   * Outputs claimed per package render (spec 25 §3.3): packageId -> renderId -> output
   * (display id, `player:<id>:<n>`). Absent = unassigned.
   */
  packageOutputs: PackageOutputsState;
  /** Outputs claimed per saved WebRTC source (spec 25 §3.12): sourceId -> output. Absent = unassigned. */
  sourceOutputs: Record<string, string>;
  /** Saved WebRTC sources (mirror of the active show profile's list). */
  webrtcSources: WebrtcSource[];
  /** Origins a WebRTC source may point at (mirror of the app setting). */
  webrtcAllowedOrigins: string[];
  stageTimer: StageTimerState;
  prompter: PrompterState;
  prompterReading: PrompterReadingState;
  /** Paired network players (spec 25), keyed by device-owned playerId. */
  players: PlayersState;
  /** Host streams to players (spec 25 §3.12): capture state per stream. No ICE credentials. */
  hostStreams: HostStreamsState;
  graphics: GraphicsState;
  camera: CameraState;
}

// ---- HTTP API types ----

export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type ErrorCode =
  | 'INVALID_MODE'
  | 'NO_ACTIVE_DECK'
  | 'SLIDE_OUT_OF_RANGE'
  | 'INVALID_URL'
  | 'DISPLAY_NOT_FOUND'
  | 'CUE_NOT_FOUND'
  | 'PRESET_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'FILE_TOO_LARGE'
  // Spec 25 pairing (src/main/players/pairing.ts)
  | 'WEBRTC_ORIGIN_NOT_ALLOWED'
  | 'PLAYER_ID_TAKEN'
  | 'PAIRING_CODE_INVALID';

// ---- Package output presence (spec 16) ----
// Tracks which render/control pages are actually connected to a package's
// WebSocket namespace, so an operator can tell "the state changed but nothing
// is listening" apart from "it is on screen". See src/main/packages/presence.ts.

export type PresenceRole = 'render' | 'control';

export interface PresenceEntry {
  role: PresenceRole;
  packageId: string;
  /** null for control pages and for renders that did not identify themselves. */
  renderId: string | null;
  /** Remote address, for the diagnostics list. Never shown to non-operators. */
  ip: string;
  connectedAt: number;
}

export interface PackagePresence {
  /** Total outputs subscribed to this package, any render. */
  renders: number;
  /** Outputs per render id. Absent id = zero. */
  byRender: Record<string, number>;
  /** Control pages open on this package. */
  controls: number;
}

// Text-fit overflow warnings (spec 22) -- see src/main/packages/warnings.ts.
export interface FitWarning {
  field: string;
  text: string;
  naturalWidth: number;
  maxWidth: number;
  /** The floor ratio (data-fit-min) that was applied when this fired. Lets a
      control-page warning read exactly like the render-side window.PConAir.warn()
      message (spec 22 s3.3's example: '... (min scale 0.62)'). */
  min: number;
}

// ---- WebSocket message types ----

export type WsServerMessage =
  | { type: 'state'; payload: AppState }
  | { type: 'state_patch'; payload: Partial<AppState> }
  | { type: 'error'; payload: { code: string; message: string } }
  | { type: 'action_result'; payload: unknown }
  /** Presence changed for a package namespace (spec 16). Pushed to every
      socket subscribed to that namespace, alongside the existing untyped
      `{type:'state', namespace, state}` package frame. */
  | { type: 'presence'; namespace: string; presence: PackagePresence }
  /** Text-fit overflow warnings changed for one render (spec 22). `warnings`
      is that render's full current list, not a diff -- an empty array means
      the render is clean. */
  | { type: 'warnings'; namespace: string; renderId: string; warnings: FitWarning[] };

export type WsClientMessage =
  /** Dispatch an action. `pin` is required when the socket carries only an admin session. */
  | { type: 'action'; action_id: string; params?: Record<string, unknown>; pin?: string }
  /** Subscribe to a package state namespace, e.g. `package:hoops`. */
  | { type: 'subscribe'; namespace: string };

// ---- Auth types ----

export interface Session {
  id: string;
  role: 'operator' | 'admin';
  createdAt: number;
  expiresAt: number;
}

export interface UrlPreset {
  id: string;
  name: string;
  url: string;
  displayTarget: string | null;
  sessionMode: SessionMode;
  description: string | null;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}
