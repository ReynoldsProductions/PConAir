// Spec 25 §3.3 — derive what each player output shows from the claims in
// AppState, and push changes to the player hub.

import type { AppState } from '../../shared/types';
import { formatPlayerOutputId, parsePlayerOutputId } from '../../shared/players';
import type { StateStore } from '../state';
import { checkWebrtcUrl, buildWebrtcPlayerUrl } from '../../shared/webrtc-sources';
import { listClaims, type ClaimTarget } from './claims';
import { streamForContent } from './stream-sources';
import type {
  GetPlayerAssignments,
  PlayerAssignment,
  PlayerHub,
  PlayerOutputAssignment,
} from './types';

function urlFor(state: AppState, target: Exclude<ClaimTarget, { kind: 'source' }>): string {
  if (target.kind === 'render') {
    const out = state.renderOutputs[target.type];
    let url = `/render/${target.type}?bg=${encodeURIComponent(out.bg)}`;
    if (out.bg === 'chroma') url += `&chroma=${encodeURIComponent(out.chromaColor)}`;
    return url;
  }
  // A player is never the primary prompter display (no `?primary=1`).
  if (target.kind === 'prompter') return '/prompter';
  return `/packages/${encodeURIComponent(target.packageId)}/render/${encodeURIComponent(target.renderId)}`;
}

function assignmentFor(state: AppState, target: ClaimTarget): PlayerAssignment | null {
  if (target.kind === 'source') {
    // A deleted source, or one whose origin has since left the allowlist, shows nothing.
    const source = (state.webrtcSources ?? []).find((s) => s.id === target.sourceId);
    if (!source || !checkWebrtcUrl(source.url, state.webrtcAllowedOrigins ?? []).ok) return null;
    return { kind: 'webrtc-link', url: buildWebrtcPlayerUrl(source.url) };
  }
  return { kind: 'page', url: urlFor(state, target) };
}

/**
 * Spec 25 §3.12: a Slides or URL claim becomes the host stream when one is live
 * and streaming is on; the snapshot / banner page otherwise. Direct peers are
 * capped (one encode each); claims past the cap, in listClaims order, keep
 * the snapshot and are reported by streamCapOverflow().
 */
function decide(state: AppState): { assignments: Array<{ playerId: string; index: number; assignment: PlayerAssignment | null }>; overflow: string[] } {
  const cap = state.hostStreams?.maxDirectPeers ?? 0;
  let peers = 0;
  const overflow: string[] = [];
  const assignments: Array<{ playerId: string; index: number; assignment: PlayerAssignment | null }> = [];
  for (const claim of listClaims(state)) {
    const addr = parsePlayerOutputId(claim.output);
    if (!addr) continue;
    const streamId = claim.target.kind === 'render' ? streamForContent(state, claim.target.type) : null;
    let assignment: PlayerAssignment | null = assignmentFor(state, claim.target);
    if (streamId !== null) {
      if (peers < cap) {
        peers += 1;
        assignment = { kind: 'stream', url: null, streamId };
      } else {
        overflow.push(formatPlayerOutputId(addr.playerId, addr.outputIndex));
      }
    }
    assignments.push({ playerId: addr.playerId, index: addr.outputIndex, assignment });
  }
  return { assignments, overflow };
}

/** Player outputs that would stream but are on the snapshot because of the direct-peer cap. */
export function streamCapOverflow(state: AppState): string[] {
  return decide(state).overflow;
}

/** Per player, one entry per known output (idle = null) plus any claimed output not yet known. */
export function computePlayerAssignments(state: AppState): Map<string, PlayerOutputAssignment[]> {
  const bySlot = new Map<string, Map<number, PlayerAssignment | null>>();
  for (const player of Object.values(state.players)) {
    const slots = new Map<number, PlayerAssignment | null>();
    for (const o of player.outputs) slots.set(o.index, null);
    bySlot.set(player.id, slots);
  }
  for (const { playerId, index, assignment } of decide(state).assignments) {
    let slots = bySlot.get(playerId);
    if (!slots) {
      slots = new Map();
      bySlot.set(playerId, slots);
    }
    slots.set(index, assignment);
  }
  const result = new Map<string, PlayerOutputAssignment[]>();
  for (const [playerId, slots] of bySlot) {
    result.set(
      playerId,
      [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([index, assignment]) => ({ index, assignment }))
    );
  }
  return result;
}

/** For the hub's replay-on-connect. */
export function createGetPlayerAssignments(store: Pick<StateStore, 'getState'>): GetPlayerAssignments {
  return (playerId) => computePlayerAssignments(store.getState()).get(playerId) ?? [];
}

const RELEVANT: Array<keyof AppState> = [
  'renderOutputs', 'prompter', 'packageOutputs', 'players', 'sourceOutputs', 'webrtcSources', 'webrtcAllowedOrigins',
  'hostStreams', 'abState',
];

function flatten(m: Map<string, PlayerOutputAssignment[]>): Map<string, string> {
  const flat = new Map<string, string>();
  for (const [playerId, outs] of m) {
    for (const o of outs) flat.set(`${playerId}\u0000${o.index}`, JSON.stringify(o.assignment));
  }
  return flat;
}

/**
 * Subscribe to the store and call `hub.assign` only for outputs whose assignment
 * changed (including back to null). Returns an unsubscribe function.
 */
export function watchPlayerAssignments(store: StateStore, hub: PlayerHub): () => void {
  let previous = flatten(computePlayerAssignments(store.getState()));
  return store.subscribe((patch) => {
    if (!RELEVANT.some((k) => k in patch)) return;
    const current = computePlayerAssignments(store.getState());
    const flat = flatten(current);
    for (const [key, json] of flat) {
      if (previous.get(key) === json) continue;
      const [playerId, index] = key.split('\u0000');
      hub.assign(playerId, Number(index), JSON.parse(json) as PlayerAssignment | null);
    }
    // outputs that disappeared entirely (player removed, claim dropped) go idle
    for (const [key, json] of previous) {
      if (flat.has(key) || json === 'null') continue;
      const [playerId, index] = key.split('\u0000');
      hub.assign(playerId, Number(index), null);
    }
    previous = flat;
  });
}
