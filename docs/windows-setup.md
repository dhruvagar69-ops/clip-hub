# Windows 11 setup

About 20 minutes. You need a Windows 11 laptop for the hub, and optionally a phone on the same Wi-Fi.

## 1. Install the prerequisites

- **Node.js 22 or newer** (the LTS installer from nodejs.org). Check with `node -v`.
- **PostgreSQL** (the Windows installer from postgresql.org). Keep port 5432, choose a password for the `postgres`
  superuser and write it down. Skip Stack Builder at the end. Do **not** open port 5432 in the firewall.

## 2. Create the database and user

Open **SQL Shell (psql)**, press Enter at each prompt, type the `postgres` password, then run (choose your own password,
letters and digits only):

```sql
CREATE ROLE cliphub LOGIN PASSWORD 'choose-a-password';
CREATE DATABASE cliphub OWNER cliphub;
\q
```

If the role already exists, use `ALTER ROLE cliphub WITH LOGIN PASSWORD '...';` instead of `CREATE ROLE`.

## 3. Get the code and install

```powershell
git clone <this repository's URL> clip-hub
cd clip-hub
npm install
```

Warnings about install scripts and the audit summary are expected. If PowerShell says "running scripts is disabled", run
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once. Avoid cloning into a OneDrive-synced folder.

## 4. Start the hub

```powershell
$env:DATABASE_URL = "postgres://cliphub:choose-a-password@127.0.0.1:5432/cliphub"
npm run dev
```

You should see `applied migrations: 001_init.sql` and `listening on port 8765`. Windows Firewall asks about Node.js:
allow it on **Private networks only**, and make sure your Wi-Fi is set to the Private profile. Keep this window open.

## 5. Pair the laptop and start the agent

In a second PowerShell window in the same folder:

```powershell
npm run agent -- pair --local
npm run agent -- doctor
npm run agent -- run
```

`doctor` should report `Clipboard mode: fast (Windows sequence number)` and `secret-clip detection: on`.
`run` starts syncing and shows a tray icon (look under the **^** arrow near the clock). Keep that window open.

## 6. Connect a phone

On the laptop open `http://127.0.0.1:8765`, click **Add a phone**, and scan the QR code with the phone's camera
(same Wi-Fi). The page opens on the phone and pairs by itself. Tap an item to copy it; paste into the box to send.

## Every day

Set `DATABASE_URL` again (or save it once with
`[Environment]::SetEnvironmentVariable('DATABASE_URL','postgres://...','User')`), run `npm run dev`, then
`npm run agent -- run`. Keep the laptop awake, because syncing stops while it sleeps. Use **Pause sync** in the tray
menu before copying secrets.

## Troubleshooting

| Problem | Fix |
|---|---|
| `cannot reach PostgreSQL` | Start the `postgresql-x64-…` service in `services.msc`. |
| `password authentication failed` | The password in `DATABASE_URL` is not the one set in step 2. Run `ALTER ROLE cliphub WITH LOGIN PASSWORD '...'`. |
| `permission denied to create extension` | In SQL Shell run `\c cliphub` then `CREATE EXTENSION pg_trgm;` as `postgres`. |
| `Port 8765 is already in use` | Set `$env:PORT = "8766"` before `npm run dev`, and use `--port 8766` with `pair --local`. |
| Agent says `This device was removed on the hub` | It was disconnected (dashboard button or tray menu). Run `npm run agent -- pair --local`, then `run` again. |
| Paired but nothing syncs | `pair` only pairs. Start the agent with `npm run agent -- run`. |
| No tray icon | Check under **^**, or run `npm run agent -- run --no-tray`. Syncing works without it. |
| The phone cannot open the page | Open `http://<laptop IP>:8765/health` on the phone. If that fails: firewall (Private networks), Wi-Fi profile, or a router that isolates devices. |
