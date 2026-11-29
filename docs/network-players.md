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
