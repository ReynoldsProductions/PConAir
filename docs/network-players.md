# Network players: pairing and the player socket

Spec 25 lets a box on the network (a kiosk browser at `/player/`, or PConAir in player mode) act as a PConAir output. This page is for operators and admins. The design is in `specs/25-network-outputs.md`.

## Pairing a player

1. Point the box at `http://<host>:<port>/player/?id=<name>`. The `id` (for example `lectern`) belongs to the box and stays the same on every host it is paired with.
2. The box shows a **6-digit code**. Codes last 10 minutes and work once.
3. In Admin → Outputs → Pair player, type the code and a display name. This needs the **admin** session and is refused while **Show Lock** is on.
4. If a player with that id is already paired, pairing is refused (`PLAYER_ID_TAKEN`) until you pick **Replace**. Replace is for a hardware swap: the old box's token stops working at once, and the new box takes over the id and its assignments.

Five wrong codes from one address lock pairing out for 5 minutes, the same rule as PINs. Code requests from players are also rate-limited per address.

## Managing players

- **Rename**: changes the display name on this host only. The id doesn't change.
- **Revoke**: the player is disconnected immediately and can't reconnect, its render sockets are closed, and its HTTP session ends. To use it again, pair it again.
- **Identify**: flashes the player's name and output number on its screen. Operators can do this, not just admins.

The `players` slice of app state shows each player's status (`online`, `degraded`, `offline`), address, round-trip time, frame rate and what each output is showing. A player is **degraded** after two missed heartbeats (more than 5 s of silence) or a round-trip time over 500 ms, and **offline** after 10 s of silence or when its socket closes. Offline players stay listed and assignable. Their assignments come back as soon as they reconnect.

## Credentials and where they live

- Each player has a **device token**: 32 random bytes, shown to the box once when it's paired. The host stores only a SHA-256 hash, in the app settings file (`app-settings.json`), **never in a show profile**. An exported profile carries assignments by player id and no credentials. Assignments are saved with the show profile on change and restored at boot. A restored claim for a box that isn't paired on this host is kept and shows as "<id> (not paired)" in the output selector and Health dashboard, then goes live as soon as a box with that id is paired (see spec 05 §2.3).
- The token goes in the WebSocket `Sec-WebSocket-Protocol` header (`pconair-player, tok.<token>`), never in a URL, so it doesn't end up in logs or app state.
- Each assigned page gets an **output ticket**, which lets that page's own `?render=1` socket in without the IP allowlist. A ticket stays valid while that assignment is current. It stops working when the output is reassigned or the player is revoked, and a ticket nobody uses expires after 60 s.
- Players over a VPN work **without widening the IP allowlist**. Without any credentials they can only reach the `/player/` shell and the pairing endpoints. To load render pages, the box exchanges its token for a player session cookie (`POST /api/players/session`, token in `X-PConAir-Player-Token`). That cookie opens only read-only render content: render pages, the prompter page, package renders and their assets, theme CSS, logos, media and slide thumbnails. It never opens operator, admin or control pages.

## Through the Cloudflare tunnel

Player sockets, ticketed render sockets, pairing and the session endpoint are **refused through the tunnel by default**. To allow them, an admin sets `allowPlayersViaTunnel: true` (`PATCH /api/app-settings`). A public hostname changes the threat model (spec 08 §1), so turn this on only when a remote player actually needs it. If a tunnel PIN is set, it still applies to HTTP requests.

## What the player socket can and can't do

The player socket carries only control and health messages (`hello`, `heartbeat`, `ready`, `error` in one direction, and `assign`, `heartbeat_ack`, `identify`, `reload`, `revoked` in the other). It never receives app state. Operator actions sent on it are ignored. Messages are size-capped (8 KB) and rate-capped, and any malformed message is dropped. A socket that keeps sending junk is closed. A stolen token can't drive anything. It can still read: the render socket a ticket opens receives full app state, exactly like any LAN `?render=1` or `?graphics=1` socket (spec 25 §3.11). Revoke a lost or stolen box right away.

## Load check: simulated players (spec 25 phase 0)

`scripts/sim-players.ts` starts N simulated players that behave like the `/player/` shell: pair, open the session (`POST /api/players/session`), open `?player=1`, send `hello` and a heartbeat every 2 s, and on each `assign` open the page's own render socket (`/ws?render=1&ticket=…`), closing the previous one. An operator loop then claims lower thirds for one player after another every few seconds and times the result. Players without an assignment hold a bare `?render=1` socket so the host fans each patch out to N render sockets (`--no-fanout` turns that off).

`tsx` is not a dependency of this repo; use `vite-node` (it ships with Vitest and runs the same TypeScript).

### Running it

In-process (no `--host`): the script starts its own host, registers the tokens directly, and reads memory from `process.memoryUsage()`.

```bash
npx vite-node scripts/sim-players.ts --players 24 --duration 30m --churn --report-every 10s
```

Against a real host (a running PConAir):

```bash
export PCONAIR_OPERATOR_PIN=…   # claims the outputs
export PCONAIR_ADMIN_PIN=…      # pairs over REST and reads /api/health memory
npx vite-node scripts/sim-players.ts --host http://192.168.1.50:3000 --players 24 --duration 30m --churn
```

Run it from a machine that is on the LAN allowlist, with Show Lock off. The host allows 20 pairing requests per address per 10 minutes, and all simulated players share one address. For 24 players, pair 20, add `--save-tokens tokens.json`, wait 10 minutes, then re-run with `--tokens tokens.json`. The tokens file is `{ "sim-01": "<token>", … }`; keep it private, and revoke the `sim-NN` players afterwards from Admin → Outputs. Pairing uses `replace`, so re-runs take over the same ids.

| Option | Meaning |
|---|---|
| `--host URL` | Host to test. Omit to start an in-process host. |
| `--players N` | Simulated players (default 24), ids `sim-01`…. |
| `--duration 30m` | Run length (`ms`, `s`, `m`, `h`). |
| `--churn` | Every 20 s drop a random half of the players (player and render sockets together) and reconnect them after 0.3–1.5 s. |
| `--report-every 10s` | Progress line interval. Each line also samples host memory. |
| `--change-every 3s` | How often the operator loop changes the L3 claim. |
| `--tokens FILE`, `--save-tokens FILE` | Reuse or save paired tokens. |
| `--no-fanout` | Do not give idle players a bare render socket. |

### What it measures

- **Assign latency**: operator claim sent until the claimed player's `assign` arrives.
- **State latency**: claim sent until the resulting state patch reaches each render socket (p50 / p95 / max over every socket for every change).
- **Host memory**: JS heap, from `/api/health` (admin) or `process.memoryUsage()` in-process. The health endpoint reports heap only, rounded to whole MB, not RSS. Growth compares the median of the 10–30% mark of the run with the median of the last 20%.
- **Broadcast counts**: a monitor socket counts every `state_patch` the host sends, split into `connectionStatus`, `players` and `renderOutputs`. With `--churn`, each burst also reports the patches seen from the drop until 1.5 s after the last player is back. The 1 s debounce on the socket count should keep the `connectionStatus` count at 1–2 per burst however many players dropped. `players` patches (one per player status change) are not debounced.

The script exits 0 and prints `RESULT: PASS` when its verdict holds, otherwise exit 1 with the reasons.

### Phase 0 is done when

A 30-minute, 24-player run with `--churn`, against a host on the LAN, ends with `RESULT: PASS`:

- all 24 players paired and online at the end, no assigns missed;
- state latency p95 under 100 ms (max reported alongside) and assign latency under 250 ms;
- host heap growth under 10% (the §7 memory criterion);
- churn bursts show about one `connectionStatus` patch per burst, not one per dropped player.

`tests/sim-players.test.ts` runs the same core for 6 players over 5 s against `createFullServer` on every test run.

## WebRTC sources

Spec 25 section 3.12, item 1. An admin saves VDO.Ninja *view* links as named sources, and operators show one on a player output. VDO.Ninja carries the video peer to peer, so PConAir adds no media code: the player just frames the link.

**Allowed origins.** An admin setting, `webrtcAllowedOrigins` in the app settings (`GET` and `PATCH /api/app-settings`, or Admin, WebRTC Sources). The default is `["https://vdo.ninja"]`. Add a self-hosted instance to it, for example `http://192.168.1.22:8900`; no address is built in. Rules:

- Entries are origins (scheme, host, port). `https:` is required, except `http:` for localhost, RFC 1918 (10/8, 172.16/12, 192.168/16) and Tailscale (100.64/10) addresses, because a self-hosted instance on the LAN may be plain http. Names such as `*.local` or MagicDNS hosts are not recognized as private; use the IP.
- A source URL whose origin isn't listed is refused when it's saved (`400 WEBRTC_ORIGIN_NOT_ALLOWED`) and when it's assigned. A saved source whose origin is later removed from the list stays in the list, marked not allowed, and shows nothing until the origin comes back.
- The host sends the current list with every `webrtc-link` assign, and the shell checks it again. The `/player/` CSP `frame-src` is built per request from the list.

**Saved sources** live in the active show profile (`webrtcSources`, next to URL presets and prompter scripts), so they travel with an exported profile. Each is `{ id, name, url }`.

| Endpoint | Auth | |
|---|---|---|
| `GET /api/webrtc-sources` | operator | `{ sources: [{ id, name, url, allowed }], allowedOrigins }` |
| `POST /api/admin/webrtc-sources` | admin | `{ id?, name, url }`: creates (201) or, with an `id`, updates (200) |
| `DELETE /api/admin/webrtc-sources/:id` | admin | also releases the source's output |
| `POST /api/webrtc-sources/:id/output` | operator | `{ output: "player:<id>:<n>" \| null }` |

**Assigning.** A source claims an output like any other content: one output shows one thing, so claiming `player:lectern:0` for a source replaces whatever that output showed, and the reverse. The player receives `assign { kind: 'webrtc-link', url, allowedOrigins }` (no ticket). The `url` is the saved link plus `cleanoutput` and `noaudio` where absent (VDO.Ninja's own view parameters, also accepted as `clean` and `na`). Video only: players have no audio (spec section 8).

**Local display outputs are not supported.** The host has no local output window for content types today (a display id in `claimedOutput` is advisory), so sources can be sent to player outputs only; a display id is refused with a 400.

**Companion.** The action *Send WebRTC Source to Player Output* has a source dropdown and an output dropdown (`Unassigned` releases). It dispatches `webrtc_source_to_output { source, output }`, where `source` is an id or a name.

**Fidelity.** A cross-origin frame can't be measured from the shell, and the shell doesn't inject anything into it. The output's `fps` is `null` while a WebRTC source shows, and the resolution and frame rate are whatever the sender sends. Measure them in `chrome://webrtc-internals` on the player.

**Contract changes (additive).** `assign` gains an optional `allowedOrigins: string[]` (only for `kind: 'webrtc-link'`); `AppState` gains `webrtcSources`, `sourceOutputs` and `webrtcAllowedOrigins`; `ErrorCode` gains `WEBRTC_ORIGIN_NOT_ALLOWED`; a show profile gains `webrtcSources` (older profiles load with `[]`).

## Streamed Slides and URLs

Only the host is signed in to Google and to any site a URL needs, so players never render Slides or URLs themselves. The host captures its own Slides and URL windows and sends them to players as **WebRTC video** (spec 25 §3.12, phase 2). Players never sign in anywhere.

### What the operator sees

- Claim **Slides** or **URL** for a player output as usual. The output first shows the snapshot page (the 1280-px slide still, or the URL banner). As soon as the host's capture of that window is live, the output switches to the stream. The switch happens only after the player has decoded the stream's first frame, so there is no blank frame.
- There is one stream per window instance: `slides-a`, `slides-b`, `url-a`, `url-b`. A claim follows the active A/B instance, like the local output. During an A/B swap the output keeps the old instance's stream until the new one is live, and the old capture is released 5 s later.
- If a player's connection drops, the output **holds its last frame** (no warning on screen, §3.4). The host re-offers a fresh connection, and the new picture replaces the frozen one once it decodes. **Reload** on a streamed output asks the host for a fresh connection.
- If capture isn't available (no deck loaded, no URL in that instance, streaming turned off, the capture page restarting, or outside the desktop app), the output shows the snapshot page instead.
- Streamed video is opaque (no alpha) and roughly 100–300 ms behind the host. Keyed graphics never go this way: L3, stills, packages and the prompter are still drawn on the player from state.

### Settings (`PATCH /api/app-settings`, admin)

```json
{ "playerStreams": { "enabled": true, "maxBitrateKbps": 6000, "fps": 30, "maxDirectPeers": 4, "iceServers": [] } }
```

| Setting | Default | Notes |
|---|---|---|
| `enabled` | `true` | Off = Slides and URLs on players are always the snapshot page. |
| `maxBitrateKbps` | 6000 | Per peer connection, 250–50 000. Under congestion the encoder drops frames rather than blurring text (`degradationPreference: maintain-resolution`, `contentHint: detail`). |
| `fps` | 30 | Capture and encode ceiling, 1–60. A static slide sends almost nothing. |
| `maxDirectPeers` | 4 | Each player output that streams is one peer connection and **one encode** on the host. Outputs past the cap show the snapshot, and Health says which. Raise it only if the host has CPU headroom; a relay (SFU) is the planned answer to many outputs. |
| `iceServers` | `[]` | Empty = host candidates only, which is right on a LAN and over Tailscale. Add a TURN server (for example the homelab coturn) only for players across the open internet: `{ "urls": "turn:host:3478", "username": "…", "credential": "…" }`. Only `stun:`, `stuns:`, `turn:` and `turns:` URLs are accepted. Credentials are never returned by `GET /api/app-settings` (it shows `hasCredential`), and sending the list back without a credential keeps the stored one. ICE servers never go into app state; players receive them inside each offer. |

### Health

`/admin/health` has a **Host streams** table: each stream, whether it's live, its capture size and frame rate, connected peers and total send bitrate. Warnings appear there when the peer cap is reached (with the outputs on the snapshot), when streaming is on but the capture page isn't connected, and when a capture fails. In the Players table, a streamed output shows the resolution and frame rate the player reports it is actually decoding.

### How it works

- **Capture:** a hidden, offscreen publisher window (`src/main/players/stream-capture-window.ts`) loads `/player/publisher` from this host and captures each Slides or URL window with Chromium **tab capture** (`webContents.getMediaSourceId()` + `getUserMedia({ chromeMediaSource: 'tab' })`). It reads the window's own frames, so it needs no Screen Recording permission, doesn't depend on the window being on a display, and works on hidden and `offscreen: true` windows too, which is what a headless host (phase 5) needs. Each peer gets its own clone of the track; a new clone asks for a fresh frame, so a player that joins on a static slide still gets a picture.
- **Signalling** rides the existing sockets. Host → player: `rtc_offer { index, streamId, sdp, iceServers }`, `rtc_ice`. Player → host: `rtc_answer { index, streamId, sdp }`, `rtc_ice { index, streamId, candidate | null }`. These are additive to the player protocol. An answer may be up to 20 KB; every other player message keeps the 8 KB cap. Messages for a stream the output isn't assigned are dropped.
- **The publisher socket** is `/ws?publisher=1`, accepted only from loopback, never through the tunnel, and only with a per-boot secret in `Sec-WebSocket-Protocol` (`pconair-publisher, tok.<secret>`). It receives no app state.
- **NAT:** players' host candidates are often mDNS-obfuscated (`*.local`) because the player page never asks for camera access. That's fine: the host's own candidates are real addresses, so the player connects to the host directly on a LAN or over Tailscale.
- **Codec:** whatever the two Chromiums negotiate (VP8 first by default). A Raspberry Pi 5 has no H.264 hardware decoder, so software VP8 is the expected path there.

### What has been verified, and what hasn't

- Verified headless (Chromium 1228, software GL): a stand-in publisher page sending a 1920×1080 `canvas.captureStream(30)` through this signalling to a real `/player/` page. The player decoded 1920×1080 at about 25 fps with no dropped frames, at about 1.1 Mbps of animated content, and showed live video 0.3 s after page load. A re-offer on static content swapped to the new connection in 0.9 s while the old frame held. When the publisher went away, the output fell back to the snapshot page.
- Verified under Electron 44.4.5 + Xvfb (software GL): tab capture of shown, hidden and offscreen windows delivers 1920×1080 frames (13–16 fps on that rig, CPU-bound), and a cloned track on a static window gets a frame at once.
- **Not verified:** the full Electron app capturing a real Google Slides deck to a player; tab capture and its permission behavior on macOS; bitrate, delay and dropped frames on a Pi 5 player, on the LAN and over Tailscale (spec §5 phase 2's exit test); behavior through a TURN relay.
