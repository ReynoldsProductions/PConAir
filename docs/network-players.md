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

- Each player has a **device token**: 32 random bytes, shown to the box once when it's paired. The host stores only a SHA-256 hash, in the app settings file (`app-settings.json`), **never in a show profile**. An exported profile carries assignments by player id and no credentials.
- The token goes in the WebSocket `Sec-WebSocket-Protocol` header (`pconair-player, tok.<token>`), never in a URL, so it doesn't end up in logs or app state.
- Each assigned page gets an **output ticket**, which lets that page's own `?render=1` socket in without the IP allowlist. A ticket stays valid while that assignment is current. It stops working when the output is reassigned or the player is revoked, and a ticket nobody uses expires after 60 s.
- Players over a VPN work **without widening the IP allowlist**. Without any credentials they can only reach the `/player/` shell and the pairing endpoints. To load render pages, the box exchanges its token for a player session cookie (`POST /api/players/session`, token in `X-PConAir-Player-Token`). That cookie opens only read-only render content: render pages, the prompter page, package renders and their assets, theme CSS, logos, media and slide thumbnails. It never opens operator, admin or control pages.

## Through the Cloudflare tunnel

Player sockets, ticketed render sockets, pairing and the session endpoint are **refused through the tunnel by default**. To allow them, an admin sets `allowPlayersViaTunnel: true` (`PATCH /api/app-settings`). A public hostname changes the threat model (spec 08 §1), so turn this on only when a remote player actually needs it. If a tunnel PIN is set, it still applies to HTTP requests.

## What the player socket can and can't do

The player socket carries only control and health messages (`hello`, `heartbeat`, `ready`, `error` in one direction, and `assign`, `heartbeat_ack`, `identify`, `reload`, `revoked` in the other). It never receives app state. Operator actions sent on it are ignored. Messages are size-capped (8 KB) and rate-capped, and any malformed message is dropped. A socket that keeps sending junk is closed. A stolen token can't drive anything. It can still read: the render socket a ticket opens receives full app state, exactly like any LAN `?render=1` or `?graphics=1` socket (spec 25 §3.11). Revoke a lost or stolen box right away.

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
