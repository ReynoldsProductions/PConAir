// Spec 25 §3.3 — output claims across content types, the prompter and package
// renders, and the "one output shows one thing" rule for player outputs.
// Pure: callers apply the returned patch to the store.

import type { AppState, PackageOutputsState, RenderContentType } from '../../shared/types';
import { parsePlayerOutputId } from '../../shared/players';

export type ClaimTarget =
  | { kind: 'render'; type: RenderContentType }
  | { kind: 'prompter' }
  | { kind: 'package'; packageId: string; renderId: string }
  | { kind: 'source'; sourceId: string };

export interface Claim {
  target: ClaimTarget;
  output: string;
}

export function describeTarget(t: ClaimTarget): string {
  if (t.kind === 'render') return t.type;
  if (t.kind === 'prompter') return 'prompter';
  if (t.kind === 'source') return `source:${t.sourceId}`;
  return `package:${t.packageId}/${t.renderId}`;
}

function sameTarget(a: ClaimTarget, b: ClaimTarget): boolean {
  return describeTarget(a) === describeTarget(b);
}

/** Every current claim, in a stable order: render types, prompter, packages. */
export function listClaims(state: AppState): Claim[] {
  const claims: Claim[] = [];
  for (const type of Object.keys(state.renderOutputs) as RenderContentType[]) {
    const output = state.renderOutputs[type].claimedOutput;
    if (output) claims.push({ target: { kind: 'render', type }, output });
  }
  if (state.prompter.claimedOutput) {
    claims.push({ target: { kind: 'prompter' }, output: state.prompter.claimedOutput });
  }
  for (const [packageId, renders] of Object.entries(state.packageOutputs ?? {})) {
    for (const [renderId, output] of Object.entries(renders)) {
      if (output) claims.push({ target: { kind: 'package', packageId, renderId }, output });
    }
  }
  for (const [sourceId, output] of Object.entries(state.sourceOutputs ?? {})) {
    if (output) claims.push({ target: { kind: 'source', sourceId }, output });
  }
  return claims;
}

/**
 * null when `output` is acceptable; otherwise a message for a 400. Display ids and
 * 'obs' pass through. A `player:` value must parse, name a paired player (offline
 * is fine), and an output index that player reported (index 0 is always allowed,
 * for a player that hasn't announced its outputs yet).
 */
export function validatePlayerClaim(state: AppState, output: string): string | null {
  if (!output.startsWith('player:')) return null;
  const addr = parsePlayerOutputId(output);
  if (!addr) return `'${output}' is not a valid player output (expected player:<id>:<n>)`;
  const player = state.players[addr.playerId];
  if (!player) return `Player '${addr.playerId}' is not paired`;
  if (addr.outputIndex !== 0 && !player.outputs.some((o) => o.index === addr.outputIndex)) {
    return `Player '${addr.playerId}' has no output ${addr.outputIndex}`;
  }
  return null;
}

export interface ApplyClaimResult {
  patch: Partial<AppState>;
  /** Claims displaced because a player output shows one thing. */
  replaced: string[];
  /** Other claimants of a local (non-player) output; warn, don't block. */
  conflicts: string[];
}

/** Set (or with null, release) one claim; returns the state patch and what it displaced. */
export function applyClaim(state: AppState, target: ClaimTarget, output: string | null): ApplyClaimResult {
  const isPlayer = output !== null && output.startsWith('player:');
  const replaced: string[] = [];
  const conflicts: string[] = [];

  const renderOutputs = { ...state.renderOutputs };
  let prompter = state.prompter;
  const sourceOutputs: Record<string, string> = { ...(state.sourceOutputs ?? {}) };
  const packageOutputs: PackageOutputsState = {};
  for (const [pid, renders] of Object.entries(state.packageOutputs ?? {})) packageOutputs[pid] = { ...renders };

  const clearOther = (other: ClaimTarget): void => {
    if (other.kind === 'render') renderOutputs[other.type] = { ...renderOutputs[other.type], claimedOutput: null };
    else if (other.kind === 'prompter') prompter = { ...prompter, claimedOutput: null };
    else if (other.kind === 'source') delete sourceOutputs[other.sourceId];
    else if (packageOutputs[other.packageId]) delete packageOutputs[other.packageId][other.renderId];
  };

  if (output !== null) {
    for (const claim of listClaims(state)) {
      if (claim.output !== output || sameTarget(claim.target, target)) continue;
      if (isPlayer) {
        replaced.push(describeTarget(claim.target));
        clearOther(claim.target);
      } else {
        conflicts.push(describeTarget(claim.target));
      }
    }
  }

  if (target.kind === 'render') {
    renderOutputs[target.type] = { ...renderOutputs[target.type], claimedOutput: output };
  } else if (target.kind === 'prompter') {
    prompter = { ...prompter, claimedOutput: output };
  } else if (target.kind === 'source') {
    if (output === null) delete sourceOutputs[target.sourceId];
    else sourceOutputs[target.sourceId] = output;
  } else if (output === null) {
    if (packageOutputs[target.packageId]) delete packageOutputs[target.packageId][target.renderId];
  } else {
    packageOutputs[target.packageId] = { ...(packageOutputs[target.packageId] ?? {}), [target.renderId]: output };
  }
  for (const pid of Object.keys(packageOutputs)) {
    if (Object.keys(packageOutputs[pid]).length === 0) delete packageOutputs[pid];
  }

  return { patch: { renderOutputs, prompter, packageOutputs, sourceOutputs }, replaced, conflicts };
}

export type ClaimOutcome =
  | { ok: true; replaced: string[]; warning: string | null }
  | { ok: false; message: string };

/** Shared by the three claim endpoints: normalize, validate, apply. */
export function claimOutput(
  store: { getState(): AppState; setState(patch: Partial<AppState>): void },
  target: ClaimTarget,
  raw: unknown
): ClaimOutcome {
  const output = raw === undefined || raw === null || raw === '' ? null : String(raw);
  const state = store.getState();
  if (output !== null) {
    const problem = validatePlayerClaim(state, output);
    if (problem) return { ok: false, message: problem };
  }
  const { patch, replaced, conflicts } = applyClaim(state, target, output);
  store.setState(patch);
  return {
    ok: true,
    replaced,
    warning:
      conflicts.length > 0
        ? `Output '${output}' is already in use by: ${conflicts.join(', ')} — proceeding anyway`
        : null,
  };
}
