# Clip Hub

A LAN-only clipboard sync for your own devices. Copy on one device, paste on another, and keep a searchable
history, with no cloud account. A Windows laptop runs the hub, and your other computers and phones connect to it over
the home Wi-Fi.

<p align="center">
  <img src="docs/images/phone.png" alt="Clip Hub on a phone: the latest copy on a clipboard board, a box to send text, search, and the history" width="300">
  &nbsp;&nbsp;
  <img src="docs/images/dashboard.png" alt="Clip Hub dashboard on the laptop: history, a QR code to add a phone, and connected devices with Disconnect buttons" width="300">
</p>

## What it does

- **Copy here, paste there.** Copy on any connected device and the others get it near-instantly. Pick any older item
  from the history to use it again: it moves to the top without creating a duplicate.
- **Clean up in bulk.** Select items, or select all, and delete them after a confirmation.
- **One history on your laptop**, stored in PostgreSQL, with search. It keeps the newest 100 unpinned items for up to
  15 days (configurable), and pinned items are never deleted.
- **Phones need no app.** The hub serves a web page: scan the QR code on the laptop's dashboard and the phone is paired.
- **Windows agent** with a tray icon: it watches the clipboard in the background, lists the last 5 items, and can
  pause, switch off auto-paste, or disconnect. Clips marked secret by a password manager are never sent.
- **Control over devices.** Per-device modes (send only, receive only, disabled), and a Disconnect button on every
  device. Only the laptop can remove other devices.

## How it works

```
 Phone (browser page) --+
 Windows agent ---------+-- home Wi-Fi --> Hub (Node.js)  -->  PostgreSQL
 Other computers -------+                  HTTP + WebSocket
                                           history manager, device manager
```

The hub never touches an operating-system clipboard. Each client watches and writes its own.

Design decisions worth a look (details in [docs/architecture.md](docs/architecture.md)):

- **One statement decides what a copy is.** A single `INSERT ... ON CONFLICT DO UPDATE ... WHERE` handles a new
  copy, a re-copy of old text, and a repeat of the latest item (which stops two devices echoing a clip back and forth).
- **Events are hints, catching up is the truth.** Every copy and re-copy takes the next `seq` number. A client that
  reconnects, or sees a newer `seq` in a heartbeat, asks for everything after the last one it saw.
- **Built to survive trouble.** Copies made while the hub is unreachable wait in an outbox and are sent in order
  afterwards. A silent connection is detected by a heartbeat watchdog. Stopping PostgreSQL under a running hub makes it
  answer 503 and recover by itself when the database returns.
- **Layers enforced by a test.** The history and device logic cannot import HTTP, WebSocket or SQL code.
- **Security basics.** LAN addresses only, device tokens stored as hashes, one-time pairing codes with lockout,
  Host and Origin checks against DNS-rebinding, and clipboard text always rendered as text, never as HTML.

## Tech stack

Node.js 22, TypeScript, Fastify, `ws`, PostgreSQL 16+ (`pg`, `pg_trgm`), zod (shared protocol), the Windows clipboard
sequence number through `koffi`, `systray2` for the tray icon, and a plain JavaScript web page. Tests use `node:test`
and jsdom. CI is a GitHub Actions workflow with a PostgreSQL service.

## Quick start (Windows 11)

Full steps and troubleshooting are in [docs/windows-setup.md](docs/windows-setup.md). With Node 22+ and PostgreSQL
installed and a `cliphub` database created:

```powershell
npm install
$env:DATABASE_URL = "postgres://cliphub:<password>@127.0.0.1:5432/cliphub"
npm run dev                       # the hub; leave it running
```

In a second window:

```powershell
npm run agent -- pair --local     # pair this laptop
npm run agent -- run              # start syncing, with the tray icon
```

Then open `http://127.0.0.1:8765`, click **Add a phone**, and scan the QR code.

## Tests

Automated tests run against a real PostgreSQL. They wipe the database they are given, so they refuse to run unless its
name ends in `_test`:

```powershell
$env:TEST_DATABASE_URL = "postgres://cliphub:<password>@127.0.0.1:5432/cliphub_test"
npm test
npm run typecheck
```

They cover pairing, access rules, dedupe and re-copy, search, retention, catch-up, WebSocket events, device modes and
disconnecting, a database outage, hub restarts with queued copies, missed events, silent connections, the web page
(in jsdom), and the layering rules.

## Status

Verified by hand on Windows 11 with an Android phone's browser: hub, agent, tray menu, QR pairing, copying between
devices, re-copy from the history, and disconnecting devices.

Not done yet:

- **A native Android app.** Phones use the web page. Android does not let a web page read the clipboard in the
  background, so sending from a phone means pasting into the page.
- **TLS.** Traffic is plain HTTP, so use it only on a network you trust.
- Rate limiting beyond the pairing lockout, images and files, and automatic discovery over mDNS (written, but not
  tested on a real network).
- Linux and macOS: the agent's logic is tested on Linux, but it cannot detect secret clips there, and only Windows is
  supported.

## Documentation

- [Windows 11 setup](docs/windows-setup.md)
- [Architecture and reliability design](docs/architecture.md), including the rules every client follows
- [API reference](docs/api.md)
- [Windows agent](packages/agent/README.md)

## Acknowledgements

The idea of a clipboard hub on the local network, with pairing codes and per-device modes, was inspired by
[Sahilll15/clip-hub](https://github.com/Sahilll15/clip-hub) (MIT), which runs its hub on an Android phone. This project
is a separate implementation with a laptop hub, Node.js and PostgreSQL.

## License

[MIT](LICENSE)
