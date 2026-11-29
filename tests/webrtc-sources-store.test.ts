import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createWebrtcSourcesStore, WebrtcSourceValidationError } from '../src/main/webrtc-sources';
import { loadAppSettings, saveAppSettings } from '../src/main/app-settings';

describe('webrtc sources store', () => {
  const make = (origins = ['https://vdo.ninja']) => {
    const onChange = vi.fn();
    return { onChange, store: createWebrtcSourcesStore({ getAllowedOrigins: () => origins, onChange }) };
  };

  it('creates, updates and removes, notifying with a copy of the list', () => {
    const { store, onChange } = make();
    const a = store.create({ name: ' Cam 1 ', url: ' https://vdo.ninja/?view=a ' });
    expect(a).toMatchObject({ name: 'Cam 1', url: 'https://vdo.ninja/?view=a' });
    expect(onChange).toHaveBeenLastCalledWith([a]);
    expect(store.update(a.id, { name: 'Cam A', url: 'https://vdo.ninja/?view=b' })).toMatchObject({ id: a.id, name: 'Cam A' });
    expect(store.update('nope', { name: 'x', url: 'https://vdo.ninja/' })).toBeNull();
    expect(store.remove(a.id)).toBe(true);
    expect(store.remove(a.id)).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it('returns copies (no shared mutable state)', () => {
    const { store } = make();
    const a = store.create({ name: 'a', url: 'https://vdo.ninja/?view=a' });
    a.name = 'mutated';
    store.list()[0].name = 'mutated';
    expect(store.findById(a.id)!.name).toBe('a');
  });

  it('validates name and url, and does not notify on failure', () => {
    const { store, onChange } = make();
    expect(() => store.create({ name: '', url: 'https://vdo.ninja/' })).toThrow(WebrtcSourceValidationError);
    expect(() => store.create({ name: 'x'.repeat(65), url: 'https://vdo.ninja/' })).toThrow(/name/);
    expect(() => store.create({ name: 'x', url: 'https://other.example/' })).toThrow(/allowlist/);
    expect(() => store.create({ name: 'x', url: 42 })).toThrow(WebrtcSourceValidationError);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('replaceAll loads from the profile without validating or notifying', () => {
    const { store, onChange } = make([]);
    store.replaceAll([{ id: 'a', name: 'A', url: 'https://vdo.ninja/?view=a' }, { bogus: true } as never]);
    expect(store.list()).toEqual([{ id: 'a', name: 'A', url: 'https://vdo.ninja/?view=a' }]);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('webrtcAllowedOrigins app setting', () => {
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pconair-as-')), 'app-settings.json');

  it('defaults to vdo.ninja, persists a valid list, and ignores an invalid one', () => {
    const f = file();
    expect(loadAppSettings(f).webrtcAllowedOrigins).toEqual(['https://vdo.ninja']);
    saveAppSettings(f, { webrtcAllowedOrigins: ['https://vdo.ninja', 'http://192.168.1.22:8900/'] });
    expect(loadAppSettings(f).webrtcAllowedOrigins).toEqual(['https://vdo.ninja', 'http://192.168.1.22:8900']);
    saveAppSettings(f, { webrtcAllowedOrigins: ['http://example.com'] });
    expect(loadAppSettings(f).webrtcAllowedOrigins).toEqual(['https://vdo.ninja', 'http://192.168.1.22:8900']);
    saveAppSettings(f, { webrtcAllowedOrigins: [] });
    expect(loadAppSettings(f).webrtcAllowedOrigins).toEqual([]);
  });

  it('falls back to the default when the stored list is corrupt', () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, webrtcAllowedOrigins: ['http://example.com'] }));
    expect(loadAppSettings(f).webrtcAllowedOrigins).toEqual(['https://vdo.ninja']);
  });
});
