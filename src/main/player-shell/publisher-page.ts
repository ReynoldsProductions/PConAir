/**
 * The host-stream publisher page (spec 25 §3.12 item 2), served at
 * GET /player/publisher to this machine only.
 *
 * A hidden Electron window (src/main/players/stream-capture-window.ts) loads
 * it and calls `PConAirPublisher.instance.start({ secret })`. It then:
 * - holds `/ws?publisher=1` to the host (subprotocols `pconair-publisher`,
 *   `tok.<per-boot secret>`), with reconnect and backoff;
 * - on `capture`, opens the window as a video track with tab capture
 *   (`getUserMedia({ chromeMediaSource: 'tab', chromeMediaSourceId })`),
 *   sets `contentHint = 'detail'`, and reports `stream_status`;
 * - on `peer_want`, builds one RTCPeerConnection for that player output with
 *   its own clone of the track (a new clone asks the source for a fresh frame,
 *   so a peer that joins on a static slide still gets a picture), send-only,
 *   `degradationPreference = 'maintain-resolution'`, capped at the configured
 *   bitrate and frame rate, and sends the offer; trickle ICE both ways;
 * - restarts a peer that fails (backoff 1 s → 10 s) while it's still wanted;
 * - reports per-stream and per-peer stats every 2 s.
 *
 * Same structure as the player shell: one self-contained script exposing
 * `PConAirPublisher.create(env)` with every browser dependency injectable
 * (tests/publisher-page.test.ts drives it in jsdom). `env.getTabMedia` is the
 * capture seam: a relay (mediasoup) or an offscreen-paint source can replace
 * it, or the peer handling, without touching the host protocol.
 */
import { PUBLISHER_WS_PROTOCOL } from '../../shared/players';

const PUBLISHER_SCRIPT = String.raw`
(function () {
  var STATS_MS = 2000;
  var BACKOFF_START_MS = 500;
  var BACKOFF_CAP_MS = 5000;
  var PEER_RETRY_START_MS = 1000;
  var PEER_RETRY_CAP_MS = 10000;
  var DISCONNECTED_RESTART_MS = 5000;
  var PROTOCOL = '__PROTOCOL__';

  function create(env) {
    var win = env.win;
    var loc = win.location;
    var RTCPC = env.RTCPeerConnection || win.RTCPeerConnection;
    var cfg = { iceServers: [], maxBitrateKbps: 6000, fps: 30, maxWidth: 1920, maxHeight: 1080 };
    var secret = null;
    var ws = null;
    var attempts = 0;
    var reconnectTimer = null;
    var statsTimer = null;
    var captures = {};   // streamId -> { stream, track, gen }
    var peers = {};      // peer -> { streamId, pc, track, cands, remoteSet, retries, retryTimer, disconnectedAt, lastBytes, lastAt, kbps }
    var wants = {};      // peer -> streamId (what the host asked for)
    var gen = 0;
    var latestReq = {};  // streamId -> gen of the newest capture request

    function send(msg) {
      if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(msg)); } catch (e) { /* closing */ } }
    }

    function getTabMedia(sourceId) {
      if (env.getTabMedia) return env.getTabMedia(sourceId, cfg);
      return win.navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: {
          chromeMediaSource: 'tab', chromeMediaSourceId: sourceId,
          maxWidth: cfg.maxWidth, maxHeight: cfg.maxHeight, maxFrameRate: cfg.fps,
        } },
      });
    }

    // ---- captures ------------------------------------------------------
    function status(streamId, live, track, error) {
      var s = track && track.getSettings ? track.getSettings() : {};
      send({ type: 'stream_status', streamId: streamId, live: live,
        width: live && s.width ? Math.round(s.width) : null, height: live && s.height ? Math.round(s.height) : null,
        error: error || null });
    }

    function stopCapture(streamId) {
      var c = captures[streamId];
      if (!c) return;
      delete captures[streamId];
      try { c.track.onended = null; c.track.stop(); } catch (e) { /* stopped */ }
    }

    function onCapture(msg) {
      var g = ++gen;
      latestReq[msg.streamId] = g;
      getTabMedia(msg.sourceId).then(function (stream) {
        var track = stream.getVideoTracks()[0];
        if (!track) throw new Error('no video track');
        // Superseded by a newer capture request, or released meanwhile.
        if (latestReq[msg.streamId] !== g) { track.stop(); return; }
        try { track.contentHint = 'detail'; } catch (e) { /* unsupported */ }
        stopCapture(msg.streamId);
        captures[msg.streamId] = { stream: stream, track: track, gen: g };
        track.onended = function () {
          if (!captures[msg.streamId] || captures[msg.streamId].track !== track) return;
          delete captures[msg.streamId];
          closePeersOf(msg.streamId);
          status(msg.streamId, false, null, 'capture ended');
        };
        status(msg.streamId, true, track, null);
        // Existing peers on this stream move to the new capture.
        for (var p in peers) {
          if (peers[p].streamId === msg.streamId) startPeer(p);
        }
        for (var w in wants) {
          if (wants[w] === msg.streamId && !peers[w]) startPeer(w);
        }
      }).catch(function (err) {
        if (latestReq[msg.streamId] !== g) return;
        status(msg.streamId, false, null, 'capture failed: ' + ((err && (err.name || err.message)) || 'unknown'));
      });
    }

    function onRelease(msg) {
      delete latestReq[msg.streamId];
      stopCapture(msg.streamId);
      closePeersOf(msg.streamId);
    }

    // ---- peers ---------------------------------------------------------
    function closePeer(peer) {
      var p = peers[peer];
      if (!p) return;
      delete peers[peer];
      if (p.retryTimer) env.clearTimeout(p.retryTimer);
      try { p.pc.close(); } catch (e) { /* closed */ }
      if (p.cloned) { try { p.track.stop(); } catch (e) { /* stopped */ } }
    }

    function closePeersOf(streamId) {
      for (var p in peers) if (peers[p].streamId === streamId) closePeer(p);
    }

    function applySender(sender) {
      if (!sender || typeof sender.getParameters !== 'function') return;
      try {
        var params = sender.getParameters();
        params.degradationPreference = 'maintain-resolution';
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = cfg.maxBitrateKbps * 1000;
        params.encodings[0].maxFramerate = cfg.fps;
        var r = sender.setParameters(params);
        if (r && typeof r.catch === 'function') r.catch(function () { /* older engines */ });
      } catch (e) { /* older engines */ }
    }

    function scheduleRestart(peer, p) {
      if (peers[peer] !== p || wants[peer] !== p.streamId || p.retryTimer) return;
      var delay = Math.min(PEER_RETRY_START_MS * Math.pow(2, p.retries), PEER_RETRY_CAP_MS);
      p.retryTimer = env.setTimeout(function () {
        p.retryTimer = null;
        if (peers[peer] === p && wants[peer] === p.streamId) startPeer(peer, p.retries + 1);
      }, delay);
    }

    function startPeer(peer, retries) {
      var streamId = wants[peer];
      var cap = streamId ? captures[streamId] : null;
      closePeer(peer);
      if (!cap) return; // started when the capture goes live
      var pc;
      try {
        pc = new RTCPC({ iceServers: cfg.iceServers, bundlePolicy: 'max-bundle' });
      } catch (e) { return; }
      var cloned = typeof cap.track.clone === 'function';
      var track = cloned ? cap.track.clone() : cap.track;
      try { track.contentHint = 'detail'; } catch (e) { /* unsupported */ }
      var p = { streamId: streamId, pc: pc, track: track, cloned: cloned, cands: [], remoteSet: false, retries: retries || 0, retryTimer: null,
        disconnectedAt: null, lastBytes: null, lastAt: null, kbps: null };
      peers[peer] = p;
      var tx = pc.addTransceiver(track, {
        direction: 'sendonly', streams: [cap.stream],
        sendEncodings: [{ maxBitrate: cfg.maxBitrateKbps * 1000, maxFramerate: cfg.fps }],
      });
      applySender(tx && tx.sender);
      pc.onicecandidate = function (ev) {
        if (peers[peer] !== p) return;
        var c = ev.candidate;
        send({ type: 'rtc_ice', peer: peer, streamId: streamId,
          candidate: c ? { candidate: c.candidate, sdpMid: c.sdpMid === undefined ? null : c.sdpMid, sdpMLineIndex: c.sdpMLineIndex === undefined ? null : c.sdpMLineIndex } : null });
      };
      pc.onconnectionstatechange = function () {
        if (peers[peer] !== p) return;
        var st = pc.connectionState;
        if (st === 'connected') { p.retries = 0; p.disconnectedAt = null; }
        else if (st === 'disconnected') { if (p.disconnectedAt === null) p.disconnectedAt = env.now(); }
        else if (st === 'failed') scheduleRestart(peer, p);
      };
      pc.createOffer()
        .then(function (offer) { if (peers[peer] === p) return pc.setLocalDescription(offer).then(function () { return offer; }); })
        .then(function (offer) {
          if (!offer || peers[peer] !== p) return;
          var sdp = (pc.localDescription && pc.localDescription.sdp) || offer.sdp;
          send({ type: 'rtc_offer', peer: peer, streamId: streamId, sdp: sdp });
        })
        .catch(function () { scheduleRestart(peer, p); });
    }

    function onAnswer(msg) {
      var p = peers[msg.peer];
      if (!p || p.streamId !== msg.streamId) return;
      p.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).then(function () {
        if (peers[msg.peer] !== p) return;
        p.remoteSet = true;
        var q = p.cands; p.cands = [];
        for (var i = 0; i < q.length; i++) p.pc.addIceCandidate(q[i]).catch(function () { /* bad candidate */ });
      }).catch(function () { scheduleRestart(msg.peer, p); });
    }

    function onIce(msg) {
      var p = peers[msg.peer];
      if (!p || p.streamId !== msg.streamId || !msg.candidate) return;
      if (!p.remoteSet) { p.cands.push(msg.candidate); return; }
      p.pc.addIceCandidate(msg.candidate).catch(function () { /* bad candidate */ });
    }

    // ---- stats ---------------------------------------------------------
    function peerStats(peer, p) {
      if (typeof p.pc.getStats !== 'function') return Promise.resolve(null);
      return p.pc.getStats().then(function (report) {
        var out = null;
        report.forEach(function (r) {
          if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) out = r;
        });
        if (!out) return { width: null, height: null, fps: null };
        var t = out.timestamp;
        if (p.lastBytes !== null && t > p.lastAt) p.kbps = Math.round(((out.bytesSent - p.lastBytes) * 8) / (t - p.lastAt) * 10) / 10;
        p.lastBytes = out.bytesSent; p.lastAt = t;
        return { width: out.frameWidth || null, height: out.frameHeight || null, fps: typeof out.framesPerSecond === 'number' ? out.framesPerSecond : null };
      }).catch(function () { return null; });
    }

    function stats() {
      var now = env.now();
      for (var k in peers) {
        var q = peers[k];
        if (q.disconnectedAt !== null && now - q.disconnectedAt > DISCONNECTED_RESTART_MS) { q.disconnectedAt = null; scheduleRestart(k, q); }
      }
      var names = Object.keys(peers);
      Promise.all(names.map(function (n) { return peerStats(n, peers[n]); })).then(function (results) {
        var by = {};
        for (var id in captures) {
          var s = captures[id].track.getSettings ? captures[id].track.getSettings() : {};
          by[id] = { streamId: id, width: s.width ? Math.round(s.width) : null, height: s.height ? Math.round(s.height) : null,
            fps: typeof s.frameRate === 'number' ? Math.round(s.frameRate * 10) / 10 : null, peers: [] };
        }
        names.forEach(function (n, i) {
          var p = peers[n];
          if (!p || !by[p.streamId]) return;
          var r = results[i];
          var entry = by[p.streamId];
          if (r && r.width) { entry.width = r.width; entry.height = r.height; }
          if (r && r.fps !== null && r.fps !== undefined) entry.fps = r.fps;
          entry.peers.push({ peer: n, state: String(p.pc.connectionState || 'new'), kbps: p.kbps });
        });
        var list = Object.keys(by).map(function (k) { return by[k]; });
        send({ type: 'stream_stats', streams: list });
      });
    }

    // ---- socket --------------------------------------------------------
    function onHost(msg) {
      switch (msg.type) {
        case 'pub_config':
          cfg = { iceServers: Array.isArray(msg.iceServers) ? msg.iceServers : [], maxBitrateKbps: msg.maxBitrateKbps, fps: msg.fps,
            maxWidth: msg.maxWidth, maxHeight: msg.maxHeight };
          for (var p in peers) {
            var senders = peers[p].pc.getSenders ? peers[p].pc.getSenders() : [];
            for (var i = 0; i < senders.length; i++) applySender(senders[i]);
          }
          break;
        case 'capture': onCapture(msg); break;
        case 'release': onRelease(msg); break;
        case 'peer_want': wants[msg.peer] = msg.streamId; startPeer(msg.peer); break;
        case 'peer_drop': delete wants[msg.peer]; closePeer(msg.peer); break;
        case 'rtc_answer': onAnswer(msg); break;
        case 'rtc_ice': onIce(msg); break;
        default: break;
      }
    }

    function resetAll() {
      for (var p in peers) closePeer(p);
      for (var c in captures) stopCapture(c);
      wants = {};
      latestReq = {};
    }

    function connect() {
      reconnectTimer = null;
      var url = (loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + '/ws?publisher=1';
      var sock;
      try { sock = new env.WebSocket(url, [PROTOCOL, 'tok.' + secret]); } catch (e) { scheduleReconnect(); return; }
      ws = sock;
      sock.onopen = function () {
        if (ws !== sock) return;
        attempts = 0;
        send({ type: 'pub_hello' });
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
        // The host forgets every capture and peer when this socket goes; so do we.
        resetAll();
        scheduleReconnect();
      };
      sock.onerror = function () { try { sock.close(); } catch (e) { /* closing */ } };
    }

    function scheduleReconnect() {
      if (reconnectTimer) return;
      var delay = Math.min(BACKOFF_START_MS * Math.pow(2, attempts), BACKOFF_CAP_MS);
      attempts++;
      reconnectTimer = env.setTimeout(connect, delay);
    }

    return {
      start: function (opts) {
        if (!opts || typeof opts.secret !== 'string') throw new Error('publisher: secret required');
        if (secret !== null) return;
        secret = opts.secret;
        connect();
        statsTimer = env.setInterval(stats, STATS_MS);
      },
      /** Test and diagnostics view; no secrets. */
      debug: function () {
        var out = { captures: Object.keys(captures), peers: {} };
        for (var p in peers) out.peers[p] = { streamId: peers[p].streamId, state: peers[p].pc.connectionState, kbps: peers[p].kbps };
        return out;
      },
    };
  }

  var api = { create: create, instance: null };
  window.PConAirPublisher = api;
  if (!window.__PCONAIR_PUBLISHER_MANUAL__) {
    api.instance = create({
      win: window,
      WebSocket: window.WebSocket,
      RTCPeerConnection: window.RTCPeerConnection,
      setTimeout: window.setTimeout.bind(window),
      clearTimeout: window.clearTimeout.bind(window),
      setInterval: window.setInterval.bind(window),
      now: function () { return Date.now(); },
    });
  }
})();
`;

export const PUBLISHER_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>PConAir stream publisher</title>
</head>
<body style="margin:0;background:#000">
<script>${PUBLISHER_SCRIPT.replace('__PROTOCOL__', PUBLISHER_WS_PROTOCOL)}</script>
</body>
</html>`;

/** Inline script, own-origin socket only, nothing framed or loaded. */
export const PUBLISHER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'";
