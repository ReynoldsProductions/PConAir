import type { CompanionActionDefinition, DropdownChoice } from '@companion-module/base'
import { type ActionDeps, makeGscAction, parsed, parsedNum, parsedChoice, simpleDispatch } from './helpers.js'

const MODES = ['slides', 'url', 'media-library', 'idle'] as const
const RENDER_CONTENT = ['slides', 'l3', 'stills', 'url'] as const
const RENDER_BG = ['transparent', 'black', 'white', 'chroma', 'opaque', 'matte'] as const
const STAGETIMER_POSITIONS = ['bottom-left', 'bottom-right', 'top-left', 'top-right'] as const

export function buildSystemActions(deps: ActionDeps): Record<string, CompanionActionDefinition> {
  const { dispatch, gscPost, getApp, log, getScriptDocs } = deps
  const gscAction = makeGscAction(deps)

  return {
    // ════ Mode / display / A-B ════
    ab_switch: simpleDispatch(deps, 'Switch Active A/B Instance (Current Mode)', 'ab_switch'),
    set_display: {
      name: 'Set Target Display',
      options: [
        { type: 'textinput', id: 'display', label: 'Display Name or ID', default: '', useVariables: true, required: true },
      ],
      callback: async (event, context) => dispatch('set_display', { display: await parsed(context, event, 'display') }),
    },
    set_mode: {
      name: 'Switch Mode',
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
            { id: 'media-library', label: 'Still Store' },
            { id: 'idle', label: 'Idle' },
          ],
        },
      ],
      callback: async (event, context) =>
        dispatch('set_mode', { mode: await parsedChoice(context, event, 'mode', MODES, 'slides') }),
    },

    // ════ Render outputs (software path) ════
    set_render_bg: {
      name: 'Set Render Background Mode',
      description: 'Switches a /render page background without a reload (OBS key modes)',
      options: [
        {
          type: 'dropdown',
          id: 'content',
          label: 'Content Type',
          default: 'l3',
          allowCustom: true,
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
          allowCustom: true,
          choices: [
            { id: 'transparent', label: 'Transparent' },
            { id: 'black', label: 'Black (luma key)' },
            { id: 'white', label: 'White (luma key)' },
            { id: 'chroma', label: 'Chroma' },
            { id: 'opaque', label: 'Opaque' },
            { id: 'matte', label: 'Matte (key signal)' },
          ],
        },
        { type: 'textinput', id: 'chroma_color', label: 'Chroma color (hex, chroma mode only)', default: '#00b140', useVariables: true },
      ],
      callback: async (event, context) => {
        const content = await parsedChoice(context, event, 'content', RENDER_CONTENT, 'l3')
        const bg = await parsedChoice(context, event, 'bg', RENDER_BG, 'transparent')
        const body: Record<string, unknown> = { bg }
        if (bg === 'chroma') body['chromaColor'] = await parsed(context, event, 'chroma_color')
        try {
          await gscPost(`/api/render/${content}/background`, body)
        } catch (err) {
          log('error', `Set render background failed: ${(err as Error).message}`)
        }
      },
    },

    // ════ Stagetimer overlay ════
    stagetimer_overlay_show: gscAction('Show Stagetimer Overlay', '/api/show-stage-timer-overlay'),
    stagetimer_overlay_hide: gscAction('Hide Stagetimer Overlay', '/api/hide-stage-timer-overlay'),
    stagetimer_overlay_toggle: {
      name: 'Toggle Stagetimer Overlay',
      options: [],
      callback: async () => {
        try {
          const showing = Boolean(getApp().stageTimer?.overlayEnabled)
          await gscPost(showing ? '/api/hide-stage-timer-overlay' : '/api/show-stage-timer-overlay', {})
        } catch (err) {
          log('error', `Toggle Stagetimer Overlay failed: ${(err as Error).message}`)
        }
      },
    },
    stagetimer_overlay_settings: gscAction(
      'Set Stagetimer Overlay Position/Size',
      '/api/update-stage-timer-overlay-settings',
      [
        {
          id: 'position',
          type: 'dropdown',
          label: 'Position',
          default: 'bottom-left',
          allowCustom: true,
          choices: [
            { id: 'bottom-left', label: 'Bottom Left' },
            { id: 'bottom-right', label: 'Bottom Right' },
            { id: 'top-left', label: 'Top Left' },
            { id: 'top-right', label: 'Top Right' },
          ],
        },
        { id: 'size', type: 'textinput', label: 'Size (% of display)', default: '10', required: true, useVariables: true },
      ],
      async (e, c) => ({
        position: await parsedChoice(c, e, 'position', STAGETIMER_POSITIONS, 'bottom-left'),
        size: await parsedNum(c, e, 'size', 10),
      })
    ),

    // ════ Prompter ════
    prompter_start: simpleDispatch(deps, 'Prompter: Start Scrolling', 'prompter_start'),
    prompter_stop: simpleDispatch(deps, 'Prompter: Stop Scrolling', 'prompter_stop'),
    prompter_toggle: simpleDispatch(deps, 'Prompter: Toggle Scrolling', 'prompter_toggle'),
    prompter_scroll_faster: simpleDispatch(deps, 'Prompter: Scroll Faster', 'prompter_scroll_faster'),
    prompter_scroll_slower: simpleDispatch(deps, 'Prompter: Scroll Slower', 'prompter_scroll_slower'),
    prompter_font_size_in: simpleDispatch(deps, 'Prompter: Font Size +', 'prompter_font_size_in'),
    prompter_font_size_out: simpleDispatch(deps, 'Prompter: Font Size −', 'prompter_font_size_out'),
    prompter_set_speed: {
      name: 'Prompter: Set Scroll Speed',
      options: [
        { type: 'textinput', id: 'speed', label: 'Speed (px/sec; negative crawls backwards)', default: '40', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_set_speed', { speed: await parsedNum(context, event, 'speed', 40) }),
    },
    prompter_set_font_size: {
      name: 'Prompter: Set Font Size',
      options: [
        { type: 'textinput', id: 'font_size', label: 'Font Size (24-200)', default: '72', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_set_font_size', { font_size: await parsedNum(context, event, 'font_size', 72) }),
    },
    prompter_rewind: simpleDispatch(deps, 'Prompter: Rewind to Top', 'prompter_rewind'),
    // Pair these on a rotary's turn-left/turn-right to jog a parked script;
    // one step is one line, so the feel holds at any font size.
    prompter_line_forward: simpleDispatch(deps, 'Prompter: Scroll Forward One Line', 'prompter_line_forward'),
    prompter_line_back: simpleDispatch(deps, 'Prompter: Scroll Back One Line', 'prompter_line_back'),
    prompter_jump: {
      name: 'Prompter: Jump By Pixels',
      options: [
        { type: 'textinput', id: 'delta', label: 'Pixels (negative scrolls back)', default: '-200', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_jump', { delta: await parsedNum(context, event, 'delta', -200) }),
    },
    prompter_mirror: {
      name: 'Prompter: Mirror Display',
      options: [
        {
          type: 'dropdown',
          id: 'axis',
          label: 'Axis',
          default: 'x',
          choices: [
            { id: 'x', label: 'Horizontal (beam-splitter glass)' },
            { id: 'y', label: 'Vertical (ceiling mount)' },
          ],
        },
        {
          type: 'dropdown',
          id: 'mode',
          label: 'Mode',
          default: 'toggle',
          choices: [
            { id: 'toggle', label: 'Toggle' },
            { id: 'on', label: 'On' },
            { id: 'off', label: 'Off' },
          ],
        },
      ],
      callback: async (event) =>
        dispatch('prompter_mirror', { axis: event.options.axis, mode: event.options.mode }),
    },
    prompter_marker_up: simpleDispatch(deps, 'Prompter: Marker Up', 'prompter_marker_up'),
    prompter_marker_down: simpleDispatch(deps, 'Prompter: Marker Down', 'prompter_marker_down'),
    prompter_set_marker: {
      name: 'Prompter: Set Marker Position',
      options: [
        { type: 'textinput', id: 'position', label: 'Position (0-100% from top)', default: '38', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_set_marker', { position: await parsedNum(context, event, 'position', 38) }),
    },
    prompter_marker_toggle: {
      name: 'Prompter: Show/Hide Marker',
      options: [
        {
          type: 'dropdown',
          id: 'mode',
          label: 'Mode',
          default: 'toggle',
          choices: [
            { id: 'toggle', label: 'Toggle' },
            { id: 'on', label: 'Show' },
            { id: 'off', label: 'Hide' },
          ],
        },
      ],
      callback: async (event) => dispatch('prompter_marker_toggle', { mode: event.options.mode }),
    },
    prompter_text_align_cycle: simpleDispatch(deps, 'Prompter: Cycle Text Alignment', 'prompter_text_align_cycle'),
    prompter_set_text_align: {
      name: 'Prompter: Set Text Alignment',
      options: [
        {
          type: 'dropdown',
          id: 'align',
          label: 'Alignment',
          default: 'left',
          choices: [
            { id: 'left', label: 'Left' },
            { id: 'center', label: 'Center' },
            { id: 'right', label: 'Right' },
            { id: 'justify', label: 'Justify (uneven word spacing)' },
          ],
        },
      ],
      callback: async (event) => dispatch('prompter_set_text_align', { align: event.options.align }),
    },
    prompter_margin_wider: simpleDispatch(deps, 'Prompter: Margin +', 'prompter_margin_wider'),
    prompter_margin_narrower: simpleDispatch(deps, 'Prompter: Margin −', 'prompter_margin_narrower'),
    prompter_set_margin: {
      name: 'Prompter: Set Margin',
      options: [
        { type: 'textinput', id: 'side_padding', label: 'Side margin (0-30% of screen width)', default: '6', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_set_margin', { side_padding: await parsedNum(context, event, 'side_padding', 6) }),
    },
    prompter_load_script: {
      name: 'Prompter: Load Script',
      options: [
        { type: 'textinput', id: 'text', label: 'Script Text', default: '', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_load_script', { text: await parsed(context, event, 'text') }),
    },

    // ── Prompter: Google Doc script source (design doc
    //    2026-09-21-prompter-drive-scripts-design.md, section 6) ──
    // Refresh always arms; the operator always takes — no text reaches the
    // glass without a deliberate action. `prompter_doc_update_ready`
    // (feedbacks.ts) is the amber "something's staged" indicator that makes
    // Take meaningful.
    prompter_load_doc: {
      name: 'Prompter: Load Google Doc (URL)',
      description: 'Fetches the doc and applies it immediately — there is nothing on the glass to protect on a fresh load',
      options: [
        { type: 'textinput', id: 'url', label: 'Google Doc URL', default: '', required: true, useVariables: true },
      ],
      callback: async (event, context) =>
        dispatch('prompter_load_doc', { url: await parsed(context, event, 'url') }),
    },
    prompter_load_doc_preset: {
      name: 'Prompter: Load Google Doc (Saved)',
      description: 'Fetches a saved library entry and applies it immediately',
      options: [
        (() => {
          const choices = getScriptDocs().map((d) => ({ id: d.id, label: d.name }) as DropdownChoice)
          return {
            type: 'dropdown',
            id: 'presetId',
            label: 'Saved Script',
            default: choices[0]?.id ?? '',
            allowCustom: true,
            choices,
          }
        })(),
      ],
      callback: async (event, context) =>
        dispatch('prompter_load_doc', { presetId: await parsed(context, event, 'presetId') }),
    },
    prompter_refresh_doc: {
      name: 'Prompter: Refresh Google Doc',
      description: 'Fetches the latest text and stages it — never touches the glass; Take applies it',
      options: [],
      callback: async () => dispatch('prompter_refresh_doc', {}),
    },
    prompter_take_doc: {
      name: 'Prompter: Take Staged Doc',
      description: 'Applies the staged refresh to the glass and parks at the top',
      options: [],
      callback: async () => dispatch('prompter_take_doc', {}),
    },
    prompter_clear_doc: {
      name: 'Prompter: Clear Google Doc Source',
      description: 'Detaches the Google Doc source; leaves the current script on the glass untouched',
      options: [],
      callback: async () => dispatch('prompter_clear_doc', {}),
    },

    // ════ Reliability ════
    panic_toggle: { name: 'Panic: Toggle Output Slate', options: [], callback: async () => dispatch('panic', { action: 'toggle' }) },
    panic_on: { name: 'Panic: Slate On (Hide Output)', options: [], callback: async () => dispatch('panic', { action: 'on' }) },
    panic_off: { name: 'Panic: Slate Off (Restore Output)', options: [], callback: async () => dispatch('panic', { action: 'off' }) },
    reload_instance: {
      name: 'Reload Off-Air Instance',
      description: 'Safe reload — the server rejects reloading the on-air instance',
      options: [
        {
          type: 'dropdown',
          id: 'instance',
          label: 'Instance',
          default: 'B',
          allowCustom: true,
          choices: [
            { id: 'A', label: 'Instance A' },
            { id: 'B', label: 'Instance B' },
          ],
        },
      ],
      callback: async (event, context) =>
        dispatch('reload_instance', { instance: await parsedChoice(context, event, 'instance', ['A', 'B'], 'B') }),
    },

    // Kept for transcript/debug convenience: show current app mode in logs.
    log_status: {
      name: 'Log Current Status (debug)',
      options: [],
      callback: async () => {
        const app = getApp()
        log(
          'info',
          `mode=${app.currentMode ?? 'idle'} slide=${app.slides ? app.slides.slideIndex + 1 : '-'} l3L=${app.graphics?.lowerThirds?.left?.name ?? '-'} l3R=${app.graphics?.lowerThirds?.right?.name ?? '-'} still=${app.mediaLibrary?.activeItemName ?? '-'}`
        )
      },
    },
  }
}
