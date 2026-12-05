# Spec 25: hardware test plan (human-run)

**Written:** 2026-12-05 · **Covers:** phases 0–1 (merged in #88) and phase 2 (PR #94)
**Rule:** only a human ticks these boxes. Agents can't run them: each one needs a real Pi, a real switcher, the production Mac mini or a real Google sign-in.

## The gates

| Gate | Tests | Unblocks |
|---|---|---|
| **G1: phases 0–1 on hardware** | H1–H9 | Treating phase 1 as done, and merging #94 with confidence. Phase 2 builds on the phase 1 pairing, session and socket path, so a phase 1 failure would also show up in phase 2. |
| **G2: phase 2 on hardware** | H10–H15 | Phases 3 and 4. Writing the measured bitrates into spec 25 §3.12. |

If a test fails, record what you saw (screenshot, time, host log line) in the result column and tell Claude. Don't fix it on the box; the fix goes through a PR.

Automated coverage you don't need to repeat: pairing, tokens, tickets, revoke, replay on reconnect, claims, profile round trips, the WebRTC signalling, and the stream fallback to the snapshot are all in the suite (`tests/players-*.test.ts`, `tests/player-*.test.ts`, `tests/webrtc-sources-*.test.ts`; 1839 tests on #94). The tests below are only the things a test can't reach.

## Setup (once)

- **Host:** the production Mac mini running a build of the branch under test (`main` for G1, PR #94's branch or `main` after merge for G2). Note its IP and port from Admin → System.
- **Player A (LAN):** Raspberry Pi 5, Raspberry Pi OS (64-bit), Chromium in kiosk mode with a persistent profile, per `docs/player-kiosk.md`:
  `chromium --kiosk --autoplay-policy=no-user-gesture-required --user-data-dir=/home/pi/pconair-player "http://HOST:PORT/player/?id=pi5-a"`
  Set the HDMI output to 1080p59.94.
- **Player B (VPN):** a laptop off the LAN (phone hotspot), on Tailscale, Chrome full screen at `http://<host tailscale IP>:PORT/player/?id=laptop-b`.
- **Switcher:** the ATEM, with Player A's HDMI into an input that has frame sync.
- Leave the host's **IP allowlist on**, with only the LAN range in it. Player B must work without adding its address (that's test H6).

## G1: phases 0–1

| # | Test | Steps | Pass when | Result |
|---|---|---|---|---|
| H1 | Pairing | Boot Player A. Within 5 s it shows a 6-digit code, the host name and `pi5-a`. Admin → Outputs → Pair player, enter the code, name it "Pi A". | It goes black (idle) and Admin shows it **online** with an RTT. With Show Lock on, pairing is refused. | ☐ |
| H2 | Assign each content type | From `/operator`, set the output for L3, a package (scorebug), stills and the prompter to `Pi A` in turn. Fire a lower third. | Each appears full screen on the Pi within about a quarter second of the click, with no blank frame between them. | ☐ |
| H3 | Player reboot | With L3 assigned, pull the Pi's power and plug it back in. | It comes back showing the lower third, with no pairing screen and no operator action. | ☐ |
| H4 | Host restart | Quit and relaunch PConAir on the Mac. | While the host is down the Pi **holds its last frame** with no warning on screen. When the host is back, the Pi resumes current state without anyone touching it. Admin's status goes offline → online. | ☐ |
| H5 | Network drop | Unplug the Pi's Ethernet for 30 s, then plug it back. | Same as H4: last frame held, then resumes. Status goes degraded/offline → online; Companion `player_pi5-a_status` follows. | ☐ |
| H6 | VPN player | Pair Player B over Tailscale. Assign it L3 and the prompter. | It works **without** changing the IP allowlist. Its address isn't visible in `/api/status`. | ☐ |
| H7 | Revoke | Admin → Outputs → revoke Player B. | Its screen returns to the pairing code at once, and it can't reconnect with its old token. Re-pair it afterwards. | ☐ |
| H8 | Replace | On a second browser, open `/player/?id=pi5-a` and try to pair it. | Refused (409, "already paired") unless you choose Replace; Replace kicks the Pi and the new box takes over. Re-pair the Pi afterwards. | ☐ |
| H9 | Load soak (phase 0) | From a LAN machine, against the Mac (see `docs/network-players.md` → Load check): `npx vite-node scripts/sim-players.ts --host http://HOST:PORT --players 24 --duration 30m --churn`. Pair limit: 20 per 10 min, so use `--save-tokens` and re-run with `--tokens`. Revoke the `sim-NN` players afterwards. | Ends with `RESULT: PASS`: state p95 under 100 ms, assign under 250 ms, heap growth under 10%. Paste the final summary here. | ☐ |
| H9b | Key from matte | On the ATEM: fill = `/render/l3?bg=black` on one output, key = `/render/l3?bg=matte` on another (two players, or two browser windows on a dual-HDMI box). Set up a luma key with the matte as the key source. | Clean edges on text and soft shadows. (A full key/fill pairing UI is phase 3; this only checks the matte itself.) | ☐ |

## G2: phase 2 (WebRTC)

Turn on `playerStreams.enabled` (it's on by default). In Admin, add `http://192.168.1.22:8900` to the approved WebRTC origins.

| # | Test | Steps | Pass when | Result |
|---|---|---|---|---|
| H10 | VDO.Ninja on the LAN | Send a camera from a phone to the .22 VDO.Ninja. In Admin save its **view** link as source "Cam 1". Assign it to Pi A. | Full-screen video on the Pi, no audio, no VDO.Ninja controls. Removing .22 from the approved list idles the output. | ☐ |
| H11 | VDO.Ninja public | Same with a `vdo.ninja` link, on Player B over Tailscale. | Plays. | ☐ |
| H12 | Slides stream on the LAN | Sign in to Google on the host, load a deck with builds and an embedded video. Assign Slides to Pi A. | The output shows the snapshot, then switches to live video without a blank frame. Builds and the video play. Slide text stays sharp. | ☐ |
| H13 | Slides 30-minute run + numbers | Leave H12 running 30 minutes, advancing slides now and then. On the Pi open `chrome://webrtc-internals` (or check Admin → Health → Host streams). | No freezes or reconnect loops. **Record**: bitrate on a static slide, peak on a build, during the embedded video; delay (clap or timecode on a slide, compare host vs Pi); dropped frames; host CPU. These replace the estimates in spec 25 §3.12. | ☐ |
| H14 | Slides stream over Tailscale | Repeat H12 on Player B. | Plays; record the same numbers. | ☐ |
| H15 | URL stream + macOS capture | Assign URL instance A (a logged-in site) to Pi A. Check that macOS didn't ask for Screen Recording permission and that it still works with the URL window hidden or minimised. | Plays. No permission prompt. | ☐ |

## Results

Record runs here (date, branch/commit, who, outcome, notes).

| Date | Commit | Gate | Outcome | Notes |
|---|---|---|---|---|
| | | | | |
