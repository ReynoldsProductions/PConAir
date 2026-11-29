// Spec 25 §3.5 — output tickets: per-assignment, bound to player + URL.
import { describe, it, expect, beforeEach } from 'vitest';
import { createOutputTicketStore, type OutputTicketStore } from '../src/main/players/tickets';
import { OUTPUT_TICKET_TTL_MS } from '../src/shared/players';

describe('output tickets', () => {
  let now: number;
  let tickets: OutputTicketStore;
  let invalidated: string[];

  beforeEach(() => {
    now = 50_000;
    tickets = createOutputTicketStore({ now: () => now });
    invalidated = [];
    tickets.onInvalidate((t) => invalidated.push(t));
  });

  it('mints random, unguessable tickets bound to player, output and URL', () => {
    const t = tickets.issue('lectern', 0, '/render/l3?bg=black');
    expect(t).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(tickets.issue('lobby', 0, '/render/l3?bg=black')).not.toBe(t);
    expect(tickets.consume(t)).toEqual({ playerId: 'lectern', index: 0, url: '/render/l3?bg=black' });
  });

  it('stays valid for reconnects while the assignment is current', () => {
    const t = tickets.issue('lectern', 0, '/render/l3');
    expect(tickets.consume(t)).not.toBeNull();
    now += OUTPUT_TICKET_TTL_MS * 10;
    expect(tickets.consume(t)).not.toBeNull();
  });

  it('an unused ticket expires after the TTL', () => {
    const t = tickets.issue('lectern', 0, '/render/l3');
    now += OUTPUT_TICKET_TTL_MS + 1;
    expect(tickets.consume(t)).toBeNull();
  });

  it('re-issuing the same assignment reuses a live ticket (idempotent replay)', () => {
    const t = tickets.issue('lectern', 0, '/render/l3');
    expect(tickets.issue('lectern', 0, '/render/l3')).toBe(t);
    // ...but an unused, expired one is replaced.
    now += OUTPUT_TICKET_TTL_MS + 1;
    const fresh = tickets.issue('lectern', 0, '/render/l3');
    expect(fresh).not.toBe(t);
    expect(tickets.consume(fresh)).not.toBeNull();
  });

  it('reassignment invalidates the previous ticket', () => {
    const t = tickets.issue('lectern', 0, '/render/l3');
    expect(tickets.consume(t)).not.toBeNull();
    const t2 = tickets.issue('lectern', 0, '/prompter/');
    expect(t2).not.toBe(t);
    expect(tickets.consume(t)).toBeNull();
    expect(invalidated).toEqual([t]);
    expect(tickets.consume(t2)).not.toBeNull();
  });

  it('other outputs of the same player are independent', () => {
    const a = tickets.issue('box', 0, '/render/l3?bg=black');
    const b = tickets.issue('box', 1, '/render/l3?bg=matte');
    tickets.invalidateOutput('box', 1);
    expect(tickets.consume(a)).not.toBeNull();
    expect(tickets.consume(b)).toBeNull();
  });

  it('revoke invalidates every ticket of the player', () => {
    const a = tickets.issue('box', 0, '/render/l3');
    const b = tickets.issue('box', 1, '/render/l3');
    const other = tickets.issue('lobby', 0, '/render/l3');
    tickets.invalidatePlayer('box');
    expect(tickets.consume(a)).toBeNull();
    expect(tickets.consume(b)).toBeNull();
    expect(tickets.consume(other)).not.toBeNull();
    expect(invalidated.sort()).toEqual([a, b].sort());
  });

  it('rejects junk', () => {
    for (const junk of [undefined, null, '', 'x', 'a'.repeat(32), 42, {}]) {
      expect(tickets.consume(junk)).toBeNull();
    }
  });
});
