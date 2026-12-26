# Architecture and reliability design

Goal: a clipboard hub that keeps working through sleep, Wi-Fi drops, restarts and database hiccups,
and never loses or corrupts history.

## Principles

1. **PostgreSQL is the single source of truth, and the hub is its only writer.** Clients are replicas.
2. **Events are hints; catch-up is the truth.** A WebSocket event may be missed, so every client can
   rebuild its state from the database by `seq` (every new copy and every re-copy gets the next number).
   Delivery is at-least-once, and every operation is safe to repeat.
3. **Everything is idempotent.** Same text is one item (hash). Repeating a copy, use, pin or delete changes nothing new.
4. **Fail soft.** Database down: the hub answers 503 `db_unavailable`, keeps its sockets, stays alive,
   and recovers by itself when PostgreSQL returns (verified by stopping PostgreSQL under a running hub).
5. **Crash-only.** Anything unexpected exits the process and the supervisor restarts it. That is safe
   because all state is in PostgreSQL and clients catch up.
6. **Layers, enforced by a test.** History and device logic import nothing about HTTP, WebSocket or SQL.

```
        protocol (shared message shapes, limits, mode rules)
              |                               |
     SERVER CORE                         CLIENT CORE (per platform)
  history.ts, devices.ts                 sync loop, outbox, echo guard
              |                               |
  ports.ts (interfaces)                 adapters: Windows clipboard,
              |                         Android clipboard/service, network
  adapters: pgStore.ts (PostgreSQL),
  hub.ts (HTTP + WebSocket)
```

The hub never touches an OS clipboard. Each client does.

## Failure modes

| Failure | What happens | What recovers it |
|---|---|---|
| Laptop asleep or off | Sync stops, history is safe. Clients show "hub offline" and queue copies. | Keep the laptop awake on AC, start the hub at logon. Clients flush the outbox and catch up. |
| Hub process crashes | Sockets drop. | Supervisor restarts it. Clients reconnect with backoff and catch up. |
| PostgreSQL stops or restarts | 503 `db_unavailable`, `/health/ready` is 503, sockets stay open. | Automatic. The pool reconnects and nothing was half-written. |
| Wi-Fi drop or network switch | Sockets may be half dead. | Client watchdog (no heartbeat for 45 s) reconnects. The hub pings and closes dead sockets, and a device that reconnects replaces its oldest socket (cap 3). |
| A client misses an event | Its state is behind. | The heartbeat (every 15 s) carries the newest `seq`. If it is ahead of the client's, the client catches up. |
| Echo (two devices bounce a clip) | Would loop forever. | The hub ignores a copy that is already the latest item, and clients ignore their own clips and the text they just wrote. |
| Two hubs start together | Race on the schema. | Migrations run under a PostgreSQL advisory lock. A second hub on the same port exits with a clear message. |
| Huge or hostile input | Memory or CPU abuse. | 500 KB clip limit, 512 KB body limit, 16 KB WebSocket message limit, LAN-only, pairing lockout. |
| Clock differences between devices | Wrong ordering. | The hub's clock and `seq` decide order. |
| Pin or delete while a client is offline | `sinceSeq` does not report these. | Clients cache only a small recent window and replace it on reconnect. Full history is always read from the hub. |
| Laptop IP changes | Clients cannot find the hub. | Give it a fixed IP. Clients never switch hubs by themselves (anyone can advertise `_cliphub._tcp`), they ask the user to re-pair. |

## Client contract (Windows, Android, any future client)

1. **State:** `lastSeenSeq`, a recent-items cache (at most 50), and an outbox (at most 20 items).
2. **Connect:** `GET /v1/me` (mode), open `/v1/ws`, compare `hello.seq` with `lastSeenSeq`, then call
   `GET /v1/items?sinceSeq=` until it returns nothing, and refetch the recent window.
3. **Watchdog:** if nothing arrives for `CLIENT_SILENCE_MS` (45 s), close the socket and reconnect.
   Backoff 1 s to 15 s with random jitter, reset after 30 s of stable connection.
4. **Send:** `POST /v1/items`. On a network error, 5xx or 503, keep it in the outbox and retry with backoff
   (safe, because sends are idempotent). Do not retry 401 (unpaired, stop), 403 (mode forbids it), or 413 (too big, drop).
5. **Echo guard:** never send text you just wrote to the clipboard, and ignore events from your own `deviceId`.
6. **Wake, resume and network change:** reconnect immediately instead of waiting for the watchdog.
7. **Privacy:** never log clip text, skip clips marked sensitive, and do not upload the clipboard that existed at startup.
8. **One instance per device.**

Every client should be tested for: killing the socket mid-session, the hub being down while copying (outbox
flushes afterwards), and a copy made on another device while it was offline (picked up by catch-up).

## How the Windows agent meets the client contract

| Contract rule | Where | Test |
|---|---|---|
| State, recent cache, bounded outbox | `engine.ts`, `outbox.ts` | outbox tests, "copies made while the hub is down..." |
| Connect, then catch up by `seq` | `engine.catchUp` | "a copy missed while the socket was away is caught up" |
| Heartbeat watchdog, backoff with jitter | `engine.runSocket`, `connectLoop` | "a silent hub is detected by the watchdog" |
| Retry only what is retryable, never 401/403/413 | `engine.flush` | database outage and mode tests |
| Echo guard (single use, 3 s) | `engine.consumeSent`, `lastText` | "copying quickly in a row never flips the clipboard" |
| Reconnect now on wake or network change | not yet (it reconnects within the backoff, at most 15 s) | |
| No clip text in logs, no secrets, nothing uploaded at startup | `engine.observe`, `clipboard/windows.ts` | startup and sensitive tests |
| One instance per device | `lock.ts` | lock test |

## Running it on Windows 11 (the Task Scheduler recipe below is untested)

- Install PostgreSQL as a service set to start automatically. Back it up on a schedule with `pg_dump`.
- Keep the laptop awake while plugged in: `powercfg /change standby-timeout-ac 0`.
- Start the hub at logon and restart it if it exits. With Task Scheduler (PowerShell):

  ```powershell
  [Environment]::SetEnvironmentVariable('DATABASE_URL', 'postgres://cliphub:PASSWORD@localhost:5432/cliphub', 'User')
  $a = New-ScheduledTaskAction -Execute 'node.exe' -Argument '--import tsx src/main.ts' -WorkingDirectory 'C:\path\to\cliphub\packages\server'
  $t = New-ScheduledTaskTrigger -AtLogOn
  $s = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName 'ClipHub' -Action $a -Trigger $t -Settings $s
  ```
- Allow Node.js through the firewall on Private networks only, and give the laptop a fixed IP in the router.
- `GET /health` says the process is alive, and `GET /health/ready` also checks the database.

## Known gaps

- A slow client is not cut off when its send buffer grows (low risk with 500 KB clips on a home network).
- No general rate limiting, only the pairing lockout. No TLS yet, so use a trusted network.
- The Windows service recipe and mDNS are untested on a real Windows machine and network.
