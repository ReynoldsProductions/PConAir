// Persistence model for output claims (spec 25): saved ON CHANGE, like url
// presets and script docs, so a claim made mid-show survives a crash. Restored
// once at boot (activating or importing a profile restarts the app, so boot is
// the single restore point). Saves skip the automatic-backup rotation because
// claims change often and would push real backups out of the 5-slot window.

import type { StateStore } from '../state';
import { loadProfile, writeProfile } from './bootstrap';
import type { ProfilePaths } from './paths';
import { captureOutputClaims, outputClaimsPatch, validateOutputClaims, type OutputClaimsProfile } from './output-claims';

const WATCHED = ['renderOutputs', 'prompter', 'packageOutputs'] as const;

export function syncActiveProfileOutputClaims(paths: ProfilePaths, profileId: string, claims: OutputClaimsProfile): void {
  const p = loadProfile(paths, profileId);
  if (!p) return;
  writeProfile(paths, { ...p, outputClaims: claims }, 'manual');
}

/**
 * Restore the active profile's claims into the store, then save on every change.
 * Call after anything that resets `prompter`. Returns an unsubscribe function.
 */
export function wireOutputClaimsPersistence(opts: {
  store: StateStore;
  paths: ProfilePaths;
  getActiveProfileId: () => string;
}): () => void {
  const { store, paths, getActiveProfileId } = opts;
  const saved = loadProfile(paths, getActiveProfileId())?.outputClaims;
  if (saved) {
    const parsed = validateOutputClaims(saved);
    if (parsed.ok) store.setState(outputClaimsPatch(store.getState(), parsed.value));
  }
  let last = JSON.stringify(captureOutputClaims(store.getState()));
  return store.subscribe((patch) => {
    if (!WATCHED.some((k) => k in patch)) return;
    const claims = captureOutputClaims(store.getState());
    const json = JSON.stringify(claims);
    if (json === last) return;
    last = json;
    syncActiveProfileOutputClaims(paths, getActiveProfileId(), claims);
  });
}
