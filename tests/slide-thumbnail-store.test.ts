import { describe, it, expect } from 'vitest';
import { createSlideThumbnailStore } from '../src/main/slides/thumbnail-store';

const PNG = 'data:image/png;base64,' + Buffer.from('hello').toString('base64');

describe('slide thumbnail store', () => {
  it('starts empty with rev 0', () => {
    const s = createSlideThumbnailStore();
    expect(s.get('current')).toBeNull();
    expect(s.rev('current')).toBe(0);
    expect(s.rev('next')).toBe(0);
  });

  it('decodes a data URL and bumps the rev only on change', () => {
    const s = createSlideThumbnailStore();
    expect(s.set('current', PNG)).toBe(1);
    expect(s.set('current', PNG)).toBeNull();
    const got = s.get('current');
    expect(got?.kind).toBe('image');
    if (got?.kind === 'image') {
      expect(got.mime).toBe('image/png');
      expect(got.data.toString()).toBe('hello');
    }
    expect(s.rev('next')).toBe(0);
  });

  it('keeps remote http(s) URLs as redirects', () => {
    const s = createSlideThumbnailStore();
    expect(s.set('next', 'https://lh3.googleusercontent.com/x')).toBe(1);
    expect(s.get('next')).toEqual({ kind: 'redirect', url: 'https://lh3.googleusercontent.com/x', rev: 1 });
  });

  it('clears on null and bumps the rev', () => {
    const s = createSlideThumbnailStore();
    s.set('current', PNG);
    expect(s.set('current', null)).toBe(2);
    expect(s.get('current')).toBeNull();
    expect(s.set('current', null)).toBeNull();
  });

  it('rejects non-image schemes', () => {
    const s = createSlideThumbnailStore();
    expect(s.set('current', 'javascript:alert(1)')).toBeNull();
    expect(s.get('current')).toBeNull();
  });

  it('exposes legacy data-URL strings', () => {
    const s = createSlideThumbnailStore();
    s.set('current', PNG);
    expect(s.legacy('current')).toBe(PNG);
    expect(s.legacy('next')).toBeNull();
  });
});
