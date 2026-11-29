# Tier 1 player kiosk setup

A tier 1 network output is any browser pointed at the host's `/player/` page (spec 25 §3.2). Use it for a Raspberry Pi 5, an Intel N100 mini PC, a spare laptop or a smart-TV browser feeding a switcher, a confidence monitor or a lobby screen.

## Kiosk URL

```
http://<host>:<port>/player/?id=<playerId>
```

| Param | Values | Default | Meaning |
|---|---|---|---|
| `id` | lowercase slug, 1-32 chars of `a-z 0-9 -`, not starting or ending with `-` | host generates one | Device-owned player id. Keep it in the kiosk URL so the same box is the same player on every host it pairs with. Without it, the shell shows the host-assigned id beside the code with a hint to add `?id=<id>`. |
| `idle` | `black`, `slate`, `code` | `black` | Look when nothing is assigned. `black` is the default because an unassigned player may be live on the switcher. `slate` shows the player id. `code` shows a fresh pairing code. |
| `lost` + `lostAfter` | `lost=black`, `lostAfter=<seconds>` | off | Go to black this many seconds after the host connection drops. Default is to hold the last frame with no warning on screen. Returns to current content on reconnect. |

## First boot and pairing

1. Open the kiosk URL. The screen shows a 6-digit code, the host name and the player id.
2. On the host: Admin -> Outputs -> Pair player, enter the code and name the player. This needs an admin session and is refused under Show Lock.
3. The shell stores its device token in `localStorage` (cookie fallback), keyed by player id, connects, and goes idle (black) until assigned. Codes last 10 minutes; the page requests a new one when one expires.
4. Revoking the player in Admin sends the shell back to the pairing screen.

The token lives in the browser profile. Keep the profile (`--user-data-dir`) persistent across reboots or the box will need pairing again.

## Chromium flags (spec §4)

```
chromium --kiosk --autoplay-policy=no-user-gesture-required \
  --user-data-dir=/home/kiosk/player-profile \
  --enable-gpu-rasterization --ignore-gpu-blocklist \
  --noerrdialogs --disable-infobars --disable-session-crashed-bubble \
  --disable-features=Translate --overscroll-history-navigation=0 \
  "http://HOST:PORT/player/?id=lectern"
```

- Output at 1920x1080. Set the display mode to **1080p59.94** to match the show standard; tier 1 can only report the frame rate it measures (shown in the output selector), not set the mode.
- Turn off screen blanking and power saving (`xset s off -dpms`, or the desktop's equivalent).
- Auto-start the command from a systemd user unit or the desktop session autostart, with a restart-on-exit loop.
- The page hides the cursor and scrollbars itself.
- Players are not genlocked: feed switcher inputs that have frame sync.

## Behaviour notes

- The shell only ever frames same-origin PConAir pages (render pages, package renders, the prompter display). Third-party URLs are never framed.
- On reassignment the new page loads in a hidden frame and is swapped in when it posts `pconair:ready` (about 8 s timeout, then it swaps anyway and reports an error), so a reassignment never flashes blank.
- Assignments are not cached on the player. After a reconnect the host replays them. Reconnect backoff is capped at 5 s.
- Pages in the frame open their own render socket with an output ticket (`?ticket=`), so the host IP allowlist does not need widening for players.
- Stream and WebRTC assignments (phase 2) are not supported yet: the shell goes idle and reports an error.
