import { describe, it, expect } from 'vitest';
import { isClientIpAllowlisted } from '../src/main/security/ip-allowlist';

// Characterization tests for src/main/security/ip-allowlist.ts on the CURRENT
// dependency versions (ip-address ^10.2.0). Written before V2 bumps versions.
//
// KNOWN BUG FIXED IN V1b: ip-allowlist.ts used to call
// `cidr.isInSubnet(client)` with the receiver and argument reversed
// (ip-address semantics: `a.isInSubnet(b)` == "a is inside b"), so every CIDR
// entry — IPv4 and IPv6 — failed to match an in-range client. V1b swapped the
// receiver and argument, so the former `it.fails` allow cases below are plain
// passing tests.

describe('isClientIpAllowlisted', () => {
  describe('enabled=false', () => {
    it('allows any client, including one with no matching entry', () => {
      expect(isClientIpAllowlisted('8.8.8.8', { enabled: false, entries: [] })).toBe(true);
      expect(isClientIpAllowlisted('2001:db8::1', { enabled: false, entries: ['10.0.0.0/8'] })).toBe(true);
      expect(isClientIpAllowlisted('not-an-ip', { enabled: false, entries: [] })).toBe(true);
    });
  });

  describe('exact IPv4 entries', () => {
    it('matches the same IP and not a different one', () => {
      const prefs = { enabled: true, entries: ['192.168.1.10'] };
      expect(isClientIpAllowlisted('192.168.1.10', prefs)).toBe(true);
      expect(isClientIpAllowlisted('192.168.1.11', prefs)).toBe(false);
      expect(isClientIpAllowlisted('10.0.0.1', prefs)).toBe(false);
    });
  });

  describe('CIDR entries (IPv4)', () => {
    it("allows '192.168.1.5' for entry '192.168.1.0/24'", () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24'] };
      expect(isClientIpAllowlisted('192.168.1.5', prefs)).toBe(true);
    });

    it("denies '192.168.2.5' for entry '192.168.1.0/24'", () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24'] };
      expect(isClientIpAllowlisted('192.168.2.5', prefs)).toBe(false);
    });

    it("denies '10.0.0.5' for entry '192.168.1.0/24'", () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24'] };
      expect(isClientIpAllowlisted('10.0.0.5', prefs)).toBe(false);
    });

    it("allows IPv4-mapped client '::ffff:192.168.1.5' for entry '192.168.1.0/24'", () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24'] };
      expect(isClientIpAllowlisted('::ffff:192.168.1.5', prefs)).toBe(true);
    });
  });

  describe('CIDR entries (IPv6)', () => {
    it("allows 'fd00::1' for entry 'fd00::/8'", () => {
      const prefs = { enabled: true, entries: ['fd00::/8'] };
      expect(isClientIpAllowlisted('fd00::1', prefs)).toBe(true);
    });

    it("allows 'fd12::1' for entry 'fd00::/8' and denies 'fe00::1'", () => {
      const prefs = { enabled: true, entries: ['fd00::/8'] };
      expect(isClientIpAllowlisted('fd12::1', prefs)).toBe(true);
      expect(isClientIpAllowlisted('fe00::1', prefs)).toBe(false);
    });

    it("denies '2001:db8::1' for entry 'fd00::/8'", () => {
      const prefs = { enabled: true, entries: ['fd00::/8'] };
      expect(isClientIpAllowlisted('2001:db8::1', prefs)).toBe(false);
    });

    it("allows link-local 'fe80::1' for entry 'fe80::/10'", () => {
      const prefs = { enabled: true, entries: ['fe80::/10'] };
      expect(isClientIpAllowlisted('fe80::1', prefs)).toBe(true);
    });
  });

  describe('empty and whitespace entries', () => {
    it('never match any client', () => {
      const prefs = { enabled: true, entries: ['', '   ', '\t'] };
      expect(isClientIpAllowlisted('8.8.8.8', prefs)).toBe(false);
      expect(isClientIpAllowlisted('192.168.1.10', prefs)).toBe(false);
      expect(isClientIpAllowlisted('fd00::1', prefs)).toBe(false);
    });
  });

  describe('garbage client input', () => {
    it('is never allowed by a CIDR entry', () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24', 'fd00::/8'] };
      expect(isClientIpAllowlisted('not-an-ip', prefs)).toBe(false);
      expect(isClientIpAllowlisted('', prefs)).toBe(false);
      expect(isClientIpAllowlisted('999.1.1.1', prefs)).toBe(false);
    });

    it('is never allowed by an exact entry for a different address', () => {
      const prefs = { enabled: true, entries: ['1.2.3.4'] };
      expect(isClientIpAllowlisted('999.1.1.1', prefs)).toBe(false);
      expect(isClientIpAllowlisted('not-an-ip', prefs)).toBe(false);
    });
  });

  describe('mixed IPv4/IPv6 families', () => {
    it('denies an IPv4 client against an IPv6 CIDR entry', () => {
      const prefs = { enabled: true, entries: ['fd00::/8'] };
      expect(isClientIpAllowlisted('8.8.8.8', prefs)).toBe(false);
    });

    it('denies an IPv6 client against an IPv4 CIDR entry', () => {
      const prefs = { enabled: true, entries: ['192.168.1.0/24'] };
      expect(isClientIpAllowlisted('fd00::1', prefs)).toBe(false);
    });
  });

  describe('leading-zero octets', () => {
    it('denies leading-zero client "192.168.001.010" against exact entry "192.168.1.10"', () => {
      // NOTE: ambiguous today — the exact-match path is a plain string compare, so
      // "192.168.001.010" !== "192.168.1.10" and the client is denied. Other
      // parsers treat leading-zero octets as octal; ip-address may normalize or
      // reject them. Recorded as current behavior only; not investigated further.
      const prefs = { enabled: true, entries: ['192.168.1.10'] };
      expect(isClientIpAllowlisted('192.168.001.010', prefs)).toBe(false);
    });
  });
});
