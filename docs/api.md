# API (version 1)

JSON over HTTP, plus one WebSocket. Devices send `Authorization: Bearer <deviceToken>`; the WebSocket takes the
token as `?token=` because browsers cannot set headers on a WebSocket. Errors look like
`{"error": {"code": "...", "message": "..."}}`. The message shapes live in `packages/protocol/src/index.ts`.

| Method and path | Who | What |
|---|---|---|
| `GET /health`, `GET /health/ready` | anyone on the LAN | alive, and alive with a working database (503 when PostgreSQL is down) |
| `POST /v1/pair` | anyone on the LAN | `{name, platform, code}` or `{name, platform, token}` returns the device token |
| `GET /v1/me` | device | this device's name and mode |
| `DELETE /v1/me` | device | disconnect this device (any mode) |
| `GET /v1/items?limit=5` | receive | newest first. Also `offset`, `q` (search), `pinned`, `sinceSeq` (catch-up) |
| `POST /v1/items` | send | `{content, queuedMs?}`: `created`, `bumped` (old text moved to the top), `duplicate`, or `filed` (a queued copy older than the latest: history only) |
| `POST /v1/items/:id/use` | send | select an old item: it becomes the latest |
| `PATCH /v1/items/:id` | send | `{pinned}` |
| `POST /v1/items/delete` | send | `{ids}` (1 to 200): delete exactly these, returns `{deleted}` |
| `DELETE /v1/items/:id`, `DELETE /v1/items` | send | delete one, or clear everything unpinned (`?includePinned=true` for all) |
| `GET /v1/ws?token=` | receive | events: `hello`, `item`, `item.updated`, `item.deleted`, `resync`, `heartbeat` (every 15 s, with the newest `seq`) |
| `POST /v1/admin/pairing`, `GET/PATCH/DELETE /v1/admin/devices` | **hub computer only** | pairing sessions, device list, modes, revoke |

## Rules worth knowing

- **Device modes:** `SYNC`, `SEND_ONLY`, `RECEIVE_ONLY`, `DISABLED`. A mode change or revoke applies to open sockets immediately.
- **Admin endpoints** answer only requests that come from the hub computer itself, with a loopback host name and no foreign `Origin`.
- **Every request** must come from a private LAN address and use an IP address or the computer's own name as the host
  (this blocks DNS-rebinding attacks).
- **`seq`:** every new copy and every re-copy takes the next number. A client that reconnects asks for `sinceSeq=<last seen>`.
- **History limits:** at most 100 unpinned items, and unpinned items unused for 15 days are deleted. Pinned items are never
  deleted. Change the limits with `MAX_ITEMS` and `RETENTION_DAYS`.
