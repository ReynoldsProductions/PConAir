/**
 * The talent-facing prompter display. Read-only: it hydrates from
 * `GET /api/prompter/view` (which also hands it the server clock, so a device
 * with a skewed clock still lands on the right line) and then follows live
 * state over the public `?graphics=1` WebSocket, exactly like the render pages.
 *
 * Scroll position is derived from the state anchor every frame rather than
 * accumulated locally, so a reload, a dropped Wi-Fi link, or a second display
 * joining halfway through all land on the same line.
 *
 * Marker position, marker visibility and max line width follow app state, so
 * Admin and Companion can drive them live. Per-display overrides come from the
 * query string and win over state, because one rig's glass needs mirroring
 * while the confidence monitor beside it does not:
 *   ?mirror=x|y|xy|none  ?font=<px>  ?line=<0-100>  ?theme=white|amber|green
 *   ?width=<px>          ?indicator=0
 *
 * Reading position: the page also reports which character of the script sits
 * on its reading marker (src/main/prompter/reading.ts), so consumers with no
 * layout of their own, such as Companion button text, can show the line the
 * talent is reading. `?primary=1` marks this display as the one to trust over
 * others (the app's own output window always does); `?reading=0` stops a
 * display from reporting at all, e.g. a confidence monitor at another size.
 */
import { FRAME_HOOKS_JS } from '../player-shell/frame-hooks';

export const PROMPTER_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="dark" />
<title>PConAir prompter</title>
<style>
  :root {
    --ink: #ffffff;
    --note: rgba(255,255,255,0.45);
    --rule: rgba(255,140,0,0.85);
  }
  html, body {
    margin: 0; padding: 0; height: 100%; background: #000; overflow: hidden;
    -webkit-text-size-adjust: none; touch-action: none; cursor: none;
  }
  #flip { position: fixed; inset: 0; overflow: hidden; }
  #script {
    position: absolute; left: 0; right: 0; top: 0;
    margin: 0 auto; padding: 0 6vw;
    color: var(--ink);
    font-family: 'Helvetica Neue', Helvetica, Arial, system-ui, sans-serif;
    font-weight: 600;
    letter-spacing: 0.005em;
    text-align: left;
    will-change: transform;
  }
  #script p { margin: 0 0 0.55em 0; white-space: pre-wrap; overflow-wrap: break-word; }
  #script p.note { color: var(--note); font-style: italic; font-weight: 500; }
  #empty {
    position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    color: rgba(255,255,255,0.35); font-family: system-ui, sans-serif; font-size: 24px;
    text-align: center; padding: 0 10vw;
  }
  #empty.hidden { display: none; }
  #rule {
    position: fixed; left: 0; right: 0; height: 0;
    border-top: 3px solid var(--rule); opacity: 0.7; pointer-events: none;
  }
  #rule.hidden { display: none; }
  #rule::before, #rule::after {
    content: ''; position: absolute; top: -9px; border: 8px solid transparent;
  }
  #rule::before { left: 0; border-left-color: var(--rule); }
  #rule::after { right: 0; border-right-color: var(--rule); }
  #fade-top, #fade-bottom { position: fixed; left: 0; right: 0; height: 12vh; pointer-events: none; }
  #fade-top { top: 0; background: linear-gradient(#000, rgba(0,0,0,0)); }
  #fade-bottom { bottom: 0; background: linear-gradient(rgba(0,0,0,0), #000); }
  #status {
    position: fixed; left: 12px; bottom: 10px; padding: 4px 10px; border-radius: 999px;
    background: rgba(220,38,38,0.9); color: #fff; font: 600 13px/1.2 system-ui, sans-serif;
  }
  #status.hidden { display: none; }
</style>
</head>
<body>
<div id="flip"><div id="script"></div></div>
<div id="rule"></div>
<div id="fade-top"></div>
<div id="fade-bottom"></div>
<div id="empty">No script loaded yet.</div>
<div id="status" class="hidden">Reconnecting…</div>
<script>
(function () {
  var qs = new URLSearchParams(location.search);
${FRAME_HOOKS_JS}
  var scriptEl = document.getElementById('script');
  var flipEl = document.getElementById('flip');
  var ruleEl = document.getElementById('rule');
  var emptyEl = document.getElementById('empty');
  var statusEl = document.getElementById('status');

  var THEMES = { white: '#ffffff', amber: '#ffb547', green: '#7cf59a' };
  var theme = THEMES[qs.get('theme')];
  if (theme) document.documentElement.style.setProperty('--ink', theme);

  // Per-display overrides. Each is null when absent, which hands the decision
  // back to app state so Admin and Companion can drive it live.
  var lineOverride = clampNum(qs.get('line'), 0, 100, null);
  // ?line=0 is the long-standing "no rule, read from the top" shorthand, and
  // ?indicator=0 hides the rule but keeps the reading position where it is.
  var markerHiddenOverride = qs.get('line') === '0' || qs.get('indicator') === '0' ? true : null;

  var fontOverride = clampNum(qs.get('font'), 24, 200, null);
  var widthOverride = clampNum(qs.get('width'), 320, 10000, null);
  var padOverride = clampNum(qs.get('pad'), 0, 30, null);
  var ALIGNS = ['left', 'center', 'right', 'justify'];
  var alignOverride = ALIGNS.indexOf(qs.get('align')) >= 0 ? qs.get('align') : null;
  var mirrorParam = qs.get('mirror');
  var reportReading = qs.get('reading') !== '0';
  var primaryDisplay = qs.get('primary') === '1';

  // Park the rule before the first state arrives so it does not flash at the
  // top of the screen on load; applyLayout takes over from here.
  ruleEl.style.top = (lineOverride !== null ? lineOverride : 38) + '%';
  if (markerHiddenOverride) ruleEl.classList.add('hidden');

  function clampNum(raw, min, max, fallback) {
    var n = parseFloat(raw);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  // ---- state ----------------------------------------------------------
  var prompter = null;
  var clockSkewMs = 0;   // serverNow - localNow, so a device with a wrong clock still agrees
  var lastRendered = '';
  var lastTransform = null;

  // Reading position. paras maps each rendered <p> back to its offset in the
  // script string; lineMap holds the layout y of every line start, rebuilt
  // only when the layout changes (text, size, margins, marker, resize).
  var paras = [];
  var lineMap = [];
  var lineMapDirty = true;
  var mirrorYActive = false;
  var layoutKey = '';
  var lastReadCheck = 0;
  var lastReported = null;
  var lastReportAt = 0;

  function serverNow() { return Date.now() + clockSkewMs; }

  function positionAt(s, now) {
    if (!s) return 0;
    if (s.startedAt === null || s.startedAt === undefined) return Math.max(0, s.offset || 0);
    return Math.max(0, (s.offset || 0) + ((now - s.startedAt) / 1000) * (s.speed || 0));
  }

  /** Where the reading line sits, in percent of screen height. */
  function markerPct() {
    if (lineOverride !== null) return lineOverride;
    var fromState = prompter && prompter.markerPosition;
    return typeof fromState === 'number' ? fromState : 38;
  }

  function applyLayout() {
    if (!prompter) return;
    var size = fontOverride !== null ? fontOverride : prompter.fontSize;
    scriptEl.style.fontSize = size + 'px';
    scriptEl.style.lineHeight = String(prompter.lineHeight || 1.4);

    // The margin is the gap at each side, in vw, so a step stays proportional
    // to the display instead of drifting with font size. ?width= is the older
    // per-display line-length cap and still wins where it is set.
    var pad = padOverride !== null ? padOverride : prompter.sidePadding;
    scriptEl.style.paddingLeft = pad + 'vw';
    scriptEl.style.paddingRight = pad + 'vw';
    scriptEl.style.maxWidth = widthOverride !== null ? widthOverride + 'px' : 'none';
    scriptEl.style.textAlign = alignOverride !== null ? alignOverride : (prompter.textAlign || 'left');

    // The rule and the script's leader share one number, so moving the marker
    // moves the line the talent reads from, not just the graphic.
    var pct = markerPct();
    ruleEl.style.top = pct + '%';
    var hidden = markerHiddenOverride !== null ? markerHiddenOverride : prompter.markerVisible === false;
    ruleEl.classList.toggle('hidden', hidden);

    // Blank leader/trailer so the first line can sit on the reading rule and
    // the last line can still scroll past it. Kept at the marker position even
    // while the rule is hidden, so toggling it does not shift the script.
    scriptEl.style.paddingTop = pct + 'vh';
    scriptEl.style.paddingBottom = '90vh';

    var flips = [];
    var mirrorX = mirrorParam === null ? prompter.mirrorX : (mirrorParam === 'x' || mirrorParam === 'xy');
    var mirrorY = mirrorParam === null ? prompter.mirrorY : (mirrorParam === 'y' || mirrorParam === 'xy');
    if (mirrorX) flips.push('scaleX(-1)');
    if (mirrorY) flips.push('scaleY(-1)');
    flipEl.style.transform = flips.join(' ');

    mirrorYActive = Boolean(mirrorY);
    var key = [size, scriptEl.style.lineHeight, pad, scriptEl.style.maxWidth, scriptEl.style.textAlign, pct, mirrorYActive].join('|');
    if (key !== layoutKey) {
      layoutKey = key;
      lineMapDirty = true;
    }
  }

  function renderScript() {
    var text = prompter && typeof prompter.script === 'string' ? prompter.script : '';
    if (text === lastRendered) return;
    lastRendered = text;
    scriptEl.textContent = '';
    paras = [];
    // Same split as text.split(/\\n{2,}/), keeping each block's offset in the
    // script so a measured line can be reported as a character position.
    var sep = /\\n{2,}/g;
    var blocks = [];
    var from = 0;
    var m;
    while ((m = sep.exec(text)) !== null) {
      blocks.push({ text: text.slice(from, m.index), start: from });
      from = m.index + m[0].length;
    }
    blocks.push({ text: text.slice(from), start: from });
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i].text;
      if (block.trim() === '') continue;
      var p = document.createElement('p');
      // Bracketed blocks are stage directions, not copy to read aloud.
      if (/^\\s*[\\[(]/.test(block)) p.className = 'note';
      p.textContent = block;
      scriptEl.appendChild(p);
      paras.push({ el: p, start: blocks[i].start, text: block });
    }
    lineMapDirty = true;
    emptyEl.classList.toggle('hidden', text.trim() !== '');
    lastTransform = null;
  }

  /** A rect's distance from the top of the script, undoing a vertical mirror. */
  function layoutY(rect, base) {
    return mirrorYActive ? base.bottom - rect.bottom : rect.top - base.top;
  }

  function layoutBottom(rect, base) {
    return mirrorYActive ? base.bottom - rect.top : rect.bottom - base.top;
  }

  /**
   * Record where each line starts, as [{ top, bottom, ci }] in script-layout
   * px and script character offsets. Lines break at words, so measuring the first
   * character of every word finds every line start at a fraction of the cost
   * of measuring each character.
   */
  function buildLineMap() {
    lineMapDirty = false;
    lineMap = [];
    if (typeof document.createRange !== 'function') return;
    var range = document.createRange();
    if (typeof range.getBoundingClientRect !== 'function') return;
    var base = scriptEl.getBoundingClientRect();
    var lastY = -Infinity;
    var word = /\\S+/g;
    for (var i = 0; i < paras.length; i++) {
      var node = paras[i].el.firstChild;
      if (!node) continue;
      word.lastIndex = 0;
      var w;
      while ((w = word.exec(paras[i].text)) !== null) {
        range.setStart(node, w.index);
        range.setEnd(node, w.index + 1);
        var rect = range.getBoundingClientRect();
        var y = layoutY(rect, base);
        if (y > lastY + 1) {
          lineMap.push({ top: y, bottom: layoutBottom(rect, base), ci: paras[i].start + w.index });
          lastY = y;
        }
      }
    }
  }

  /**
   * Character offset of the line on the reading marker, or null with no
   * script. Text hangs below the rule (the leader parks the first line just
   * under it), so the reading line is the first one not yet wholly above the
   * rule: while the rule sits in a paragraph gap, that is the next line down.
   */
  function readingCharIndex(pos) {
    if (lineMap.length === 0) return null;
    var rule = pos + (markerPct() / 100) * window.innerHeight;
    var lo = 0;
    var hi = lineMap.length - 1;
    if (lineMap[hi].bottom <= rule) return lineMap[hi].ci;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (lineMap[mid].bottom > rule) hi = mid; else lo = mid + 1;
    }
    return lineMap[lo].ci;
  }

  function maybeReport(ci, now) {
    if (ci === null || !ws || ws.readyState !== 1) return;
    // Resend now and then even when unchanged, in case the server restarted.
    if (ci === lastReported && now - lastReportAt < 5000) return;
    try {
      ws.send(JSON.stringify({ type: 'prompter_reading', charIndex: ci, scriptLength: lastRendered.length }));
      lastReported = ci;
      lastReportAt = now;
    } catch (e) { /* socket closing; the reconnect reports again */ }
  }

  function frame(ts) {
    if (prompter) {
      var maxScroll = Math.max(0, scriptEl.scrollHeight - window.innerHeight);
      var pos = Math.min(positionAt(prompter, serverNow()), maxScroll);
      var transform = 'translate3d(0,' + (-pos).toFixed(1) + 'px,0)';
      if (transform !== lastTransform) {
        scriptEl.style.transform = transform;
        lastTransform = transform;
      }
      var now = Date.now();
      if (reportReading && now - lastReadCheck >= 100) {
        lastReadCheck = now;
        if (lineMapDirty) buildLineMap();
        maybeReport(readingCharIndex(pos), now);
      }
    }
    requestAnimationFrame(frame);
  }

  function applyState(next) {
    if (!next) return;
    prompter = next;
    applyLayout();
    renderScript();
    pcReady();
  }

  // ---- hydration ------------------------------------------------------
  function hydrate() {
    var sentAt = Date.now();
    return fetch('/api/prompter/view', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        // Half the round trip is the best estimate of "when the server read its clock".
        var rttHalf = (Date.now() - sentAt) / 2;
        clockSkewMs = data.serverNow - (Date.now() - rttHalf);
        applyState(data.prompter);
        statusEl.classList.add('hidden');
      })
      .catch(function () {
        statusEl.classList.remove('hidden');
      });
  }

  // ---- live updates ---------------------------------------------------
  var ws = null;
  var retryMs = 500;

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      var query = '/ws?graphics=1' + pcTicketQuery();
      if (reportReading) query += '&reading=1' + (primaryDisplay ? '&primary=1' : '');
      ws = new WebSocket(proto + '//' + location.host + query);
    } catch (e) {
      scheduleReconnect();
      return;
    }
    ws.onopen = function () {
      retryMs = 500;
      lastReported = null; // a fresh socket has told the server nothing yet
      statusEl.classList.add('hidden');
      // Re-read the clock on every reconnect: the device may have slept.
      hydrate();
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type !== 'state' && msg.type !== 'state_patch') return;
      var payload = msg.payload;
      if (!payload || !payload.prompter) return;
      applyState(payload.prompter);
    };
    ws.onclose = function () { scheduleReconnect(); };
    ws.onerror = function () { try { ws.close(); } catch (e) { /* already closing */ } };
  }

  function scheduleReconnect() {
    statusEl.classList.remove('hidden');
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10000);
  }

  window.addEventListener('resize', function () { lastTransform = null; lineMapDirty = true; });
  // Web fonts can land after the first layout and move every line break.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () { lineMapDirty = true; });
  }

  hydrate().then(connect);
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;

/**
 * Inline styles and one inline script, same as the render pages — the page is
 * a single self-contained file with no bundle to fetch, so it survives a
 * flaky network on a talent tablet.
 */
export const PROMPTER_CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'self'";
