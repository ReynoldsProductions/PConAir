import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import type { AuthManager } from '../auth';
import { renderLoginPage } from './login-page';

// Read once at startup — fs.readFileSync works inside Electron asars; res.sendFile does not.
const ADMIN_HTML_CONTENT: string = (() => {
  try {
    return fs.readFileSync(path.resolve(__dirname, '../renderer/admin/index.html'), 'utf-8');
  } catch {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>PC On Air — Admin</title></head><body><p>PC On Air Admin UI</p></body></html>`;
  }
})();

const HTML_CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: https:; font-src 'self'";

const ADMIN_UNLOCK_JS = `(function(){
  var f=document.getElementById('unlock-form');
  if(!f)return;
  f.addEventListener('submit',function(ev){
    ev.preventDefault();
    var pin=document.getElementById('pin').value;
    fetch('/auth/unlock-admin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:pin})})
      .then(function(r){return r.json().then(function(j){return{ok:r.ok,status:r.status,j:j};});})
      .then(function(x){
        if(x.ok){window.location.reload();return;}
        var err=document.getElementById('err');
        if(err)err.textContent=(x.j&&x.j.error&&x.j.error.message)||'Unlock failed';
      }).catch(function(){var err=document.getElementById('err');if(err)err.textContent='Network error';});
  });
})();`;

const FALLBACK_ADMIN_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>PC On Air — Admin</title></head>
<body><p>PC On Air Admin UI</p></body></html>`;

const LOGIN_QUERY_HINTS: Record<string, string> = {
  bad: 'Incorrect admin PIN. Try again.',
  locked: 'Too many failed attempts. Wait five minutes, then try again.',
  missing: 'Enter the admin PIN.',
  ratelimited: 'Too many failed attempts. Please try again later.',
};

function adminLoginHtml(message: string): string {
  return renderLoginPage({
    title: 'PConAir — Admin',
    heading: 'PConAir Admin',
    intro: 'Enter the admin PIN to access the dashboard.',
    action: '/auth/admin/browser',
    pinLabel: 'Admin PIN',
    message,
  });
}

const LOCKED_SHELL = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin locked</title><style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:2rem auto;padding:0 1rem}</style></head>
<body>
<h1>Admin locked for show.</h1>
<p>Enter admin PIN to unlock.</p>
<p id="err" style="color:#b00020"></p>
<form id="unlock-form">
  <label>PIN <input id="pin" type="password" name="pin" autocomplete="off" required style="width:100%;padding:0.5rem;margin:0.5rem 0"/></label>
  <button type="submit" style="padding:0.5rem 1rem">Unlock</button>
</form>
<script src="/admin/assets/admin-unlock.js"></script>
</body></html>`;

const HEALTH_DASH_JS = `(function(){
  var root=document.getElementById('health-root');
  var errEl=document.getElementById('health-err');
  function showErr(t){if(errEl)errEl.textContent=t||'';}
  function cell(tr,text,cls){var td=document.createElement('td');td.textContent=text==null?'-':String(text);if(cls)td.className=cls;tr.appendChild(td);}
  function renderUnpaired(rows){
    var body=document.getElementById('players-body');
    if(!body)return;
    rows.forEach(function(u){
      var tr=document.createElement('tr');
      cell(tr,u.playerId+' (not paired)');cell(tr,u.playerId);cell(tr,'not paired','st-offline');cell(tr,null);cell(tr,null);cell(tr,null);
      cell(tr,u.outputIndex+': assigned '+(u.assigned||'-')+' (waiting for pairing)');cell(tr,null);
      body.appendChild(tr);
    });
  }
  function renderPlayers(players){
    var body=document.getElementById('players-body');
    var empty=document.getElementById('players-empty');
    if(!body)return;
    while(body.firstChild)body.removeChild(body.firstChild);
    if(empty)empty.style.display=players.length?'none':'block';
    players.forEach(function(p){
      var tr=document.createElement('tr');
      cell(tr,p.name);cell(tr,p.id);cell(tr,p.status,'st-'+p.status);cell(tr,p.address);
      cell(tr,p.rttMs==null?null:p.rttMs+' ms');
      cell(tr,p.outputs.map(function(o){var r=o.received;return o.index+': '+(o.fps==null?'-':o.fps.toFixed(1))+' fps'+(r?' (receiving '+r.width+'x'+r.height+(r.fps==null?'':' @ '+r.fps.toFixed(1))+')':'');}).join(', '));
      cell(tr,p.outputs.map(function(o){return o.index+': '+(o.showing||'idle')+(o.assigned&&o.assigned!==o.showing?' (assigned '+o.assigned+')':'');}).join(', '));
      cell(tr,p.lastSeenAt?new Date(p.lastSeenAt).toLocaleTimeString():null);
      body.appendChild(tr);
    });
  }
  function renderStreams(st){
    var body=document.getElementById('streams-body');
    var warn=document.getElementById('streams-warn');
    var sum=document.getElementById('streams-summary');
    if(!body||!st)return;
    while(body.firstChild)body.removeChild(body.firstChild);
    if(sum)sum.textContent=(st.enabled?'On':'Off')+' · capture page '+(st.publisherConnected?'connected':'not connected')+' · cap '+st.maxDirectPeers+' direct peers · '+st.maxBitrateKbps+' kbps · '+st.fps+' fps';
    (st.list||[]).forEach(function(s){
      var tr=document.createElement('tr');
      cell(tr,s.id);cell(tr,s.live?'live':'not live',s.live?'st-online':'st-offline');
      cell(tr,s.width&&s.height?s.width+'x'+s.height:null);cell(tr,s.fps==null?null:s.fps.toFixed(1));
      cell(tr,s.peers);cell(tr,s.bitrateKbps==null?null:s.bitrateKbps+' kbps');cell(tr,s.error);
      body.appendChild(tr);
    });
    if(warn){while(warn.firstChild)warn.removeChild(warn.firstChild);(st.warnings||[]).forEach(function(w){var li=document.createElement('li');li.textContent=w;warn.appendChild(li);});}
  }
  async function load(){
    showErr('');
    try{
      var r=await fetch('/api/health',{credentials:'same-origin'});
      var j=await r.json();
      if(!r.ok){showErr((j.error&&j.error.message)||('HTTP '+r.status));return;}
      var players=j.players||[];
      var unpaired=j.unpairedAssignments||[];
      delete j.players;delete j.unpairedAssignments;
      renderPlayers(players);
      renderUnpaired(unpaired);
      renderStreams(j.streams);
      delete j.streams;
      if(root)root.textContent=JSON.stringify(j,null,2);
    }catch(e){showErr('Network error');}
  }
  var b=document.getElementById('health-refresh');
  if(b)b.addEventListener('click',function(){load();});
  setInterval(load,5000);
  load();
})();`;

const HEALTH_PAGE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PC On Air — Health</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#111;color:#e0e0e0}
header{padding:12px 16px;background:#1e1e1e;border-bottom:1px solid #333;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
h1{font-size:1rem;margin:0;font-weight:600}
#health-err{color:#ff8a80;margin:0;flex:1 1 100%}
pre#health-root{margin:16px;font-size:12px;white-space:pre-wrap;word-break:break-all;color:#b0bec5}
button{padding:8px 14px;border-radius:4px;border:1px solid #444;background:#2a2a2a;color:#fff;cursor:pointer}
button:hover{background:#333}
.muted{color:#888;font-size:12px}
table{border-collapse:collapse;margin:16px;font-size:13px}
th,td{border:1px solid #333;padding:6px 10px;text-align:left}
.st-online{color:#81c784}.st-degraded{color:#ffb74d}.st-offline{color:#e57373}
</style></head>
<body>
<header>
  <h1>Health dashboard</h1>
  <button type="button" id="health-refresh">Refresh now</button>
  <span class="muted">Auto-refresh every 5s · Times UTC in JSON</span>
  <p id="health-err"></p>
</header>
<h2 style="margin:16px 16px 0;font-size:.9rem">Players</h2>
<p id="players-empty" class="muted" style="margin:8px 16px">No players paired.</p>
<table><thead><tr><th>Name</th><th>ID</th><th>Status</th><th>Address</th><th>RTT</th><th>FPS</th><th>Showing</th><th>Last seen</th></tr></thead>
<tbody id="players-body"></tbody></table>
<h2 style="margin:16px 16px 0;font-size:.9rem">Host streams (Slides and URLs to players)</h2>
<p id="streams-summary" class="muted" style="margin:8px 16px"></p>
<ul id="streams-warn" class="st-degraded" style="margin:8px 16px;font-size:13px"></ul>
<table><thead><tr><th>Stream</th><th>State</th><th>Size</th><th>FPS</th><th>Peers</th><th>Bitrate</th><th>Error</th></tr></thead>
<tbody id="streams-body"></tbody></table>
<pre id="health-root">Loading…</pre>
<script src="/admin/assets/health-dashboard.js"></script>
</body></html>`;

export interface AdminRouterDeps {
  auth: AuthManager;
  getAdminShowLocked: () => boolean;
}

export function createAdminRouter(d: AdminRouterDeps): Router {
  const router = Router();

  router.get('/index.js', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    const jsPath = path.resolve(__dirname, '../renderer/admin/index.js');
    if (fs.existsSync(jsPath)) {
      res.send(fs.readFileSync(jsPath));
    } else {
      res.send('/* admin stub */');
    }
  });

  router.get('/assets/health-dashboard.js', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(HEALTH_DASH_JS);
  });

  router.get('/health', (req: Request, res: Response) => {
    const adminSid = req.cookies?.pconair_admin_session as string | undefined;
    const adminSession = adminSid ? d.auth.getSession(adminSid) : null;
    if (!adminSession || adminSession.role !== 'admin') {
      res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Authentication required' } });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', HTML_CSP);
    res.send(HEALTH_PAGE_HTML);
  });

  router.get('/assets/admin-unlock.js', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(ADMIN_UNLOCK_JS);
  });

  router.get('/', (req: Request, res: Response) => {
    const adminSid = req.cookies?.pconair_admin_session as string | undefined;
    const adminSession = adminSid ? d.auth.getSession(adminSid) : null;

    if (!adminSession || adminSession.role !== 'admin') {
      // Browser navigations get an HTML login page; API clients get JSON errors.
      // Sec-Fetch-Dest is the reliable signal, but browsers only send Sec-Fetch-*
      // to "potentially trustworthy" origins (https, localhost, 127.0.0.1) — over
      // plain http:// to a LAN IP the header is absent, so fall back to Accept.
      const dest = req.headers['sec-fetch-dest'];
      const accept = req.headers.accept ?? '';
      const isBrowserNav =
        dest === 'document' || (dest === undefined && accept.includes('text/html'));
      if (isBrowserNav) {
        const loginCode = typeof req.query.login === 'string' ? req.query.login : '';
        res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8').send(
          adminLoginHtml(LOGIN_QUERY_HINTS[loginCode] ?? '')
        );
        return;
      }
      if (adminSession) {
        res.status(403).json({
          error: { code: 'FORBIDDEN', message: 'Admin access required' },
        });
        return;
      }
      res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Authentication required' } });
      return;
    }

    if (d.getAdminShowLocked()) {
      const accept = req.headers.accept ?? '';
      if (accept.includes('application/json')) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Admin locked for show. Enter admin PIN to unlock.',
          },
        });
        return;
      }
      res.status(403);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', HTML_CSP);
      res.send(LOCKED_SHELL);
      return;
    }

    res.setHeader('Content-Security-Policy', HTML_CSP);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(ADMIN_HTML_CONTENT);
  });

  return router;
}
