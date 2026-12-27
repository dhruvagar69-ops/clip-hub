# Clip Hub agent (Windows 11, also Linux)

A plain Node program (no Electron) that keeps this computer's clipboard in sync with the hub. It runs in the
background with an optional notification-area icon: the last 5 copied items, click one to use it here and make
it the latest on every device, plus a switch to paste incoming copies automatically, pause, and quit.

It follows the client contract in `../../docs/architecture.md`: an outbox for copies made while the hub is down,
catch-up after every reconnect, a heartbeat watchdog, reconnect with backoff and jitter, and no echoes.

## Set up on Windows 11

1. `npm install` in the repo root (Node 22 or newer). The native pieces (`koffi`, the tray helper) ship prebuilt, so no compiler is needed.
2. On the hub laptop, start the hub (`npm run dev`) and make a pairing code: `npm run pair`.
3. Pair this computer. On the hub laptop itself: `npm run agent -- pair --local`. On another computer, paste the link
   the hub printed, or type the address and code:

   ```
   npm run agent -- pair "cliphub://pair?host=192.168.1.20&port=8765&token=..."
   npm run agent -- pair 192.168.1.20:8765 123456
   ```
4. `npm run agent -- doctor`. On Windows it should report **fast (Windows sequence number)** and
   **secret-clip detection: on**. If it says polling instead, the agent still works, it just reads the clipboard on a timer.
5. `npm run agent -- run` starts syncing, with the tray icon. `run --no-tray` runs in the console only.

Other commands: `status` (the hub's view of this device and the recent items), `autoapply on|off`, `unpair`.

### Start at login (not yet tested on Windows)

Create `ClipHubAgent.vbs` (it hides the console window) and put a shortcut to it in the folder opened by `shell:startup`:

```vbs
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\path\to\cliphub"
sh.Run "cmd /c npm run agent -- run", 0, False
```

## How it behaves

- **Starts without the hub.** If the hub is off or the laptop is asleep it shows "hub not reachable" and keeps retrying.
- **Copies are never lost to a short outage.** They wait in a memory-only outbox (20 items, 1 hour) and are sent in order once the hub answers.
  If the agent exits during an outage, the waiting copies are gone, because clipboard text is deliberately not written to disk.
- **Won't surprise you.** What was on the clipboard at startup is not uploaded. Clips marked secret by a password manager are never sent (Windows).
  Whatever was copied while paused is not uploaded afterwards.
- **Only a fresh copy is pasted over your clipboard** (made in the last 60 seconds) when it reconnects. Older ones just show in the tray list.
- **One agent per computer.** A second one refuses to start. A lock left by a crash is taken over.
- **If this device is removed on the hub,** the agent says so and exits with code 2.

## Tested, and not

Tested here (Linux, real PostgreSQL, the real hub, a real X11 clipboard through clipboardy, the real CLI as a separate process):
pairing three ways, sync both directions with Unicode, no echo duplicates, hub restart with queued copies, database outage,
missed events, silent hub (watchdog), modes, revoke, Ctrl+C and SIGTERM shutdown, single instance. 33 agent tests.

**Not tested on a real Windows machine:** the Win32 calls (change counter and secret-format check, declared through koffi in
`src/clipboard/windows.ts`), clipboardy's PowerShell path, and the tray icon (`systray2` runs a small bundled helper program;
it has a single maintainer and no release in about a year, so the agent is built to run fine without it).
`npm run agent -- doctor` checks the Windows pieces on your machine and says exactly what failed.

On Linux there is no secret-clip detection, and on GNOME/Wayland clipboard reading in the background may not work (if it fails, try without `wl-clipboard` installed so that `xsel` is used through XWayland, or log in with "Ubuntu on Xorg"). Windows is the supported target.

## Layout

```
src/engine.ts          the client core (outbox, catch-up, watchdog, echo guard), no OS code
src/clipboard/         windows.ts (fast path), system.ts (picks one), memory.ts (tests)
src/hubApi.ts          the hub's HTTP API, typed with the shared protocol
src/tray.ts            optional notification-area icon
src/cli.ts             pair | run | status | doctor | autoapply | unpair
```
