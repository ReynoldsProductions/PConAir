// Spec 25 §3.5 — output tickets. See OUTPUT_TICKET_TTL_MS in src/shared/players.ts.
//
// One ticket per (player, output) at a time, bound to the assigned URL. It
// lets that output's render page open its own `?render=1` socket without the
// IP allowlist. Valid while the assignment is current (so the page's
// reconnects keep working); a ticket nobody has used expires after the TTL.
// Tickets live in memory only and are never logged or put in AppState.

import { randomBytes } from 'crypto';
import { OUTPUT_TICKET_TTL_MS } from '../../shared/players';

const TICKET_BYTES = 24;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{32}$/;

export interface TicketBinding {
  playerId: string;
  index: number;
  url: string;
}

interface TicketEntry extends TicketBinding {
  ticket: string;
  issuedAt: number;
  used: boolean;
}

export interface OutputTicketStoreOptions {
  now?: () => number;
  ttlMs?: number;
}

export function createOutputTicketStore(opts: OutputTicketStoreOptions = {}) {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? OUTPUT_TICKET_TTL_MS;
  const byTicket = new Map<string, TicketEntry>();
  const byOutput = new Map<string, string>();
  const listeners = new Set<(ticket: string) => void>();

  const outputKey = (playerId: string, index: number) => `${playerId}\u0000${index}`;

  function live(e: TicketEntry): boolean {
    return e.used || now() - e.issuedAt <= ttlMs;
  }

  function drop(ticket: string, notify: boolean): void {
    const e = byTicket.get(ticket);
    if (!e) return;
    byTicket.delete(ticket);
    const key = outputKey(e.playerId, e.index);
    if (byOutput.get(key) === ticket) byOutput.delete(key);
    if (notify) for (const fn of listeners) fn(ticket);
  }

  /** Forget unused tickets past their TTL (nothing can be connected with them). */
  function sweep(): void {
    for (const [t, e] of byTicket) if (!live(e)) drop(t, false);
  }

  /** Ticket for this output's current assignment; reuses a live ticket for the same URL. */
  function issue(playerId: string, index: number, url: string): string {
    sweep();
    const key = outputKey(playerId, index);
    const current = byOutput.get(key);
    if (current) {
      const e = byTicket.get(current);
      if (e && e.url === url && live(e)) return current;
      drop(current, true);
    }
    const ticket = randomBytes(TICKET_BYTES).toString('base64url');
    byTicket.set(ticket, { ticket, playerId, index, url, issuedAt: now(), used: false });
    byOutput.set(key, ticket);
    return ticket;
  }

  function invalidateOutput(playerId: string, index: number): void {
    const t = byOutput.get(outputKey(playerId, index));
    if (t) drop(t, true);
  }

  function invalidatePlayer(playerId: string): void {
    for (const [t, e] of byTicket) if (e.playerId === playerId) drop(t, true);
  }

  /** Validate a presented ticket and mark it used; null if unknown, superseded or expired. */
  function consume(ticket: unknown): TicketBinding | null {
    if (typeof ticket !== 'string' || !TICKET_PATTERN.test(ticket)) return null;
    const e = byTicket.get(ticket);
    if (!e) return null;
    if (!live(e)) {
      drop(ticket, false);
      return null;
    }
    e.used = true;
    return { playerId: e.playerId, index: e.index, url: e.url };
  }

  function onInvalidate(fn: (ticket: string) => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { issue, invalidateOutput, invalidatePlayer, consume, onInvalidate };
}

export type OutputTicketStore = ReturnType<typeof createOutputTicketStore>;
