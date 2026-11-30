// Spec 25 §3.3/§3.4 — output claims saved with the show profile.
//
// The profile stores *what is assigned where*: render claims (+ their key/fill
// settings), the prompter claim and package render claims. It never stores
// device tokens, token hashes, sessions or the paired-player list; those live in
// app settings. A `player:<id>:<n>` claim is kept even when that player isn't
// paired on this host, so a box that moves venues keeps its assignments.
//
// Pure (no electron, no fs): persistence wiring is in output-claims-sync.ts.

import type { AppState, RenderBg, RenderContentType, RenderOutputsState } from '../../shared/types';
import { parsePlayerOutputId, PLAYER_OUTPUT_PREFIX } from '../../shared/players';

export const RENDER_TYPES: readonly RenderContentType[] = ['slides', 'l3', 'stills', 'url'];
export const RENDER_BG_MODES: readonly RenderBg[] = ['transparent', 'black', 'white', 'chroma', 'opaque', 'matte'];
const MAX_OUTPUT_LEN = 200;
const MAX_KEY_LEN = 200;

export interface RenderClaimProfile {
  claimedOutput: string | null;
  bg: RenderBg;
  chromaColor: string;
}

export interface OutputClaimsProfile {
  render: Partial<Record<RenderContentType, RenderClaimProfile>>;
  prompter: string | null;
  /** packageId -> renderId -> output */
  packages: Record<string, Record<string, string>>;
}

export type OutputClaimsResult = { ok: true; value: OutputClaimsProfile } | { ok: false; errors: string[] };

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * Same rules as the live claim endpoints for the value's shape: a `player:` value
 * must be well-formed; anything else (display id, 'obs') is an opaque string.
 * Whether the player is paired is deliberately NOT checked.
 */
function checkOutput(value: unknown, where: string, errors: string[]): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_OUTPUT_LEN) {
    errors.push(`${where}: output must be a non-empty string`);
    return null;
  }
  if (value.startsWith(PLAYER_OUTPUT_PREFIX) && !parsePlayerOutputId(value)) {
    errors.push(`${where}: '${value}' is not a valid player output (expected player:<id>:<n>)`);
    return null;
  }
  return value;
}

export function validateOutputClaims(raw: unknown): OutputClaimsResult {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['outputClaims must be an object'] };
  const value: OutputClaimsProfile = { render: {}, prompter: null, packages: {} };

  if (raw.render !== undefined) {
    if (!isRecord(raw.render)) errors.push('outputClaims.render must be an object');
    else {
      for (const [type, entry] of Object.entries(raw.render)) {
        if (!(RENDER_TYPES as readonly string[]).includes(type)) {
          errors.push(`outputClaims.render: unknown render type '${type}'`);
          continue;
        }
        if (!isRecord(entry)) {
          errors.push(`outputClaims.render.${type} must be an object`);
          continue;
        }
        const claimed =
          entry.claimedOutput === null || entry.claimedOutput === undefined
            ? null
            : checkOutput(entry.claimedOutput, `outputClaims.render.${type}.claimedOutput`, errors);
        if (!(RENDER_BG_MODES as readonly unknown[]).includes(entry.bg)) {
          errors.push(`outputClaims.render.${type}.bg must be one of: ${RENDER_BG_MODES.join(', ')}`);
          continue;
        }
        if (typeof entry.chromaColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(entry.chromaColor)) {
          errors.push(`outputClaims.render.${type}.chromaColor must be a #rrggbb hex color`);
          continue;
        }
        value.render[type as RenderContentType] = {
          claimedOutput: claimed,
          bg: entry.bg as RenderBg,
          chromaColor: entry.chromaColor,
        };
      }
    }
  }

  if (raw.prompter !== undefined && raw.prompter !== null) {
    value.prompter = checkOutput(raw.prompter, 'outputClaims.prompter', errors);
  }

  if (raw.packages !== undefined) {
    if (!isRecord(raw.packages)) errors.push('outputClaims.packages must be an object');
    else {
      for (const [pkgId, renders] of Object.entries(raw.packages)) {
        if (pkgId.length === 0 || pkgId.length > MAX_KEY_LEN || !isRecord(renders)) {
          errors.push(`outputClaims.packages['${pkgId.slice(0, 40)}'] must map render ids to outputs`);
          continue;
        }
        const out: Record<string, string> = {};
        for (const [renderId, output] of Object.entries(renders)) {
          if (renderId.length === 0 || renderId.length > MAX_KEY_LEN) {
            errors.push(`outputClaims.packages['${pkgId}']: invalid render id`);
            continue;
          }
          const ok = checkOutput(output, `outputClaims.packages['${pkgId}']['${renderId}']`, errors);
          if (ok) out[renderId] = ok;
        }
        if (Object.keys(out).length > 0) value.packages[pkgId] = out;
      }
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** Snapshot the claims in live state. Reads only claims and key settings, never `players`. */
export function captureOutputClaims(state: Pick<AppState, 'renderOutputs' | 'prompter' | 'packageOutputs'>): OutputClaimsProfile {
  const render: OutputClaimsProfile['render'] = {};
  for (const type of RENDER_TYPES) {
    const o = state.renderOutputs[type];
    render[type] = { claimedOutput: o.claimedOutput, bg: o.bg, chromaColor: o.chromaColor };
  }
  const packages: Record<string, Record<string, string>> = {};
  for (const [pid, renders] of Object.entries(state.packageOutputs ?? {})) {
    const kept = Object.fromEntries(Object.entries(renders).filter(([, out]) => Boolean(out)));
    if (Object.keys(kept).length > 0) packages[pid] = kept;
  }
  return { render, prompter: state.prompter.claimedOutput ?? null, packages };
}

/**
 * State patch that applies saved claims. Unpaired `player:` claims are kept as-is
 * (they take effect once that box pairs here); display ids absent on this host
 * are stored like any other value, exactly as the live endpoint stores them.
 * Types missing from an older profile keep their current values.
 */
export function outputClaimsPatch(
  state: Pick<AppState, 'renderOutputs' | 'prompter'>,
  claims: OutputClaimsProfile
): Pick<AppState, 'renderOutputs' | 'prompter' | 'packageOutputs'> {
  const renderOutputs: RenderOutputsState = { ...state.renderOutputs };
  for (const type of RENDER_TYPES) {
    const saved = claims.render[type];
    if (saved) renderOutputs[type] = { ...renderOutputs[type], ...saved };
  }
  return {
    renderOutputs,
    prompter: { ...state.prompter, claimedOutput: claims.prompter },
    packageOutputs: structuredClone(claims.packages),
  };
}
