/**
 * Output selector helpers for spec 25 §3.3: paired players' outputs as
 * `player:<id>:<n>` choices. Offline players stay selectable (still
 * assignable) but are greyed.
 */

import type { PlayersState } from '../../shared/players';
import { formatPlayerOutputId } from '../../shared/players';

export interface OutputOption {
  value: string;
  label: string;
  offline: boolean;
}

export function playerOutputOptions(players: PlayersState | null | undefined): OutputOption[] {
  const out: OutputOption[] = [];
  const sorted = Object.values(players ?? {}).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const p of sorted) {
    const offline = p.status === 'offline';
    const outputs = p.outputs.length > 0 ? p.outputs : [{ index: 0, label: 'Output 0' }];
    for (const o of outputs) {
      out.push({
        value: formatPlayerOutputId(p.id, o.index),
        label: `${p.name} — ${o.label}${offline ? ' (offline)' : ''}`,
        offline,
      });
    }
  }
  return out;
}

/**
 * Rebuild a select with Unassigned + every player output. A current value that
 * isn't a player output (a display id or 'obs') is kept as its own option so
 * showing state never drops it.
 */
export function fillOutputSelect(
  select: HTMLSelectElement,
  players: PlayersState | null | undefined,
  current: string | null
): void {
  const options = playerOutputOptions(players);
  select.innerHTML = '';
  const add = (value: string, label: string, offline = false): void => {
    const el = document.createElement('option');
    el.value = value;
    el.textContent = label;
    if (offline) el.style.color = 'gray';
    select.appendChild(el);
  };
  add('', 'Unassigned');
  if (current && !options.some((o) => o.value === current)) add(current, current);
  for (const o of options) add(o.value, o.label, o.offline);
  select.value = current ?? '';
}
