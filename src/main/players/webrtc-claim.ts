// Spec 25 §3.12 — claim (or release) a saved WebRTC source for a player output.
// Shared by POST /api/webrtc-sources/:id/output and the Companion action.

import type { StateStore } from '../state';
import { checkWebrtcUrl } from '../../shared/webrtc-sources';
import { claimOutput } from './claims';

export type WebrtcClaimOutcome =
  | { ok: true; replaced: string[]; warning: string | null }
  | { ok: false; status: 400; code: 'INVALID_MODE' | 'WEBRTC_ORIGIN_NOT_ALLOWED'; message: string };

/** `raw` null/''/undefined releases. Sources go to player outputs only: the host has no local window for them. */
export function claimWebrtcSource(store: StateStore, sourceId: string, raw: unknown): WebrtcClaimOutcome {
  const state = store.getState();
  const source = state.webrtcSources.find((s) => s.id === sourceId);
  if (!source) return { ok: false, status: 400, code: 'INVALID_MODE', message: `No WebRTC source '${sourceId}'` };
  const releasing = raw === undefined || raw === null || raw === '';
  if (!releasing) {
    if (typeof raw !== 'string' || !raw.startsWith('player:')) {
      return { ok: false, status: 400, code: 'INVALID_MODE', message: 'WebRTC sources can only be assigned to player outputs (player:<id>:<n>)' };
    }
    const check = checkWebrtcUrl(source.url, state.webrtcAllowedOrigins);
    if (!check.ok) return { ok: false, status: 400, code: 'WEBRTC_ORIGIN_NOT_ALLOWED', message: check.message };
  }
  const outcome = claimOutput(store, { kind: 'source', sourceId }, raw);
  if (!outcome.ok) return { ok: false, status: 400, code: 'INVALID_MODE', message: outcome.message };
  return outcome;
}
