import { combineRgb, type CompanionFeedbackDefinition } from '@companion-module/base'
import type { PcoState } from './client.js'

export type GetAppState = () => Partial<PcoState>

/**
 * Feedbacks = original PConAir set + GSC module IDs preserved exactly
 * (presentation_open, notes_open, on_slide, is_first_slide, is_last_slide,
 * login_state, backup_controls_enabled, notes_layout_is) + deep v2 feedbacks
 * per content type. Be generous: every boolean state field gets a feedback.
 */
export function buildFeedbacks(getApp: GetAppState, isConnected: () => boolean): Record<string, CompanionFeedbackDefinition> {
  const white = combineRgb(255, 255, 255)
  const green = combineRgb(0, 200, 0)
  const blue = combineRgb(0, 150, 255)
  const orange = combineRgb(255, 150, 0)
  const red = combineRgb(200, 30, 30)
  const purple = combineRgb(120, 0, 180)
  const gold = combineRgb(200, 160, 0)
  const teal = combineRgb(0, 170, 160)

  function slidesReady() {
    const s = getApp().slides
    return s && !s.isLoading ? s : null
  }

  return {
    // ── connection / mode (v1 PConAir set) ──
    is_connected: {
      type: 'boolean',
      name: 'Is Connected',
      description: 'Green when connected to PConAir',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => isConnected(),
    },

    is_mode: {
      type: 'boolean',
      name: 'Is Mode Active',
      description: 'Highlights when the specified mode is active',
      defaultStyle: { bgcolor: teal, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'mode',
          label: 'Mode',
          default: 'slides',
          allowCustom: true,
          choices: [
            { id: 'slides', label: 'Slides' },
            { id: 'url', label: 'URL' },
            { id: 'l3', label: 'Lower Thirds' },
            { id: 'media-library', label: 'Still Store' },
            { id: 'idle', label: 'Idle' },
          ],
        },
      ],
      callback: async (feedback, context) =>
        (getApp().currentMode ?? 'idle') === (await context.parseVariablesInString(String(feedback.options['mode'] ?? ''))),
    },

    is_ab_instance: {
      type: 'boolean',
      name: 'Is A/B Instance Active',
      description: 'Highlights when the specified A/B instance is active',
      defaultStyle: { bgcolor: gold, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'instance',
          label: 'Instance',
          default: 'A',
          allowCustom: true,
          choices: [
            { id: 'A', label: 'Instance A' },
            { id: 'B', label: 'Instance B' },
          ],
        },
      ],
      callback: async (feedback, context) =>
        (getApp().abState?.activeInstance ?? 'A') ===
        (await context.parseVariablesInString(String(feedback.options['instance'] ?? ''))),
    },

    slide_at: {
      type: 'boolean',
      name: 'At Slide Number',
      description: 'Highlights when the current slide matches the configured number',
      defaultStyle: { bgcolor: green, color: white },
      options: [
        { type: 'textinput', id: 'slide_number', label: 'Slide Number (1-based)', default: '1', useVariables: true },
      ],
      callback: async (feedback, context) => {
        const s = slidesReady()
        const n = Number(await context.parseVariablesInString(String(feedback.options['slide_number'] ?? '')))
        return s !== null && Number.isFinite(n) && s.slideIndex + 1 === n
      },
    },

    // ── GSC compat feedback IDs (exact) ──
    presentation_open: {
      type: 'boolean',
      name: 'Presentation is Open',
      description: 'Indicates when a presentation is currently open',
      defaultStyle: { color: white, bgcolor: green },
      options: [],
      callback: () => getApp().slides != null,
      showInvert: true,
    },
    notes_open: {
      type: 'boolean',
      name: 'Speaker Notes are Open',
      description: 'Indicates when the speaker notes capture window is open',
      defaultStyle: { color: white, bgcolor: blue },
      options: [],
      callback: () => getApp().slides?.notesOpen === true,
      showInvert: true,
    },
    on_slide: {
      type: 'boolean',
      name: 'On Specific Slide',
      description: 'Indicates when the presentation is on a specific slide number',
      defaultStyle: { color: white, bgcolor: orange },
      options: [{ type: 'textinput', id: 'slide', label: 'Slide Number', default: '1', useVariables: true }],
      callback: async (feedback, context) => {
        const s = slidesReady()
        const n = Number(await context.parseVariablesInString(String(feedback.options['slide'] ?? '')))
        return s !== null && Number.isFinite(n) && s.slideIndex + 1 === n
      },
      showInvert: true,
    },
    is_first_slide: {
      type: 'boolean',
      name: 'Is First Slide',
      description: 'Indicates when the presentation is on the first slide',
      defaultStyle: { color: white, bgcolor: combineRgb(100, 200, 100) },
      options: [],
      callback: () => {
        const s = slidesReady()
        return s !== null && s.slideIndex === 0
      },
      showInvert: true,
    },
    is_last_slide: {
      type: 'boolean',
      name: 'Is Last Slide',
      description: 'Indicates when the presentation is on the last slide',
      defaultStyle: { color: white, bgcolor: combineRgb(200, 100, 100) },
      options: [],
      callback: () => {
        const s = slidesReady()
        return s !== null && s.slideCount > 0 && s.slideIndex === s.slideCount - 1
      },
      showInvert: true,
    },
    login_state: {
      type: 'boolean',
      name: 'Logged In to Google (GSC compat)',
      description: 'PConAir does not track Google login; never active',
      defaultStyle: { color: white, bgcolor: combineRgb(66, 133, 244) },
      options: [],
      callback: () => false,
      showInvert: true,
    },
    backup_controls_enabled: {
      type: 'boolean',
      name: 'Backup Controls Enabled (GSC compat)',
      description: 'PConAir does not support backup command forwarding; never active',
      defaultStyle: { color: white, bgcolor: combineRgb(100, 200, 0) },
      options: [],
      callback: () => false,
      showInvert: true,
    },
    notes_layout_is: {
      type: 'boolean',
      name: 'Notes Layout Is (GSC compat)',
      description: 'PConAir always uses the full-notes layout ("hide")',
      defaultStyle: { color: white, bgcolor: blue },
      options: [
        {
          id: 'layout',
          type: 'dropdown',
          label: 'Layout',
          default: 'hide',
          choices: [
            { id: 'hide', label: 'Full Notes' },
            { id: 'default', label: 'Google Default' },
          ],
        },
      ],
      callback: ({ options }) => options['layout'] === 'hide',
    },

    // ── slides v2 ──
    deck_loaded: {
      type: 'boolean',
      name: 'Deck Loaded',
      description: 'Active when a slide deck is loaded',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().slides != null,
      showInvert: true,
    },
    backup_loaded: {
      type: 'boolean',
      name: 'Backup Deck Loaded',
      description: 'Active when an A/B backup deck is preloaded',
      defaultStyle: { bgcolor: teal, color: white },
      options: [],
      callback: () => getApp().slides?.backupLoaded === true,
      showInvert: true,
    },
    offline_mode_active: {
      type: 'boolean',
      name: 'Offline Mode Active',
      description: 'Active when slides offline mode is enabled',
      defaultStyle: { bgcolor: orange, color: white },
      options: [],
      callback: () => getApp().slides?.offlineMode === true,
      showInvert: true,
    },

    // ── still store ──
    stills_on_air: {
      type: 'boolean',
      name: 'Still On Air',
      description: 'Active when a still-store image is live',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => Boolean(getApp().mediaLibrary?.activeItemId),
      showInvert: true,
    },
    still_live: {
      type: 'boolean',
      name: 'Specific Still is Live',
      description: 'Active when the configured image (ID or name) is on air',
      defaultStyle: { bgcolor: purple, color: white },
      options: [
        { type: 'textinput', id: 'item', label: 'Image ID or Name', default: '', useVariables: true },
      ],
      callback: async (feedback, context) => {
        const ml = getApp().mediaLibrary
        const item = await context.parseVariablesInString(String(feedback.options['item'] ?? ''))
        return item.length > 0 && (ml?.activeItemId === item || ml?.activeItemName === item)
      },
      showInvert: true,
    },
    slideshow_running: {
      type: 'boolean',
      name: 'Slideshow Running',
      description: 'Active while the still-store slideshow is running (and not paused)',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => {
        const show = getApp().mediaLibrary?.slideshow
        return Boolean(show?.running && !show.paused)
      },
      showInvert: true,
    },
    slideshow_paused: {
      type: 'boolean',
      name: 'Slideshow Paused',
      description: 'Active while the slideshow is paused',
      defaultStyle: { bgcolor: orange, color: white },
      options: [],
      callback: () => Boolean(getApp().mediaLibrary?.slideshow?.paused),
      showInvert: true,
    },

    // ── stagetimer overlay ──
    stagetimer_overlay_active: {
      type: 'boolean',
      name: 'Stagetimer Overlay Showing',
      description: 'Active while the stagetimer overlay floats on the notes display',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => Boolean(getApp().stageTimer?.overlayEnabled),
      showInvert: true,
    },

    // ── tunnel / system ──
    tunnel_active: {
      type: 'boolean',
      name: 'Tunnel Active',
      description: 'Active when the Cloudflare tunnel is up',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().tunnel?.status === 'active',
      showInvert: true,
    },
    tunnel_error: {
      type: 'boolean',
      name: 'Tunnel Error',
      description: 'Active when the tunnel reports an error',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().tunnel?.status === 'error',
    },
    panic_active: {
      type: 'boolean',
      name: 'Panic Slate Active',
      description: 'Active while the panic slate covers the program output',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().reliability?.panicActive === true,
    },
    show_locked: {
      type: 'boolean',
      name: 'Show Lock Active',
      description: 'Active while the admin show lock is engaged',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().connectionStatus?.adminShowLocked === true,
    },

    // ── render outputs ──
    render_bg_is: {
      type: 'boolean',
      name: 'Render Background Mode Is',
      description: 'Active when a content type render page uses the selected background mode',
      defaultStyle: { bgcolor: teal, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'content',
          label: 'Content Type',
          default: 'l3',
          choices: [
            { id: 'slides', label: 'Slides' },
            { id: 'l3', label: 'Lower Thirds' },
            { id: 'stills', label: 'Still Store' },
            { id: 'url', label: 'URL' },
          ],
        },
        {
          type: 'dropdown',
          id: 'bg',
          label: 'Background',
          default: 'transparent',
          choices: [
            { id: 'transparent', label: 'Transparent' },
            { id: 'black', label: 'Black' },
            { id: 'white', label: 'White' },
            { id: 'chroma', label: 'Chroma' },
            { id: 'opaque', label: 'Opaque' },
            { id: 'matte', label: 'Matte (key signal)' },
          ],
        },
      ],
      callback: ({ options }) => {
        const ro = getApp().renderOutputs ?? {}
        return ro[String(options['content'])]?.bg === options['bg']
      },
    },

    // ── slides v2 extras ──
    slides_loading: {
      type: 'boolean',
      name: 'Slides Loading',
      description: 'Active while a deck is loading',
      defaultStyle: { bgcolor: orange, color: white },
      options: [],
      callback: () => getApp().slides?.isLoading === true,
      showInvert: true,
    },
    cache_warmed: {
      type: 'boolean',
      name: 'Offline Cache Warmed',
      description: 'Active when the offline slide cache is fully warmed',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().slides?.cacheWarmed === true,
      showInvert: true,
    },
    content_kind_is: {
      type: 'boolean',
      name: 'Slides Content Kind Is',
      description: 'Active when the native slides content kind matches',
      defaultStyle: { bgcolor: teal, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'kind',
          label: 'Content Kind',
          default: 'slides',
          choices: [
            { id: 'slides', label: 'Slides' },
            { id: 'url', label: 'URL' },
            { id: 'none', label: 'None' },
          ],
        },
      ],
      callback: ({ options }) => (getApp().slides?.contentKind ?? 'none') === options['kind'],
    },

    // ── still store extras ──
    slideshow_at: {
      type: 'boolean',
      name: 'Slideshow At Position',
      description: 'Active when the slideshow is at the configured 1-based position',
      defaultStyle: { bgcolor: green, color: white },
      options: [
        { type: 'textinput', id: 'position', label: 'Position (1-based)', default: '1', useVariables: true },
      ],
      callback: async (feedback, context) => {
        const show = getApp().mediaLibrary?.slideshow
        const n = Number(await context.parseVariablesInString(String(feedback.options['position'] ?? '')))
        return Boolean(show) && Number.isFinite(n) && (show?.position ?? -1) + 1 === n
      },
    },

    // ── prompter ──
    prompter_enabled: {
      type: 'boolean',
      name: 'Prompter Enabled',
      description: 'Active when the prompter integration is enabled',
      defaultStyle: { bgcolor: teal, color: white },
      options: [],
      callback: () => getApp().prompter?.enabled === true,
      showInvert: true,
    },
    prompter_scrolling: {
      type: 'boolean',
      name: 'Prompter Scrolling',
      description: 'Active while the prompter is scrolling',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().prompter?.scrolling === true,
      showInvert: true,
    },

    prompter_script_loaded: {
      type: 'boolean',
      name: 'Prompter Script Loaded',
      description: 'Active when the prompter has a script to read',
      defaultStyle: { bgcolor: teal, color: white },
      options: [],
      callback: () => Boolean(getApp().prompter?.script),
      showInvert: true,
    },

    // ── prompter: Google Doc script source ──
    // This is the core UX of the feature (design doc section 6): amber means
    // "a producer edited the doc and there's a newer version waiting" — it
    // must NOT light up merely because the last load/refresh succeeded.
    // status === 'ready' also covers "just loaded, nothing staged", so the
    // trigger checks staged !== null explicitly rather than status alone.
    prompter_doc_update_ready: {
      type: 'boolean',
      name: 'Prompter Doc: Update Ready (amber)',
      description: "Active when a refreshed Google Doc version is staged and waiting for Take — not merely when the doc loaded successfully",
      defaultStyle: { bgcolor: orange, color: white },
      options: [],
      callback: () => {
        const doc = getApp().prompter?.doc
        return doc?.status === 'ready' && doc?.staged !== null && doc?.staged !== undefined
      },
      showInvert: true,
    },
    prompter_doc_error: {
      type: 'boolean',
      name: 'Prompter Doc: Error',
      description: 'Active when the last Google Doc fetch (load or refresh) failed',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().prompter?.doc?.status === 'error',
      showInvert: true,
    },

    // ── graphics: lower thirds (left/right are independent) ──
    gfx_lower_third_visible: {
      type: 'boolean',
      name: 'Graphics Lower Third Visible',
      description: 'Active while the given side\'s lower third is on screen',
      defaultStyle: { bgcolor: green, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'side',
          label: 'Side',
          default: 'left',
          choices: [
            { id: 'left', label: 'Left' },
            { id: 'right', label: 'Right' },
          ],
        },
      ],
      callback: (feedback) => {
        const side = feedback.options['side'] === 'right' ? 'right' : 'left'
        return getApp().graphics?.lowerThirds?.[side]?.visible === true
      },
      showInvert: true,
    },

    // ── graphics: scoreboard ──
    game_clock_running: {
      type: 'boolean',
      name: 'Game Clock Running',
      description: 'Active while the scoreboard game clock runs',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().graphics?.scoreboard?.gameClockRunning === true,
      showInvert: true,
    },
    shot_clock_running: {
      type: 'boolean',
      name: 'Shot Clock Running',
      description: 'Active while the scoreboard shot clock runs',
      defaultStyle: { bgcolor: green, color: white },
      options: [],
      callback: () => getApp().graphics?.scoreboard?.shotClockRunning === true,
      showInvert: true,
    },
    possession_is: {
      type: 'boolean',
      name: 'Possession Is',
      description: 'Active when the configured team has possession',
      defaultStyle: { bgcolor: gold, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'team',
          label: 'Team',
          default: 'a',
          choices: [
            { id: 'a', label: 'Team A' },
            { id: 'b', label: 'Team B' },
          ],
        },
      ],
      callback: ({ options }) => getApp().graphics?.scoreboard?.possession === options['team'],
    },
    score_leader_is: {
      type: 'boolean',
      name: 'Score Leader Is',
      description: 'Active when the configured team leads (or the game is tied)',
      defaultStyle: { bgcolor: gold, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'team',
          label: 'Team',
          default: 'a',
          choices: [
            { id: 'a', label: 'Team A' },
            { id: 'b', label: 'Team B' },
            { id: 'tied', label: 'Tied' },
          ],
        },
      ],
      callback: ({ options }) => {
        const sb = getApp().graphics?.scoreboard
        if (!sb) return false
        const leader = sb.scoreA > sb.scoreB ? 'a' : sb.scoreB > sb.scoreA ? 'b' : 'tied'
        return leader === options['team']
      },
    },

    // ── watchdog / health ──
    watchdog_unresponsive: {
      type: 'boolean',
      name: 'Program Unresponsive',
      description: 'Active while the watchdog reports the program renderer unresponsive',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().watchdog?.programUnresponsive === true,
    },
    memory_pressure: {
      type: 'boolean',
      name: 'Memory Pressure',
      description: 'Active while the watchdog reports memory pressure',
      defaultStyle: { bgcolor: red, color: white },
      options: [],
      callback: () => getApp().watchdog?.memoryPressure === true,
    },

    // ── stagetimer / tunnel extras ──
    stagetimer_configured: {
      type: 'boolean',
      name: 'Stagetimer Configured',
      description: 'Active when a stagetimer room + API key are configured',
      defaultStyle: { bgcolor: teal, color: white },
      options: [],
      callback: () => getApp().stageTimer?.configured === true,
      showInvert: true,
    },
    tunnel_enabled: {
      type: 'boolean',
      name: 'Tunnel Enabled',
      description: 'Active when the tunnel is enabled in settings (regardless of status)',
      defaultStyle: { bgcolor: teal, color: white },
      options: [],
      callback: () => getApp().tunnel?.enabled === true,
      showInvert: true,
    },
    tunnel_pin_required: {
      type: 'boolean',
      name: 'Tunnel PIN Required',
      description: 'Active when tunnel clients must enter a PIN',
      defaultStyle: { bgcolor: gold, color: white },
      options: [],
      callback: () => getApp().tunnel?.pinRequired === true,
      showInvert: true,
    },

    // ── network players (spec 25) ──
    player_online: {
      type: 'boolean',
      name: 'Player Is Online',
      description: 'Active while the player is online or degraded; inactive when offline or not paired',
      defaultStyle: { bgcolor: green, color: white },
      options: [
        {
          type: 'dropdown',
          id: 'player',
          label: 'Player',
          default: Object.keys(getApp().players ?? {})[0] ?? '',
          allowCustom: true,
          choices: Object.values(getApp().players ?? {}).map((p) => ({ id: p.id, label: p.name })),
        },
      ],
      callback: async (feedback, context) => {
        const id = await context.parseVariablesInString(String(feedback.options['player'] ?? ''))
        const status = getApp().players?.[id]?.status
        return status === 'online' || status === 'degraded'
      },
      showInvert: true,
    },

    // ── presets ──
    current_preset_is: {
      type: 'boolean',
      name: 'Current URL Preset Is',
      description: 'Active when the configured preset (ID or name) is loaded',
      defaultStyle: { bgcolor: purple, color: white },
      options: [
        { type: 'textinput', id: 'preset', label: 'Preset ID or Name', default: '', useVariables: true },
      ],
      callback: async (feedback, context) => {
        const cur = getApp().currentPreset
        const preset = await context.parseVariablesInString(String(feedback.options['preset'] ?? ''))
        return preset.length > 0 && (cur?.id === preset || cur?.name === preset)
      },
      showInvert: true,
    },
  }
}
