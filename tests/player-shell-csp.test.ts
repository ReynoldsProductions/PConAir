import { describe, it, expect } from 'vitest';
import { buildPlayerCsp, PLAYER_CSP } from '../src/main/player-shell/page';

describe('buildPlayerCsp', () => {
  it('lists allowed origins in frame-src after self', () => {
    expect(buildPlayerCsp(['https://vdo.ninja', 'http://10.0.0.5:8900'])).toContain("frame-src 'self' https://vdo.ninja http://10.0.0.5:8900;");
  });
  it('drops anything that is not a plain origin (no CSP injection)', () => {
    const csp = buildPlayerCsp(['https://vdo.ninja', "https://x.example; script-src *", 'https://a.example/path', '*', 'data:']);
    expect(csp).toContain("frame-src 'self' https://vdo.ninja;");
    expect(csp).not.toContain('script-src *');
  });
  it('PLAYER_CSP is the no-sources policy', () => {
    expect(PLAYER_CSP).toBe(buildPlayerCsp([]));
  });
});
