/**
 * The tier 1 network output shell (spec 25 §3.2), served at GET /player/.
 *
 * A kiosk browser opens this page. It pairs with the host (a 6-digit code
 * shown full-screen), then holds a `?player=1` WebSocket and frames whatever
 * same-origin render page the host assigns into a full-viewport iframe.
 *
 * The page is one self-contained file, like the prompter display: no bundle or
 * CDN to fetch, so a box that boots before the network is fully up still
 * renders. The script exposes `PConAirPlayer.create(env)` with every browser
 * dependency injectable (fetch, WebSocket, timers, rAF), which is how
 * tests/player-shell-page.test.ts drives the state machine in jsdom. It
 * auto-starts unless `window.__PCONAIR_PLAYER_MANUAL__` is set.
 *
 * Query parameters (all optional):
 *   ?id=<playerId>      device-owned id (same rule as isValidPlayerId)
 *   ?idle=black|slate|code   what to show when unassigned (default black)
 *   ?lost=black&lostAfter=N  go black N s after the host connection is lost
 *                            (default: hold the last frame forever)
 *
 * Host streams (spec 25 §3.12, `assign { kind: 'stream', streamId }`): the
 * host offers a WebRTC peer connection over the player socket (`rtc_offer`,
 * answered with `rtc_answer`, trickle `rtc_ice` both ways) and the shell plays
 * it in a full-viewport muted `<video playsinline>`. Same no-blank-frame rule
 * as pages: the new video swaps in only after its first decoded frame
 * (`requestVideoFrameCallback`, or `loadeddata` without it). Every offer is a
 * fresh peer connection on a fresh video element, so when a connection fails
 * the old element keeps its last frame on screen (hold, §3.4) until the host
 * re-offers and the new one decodes.
 */
import { PLAYER_HEARTBEAT_MS, PLAYER_SESSION_PATH, PLAYER_SESSION_TOKEN_HEADER } from '../../shared/players';

const PLAYER_CSS = String.raw`
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; cursor: none; }
  [hidden] { display: none !important; }
  body { font-family: 'Helvetica Neue', Helvetica, Arial, system-ui, sans-serif; color: #fff; }
  iframe { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; background: #000; }
  iframe[data-state="live"] { z-index: 1; }
  iframe[data-state="pending"] { z-index: 0; visibility: hidden; }
  video { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; }
  video[data-state="live"] { z-index: 1; }
  /* Under the live layer (or the idle layer) but still rendered, so it decodes and reports frames. */
  video[data-state="pending"] { z-index: 0; }
  .layer { position: fixed; inset: 0; display: none; flex-direction: column; align-items: center; justify-content: center; text-align: center; background: #000; }
  body[data-view="pairing"] #pair { display: flex; z-index: 2; }
  body[data-view="idle"] #idle { display: flex; z-index: 2; }
  body[data-idle="black"] #idle { background: #000; }
  #pair-label { font-size: 4vh; letter-spacing: 0.2em; text-transform: uppercase; opacity: 0.6; }
  #pair-code { font-size: 28vh; font-weight: 700; letter-spacing: 0.12em; font-variant-numeric: tabular-nums; line-height: 1.1; margin: 2vh 0; }
  #pair-host, #pair-id { font-size: 4.5vh; opacity: 0.85; }
  #pair-hint { font-size: 3vh; opacity: 0.55; margin-top: 3vh; max-width: 80vw; }
  .slate-id { font-size: 14vh; font-weight: 700; }
  .slate-sub { font-size: 4vh; opacity: 0.6; margin-top: 2vh; }
  .slate-code { font-size: 20vh; font-weight: 700; letter-spacing: 0.12em; }
  #identify { position: fixed; inset: 0; z-index: 3; display: flex; flex-direction: column; align-items: center; justify-content: center; background: #1d4ed8; color: #fff; text-align: center; }
  #identify .id { font-size: 20vh; font-weight: 700; }
  #identify .out { font-size: 8vh; margin-top: 2vh; opacity: 0.9; }
  #cover { position: fixed; inset: 0; z-index: 4; background: #000; }
`;

const PLAYER_SCRIPT = String.raw`
(function () {
  var ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  var HEARTBEAT_MS = __HEARTBEAT_MS__;
  var READY_TIMEOUT_MS = 8000;
  var POLL_MS = 2000;
  var PAIR_RETRY_MS = 3000;
  var BACKOFF_START_MS = 500;
  var BACKOFF_CAP_MS = 5000;
  var FPS_WINDOW_MS = 5000;
  var TOKEN_KEY = 'pconair.player.token.';
  var LASTID_KEY = 'pconair.player.lastId';
  var COOKIE_TOKEN = 'pconair_player_token_';
  var COOKIE_LASTID = 'pconair_player_lastid';
  var COOKIE_PATH = '/player/';
  var OUTPUT = 0;
  var SESSION_PATH = '__SESSION_PATH__';
  var SESSION_HEADER = '__SESSION_HEADER__';
  var SESSION_REFRESH_MS = 6 * 60 * 60 * 1000;
  var STREAM_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  var STREAM_PREFIX = 'stream:';

  function create(env) {
    var win = env.win;
    var doc = win.document;
    var loc = win.location;
    var body = doc.body;
    var q = new win.URLSearchParams(loc.search);

    // Origins this page's CSP lets it frame, as served (spec 25 §3.12). When the
    // host allows a link origin that isn't here, the page must reload to get a
    // CSP that includes it.
    var metaOrigins = doc.querySelector('meta[name="pconair-frame-origins"]');
    // No meta tag (an embedder that doesn't advertise its policy): don't second-guess it.
    var cspOrigins = metaOrigins ? (metaOrigins.getAttribute('content') || '').split(' ').filter(Boolean) : null;
    var urlId = q.get('id');
    if (!ID_RE.test(urlId || '')) urlId = null;
    var idleMode = q.get('idle') === 'slate' || q.get('idle') === 'code' ? q.get('idle') : 'black';
    var lostBlack = q.get('lost') === 'black';
    var lostAfterMs = Math.max(0, parseFloat(q.get('lostAfter')) || 0) * 1000;

    var els = {
      frames: doc.getElementById('frames'),
      idle: doc.getElementById('idle'),
      code: doc.getElementById('pair-code'),
      host: doc.getElementById('pair-host'),
      pid: doc.getElementById('pair-id'),
      hint: doc.getElementById('pair-hint'),
      identify: doc.getElementById('identify'),
      cover: doc.getElementById('cover'),
    };

    var playerId = urlId;
    var token = null;
    var ws = null;
    var stopped = false;       // revoked: no reconnects
    var attempts = 0;
    var reconnectTimer = null;
    var hbTimer = null;
    var hbSeq = 0;
    var lostTimer = null;
    var identifyTimer = null;
    var pairGen = 0;           // bumped to cancel an in-flight pairing loop
    var pairTimer = null;
    var idleCodeAsked = false;
    var idleCode = '';
    var live = null;           // { el, url, key } (+ kind 'stream', streamId, pc for a stream)
    var pending = null;        // { el, url, key, timer } (same)
    var RTCPC = env.RTCPeerConnection || win.RTCPeerConnection || null;
    var videoFrames = [];      // presented-frame timestamps of the live stream video
    var frameTimes = [];       // rAF timestamps within the rolling window
    var sessionTimer = null;   // periodic session-cookie refresh

    // ---- storage: localStorage first, cookie as a fallback -------------
    function lsGet(k) { try { return win.localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { win.localStorage.setItem(k, v); } catch (e) { /* blocked */ } }
    function lsDel(k) { try { win.localStorage.removeItem(k); } catch (e) { /* blocked */ } }
    function cookieGet(name) {
      var parts = String(doc.cookie || '').split(';');
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i].replace(/^\s+/, '');
        if (p.indexOf(name + '=') === 0) return decodeURIComponent(p.slice(name.length + 1));
      }
      return null;
    }
    function cookieSet(name, v) {
      try { doc.cookie = name + '=' + encodeURIComponent(v) + '; path=' + COOKIE_PATH + '; max-age=315360000; SameSite=Strict'; } catch (e) { /* blocked */ }
    }
    function cookieDel(name) {
      try { doc.cookie = name + '=; path=' + COOKIE_PATH + '; max-age=0'; } catch (e) { /* blocked */ }
    }
    function loadToken(id) { return lsGet(TOKEN_KEY + id) || cookieGet(COOKIE_TOKEN + id) || null; }
    function saveToken(id, t) {
      lsSet(TOKEN_KEY + id, t); cookieSet(COOKIE_TOKEN + id, t);
      lsSet(LASTID_KEY, id); cookieSet(COOKIE_LASTID, id);
    }
    function clearToken(id) { lsDel(TOKEN_KEY + id); cookieDel(COOKIE_TOKEN + id); }

    // ---- views ---------------------------------------------------------
    function setView(v) { body.setAttribute('data-view', v); body.dataset.view = v; }

    function renderIdle() {
      body.dataset.idle = idleMode;
      els.idle.textContent = '';
      if (idleMode === 'black') return;
      var a = doc.createElement('div'); a.className = 'slate-id'; a.textContent = playerId || '';
      els.idle.appendChild(a);
      if (idleMode === 'code') {
        var c = doc.createElement('div'); c.className = 'slate-code'; c.id = 'idle-code'; c.textContent = idleCode;
        els.idle.appendChild(c);
        if (!idleCodeAsked) {
          idleCodeAsked = true;
          requestCode().then(function (r) { if (r && r.code) { idleCode = r.code; var cur = doc.getElementById('idle-code'); if (cur) cur.textContent = idleCode; } }, function () { idleCodeAsked = false; });
        }
      }
    }

    function disposeEntry(e) {
      if (!e) return;
      if (e.pc) { try { e.pc.close(); } catch (err) { /* already closed */ } e.pc = null; }
      if (e.kind === 'stream') { try { e.el.srcObject = null; } catch (err) { /* jsdom */ } }
      e.el.remove();
    }

    function goIdle() {
      dropPending();
      if (live) { disposeEntry(live); live = null; }
      idleCodeAsked = false; idleCode = '';
      renderIdle();
      setView('idle');
    }

    // ---- pairing -------------------------------------------------------
    function requestCode() {
      var payload = { tier: 'browser' };
      if (playerId) payload.playerId = playerId;
      return env.fetch('/api/players/pair/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(function (r) {
        if (!r.ok) throw new Error('pair request failed: ' + r.status);
        return r.json();
      });
    }

    function showPairing(code, id) {
      els.code.textContent = code || '';
      els.host.textContent = loc.host;
      els.pid.textContent = id ? 'Player: ' + id : '';
      var needHint = !urlId && !!id;
      els.hint.hidden = !needHint;
      els.hint.textContent = needHint ? 'Add ?id=' + id + ' to this page’s URL so the id sticks on this display.' : '';
      setView('pairing');
    }

    function pair() {
      var gen = ++pairGen;
      clearTimer(pairTimer);
      showPairing('', playerId);
      requestCode().then(function (r) {
        if (gen !== pairGen) return;
        if (!r || !r.code || !r.requestId) throw new Error('bad pair response');
        playerId = ID_RE.test(r.playerId || '') ? r.playerId : playerId;
        showPairing(r.code, playerId);
        pairTimer = env.setTimeout(function () { poll(gen, r.requestId); }, POLL_MS);
      }).catch(function () {
        if (gen !== pairGen) return;
        pairTimer = env.setTimeout(function () { if (gen === pairGen) pair(); }, PAIR_RETRY_MS);
      });
    }

    function poll(gen, requestId) {
      if (gen !== pairGen) return;
      env.fetch('/api/players/pair/status?requestId=' + encodeURIComponent(requestId))
        .then(function (r) { return r.json(); })
        .then(function (s) {
          if (gen !== pairGen) return;
          if (s && s.status === 'paired' && s.token) {
            pairGen++;
            if (ID_RE.test(s.playerId || '')) playerId = s.playerId;
            token = s.token;
            saveToken(playerId, token);
            connect();
          } else if (s && s.status === 'expired') {
            pair();
          } else {
            pairTimer = env.setTimeout(function () { poll(gen, requestId); }, POLL_MS);
          }
        })
        .catch(function () {
          if (gen !== pairGen) return;
          pairTimer = env.setTimeout(function () { poll(gen, requestId); }, POLL_MS);
        });
    }

    // ---- socket --------------------------------------------------------
    function clearTimer(t) { if (t) env.clearTimeout(t); }

    function send(msg) {
      if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(msg)); } catch (e) { /* closing */ } }
    }

    function sendError(index, message) { send({ type: 'error', index: index, message: message }); }

    function wsUrl() {
      return (loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + '/ws?player=1';
    }

    // Exchange the device token for the player session cookie before every
    // socket open. The cookie lets the framed render pages (and their assets)
    // past the IP allowlist; a 401 here is the only reliable "this token is
    // dead" signal (a refused WebSocket looks the same as a host that's down),
    // so it sends the box back to pairing.
    function startSession() {
      var headers = {};
      headers[SESSION_HEADER] = token;
      return env.fetch(SESSION_PATH, { method: 'POST', headers: headers, credentials: 'same-origin' })
        .then(function (r) { return r.status; });
    }

    function scheduleSessionRefresh() {
      if (sessionTimer) env.clearInterval(sessionTimer);
      sessionTimer = env.setInterval(function () {
        if (!token || stopped) return;
        startSession().then(function (status) { if (status === 401) onRevoked(); }, function () { /* retried next interval or on reconnect */ });
      }, SESSION_REFRESH_MS);
    }

    function connect() {
      if (stopped) return;
      clearTimer(reconnectTimer); reconnectTimer = null;
      var forToken = token;
      startSession().then(function (status) {
        if (stopped || token !== forToken) return;
        if (status === 401) { onRevoked(); return; }
        if (status < 200 || status >= 300) { scheduleReconnect(); return; }
        scheduleSessionRefresh();
        openSocket();
      }, function () {
        if (stopped || token !== forToken) return;
        scheduleReconnect();
      });
    }

    function openSocket() {
      if (stopped) return;
      var sock;
      try {
        sock = new env.WebSocket(wsUrl(), ['pconair-player', 'tok.' + token]);
      } catch (e) {
        scheduleReconnect();
        return;
      }
      ws = sock;
      sock.onopen = function () {
        if (ws !== sock) return;
        attempts = 0;
        clearTimer(lostTimer); lostTimer = null;
        els.cover.hidden = true;
        if (!live) renderIdleIfNeeded();
        send({
          type: 'hello', tier: 'browser',
          outputs: [{ index: OUTPUT, label: 'Browser', width: win.innerWidth, height: win.innerHeight, refreshHz: null }],
        });
        stopHeartbeat();
        hbTimer = env.setInterval(heartbeat, HEARTBEAT_MS);
      };
      sock.onmessage = function (e) {
        if (ws !== sock) return;
        var msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        if (msg && typeof msg === 'object') onHost(msg);
      };
      sock.onclose = function () {
        if (ws !== sock) return;
        ws = null;
        stopHeartbeat();
        if (stopped) return;
        // Hold the last frame: touch nothing on screen. Only the opt-in
        // ?lost=black option changes what the output shows.
        if (lostBlack && lostAfterMs > 0 && !lostTimer) {
          lostTimer = env.setTimeout(function () { lostTimer = null; els.cover.hidden = false; }, lostAfterMs);
        }
        scheduleReconnect();
      };
      sock.onerror = function () { try { sock.close(); } catch (e) { /* already closing */ } };
    }

    function renderIdleIfNeeded() {
      if (!live && !pending) { renderIdle(); setView('idle'); }
    }

    function scheduleReconnect() {
      if (stopped || reconnectTimer) return;
      var delay = Math.min(BACKOFF_START_MS * Math.pow(2, attempts), BACKOFF_CAP_MS);
      attempts++;
      reconnectTimer = env.setTimeout(function () { reconnectTimer = null; connect(); }, delay);
    }

    function stopHeartbeat() { if (hbTimer) { env.clearInterval(hbTimer); hbTimer = null; } }

    // ---- fps -----------------------------------------------------------
    function frame() {
      var t = env.now();
      frameTimes.push(t);
      var cut = t - FPS_WINDOW_MS;
      while (frameTimes.length && frameTimes[0] <= cut) frameTimes.shift();
      env.raf(frame);
    }

    function measuredFps() {
      if (!frameTimes.length) return null;
      var now = env.now();
      var cut = now - FPS_WINDOW_MS;
      var n = 0;
      for (var i = 0; i < frameTimes.length; i++) if (frameTimes[i] > cut) n++;
      var span = Math.min(FPS_WINDOW_MS, now - frameTimes[0]);
      if (span < 500) return null;
      return Math.round((n / (span / 1000)) * 10) / 10;
    }

    function videoFps() {
      var now = env.now();
      var cut = now - FPS_WINDOW_MS;
      while (videoFrames.length && videoFrames[0] <= cut) videoFrames.shift();
      if (videoFrames.length < 2) return null;
      var span = now - videoFrames[0];
      if (span < 500) return null;
      return Math.round(((videoFrames.length - 1) / (span / 1000)) * 10) / 10;
    }

    // Without requestVideoFrameCallback, count decoded frames from getVideoPlaybackQuality().
    var vpq = null;            // { el, frames, at }
    function playbackQualityFps(el) {
      if (typeof el.getVideoPlaybackQuality !== 'function') return null;
      var q = el.getVideoPlaybackQuality();
      var t = env.now();
      var prev = vpq;
      vpq = { el: el, frames: q.totalVideoFrames - (q.droppedVideoFrames || 0), at: t };
      if (!prev || prev.el !== el || t <= prev.at) return null;
      return Math.round(((vpq.frames - prev.frames) / ((t - prev.at) / 1000)) * 10) / 10;
    }

    function heartbeat() {
      hbSeq++;
      // A cross-origin frame can't be measured from here (and our own rAF rate says nothing about it): fps is null for links.
      var out = { index: OUTPUT, fps: live && live.link ? null : measuredFps(), showing: live ? live.url : null };
      if (live && live.kind === 'stream') {
        var v = live.el;
        var fps = typeof v.requestVideoFrameCallback === 'function' ? videoFps() : playbackQualityFps(v);
        out.fps = fps;
        out.received = v.videoWidth > 0 ? { width: v.videoWidth, height: v.videoHeight, fps: fps } : null;
      }
      send({ type: 'heartbeat', seq: hbSeq, outputs: [out] });
    }

    // ---- host messages -------------------------------------------------
    function onHost(msg) {
      switch (msg.type) {
        case 'assign': onAssign(msg); break;
        case 'identify': onIdentify(msg); break;
        case 'reload': onReload(msg); break;
        case 'revoked': onRevoked(); break;
        case 'rtc_offer': onRtcOffer(msg); break;
        case 'rtc_ice': onRtcIce(msg); break;
        default: break; // heartbeat_ack and unknown types
      }
    }

    function sameOriginPath(u) {
      if (typeof u !== 'string' || u.charAt(0) !== '/') return false;
      var c1 = u.charAt(1);
      if (c1 === '/' || c1 === '\\') return false;
      if (/[\u0000-\u001f\u007f]/.test(u)) return false;
      try { return new win.URL(u, loc.origin).origin === loc.origin; } catch (e) { return false; }
    }

    function withTicket(u, ticket) {
      if (!ticket) return u;
      var hash = '';
      var h = u.indexOf('#');
      if (h >= 0) { hash = u.slice(h); u = u.slice(0, h); }
      return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'ticket=' + encodeURIComponent(ticket) + hash;
    }

    function dropPending() {
      if (!pending) return;
      clearTimer(pending.timer);
      disposeEntry(pending);
      pending = null;
    }

    // ---- WebRTC links (spec 25 §3.12): cross-origin, allowlisted by the host ----
    // Mirrors src/shared/webrtc-sources.ts (tests/webrtc-sources-shell-parity.test.ts keeps them in step).
    function isPrivateHost(h) {
      h = String(h).toLowerCase();
      if (h === 'localhost' || h === '[::1]' || h === '::1') return true;
      var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
      if (!m) return false;
      var a = +m[1], b = +m[2];
      if (+m[1] > 255 || +m[2] > 255 || +m[3] > 255 || +m[4] > 255) return false;
      return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    }

    /** Why a link can't be framed, or null when it may be. */
    function linkProblem(u, allowed) {
      if (typeof u !== 'string' || !u) return 'no url';
      var parsed;
      try { parsed = new win.URL(u); } catch (e) { return 'not an absolute url'; }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'only http(s) links can be shown';
      if (parsed.username || parsed.password) return 'credentials in the url';
      if (parsed.protocol === 'http:' && !isPrivateHost(parsed.hostname)) return 'plain http is only allowed for private addresses';
      if (!Array.isArray(allowed) || allowed.indexOf(parsed.origin) < 0) return 'origin ' + parsed.origin + ' is not on the allowlist';
      return null;
    }

    /** What the host sees as "showing": the link without password parameters. */
    function redactLink(u) {
      var hashAt = u.indexOf('#');
      var hash = hashAt >= 0 ? u.slice(hashAt) : '';
      var rest = hashAt >= 0 ? u.slice(0, hashAt) : u;
      var qAt = rest.indexOf('?');
      if (qAt < 0) return u;
      var kept = rest.slice(qAt + 1).split('&').filter(function (kv) {
        var k = kv.split('=')[0].toLowerCase();
        return k !== 'password' && k !== 'pw' && k !== 'pass';
      });
      return rest.slice(0, qAt) + (kept.length ? '?' + kept.join('&') : '') + hash;
    }

    // ---- host streams (spec 25 §3.12) ----------------------------------
    function onStreamAssign(msg) {
      var id = msg.streamId;
      if (typeof id !== 'string' || !STREAM_RE.test(id)) {
        sendError(OUTPUT, 'rejected stream assignment: bad stream id');
        return;
      }
      var key = 'stream\n' + id;
      if (pending && pending.key === key) return;
      if (!pending && live && live.key === key) {
        send({ type: 'ready', index: OUTPUT, url: live.url });
        return;
      }
      dropPending();
      pending = newStreamEntry(id);
    }

    function newStreamEntry(id) {
      var el = doc.createElement('video');
      el.dataset.state = 'pending';
      el.muted = true;
      el.defaultMuted = true;
      el.autoplay = true;
      el.playsInline = true;
      el.setAttribute('muted', '');
      el.setAttribute('autoplay', '');
      el.setAttribute('playsinline', '');
      el.setAttribute('disablepictureinpicture', '');
      var e = { kind: 'stream', el: el, url: STREAM_PREFIX + id, key: 'stream\n' + id, streamId: id, pc: null, timer: null, cands: [], remoteSet: false };
      // A stream that never decodes is reported, but nothing is swapped in:
      // whatever is on screen (the last frame, or idle) holds.
      e.timer = env.setTimeout(function () {
        if (pending === e) sendError(OUTPUT, 'stream ' + id + ' did not deliver a frame within ' + (READY_TIMEOUT_MS / 1000) + 's');
      }, READY_TIMEOUT_MS);
      els.frames.appendChild(el);
      return e;
    }

    function cleanIceServers(list) {
      var out = [];
      if (!Array.isArray(list)) return out;
      for (var i = 0; i < list.length && out.length < 8; i++) {
        var s = list[i];
        if (!s || (typeof s.urls !== 'string' && !Array.isArray(s.urls))) continue;
        var o = { urls: s.urls };
        if (typeof s.username === 'string') o.username = s.username;
        if (typeof s.credential === 'string') o.credential = s.credential;
        out.push(o);
      }
      return out;
    }

    function onFirstFrame(e) {
      var v = e.el;
      var done = false;
      function fire() {
        if (done) return;
        done = true;
        if (pending === e) swap(true);
        trackFrames(e);
      }
      if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(function () { fire(); });
      else v.addEventListener('loadeddata', fire);
    }

    function trackFrames(e) {
      var v = e.el;
      if (typeof v.requestVideoFrameCallback !== 'function') return;
      function cb() {
        if (live !== e) return;  // stops once replaced
        videoFrames.push(env.now());
        v.requestVideoFrameCallback(cb);
      }
      v.requestVideoFrameCallback(cb);
    }

    function onRtcOffer(msg) {
      if (msg.index !== OUTPUT || typeof msg.sdp !== 'string' || typeof msg.streamId !== 'string') return;
      var target = null;
      if (pending && pending.kind === 'stream' && pending.streamId === msg.streamId) {
        target = pending;
        if (target.pc) { try { target.pc.close(); } catch (err) { /* closed */ } target.pc = null; target.cands = []; target.remoteSet = false; }
      } else if (!pending && live && live.kind === 'stream' && live.streamId === msg.streamId) {
        // Re-offer (connection lost, host restarted capture): a fresh element
        // underneath, while the live one holds its last frame.
        target = pending = newStreamEntry(msg.streamId);
      } else {
        return; // stale: not what this output is assigned
      }
      if (!RTCPC) { sendError(OUTPUT, 'this browser has no WebRTC (RTCPeerConnection)'); return; }
      var e = target;
      var pc;
      try {
        pc = new RTCPC({ iceServers: cleanIceServers(msg.iceServers), bundlePolicy: 'max-bundle' });
      } catch (err) {
        sendError(OUTPUT, 'could not create a peer connection: ' + (err && err.message));
        return;
      }
      e.pc = pc;
      var sid = msg.streamId;
      pc.ontrack = function (ev) {
        if (e.pc !== pc) return;
        var stream = (ev.streams && ev.streams[0]) || null;
        if (!stream && win.MediaStream) stream = new win.MediaStream([ev.track]);
        e.el.srcObject = stream;
        onFirstFrame(e);
        try {
          var p = e.el.play();
          if (p && typeof p.catch === 'function') p.catch(function () { /* autoplay retried by the attribute */ });
        } catch (err) { /* jsdom: not implemented */ }
      };
      pc.onicecandidate = function (ev) {
        if (e.pc !== pc) return;
        var c = ev.candidate;
        send({ type: 'rtc_ice', index: OUTPUT, streamId: sid, candidate: c ? { candidate: c.candidate, sdpMid: c.sdpMid === undefined ? null : c.sdpMid, sdpMLineIndex: c.sdpMLineIndex === undefined ? null : c.sdpMLineIndex } : null });
      };
      pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp })
        .then(function () {
          if (e.pc !== pc) return null;
          e.remoteSet = true;
          var queued = e.cands; e.cands = [];
          for (var i = 0; i < queued.length; i++) pc.addIceCandidate(queued[i]).catch(function () { /* bad candidate */ });
          return pc.createAnswer();
        })
        .then(function (answer) {
          if (!answer || e.pc !== pc) return null;
          return pc.setLocalDescription(answer).then(function () {
            if (e.pc !== pc) return;
            var sdp = (pc.localDescription && pc.localDescription.sdp) || answer.sdp;
            send({ type: 'rtc_answer', index: OUTPUT, streamId: sid, sdp: sdp });
          });
        })
        .catch(function (err) {
          if (e.pc === pc) sendError(OUTPUT, 'stream negotiation failed: ' + (err && err.message));
        });
    }

    function onRtcIce(msg) {
      if (msg.index !== OUTPUT || typeof msg.streamId !== 'string') return;
      var e = null;
      if (pending && pending.kind === 'stream' && pending.streamId === msg.streamId && pending.pc) e = pending;
      else if (live && live.kind === 'stream' && live.streamId === msg.streamId && live.pc) e = live;
      if (!e) return;
      var c = msg.candidate;
      if (c === null || c === undefined) return; // end of candidates: nothing to add
      if (typeof c !== 'object' || typeof c.candidate !== 'string') return;
      var init = { candidate: c.candidate, sdpMid: c.sdpMid === undefined ? null : c.sdpMid, sdpMLineIndex: c.sdpMLineIndex === undefined ? null : c.sdpMLineIndex };
      if (!e.remoteSet) { e.cands.push(init); return; }
      e.pc.addIceCandidate(init).catch(function () { /* bad candidate */ });
    }

    function onAssign(msg) {
      if (msg.index !== OUTPUT) return;
      var kind = msg.kind || 'page';
      if (kind === 'stream') { onStreamAssign(msg); return; }
      var link = kind === 'webrtc-link';
      if (kind !== 'page' && !link) {
        goIdle();
        sendError(OUTPUT, 'unsupported assignment kind: ' + kind);
        return;
      }
      if (msg.url === null || msg.url === undefined) { goIdle(); return; }
      if (link) {
        var problem = linkProblem(msg.url, msg.allowedOrigins);
        if (problem) { sendError(OUTPUT, 'rejected webrtc link: ' + problem); return; }
        var linkOrigin = new win.URL(msg.url).origin;
        if (cspOrigins && cspOrigins.indexOf(linkOrigin) < 0) {
          // Allowed by the host since this page loaded: reload for a fresh CSP
          // (the host replays the assignment on reconnect). Guarded so a host
          // that keeps sending an origin its CSP won't include can't loop us.
          var guardKey = 'pconair.player.cspReload.' + linkOrigin;
          var last = 0;
          try { last = Number(win.sessionStorage.getItem(guardKey)) || 0; } catch (e) { last = 0; }
          if (env.now() - last > 60000) {
            try { win.sessionStorage.setItem(guardKey, String(env.now())); } catch (e) { /* blocked */ }
            env.reload();
            return;
          }
          sendError(OUTPUT, 'rejected webrtc link: origin ' + linkOrigin + ' is not in this page\'s frame policy');
          return;
        }
      } else if (!sameOriginPath(msg.url)) {
        sendError(OUTPUT, 'rejected assignment: only same-origin paths can be shown');
        return;
      }
      var shown = link ? redactLink(msg.url) : msg.url;
      var key = (link ? 'link\n' : '') + msg.url + '\n' + (msg.ticket || '');
      if (pending && pending.key === key) return;
      if (!pending && live && live.key === key) {
        send({ type: 'ready', index: OUTPUT, url: live.url });
        return;
      }
      dropPending();
      var el = doc.createElement('iframe');
      el.dataset.state = 'pending';
      // autoplay only: a link never gets camera or microphone permission.
      el.setAttribute('allow', 'autoplay');
      el.setAttribute('src', link ? msg.url : withTicket(msg.url, msg.ticket));
      var p = { el: el, url: shown, key: key, link: link, timer: null };
      // A cross-origin page can't post pconair:ready, so a link swaps on the frame's load event.
      if (link) el.addEventListener('load', function () { if (pending === p) swap(true); });
      p.timer = env.setTimeout(function () {
        if (pending !== p) return;
        sendError(OUTPUT, (link ? 'link did not finish loading within ' : 'page did not signal ready within ') + (READY_TIMEOUT_MS / 1000) + 's: ' + p.url);
        swap(false);
      }, READY_TIMEOUT_MS);
      pending = p;
      els.frames.appendChild(el);
    }

    function swap(announce) {
      var p = pending;
      if (!p) return;
      clearTimer(p.timer);
      pending = null;
      var old = live;
      p.el.dataset.state = 'live';
      live = p;
      if (old) disposeEntry(old);
      if (p.kind === 'stream') { videoFrames = []; vpq = null; }
      setView('content');
      if (announce) send({ type: 'ready', index: OUTPUT, url: p.url });
    }

    function onMessage(e) {
      if (!pending || pending.link || !e || e.origin !== loc.origin) return;
      var d = e.data;
      if (!d || d.type !== 'pconair:ready') return;
      if (e.source !== pending.el.contentWindow) return;
      swap(true);
    }

    function onIdentify(msg) {
      var secs = Math.max(1, Math.min(60, Number(msg.seconds) || 5));
      els.identify.textContent = '';
      var a = doc.createElement('div'); a.className = 'id'; a.textContent = (typeof msg.name === 'string' && msg.name) ? msg.name : (playerId || '');
      var b = doc.createElement('div'); b.className = 'out'; b.textContent = 'Output ' + OUTPUT;
      els.identify.appendChild(a); els.identify.appendChild(b);
      els.identify.hidden = false;
      clearTimer(identifyTimer);
      identifyTimer = env.setTimeout(function () { els.identify.hidden = true; identifyTimer = null; }, secs * 1000);
    }

    function onReload(msg) {
      if (msg.index !== undefined && msg.index !== OUTPUT) return;
      if (live && live.kind === 'stream') return; // the host re-offers a fresh connection instead
      var f = live ? live.el : null;
      if (!f) return;
      try { f.contentWindow.location.reload(); } catch (e) { f.setAttribute('src', f.getAttribute('src')); }
    }

    function onRevoked() {
      stopped = true;
      clearTimer(reconnectTimer); reconnectTimer = null;
      clearTimer(lostTimer); lostTimer = null;
      stopHeartbeat();
      var old = ws; ws = null;
      if (old) { try { old.close(); } catch (e) { /* closing */ } }
      if (sessionTimer) { env.clearInterval(sessionTimer); sessionTimer = null; }
      if (playerId) clearToken(playerId);
      token = null;
      els.cover.hidden = true;
      dropPending();
      if (live) { disposeEntry(live); live = null; }
      stopped = false;
      pair();
    }

    // ---- boot ----------------------------------------------------------
    function start() {
      win.addEventListener('message', onMessage);
      env.raf(frame);
      if (!playerId) {
        var last = lsGet(LASTID_KEY) || cookieGet(COOKIE_LASTID);
        if (ID_RE.test(last || '')) playerId = last;
      }
      token = playerId ? loadToken(playerId) : null;
      if (token) { renderIdle(); setView('idle'); connect(); } else { pair(); }
    }

    return { start: start };
  }

  var api = { create: create };
  window.PConAirPlayer = api;

  if (!window.__PCONAIR_PLAYER_MANUAL__) {
    api.create({
      win: window,
      fetch: window.fetch.bind(window),
      WebSocket: window.WebSocket,
      setTimeout: window.setTimeout.bind(window),
      clearTimeout: window.clearTimeout.bind(window),
      setInterval: window.setInterval.bind(window),
      clearInterval: window.clearInterval.bind(window),
      raf: window.requestAnimationFrame.bind(window),
      now: function () { return Date.now(); },
      reload: function () { window.location.reload(); },
      RTCPeerConnection: window.RTCPeerConnection,
    }).start();
  }
})();
`;

/** The shell page, with the frame origins its CSP will allow advertised to the script. */
export function renderPlayerPage(frameOrigins?: readonly string[]): string {
  const originsMeta = frameOrigins
    ? `\n<meta name="pconair-frame-origins" content="${frameOrigins.filter(isPlainOrigin).join(' ')}" />`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />${originsMeta}
<title>PConAir player</title>
<style>${PLAYER_CSS}</style>
</head>
<body data-view="idle" data-idle="black">
<div id="frames"></div>
<div id="idle" class="layer"></div>
<div id="pair" class="layer">
  <div id="pair-label">Pairing code</div>
  <div id="pair-code"></div>
  <div id="pair-host"></div>
  <div id="pair-id"></div>
  <div id="pair-hint" hidden></div>
</div>
<div id="identify" hidden></div>
<div id="cover" hidden></div>
<script>${PLAYER_SCRIPT.replace('__HEARTBEAT_MS__', String(PLAYER_HEARTBEAT_MS)).replace('__SESSION_PATH__', PLAYER_SESSION_PATH).replace('__SESSION_HEADER__', PLAYER_SESSION_TOKEN_HEADER)}</script>
</body>
</html>`;
}

export const PLAYER_PAGE_HTML = renderPlayerPage();

/**
 * Same posture as the prompter page: one inline script and stylesheet. The
 * shell frames its own origin plus the admin's WebRTC origin allowlist
 * (spec 25 §3.12) and opens only its own sockets. Built per request so an
 * allowlist change reaches the next page load.
 */
/** Only plain origins reach the header or the page; anything else could inject directives or markup. */
function isPlainOrigin(o: string): boolean {
  return /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(o);
}

export function buildPlayerCsp(allowedOrigins: readonly string[]): string {
  // Only plain origins reach the header; anything else would be a way to inject directives.
  const origins = allowedOrigins.filter(isPlainOrigin);
  const frameSrc = ["'self'", ...origins].join(' ');
  return `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-src ${frameSrc}; connect-src 'self' ws: wss:; frame-ancestors 'none'`;
}

/** The policy with no external sources. */
export const PLAYER_CSP = buildPlayerCsp([]);
