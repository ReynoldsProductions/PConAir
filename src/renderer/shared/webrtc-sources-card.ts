/**
 * Operator card for spec 25 §3.12: saved WebRTC sources, each with a "send to
 * player output" selector. Sources are managed in Admin; this only assigns.
 * State arrives over the normal state / state_patch socket messages
 * (`webrtcSources`, `sourceOutputs`, `players`).
 */

import type { PlayersState } from '../../shared/players';
import type { WebrtcSource } from '../../shared/webrtc-sources';
import { fillOutputSelect, playerOutputOptions } from './player-outputs';

interface CardState {
  players: PlayersState;
  sources: WebrtcSource[];
  claims: Record<string, string>;
  allowedOrigins: string[];
}

const state: CardState = { players: {}, sources: [], claims: {}, allowedOrigins: [] };
let host: HTMLElement | null = null;

export function updateWebrtcCardState(payload: Record<string, unknown>): void {
  if ('players' in payload) state.players = (payload.players as PlayersState | undefined) ?? {};
  if ('webrtcSources' in payload) state.sources = (payload.webrtcSources as WebrtcSource[] | undefined) ?? [];
  if ('sourceOutputs' in payload) state.claims = (payload.sourceOutputs as Record<string, string> | undefined) ?? {};
  if ('webrtcAllowedOrigins' in payload) state.allowedOrigins = (payload.webrtcAllowedOrigins as string[] | undefined) ?? [];
  render();
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function claim(sourceId: string, output: string | null): Promise<string> {
  try {
    const res = await fetch(`/api/webrtc-sources/${encodeURIComponent(sourceId)}/output`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ output }),
    });
    if (res.ok) return '';
    const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return data?.error?.message ?? `HTTP ${res.status}`;
  } catch (e) {
    return String(e);
  }
}

function render(): void {
  if (!host) return;
  // Don't rebuild under an open selector.
  if (host.contains(document.activeElement) && document.activeElement instanceof HTMLSelectElement) return;
  const list = host.querySelector<HTMLElement>('[data-webrtc-list]')!;
  list.textContent = '';
  if (state.sources.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'hint-line';
    empty.textContent = 'No WebRTC sources saved. An admin adds VDO.Ninja view links under Admin → WebRTC Sources.';
    list.appendChild(empty);
    return;
  }
  const noPlayers = playerOutputOptions(state.players).length === 0;
  for (const source of state.sources) {
    const origin = originOf(source.url);
    const allowed = origin !== null && state.allowedOrigins.includes(origin);
    const row = document.createElement('div');
    row.className = 'goto-row';
    row.style.marginTop = '10px';
    const name = document.createElement('span');
    name.textContent = source.name;
    name.style.flex = '1';
    const sel = document.createElement('select');
    sel.className = 'settings-input';
    sel.setAttribute('aria-label', `Send ${source.name} to output`);
    fillOutputSelect(sel, state.players, state.claims[source.id] ?? null);
    sel.disabled = !allowed || noPlayers;
    const msg = document.createElement('span');
    msg.className = 'hint-line';
    msg.style.color = 'var(--text-dim)';
    if (!allowed) msg.textContent = 'Origin not allowed';
    else if (noPlayers) msg.textContent = 'No players paired';
    sel.addEventListener('change', () => {
      void claim(source.id, sel.value || null).then((err) => {
        msg.textContent = err;
      });
    });
    row.append(name, sel, msg);
    list.appendChild(row);
  }
}

/** Append the card to `section` (the page it belongs on). */
export function mountWebrtcSourcesCard(section: HTMLElement): void {
  const card = document.createElement('details');
  card.className = 'card loader-card';
  const summary = document.createElement('summary');
  summary.textContent = 'WebRTC sources → player outputs';
  const list = document.createElement('div');
  list.dataset.webrtcList = '';
  card.append(summary, list);
  section.appendChild(card);
  host = card;
  render();
}
