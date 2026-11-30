// Spec 25 §3.12 item 2 — which host windows to capture, and which live stream
// stands for a content type. Pure functions of AppState, shared by the
// assignment derivation (./assignments.ts) and the stream coordinator
// (./streams.ts).
//
// One stream per window instance: `slides-a`, `slides-b`, `url-a`, `url-b`.
// A Slides or URL claim follows the active A/B instance, like the local
// output does. During an A/B swap the output keeps the old instance's stream
// until the new one is live, so the player never drops to the snapshot.

import type { ABInstance, AppState, RenderContentType } from '../../shared/types';
import { hostStreamId, parsePlayerOutputId, type HostStreamSource } from '../../shared/players';

export interface CaptureRequest {
  streamId: string;
  source: HostStreamSource;
  instance: ABInstance;
}

export const STREAM_SOURCES: readonly HostStreamSource[] = ['slides', 'url'];

export function isStreamSource(type: RenderContentType | string): type is HostStreamSource {
  return type === 'slides' || type === 'url';
}

const other = (i: ABInstance): ABInstance => (i === 'A' ? 'B' : 'A');

/** Does this instance's window have something worth capturing? */
function hasContent(state: AppState, source: HostStreamSource, instance: ABInstance): boolean {
  if (source === 'slides') return Boolean(state.slides && state.slides.deckId && !state.slides.isLoading);
  const inst = instance === 'A' ? state.abState.instanceA : state.abState.instanceB;
  return Boolean(inst.url) && !inst.isLoading;
}

function claimedForPlayer(state: AppState, source: HostStreamSource): boolean {
  return parsePlayerOutputId(state.renderOutputs[source]?.claimedOutput) !== null;
}

/** Windows the host should be capturing now. Only content claimed for a player output is captured. */
export function desiredCaptures(state: AppState): CaptureRequest[] {
  if (!state.hostStreams?.enabled) return [];
  const out: CaptureRequest[] = [];
  const instance = state.abState.activeInstance;
  for (const source of STREAM_SOURCES) {
    if (!claimedForPlayer(state, source) || !hasContent(state, source, instance)) continue;
    out.push({ streamId: hostStreamId(source, instance), source, instance });
  }
  return out;
}

/** The live stream to show for a content type: the active instance's, else the other instance's, else null. */
export function streamForContent(state: AppState, type: RenderContentType): string | null {
  if (!isStreamSource(type) || !state.hostStreams?.enabled) return null;
  const active = state.abState.activeInstance;
  for (const inst of [active, other(active)]) {
    const id = hostStreamId(type, inst);
    if (state.hostStreams.streams[id]?.live) return id;
  }
  return null;
}
