import type { CompanionVariableDefinition, CompanionVariableValues } from '@companion-module/base'
import type { PcoState } from './client.js'

/**
 * Spec 25 §7: per-player Companion variables. Defined dynamically — one pair
 * per paired player — and re-registered whenever the set of players (or a name)
 * changes, the same snapshot-diff-reregister shape as packages/script docs.
 */
type Players = NonNullable<PcoState['players']>

export function playerVariableDefinitions(players: Players): CompanionVariableDefinition[] {
  const out: CompanionVariableDefinition[] = []
  for (const p of Object.values(players)) {
    out.push(
      { variableId: `player_${p.id}_status`, name: `Player ${p.name}: status (online / degraded / offline)` },
      { variableId: `player_${p.id}_showing`, name: `Player ${p.name}: what each output is showing` }
    )
  }
  return out
}

export function playerVariableValues(players: Players): CompanionVariableValues {
  const out: CompanionVariableValues = {}
  for (const p of Object.values(players)) {
    out[`player_${p.id}_status`] = p.status
    out[`player_${p.id}_showing`] =
      p.outputs.length === 0 ? 'idle' : p.outputs.map((o) => o.showing ?? 'idle').join(', ')
  }
  return out
}

/** Changes only when variable/feedback definitions would. */
export function playerIdsSnapshot(players: Players): string {
  return JSON.stringify(Object.values(players).map((p) => [p.id, p.name]))
}

/** Changes only when the WebRTC source dropdown would. */
export function webrtcSourcesSnapshot(sources: PcoState['webrtcSources']): string {
  return JSON.stringify((sources ?? []).map((x) => [x.id, x.name]))
}
