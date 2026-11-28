# Spec 25 — Network Outputs (PConAir Players)

**Status:** Draft, open questions answered (§9), not scheduled · **Date:** 2026-11-28 · **Depends on:** specs 06, 08, 15, 16 (all merged) · **Branch:** `spec/25-network-outputs`
**Not part of the orchestrator roadmap.** This spec does not change the hold on spec 24 recorded in `.agent/state.json`, and no firing should treat it as dispatchable work until Tom schedules it.

---

## 1. Why

Today every hardware output PConAir drives is a monitor plugged into the machine PConAir runs on. The Mac mini's video ports are the limit: two or three outputs, all in one rack, all within an HDMI cable's length of the switcher.

This spec lets a small box anywhere on the network (or across a VPN) become a PConAir output. The box announces itself to a PConAir host and appears in the operator's output selector next to the local displays. The operator assigns content to it exactly as they would to a local monitor. The box has no keyboard, no local configuration beyond "which host", and no state of its own.

What that unlocks:

- **More outputs than one machine has ports.** A host can feed a dozen players: a confidence monitor at front of house, a prompter at the lectern, lower thirds into the switcher, a lobby screen.
- **Outputs far from the host.** The host can sit in a server room, a rack, or another building. Players sit at the switcher and the displays, and only network runs between them.
- **A server-hosted PConAir.** With network outputs, the host no longer needs any local monitors, so PConAir can run on a server and every output becomes a player.
- **Remote venues.** Over a VPN (Tailscale/WireGuard), one host can drive outputs at a second site.

The model is **one brain, many screens**. That is different from the Director (`src/main/director/`), which is one remote control for several independent PConAir brains. The two coexist: a Director can control a host that has players.

## 2. What already exists — do not rebuild

- **Render pages are already stateless outputs.** `/render/:type` (`src/main/routes/render.ts`), package renders `/packages/:id/render/:renderId`, and `/prompter/` all load their state from the WebSocket on connect and reconnect on their own. A player reload is harmless by design. Players display these pages; they do not get a new rendering path.
- **Output claiming.** `RenderOutputState.claimedOutput` (`src/shared/types.ts:169`) already holds "display id, `'obs'`, or null", and `POST /api/render/:type/output` warns but does not block on conflicts. A player output is a new kind of value in the same field (§3.3).
- **Display enumeration.** `snapshotDisplays()` (`src/main/displays.ts`) feeds AppState `displays` from Electron's `screen`. Player outputs join this list; they don't replace it.
- **Presence.** Spec 16's registry (`src/main/packages/presence.ts`) already tracks who is subscribed to what, per render. Player identity extends a presence entry; it isn't a parallel registry.
- **The WebSocket and its client roles.** `verifyClient` in `src/main/server.ts:445` has the cookie-less `?render=1`, `?control=1`, `?companion=1` and read-only `?graphics=1` roles. Players add one role (`?player=1`, §3.5). Do not add a second WebSocket server.
- **Background modes.** `transparent | black | white | chroma | opaque` per content type (`RenderBg`). Players inherit them unchanged; §3.7 adds `matte`.
- **Prompter sync.** The prompter computes position from an anchor (`offset`, `startedAt`, `speed`) plus a server-clock correction (`src/main/prompter/transport.ts`, `page.ts`). This already holds up over high-latency links, so a prompter on a VPN player needs no new sync work.
- **The Director's remote-client code** (`src/main/director/office-client.ts`) shows how a Node process authenticates to a PConAir host and follows state over WS with backoff. Player mode (§4, tier 2) should reuse it rather than write a second client.

## 3. Design

### 3.1 Two tiers of player

| | **Tier 1: browser player** | **Tier 2: PConAir Player mode** |
|---|---|---|
| What runs on the box | Any browser in kiosk mode, pointed at `http://<host>/player/` | The PConAir app itself, launched with `--player <host>` |
| Install | None beyond a kiosk browser | The full PConAir build for that platform, launched in player mode (decision §9 Q4) |
| Can show | L3, stills, packages, prompter, slides (as a snapshot, see §3.8) | Everything, including live Google Slides and arbitrary URLs |
| Reports | Frame rate, viewport, connection quality | Plus HDMI mode, refresh rate, temperature, screenshots for a confidence view |
| Outputs per box | One (the browser window) | One per attached display (dual-HDMI boxes give two) |
| Good for | Confidence monitors, lobby screens, prompters, smart TVs, a spare laptop | Program feeds into the switcher, key/fill pairs |

Tier 1 is the MVP: it serves most outputs with almost no new code on the device side. Tier 2 exists because two content types cannot run as a render page (§3.8).

### 3.2 The `/player/` shell (tier 1)

A new public page, `GET /player/`, served by the host:

1. **First boot:** the page has no stored device token, so it shows a full-screen **pairing code** (6 digits, large type) plus the host name. The code shows on the output itself, so an operator looking at the switcher's multiview can read it from the control position.
2. **Paired:** the page stores its device token (`localStorage`, and a cookie as a fallback), connects as `?player=1`, and sends `hello` (§3.5).
3. **Assigned:** the host sends `assign { url }`, a same-origin render URL such as `/render/l3?bg=black` or `/packages/hoops/render/main`. The shell loads it into a full-viewport `<iframe>`. On reassignment it loads the new page into a second, hidden iframe and swaps only once the new page has posted `ready` (new: the shared runtime in `src/runtime/pconair.js` posts `{type:'pconair:ready'}` to its parent after the first render from hydrated state), so a reassignment never flashes blank or shows a half-loaded page.
4. **Unassigned:** a configurable idle look: black (the default), a slate showing the player's name, or the pairing code again. Black is the default because an unassigned player may be live on the switcher.

The shell only ever frames same-origin PConAir pages. It never frames third-party URLs, because sites that send `X-Frame-Options` would fail silently. That's tier 2's job (§3.8).

### 3.3 Output identity and assignment

A player output is addressed as `player:<playerId>:<outputIndex>`, for example `player:lectern:0`. This is the value stored in `claimedOutput`, alongside the display ids and `'obs'` already allowed there.

- **`playerId` belongs to the hardware, not the host** (decision §9 Q3). The player generates it once and keeps it, so the same box has the same id on every host it's ever paired with, and a show profile that assigns `player:lectern:0` works at any venue the box travels to. The operator sets a display `name` per host; the id itself doesn't change.
  - **Tier 2** stores `playerId` in its own app settings. The default is a slug from the hostname, editable in the player's local setup screen.
  - **Tier 1** can't rely on `localStorage`, because browser storage belongs to one origin, so it's lost when the box is pointed at a different host. The kiosk URL carries the id, `/player/?id=lectern`, as part of the box's own setup. Without `?id=` the shell generates one, shows it next to the pairing code, and the kiosk URL should be updated to include it.
  - The id is an address, not a credential. Authentication is the device token (§3.4), which is per host-and-player pair.
  - **Collisions:** if a pairing request arrives with an id that's already paired, Admin refuses it unless the operator picks "Replace", the hardware-swap case: the old token is revoked and the new box takes over the id and its assignments.
- It's stable across reboots and IP changes, because it's bound to the device, not to the address.
- `outputIndex` is `0` for tier 1. For tier 2 it's the index of the attached display, so a dual-HDMI box exposes `:0` and `:1`.
- Assignment goes through the existing `POST /api/render/:type/output { output }`. Packages and the prompter need the same treatment, so this spec adds `POST /api/packages/:id/render/:renderId/output` and `POST /api/prompter/output`, each storing a `claimedOutput`. Conflict handling is unchanged: warn, don't block.
- **One output shows one thing.** Assigning a new content type to a player output replaces what it was showing. Layering several graphics on one output is the switcher's job, or a package's.

New AppState slice (added to `src/shared/types.ts`, Companion-first per the v2 plan):

```ts
export type PlayerTier = 'browser' | 'app';
export type PlayerStatus = 'online' | 'degraded' | 'offline';

export interface PlayerOutput {
  index: number;
  /** e.g. "HDMI-1" on tier 2, "Browser" on tier 1. */
  label: string;
  width: number;
  height: number;
  /** Measured, not configured: frames per second over the last 5 s. */
  fps: number | null;
  /** Configured refresh, tier 2 only; null when unknown. */
  refreshHz: number | null;
  /** Content currently showing, as the render URL path; null = idle. */
  showing: string | null;
}

export interface PlayerInfo {
  id: string;
  name: string;
  tier: PlayerTier;
  status: PlayerStatus;
  /** Last remote address seen; operator-visible only. */
  address: string;
  /** Round-trip time of the last heartbeat, ms. */
  rttMs: number | null;
  lastSeenAt: number;
  appVersion: string | null;
  outputs: PlayerOutput[];
}

// AppState
players: Record<string, PlayerInfo>;
```

The output selector lists online and offline players (offline ones greyed out, still assignable), so a show file assigned to `player:lectern:0` keeps that assignment through a player reboot and resumes as soon as the player reconnects.

### 3.4 Pairing and device tokens

Players are long-lived, unattended, and may be on a network the operator doesn't fully control, so they don't use the operator PIN.

1. The player requests a pairing code: `POST /api/players/pair/request`, no auth. This returns `{ code, requestId }`. The code is valid for 10 minutes and single-use, and rate-limited by the existing limiter in `auth.ts`.
2. The operator enters the code in Admin → Outputs → Pair player and names the player. This is **admin**-gated (`requireAdmin`), because adding an output is a setup change and Show Lock (spec 08 §6) should block it.
3. The host issues a **device token**: 32 random bytes, stored hashed (as PINs are, spec 08 §9.1), shown to the player once through its pending `requestId`.
4. The player sends the token on every WS connect: in the `Sec-WebSocket-Protocol` header, never in the URL, so it never ends up in logs.
5. Admin can rename, revoke or re-pair a player. Revoking closes its socket immediately.

Tokens live in the show-independent app settings, not the show profile, because a profile exported to another venue shouldn't carry device credentials. Profiles store assignments by `playerId` only. Because `playerId` belongs to the device (§3.3), pairing a known box with a new host means a new token but the same id, so the profile's assignments apply as soon as it's paired.

**Lost connection (decision §9 Q1).** A player that loses its host **holds its last frame** by default. It shows no warning on its own output, because that output may be on air; the operator sees the player go `offline` in the output selector and the Health dashboard instead. Each player output has a setting to go to black after N seconds instead, for keyed graphics where a stale frame is worse than none. When the host comes back, the player reconnects, hydrates, and shows the current state without operator action.

### 3.5 The `?player=1` WebSocket role

`verifyClient` gains a branch: `?player=1` requires a valid device token. **The token is accepted from any address**, LAN, VPN or tunnel. That is the point of the feature, and it's why players get a token rather than riding the IP allowlist like `?render=1` does.

Player → host messages:

```ts
type PlayerMsg =
  | { type: 'hello'; tier: PlayerTier; appVersion?: string; outputs: Omit<PlayerOutput, 'showing' | 'fps'>[] }
  | { type: 'heartbeat'; seq: number; outputs: { index: number; fps: number | null; showing: string | null }[] }
  | { type: 'ready'; index: number; url: string }          // the page assigned to this output has loaded and rendered
  | { type: 'error'; index: number; message: string };
```

Host → player messages:

```ts
type HostMsg =
  | { type: 'assign'; index: number; url: string | null } // null = go idle
  | { type: 'heartbeat_ack'; seq: number; serverNow: number }
  | { type: 'identify'; seconds: number }                 // flash name + output index full-screen, for "which box is this?"
  | { type: 'reload'; index: number }
  | { type: 'revoked' };
```

- **Heartbeat:** every 2 s. The host marks a player `degraded` after 2 missed heartbeats or an RTT over 500 ms, and `offline` after 10 s. Status changes are state, so Companion feedback and the Health dashboard (`/admin/health`) see them for free.
- **Assignments are idempotent and replayed on connect.** After a reconnect the host resends the current `assign` for every output, so a player that rebooted mid-show recovers on its own. The player itself does not cache the assignment.
- The render page inside the iframe keeps its own `?render=1` / `?graphics=1` connection, exactly as it does in OBS. The player socket carries only control and health messages, never content state. So a page's behavior doesn't change when it moves from a local window to OBS to a player.

**Render sockets from a player.** An iframe page connecting with `?render=1` would fail the IP allowlist when the player is on a VPN. The shell passes a short-lived **output ticket** (`?ticket=…`, minted per assignment, bound to the player and the URL, valid for 60 s and only for opening a socket) that `verifyClient` accepts in place of the allowlist for that one socket. Players never need the allowlist widened.

### 3.6 Bandwidth, latency, and scale

The host broadcasts full-state patches to every socket (`store.subscribe` → `broadcast` in `src/main/server.ts:505`). That's fine on a LAN, but it needs care at "a lot more outputs, some over a VPN":

- **`slides.thumbnailCurrent` is an image in AppState.** Every slide change pushes a 1280-px image to every connected socket, including players that aren't showing slides. Before players ship, move thumbnails out of the broadcast state into a URL (`GET /api/slides/thumbnail/current?rev=N`) and broadcast only the revision number. This is the main prerequisite for scale.
- **Subscribing to slices.** Render pages subscribe to package namespaces already. Extend that to core content types (`{type:'subscribe', namespace:'core:l3'}`), so a lower-thirds player receives lower-thirds patches, not prompter keystrokes. Keep the full-state fallback for old pages.
- **Connection-count churn.** `touchWebSocketClientCount()` writes state on every connect and disconnect, which broadcasts to everyone. With dozens of players reconnecting after a network blip, that's a storm. Debounce it to 1 s.
- **Latency budget.** The target is under 100 ms from button press to change on screen, LAN or VPN, measured with the existing `docs/latency-benchmark.md` method. The prompter is latency-tolerant by design (§2). Takes and transitions are not. Over a VPN the absolute delay doesn't matter much, but **two players taking the same cue at different times** does (§3.9).
- **Scale target for v1:** 24 players on one host, each with one output. Test with simulated players (a Node script that speaks §3.5 and opens N render sockets) before testing on hardware.

### 3.7 `?bg=matte` and key/fill pairs

A hardware keyer needs two signals: **fill** (the graphic on black) and **key** (a matte: white where the graphic is, black where it isn't, grey for partial transparency). The existing `black` mode is the fill. There's no key mode today; `white` isn't a key.

Add `matte` to `RenderBg`. The page renders as normal on a transparent background, then shows only the alpha channel, as white on black. In CSS that's a full-page filter; a canvas pass is acceptable if the CSS route misrenders blur or shadows. Every render page and package render must support it, enforced through `pconair.css` and the runtime.

**Key/fill pairing.** The operator assigns the same content to two outputs with `bg=black` and `bg=matte`. On a tier 2 box with two HDMI ports both outputs come from one machine and one compositor, so they stay frame-aligned. That's the supported way to drive a keyer. Pairing fill and key **across two different boxes** isn't supported: their HDMI outputs aren't genlocked, and a cue would land on different frames. Admin should warn if someone tries it.

### 3.8 Content that can't be a render page

| Content | On a tier 1 player today | Why | Tier 2 behavior |
|---|---|---|---|
| L3, stills, packages, prompter | Full fidelity | Native render pages | Same pages, top-level window |
| **Slides** | A 1280-px snapshot of the current slide: no animations, no embedded video, soft at 1080p | `renderSlides()` shows `thumbnailCurrent`, captured with `capturePage()` and resized to 1280 (`src/main/slides/window-manager.ts:186`) | The player runs its own slides window (reusing `slides/window-manager.ts`) and follows the host's `slideIndex`. It needs its own Google session, so this waits for phase 6 (§9 Q2). Until then, players show slides as the snapshot, which uses only the host's existing session. |
| **URL** | A text banner with the URL. Not usable. | `renderUrl()` is a placeholder; third-party pages generally can't be framed | The player opens the URL in a top-level window (reusing `url/window-manager.ts`), with A/B reload as on the host. |

Admin must show these limits when someone assigns slides or a URL to a tier 1 player ("This player can only show a still of each slide"), rather than letting it fail quietly.

### 3.9 Synchronised takes (later phase)

When the same cue must land on several players at once (the same lower third on three venue screens, or a fill/key pair on two boxes in a fallback setup), latency differences show. The fix uses the clock correction the prompter already does:

- The host stamps a take with `at = serverNow + leadMs` (default lead: the worst current player RTT plus 50 ms, capped at 250 ms).
- Each page delays its transition until `at`, measured on its own corrected clock.

This removes network jitter but not HDMI frame-phase differences; that's acceptable for separate screens, and the reason §3.7 keeps key/fill on one box. Make it opt-in per cue, because it adds delay to every take.

### 3.10 Headless host

To run the host "on a server", PConAir has to start with no local displays:

- A `--headless` flag (or setting) under which no local output windows are created, and the output selector shows only players and OBS.
- Slides mode still needs a host-side browser for the Google session, deck navigation and thumbnails. On Linux that means running under Xvfb (or Electron's offscreen mode), with Slides windows rendering offscreen. Spec 24's OSR decision (Candidate A) is directly relevant.
- Platform: releases currently target macOS arm64 and Windows x64. A Linux x64 build exists locally (`out/PConAir-linux-x64`). A headless host needs Linux x64 added to CI, and tier 2 on a Raspberry Pi needs Linux arm64.

Headless mode is its own phase (§5, phase 4). Players are useful before it exists, because a Mac mini host gains outputs from day one.

### 3.11 Security summary

- **Device tokens, not the allowlist, authenticate players**, so a player on a VPN never requires opening the allowlist to a whole CGNAT range.
- **Pairing is admin-gated and blocked by Show Lock.** Assigning is operator-gated, like any other output claim.
- **The player socket carries no content.** A stolen device token lets an attacker see what's assigned to that player and nothing else. It can't drive anything.
- **Existing exposure to be aware of, not fixed here:** `?graphics=1` is unauthenticated and receives full AppState, which includes the prompter script and any staged content. That's acceptable on a closed LAN. On a host reachable over a VPN, anyone on that VPN can read it. Slice subscriptions (§3.6) are the natural place to narrow it later.
- **Through the Cloudflare tunnel:** cookie-less roles are refused today for tunnel traffic (`viaTunnel` in `verifyClient`). Device tokens make it safe to allow `?player=1` and ticketed render sockets through the tunnel. Default it to **off** and require an admin setting, since a public hostname changes the threat model in spec 08 §1.

## 4. Hardware guidance (non-normative)

For 1080p60 browser graphics into a switcher:

| Box | Verdict |
|---|---|
| Raspberry Pi 4 | Simple lower thirds and stills only; heavy packages (scorebug, news ticker) drop frames |
| **Raspberry Pi 5** | The cheap tier 1/2 player. Dual micro-HDMI, so it can serve as a key/fill box. Linux arm64 build needed for tier 2. Tier 2 runs the full app (§9 Q4), so expect dropped frames on intense graphics: fine for lower thirds, stills and the prompter, not for heavy animated packages at 1080p59.94. |
| **Intel N100-class mini PC** | The show-critical player: solid 60 fps, room for NDI later. Linux x64 build. |
| Smart TV browser, spare laptop | Fine as tier 1 confidence or lobby outputs |

- **Video format:** set players to **1080p59.94**, not 60, to match the show standard. Tier 2 should set and report it. Tier 1 can only report the measured frame rate.
- **Frame sync:** players aren't genlocked. Use switcher inputs with frame sync (ATEM HDMI inputs re-sync; confirm per switcher before relying on others).
- **Kiosk browser for tier 1:** Chromium with `--kiosk --autoplay-policy=no-user-gesture-required`, GPU rasterization on, screen blanking and power-saving off.

## 5. Phases

| Phase | Scope | Done when |
|---|---|---|
| **0: Prerequisites** | Move slide thumbnails out of broadcast state; debounce the WS client count; add the simulated-player load script | 24 simulated players hold a session for 30 minutes with under 100 ms state latency |
| **1: Tier 1 players** | `/player/` shell, pairing and device tokens, `?player=1` role, output tickets, `players` state, output selector entries, Health dashboard rows, prompter and package output claims | A Pi 5 on the LAN and a laptop over Tailscale are paired, assigned L3, a package and the prompter, survive a host restart and a player reboot without operator action, and show correct online/offline state |
| **2: Matte and key/fill** | `bg=matte` across every render surface; Admin pairing of a fill/key output pair on one box | An ATEM keys a lower third from a single dual-HDMI box with clean edges on soft shadows |
| **3: Tier 2 Player mode** | `--player` launch mode (full app, §9 Q4); local window managers driven by host assignment; URL content on players; HDMI mode reporting; confidence screenshots. No Google sign-in on players (§9 Q2) | A third-party URL and an animated package run on a remote N100 player at 1080p59.94 for a 2-hour soak; the same on a Pi 5 is measured and the frame rate recorded, not required to pass |
| **4: Headless host** | `--headless`; offscreen Slides; Linux x64 (and arm64) in CI | A host on a Linux server with no monitors drives 4 players for a full rehearsal |
| **5: Sync and devices** | Synchronised takes (§3.9); slice subscriptions (§3.6); the device protocol for non-browser outputs (§6) | Three players take one cue within one frame of each other on a LAN |
| **6: Sign-in and live Slides on players** | Per-player sign-in (§9 Q2), then live Google Slides on tier 2 players following the host's `slideIndex` | A tier 2 player signed in to its own Google session shows a deck with animations and stays in step with the host for a 2-hour soak |
| **Later: Main/backup hosts** | Not scheduled; see §9 Q5 for the proposed approach | Designed in its own spec first |

Each phase carries the repo's standing rules: tests first, and an Electron characterization test (`tests/setup/electron-mock.ts`) for any `src/main/**` file that imports Electron.

## 6. Non-browser output devices (phase 5, outline only)

The same pairing and token model should admit devices that aren't browsers: a 20×4 character LCD cue box on an ESP32, a Stream Deck strip, an LED-matrix ticker. They pair the same way (show a code on their own display), connect as `?player=1` with `tier: 'device'`, and receive a small, typed state slice instead of a URL.

The blocker is **prompter position**. Position today is in pixels of whichever display is reading it, so the same `offset` lands on different words at different font sizes, margins or `?font=` overrides. A device with no browser layout can't turn pixels into text. Fix: one designated **reference display** (the talent's main prompter) reports the character index under the reading marker about 4 times a second, and the host broadcasts `{ charIndex, charsPerSec }` for devices to interpolate. Specify this properly before phase 5.

The existing third-party prompter forward (`src/main/prompter/forward.ts`, `POST /api/state` with `scrolling`/`speed`/`font_size`/`script`) stays as it is for simple external prompter boxes. It's one-way and unauthenticated, and isn't the model for network players.

## 7. Acceptance (MVP = phases 0–1)

- [ ] A fresh tier 1 player shows a pairing code within 5 s of loading `/player/`; pairing needs the admin session and is refused under Show Lock.
- [ ] Device tokens are stored only as hashes; they never appear in URLs, logs or AppState.
- [ ] A paired player appears in the output selector for every content type, and in Companion variables (`player_<id>_status`, `player_<id>_showing`).
- [ ] Assignment, reassignment and unassignment take effect in under 250 ms on a LAN, with no blank frame on reassignment.
- [ ] A player that reboots or loses network resumes its assigned content on reconnect with no operator action.
- [ ] A revoked player is disconnected immediately and can't reconnect.
- [ ] A player that loses its host holds its last frame with no on-screen warning; with the per-output "black after N s" setting on, it goes to black after N s. Both recover to current state on reconnect.
- [ ] A tier 1 box with `?id=lectern` paired to host A, then to host B, appears as `lectern` on both, and a profile exported from A with `player:lectern:0` assignments works on B once the box is paired there.
- [ ] Pairing a second box with an id that's already paired is refused unless the operator picks Replace, which revokes the old token.
- [ ] A player over Tailscale works without any change to the IP allowlist.
- [ ] Assigning slides or a URL to a tier 1 player shows the fidelity warning from §3.8.
- [ ] The simulated 24-player load holds for 30 minutes with no growth in server memory beyond 10%.
- [ ] Show profile export contains assignments by `playerId`, and no tokens.

## 8. Out of scope

- NDI or SRT output from the host (spec 24 covers NDI for camera mode; video-over-IP outputs are a separate decision).
- Genlock, or frame-accurate sync between separate boxes.
- Audio on players.
- Players running their own content without a host (offline fallback). A player that loses its host holds its last frame by default, or goes to black after a configurable timeout (§3.4). It doesn't take over.
- Replacing the Director.

## 9. Decisions (answered by Tom, 2026-11-28)

1. **Last frame on disconnect: hold the last frame.** This is the default; going to black after N seconds is a per-output option. Detail in §3.4.
2. **Google session on players: sign-in will be needed, but not in the MVP.** Phases 0–3 have no Google sign-in on players. Slides on players are the host-side snapshot (§3.8). Per-player sign-in and live Slides are phase 6. The approach to sign-in (a remote admin view of the player's slides window, or something else) is decided when phase 6 is specced. Pushing the host's cookies to players stays ruled out.
3. **Player identity stays with the hardware, not the server.** `playerId` is generated and kept by the device and is the same on every host; tokens are per host. Detail in §3.3 and §3.4.
4. **Tier 2 is the full app in player mode.** Frame rates on a Pi 5 won't be great for intense graphics; the N100-class box is the recommendation for those (§4). A cut-down build is a possible later optimisation, not planned.
5. **Main and backup hosts: open, deferred out of phases 0–6.** Proposed approach, to be designed in its own spec:
   - A player can hold tokens for two hosts and keeps a socket open to both, so it's always hydrated from each.
   - It shows exactly one, the **active** host. Switching is **manual by default**: the operator presses "Make active" on the backup host (or a Companion button), and the backup tells its players to follow it. This mirrors the existing A/B slide-window swap, which is also an operator decision.
   - An optional automatic mode switches only after the active host has missed heartbeats for N seconds *and* the other host is healthy. It's off by default, because two hosts that can't see each other could both decide they're active (split brain).
   - Assignments come from each host's own show profile, so both hosts need the same profile loaded. Keeping them in sync is part of that spec.
