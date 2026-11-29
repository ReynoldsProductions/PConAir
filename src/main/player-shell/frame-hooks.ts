/**
 * Script snippet shared by the core render pages and the prompter display
 * (spec 25 §3.2, §3.5): pages that may be framed by the /player/ shell.
 *
 * - `pcReady()` tells the parent shell, once, that the first render from
 *   hydrated state is on screen, so a reassignment swaps without a blank frame.
 *   A no-op when not framed (OBS, vMix, a normal browser tab).
 * - `pcTicketQuery()` is `&ticket=<t>` when the page's own URL carried one,
 *   appended to the page's WebSocket URL on every (re)connect so a player on a
 *   VPN gets past verifyClient without the IP allowlist widened.
 *
 * Plain ES5 text, inlined into each page (they are self-contained files). The
 * shared package runtime has its own copy of this logic in src/runtime/pconair.js.
 */
export const FRAME_HOOKS_JS = `
  var pcTicket = new URLSearchParams(location.search).get('ticket');
  function pcTicketQuery() { return pcTicket ? '&ticket=' + encodeURIComponent(pcTicket) : ''; }
  var pcReadySent = false;
  function pcReady() {
    if (pcReadySent) return;
    pcReadySent = true;
    if (window.parent === window) return;
    requestAnimationFrame(function () {
      try { window.parent.postMessage({ type: 'pconair:ready' }, location.origin); } catch (e) { /* parent gone */ }
    });
  }
`;
