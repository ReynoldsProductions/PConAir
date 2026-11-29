// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mountWebrtcSourcesCard, updateWebrtcCardState } from '../src/renderer/shared/webrtc-sources-card';

const lectern = {
  id: 'lectern', name: 'Lectern', tier: 'browser', status: 'online', address: '', rttMs: null, lastSeenAt: 0, appVersion: null,
  outputs: [{ index: 0, label: 'Browser', width: 1, height: 1, fps: null, refreshHz: null, showing: null }],
};

describe('webrtc sources operator card', () => {
  let section: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '<section id="s"></section>';
    section = document.getElementById('s')!;
    mountWebrtcSourcesCard(section);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('explains where sources come from when none are saved', () => {
    expect(section.textContent).toContain('No WebRTC sources saved');
  });

  it('lists a source with player outputs, disables an origin that is not allowed, and posts the claim', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);
    updateWebrtcCardState({
      players: { lectern },
      webrtcAllowedOrigins: ['https://vdo.ninja'],
      sourceOutputs: { a: 'player:lectern:0' },
      webrtcSources: [
        { id: 'a', name: 'Cam 1', url: 'https://vdo.ninja/?view=a' },
        { id: 'b', name: 'Old', url: 'https://gone.example/?view=b' },
      ],
    });
    const sels = section.querySelectorAll('select');
    expect(sels).toHaveLength(2);
    expect(sels[0].value).toBe('player:lectern:0');
    expect(sels[0].disabled).toBe(false);
    expect(sels[1].disabled).toBe(true);
    expect(section.textContent).toContain('Origin not allowed');

    sels[0].value = '';
    sels[0].dispatchEvent(new Event('change'));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith('/api/webrtc-sources/a/output', expect.objectContaining({ method: 'POST', body: JSON.stringify({ output: null }) }));
  });

  it('shows the server error when a claim is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'nope' } }) })));
    updateWebrtcCardState({
      players: { lectern }, webrtcAllowedOrigins: ['https://vdo.ninja'], sourceOutputs: {},
      webrtcSources: [{ id: 'a', name: 'Cam 1', url: 'https://vdo.ninja/?view=a' }],
    });
    const sel = section.querySelector('select')!;
    sel.value = 'player:lectern:0';
    sel.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(section.textContent).toContain('nope');
  });
});
