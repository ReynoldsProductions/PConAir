import type { CompanionActionDefinition } from '@companion-module/base'
import { type ActionDeps, parsed } from './helpers.js'


/**
 * Spec 25 §3.12: send a saved WebRTC (VDO.Ninja) source to a player output.
 * Both dropdowns are built from the app state at registration time and
 * re-registered when the set of sources or players changes (see index.ts).
 * Sources are saved in PConAir Admin; this module only assigns them.
 */
export function buildWebrtcActions(deps: ActionDeps): Record<string, CompanionActionDefinition> {
  const { dispatch, getApp } = deps
  const app = getApp()
  const sources = (app.webrtcSources ?? []).map((s) => ({ id: s.id, label: s.name }))
  const outputs = Object.values(app.players ?? {})
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((p) => {
      const outs = p.outputs.length > 0 ? p.outputs : [{ index: 0, showing: null }]
      return outs.map((o) => ({ id: `player:${p.id}:${o.index}`, label: `${p.name} — output ${o.index}` }))
    })

  return {
    webrtc_source_to_output: {
      name: 'Send WebRTC Source to Player Output',
      description: 'Shows a saved VDO.Ninja source on a player output, replacing whatever it showed. Choose Unassigned to release.',
      options: [
        {
          type: 'dropdown',
          id: 'source',
          label: 'Source',
          default: sources[0]?.id ?? '',
          allowCustom: true,
          tooltip: 'Saved in PConAir Admin → WebRTC Sources. A custom value may be a source id or name.',
          choices: sources,
        },
        {
          type: 'dropdown',
          id: 'output',
          label: 'Player output',
          default: outputs[0]?.id ?? '',
          allowCustom: true,
          tooltip: 'player:<id>:<n>',
          choices: [{ id: '', label: 'Unassigned (release)' }, ...outputs],
        },
      ],
      callback: async (event, context) =>
        dispatch('webrtc_source_to_output', {
          source: await parsed(context, event, 'source'),
          output: await parsed(context, event, 'output'),
        }),
    },
  }
}
