// Spec 25 — main-process contract between the player hub (pairing, sockets,
// tickets; src/main/players/hub.ts) and assignment derivation (which content
// each player output shows; src/main/players/assignments.ts).

import type { AssignKind } from '../../shared/players';

/** What one player output should show. `null` in a slot means idle. */
export interface PlayerAssignment {
  kind: AssignKind;
  /** kind 'page': same-origin path, e.g. `/render/l3?bg=black`. kind 'webrtc-link': the view link. */
  url: string | null;
  /** kind 'stream' only. */
  streamId?: string;
}

export interface PlayerOutputAssignment {
  index: number;
  assignment: PlayerAssignment | null;
}

/** Supplied to the hub by assignments.ts: the current assignment for every output of a player. */
export type GetPlayerAssignments = (playerId: string) => PlayerOutputAssignment[];

export interface PlayerHub {
  /** Push one output's assignment now. No-op while the player is offline: assignments replay on connect. */
  assign(playerId: string, index: number, assignment: PlayerAssignment | null): void;
  identify(playerId: string, seconds: number): void;
  reload(playerId: string, index: number): void;
  /** Revoke: send `revoked`, close the socket, delete the token. */
  revoke(playerId: string): void;
  isOnline(playerId: string): boolean;
  /** Paired player ids (online or not). */
  pairedIds(): string[];
}
