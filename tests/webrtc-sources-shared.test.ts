// Spec 25 §3.12 item 1: origin allowlist rules and player URL building.
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_WEBRTC_ALLOWED_ORIGINS,
  isPrivateHost,
  normalizeWebrtcOrigin,
  parseWebrtcOrigins,
  checkWebrtcUrl,
  buildWebrtcPlayerUrl,
} from '../src/shared/webrtc-sources';

describe('isPrivateHost', () => {
  it.each(['localhost', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.22', '100.64.0.1', '100.127.255.254', '[::1]'])(
    'accepts %s',
    (h) => expect(isPrivateHost(h)).toBe(true)
  );
  it.each(['vdo.ninja', '8.8.8.8', '172.32.0.1', '172.15.0.1', '100.63.0.1', '100.128.0.1', '192.169.1.1', '11.0.0.1', 'evil.localhost.example.com', '10.0.0.1.evil.com'])(
    'rejects %s',
    (h) => expect(isPrivateHost(h)).toBe(false)
  );
});

describe('normalizeWebrtcOrigin', () => {
  it('reduces to an origin', () => {
    expect(normalizeWebrtcOrigin('https://vdo.ninja/?view=x')).toEqual({ ok: true, origin: 'https://vdo.ninja' });
    expect(normalizeWebrtcOrigin('  http://192.168.1.22:8900/  ')).toEqual({ ok: true, origin: 'http://192.168.1.22:8900' });
  });
  it('refuses plain http for public hosts, other schemes and junk', () => {
    for (const bad of ['http://vdo.ninja', 'ftp://192.168.1.1', 'javascript:alert(1)', 'not a url', '', 'https://']) {
      expect(normalizeWebrtcOrigin(bad).ok).toBe(false);
    }
    expect(normalizeWebrtcOrigin(42 as unknown as string).ok).toBe(false);
  });
  it('refuses credentials in the origin', () => {
    expect(normalizeWebrtcOrigin('https://user:pw@vdo.ninja').ok).toBe(false);
  });
});

describe('parseWebrtcOrigins', () => {
  it('normalizes, de-duplicates, and reports problems', () => {
    expect(parseWebrtcOrigins(['https://vdo.ninja/', 'https://vdo.ninja', 'http://10.0.0.5:8900'])).toEqual({
      ok: true,
      origins: ['https://vdo.ninja', 'http://10.0.0.5:8900'],
    });
    const bad = parseWebrtcOrigins(['https://vdo.ninja', 'http://example.com']);
    expect(bad.ok).toBe(false);
    expect(parseWebrtcOrigins('nope').ok).toBe(false);
  });
  it('has a safe default', () => {
    expect(DEFAULT_WEBRTC_ALLOWED_ORIGINS).toEqual(['https://vdo.ninja']);
  });
});

describe('checkWebrtcUrl', () => {
  const allowed = ['https://vdo.ninja', 'http://192.168.1.22:8900'];
  it('accepts a view link on an allowed origin', () => {
    expect(checkWebrtcUrl('https://vdo.ninja/?view=abc', allowed)).toEqual({ ok: true });
    expect(checkWebrtcUrl('http://192.168.1.22:8900/?view=abc&room=r', allowed)).toEqual({ ok: true });
  });
  it('refuses other origins, ports, schemes and unparseable urls', () => {
    for (const u of ['https://evil.example/?view=a', 'http://192.168.1.22:9999/?view=a', 'https://192.168.1.22:8900/', 'http://vdo.ninja/?view=a', 'javascript:alert(1)', 'nope', '//vdo.ninja/x']) {
      expect(checkWebrtcUrl(u, allowed).ok, u).toBe(false);
    }
  });
  it('refuses embedded credentials', () => {
    expect(checkWebrtcUrl('https://u:p@vdo.ninja/?view=a', allowed).ok).toBe(false);
  });
});

describe('buildWebrtcPlayerUrl', () => {
  it('adds cleanoutput and noaudio when absent', () => {
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/?view=abc')).toBe('https://vdo.ninja/?view=abc&cleanoutput&noaudio');
  });
  it('leaves existing parameters alone, including value forms and aliases', () => {
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/?view=abc&cleanoutput&noaudio')).toBe('https://vdo.ninja/?view=abc&cleanoutput&noaudio');
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/?view=abc&clean&na')).toBe('https://vdo.ninja/?view=abc&clean&na');
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/?view=abc&noaudio=cam1')).toBe('https://vdo.ninja/?view=abc&noaudio=cam1&cleanoutput');
  });
  it('handles a link without a query and keeps the hash', () => {
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/')).toBe('https://vdo.ninja/?cleanoutput&noaudio');
    expect(buildWebrtcPlayerUrl('https://vdo.ninja/?view=a#x')).toBe('https://vdo.ninja/?view=a&cleanoutput&noaudio#x');
  });
});
