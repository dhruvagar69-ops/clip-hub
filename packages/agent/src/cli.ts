import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createSystemClipboard } from './clipboard/system.js';
import { configDir, defaultDeviceName, deleteConfig, loadConfig, platformName, saveConfig, type AgentConfig } from './config.js';
import { ClientEngine } from './engine.js';
import { HubApi, HubApiError, NetworkError } from './hubApi.js';
import { acquireLock } from './lock.js';
import { parsePairTarget } from './pairing.js';

const HELP = `Clip Hub agent (Windows / Linux)

  npm run agent -- pair <cliphub://pair?...>     pair using the link the hub prints (npm run pair on the hub computer)
  npm run agent -- pair <ip[:port]> <code>       pair with a typed 6-digit code
  npm run agent -- pair --local                  pair this computer when it is the hub computer itself
  npm run agent -- run [--no-tray]               keep this computer's clipboard in sync
  npm run agent -- status                        the hub's view of this device and the recent items
  npm run agent -- doctor                        check clipboard access, the tray and the hub
  npm run agent -- autoapply on|off              paste incoming copies automatically, or only list them
  npm run agent -- unpair                        disconnect this computer from the hub and forget the pairing

Options: --name "My PC" (device name when pairing)   --port 8765 (with --local)
`;

const stamp = () => new Date().toTimeString().slice(0, 8);
const say = (m: string) => console.log(`${stamp()}  ${m}`);
const fail = (m: string) => (console.error(m), 1);

const toEngineConfig = (c: AgentConfig) => ({ host: c.host, port: c.port, deviceToken: c.deviceToken, deviceId: c.deviceId, hubId: c.hubId, autoApply: c.autoApply });

async function cmdPair(args: string[], v: { name?: string; local?: boolean; port?: string }) {
  const name = (v.name ?? defaultDeviceName()).slice(0, 40);
  let target: { host: string; port: number; token?: string; code?: string };
  try {
    if (v.local) {
      const port = Number(v.port) || 8765;
      target = { host: '127.0.0.1', port, token: await HubApi.localPairingToken(port) };
    } else {
      const t = parsePairTarget(args);
      if (!t) return fail('Usage: npm run agent -- pair <cliphub://pair?...>  or  pair <ip[:port]> <code>  or  pair --local');
      target = t;
    }
    const api = new HubApi(target);
    if (!(await api.alive())) return fail(`No Clip Hub answering at ${api.base}. Same Wi-Fi? Is the hub running?`);
    const res = await HubApi.pair(target, { name, platform: platformName(), ...(target.token ? { token: target.token } : { code: target.code }) });
    saveConfig({ host: target.host, port: target.port, hubId: res.hubId, hubName: res.hubName, deviceId: res.deviceId, deviceToken: res.deviceToken, deviceName: name, autoApply: true });
    say(`Paired with "${res.hubName}" as "${name}" (mode ${res.mode}). Settings are in ${configDir()}`);
    return 0;
  } catch (e) {
    if (e instanceof HubApiError && e.code === 'bad_pairing') return fail('Wrong or expired code. Create a new one on the hub computer with: npm run pair');
    if (e instanceof HubApiError && e.code === 'pairing_locked') return fail('Too many wrong attempts. Wait 30 seconds, then create a new code.');
    if (e instanceof NetworkError) return fail(`Could not reach the hub: ${e.message}`);
    return fail(`Pairing failed: ${(e as Error).message}`);
  }
}

async function cmdRun(v: { 'no-tray'?: boolean }) {
  const cfg = loadConfig();
  if (!cfg) return fail('Not paired yet. Run: npm run agent -- pair <link or ip:port code>');
  const lock = acquireLock(configDir());
  if (!lock.ok) return fail(`Clip Hub agent is already running (process ${lock.heldBy}).`);

  const { port: clipboard, mode } = await createSystemClipboard(say);
  const engine = new ClientEngine(toEngineConfig(cfg), { clipboard });
  engine.on('state', (s) => say(`Hub connection: ${s}`));
  engine.on('mode', (m) => say(`This device's mode is now ${m}`));
  engine.on('sent', (i) => say(`Sent a copy (${i.length} characters)`));
  engine.on('received', (i) => say(`Received a copy from ${i.from} (${i.length} characters)`));
  engine.on('log', say);

  let tray: { close(): void } | undefined;
  let quitting = false;
  const quit = async (code = 0) => {
    if (quitting) return;
    quitting = true;
    tray?.close();
    await engine.stop();
    lock.release();
    process.exit(code);
  };
  let disconnecting = false;
  engine.on('unpaired', () => {
    if (disconnecting) return; // we asked for this ourselves
    console.error('This device was removed on the hub. Pair again with: npm run agent -- pair ...');
    void quit(2);
  });
  const disconnect = async () => {
    disconnecting = true;
    let removed = true;
    try {
      await engine.api.disconnect();
    } catch (e) {
      removed = e instanceof HubApiError && e.status === 401; // already gone counts as removed
    }
    deleteConfig();
    say(removed ? 'Disconnected this computer from the hub and forgot the pairing.' : 'Forgot the pairing, but the hub could not be reached, so it may still list this computer. Remove it in the dashboard.');
    await quit(0);
  };
  process.once('SIGINT', () => void quit());
  process.once('SIGTERM', () => void quit());

  say(`Clip Hub agent for "${cfg.hubName}" (${cfg.host}:${cfg.port}), clipboard mode: ${mode}`);
  await engine.start();
  if (!v['no-tray']) {
    try {
      const { createTray } = await import('./tray.js');
      tray = await createTray(engine, {
        onQuit: () => void quit(),
        onDisconnect: () => void disconnect(),
        onAutoApplyChange: (on) => saveConfig({ ...cfg, autoApply: on }),
        log: say,
      });
      say('Tray icon ready. Use it to pick recent items, pause, or quit.');
    } catch (e) {
      say(`Running without a tray icon (${(e as Error).message}). Press Ctrl+C to stop.`);
    }
  } else {
    say('Running without a tray icon. Press Ctrl+C to stop.');
  }
  return new Promise<number>(() => {}); // runs until quit() exits the process
}

async function cmdStatus() {
  const cfg = loadConfig();
  if (!cfg) return fail('Not paired.');
  const api = new HubApi({ host: cfg.host, port: cfg.port, token: cfg.deviceToken });
  console.log(`Hub:      ${cfg.hubName} at ${cfg.host}:${cfg.port}\nDevice:   ${cfg.deviceName}\nAuto-paste incoming copies: ${cfg.autoApply ? 'on' : 'off'}`);
  try {
    const me = await api.me();
    console.log(`Mode:     ${me.mode}`);
    const { items } = await api.list({ limit: 5 });
    console.log(items.length ? 'Recent:' : 'Recent:   (nothing yet)');
    items.forEach((it, i) => console.log(`  ${i + 1}. ${ClientEngine.preview(it, 60)}   [${it.sourceDeviceName}]`));
    return 0;
  } catch (e) {
    if (e instanceof HubApiError && e.status === 401) return fail('The hub no longer knows this device. Pair again.');
    return fail(`Hub not reachable: ${(e as Error).message}`);
  }
}

async function cmdDoctor() {
  console.log(`Node ${process.version} on ${process.platform}`);
  if (process.platform === 'linux') console.log(`Session: ${process.env.XDG_SESSION_TYPE ?? 'unknown'}  WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY ?? '-'}  DISPLAY=${process.env.DISPLAY ?? '-'}`);
  try {
    const { port, mode } = await createSystemClipboard((m) => console.log(`  note: ${m}`));
    console.log(`Clipboard mode: ${mode === 'windows-fast' ? 'fast (Windows sequence number)' : 'polling (reads the clipboard on a timer)'}`);
    if (port.changeToken) console.log(`  change counter now: ${port.changeToken()}`);
    if (port.isSensitive) console.log(`  secret-clip detection: on (currently ${port.isSensitive() ? 'a secret clip is on the clipboard' : 'nothing secret'})`);
    else console.log('  secret-clip detection: not available on this system, so password-manager clips are NOT filtered');
    const before = await port.read();
    const probe = `cliphub-doctor-${Date.now()}`;
    await port.write(probe);
    const back = ((await port.read()) ?? '').trim();
    if (before !== null) await port.write(before);
    console.log(back === probe ? 'Clipboard read/write: OK' : `Clipboard read/write: wrote a value but read back ${JSON.stringify(back.slice(0, 30))}`);
  } catch (e) {
    console.log(`Clipboard: FAILED, ${(e as Error).message.split('\n')[0]}`);
  }
  try {
    await import('systray2');
    console.log('Tray library: installed (not started by doctor)');
  } catch {
    console.log('Tray library: not available, the agent will run without a tray icon');
  }
  const cfg = loadConfig();
  if (!cfg) return console.log('Not paired yet'), 0;
  const api = new HubApi({ host: cfg.host, port: cfg.port, token: cfg.deviceToken });
  console.log(`Paired with ${cfg.hubName} at ${cfg.host}:${cfg.port}, hub answers: ${(await api.alive()) ? 'yes' : 'NO'}`);
  try {
    console.log(`Mode on the hub: ${(await api.me()).mode}`);
  } catch (e) {
    console.log(`Hub check: ${(e as Error).message}`);
  }
  return 0;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { name: { type: 'string' }, local: { type: 'boolean' }, port: { type: 'string' }, 'no-tray': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) return console.log(HELP), cmd ? 0 : 0;
  switch (cmd) {
    case 'pair':
      return cmdPair(rest, values);
    case 'run':
      return cmdRun(values);
    case 'status':
      return cmdStatus();
    case 'doctor':
      return cmdDoctor();
    case 'autoapply': {
      const cfg = loadConfig();
      if (!cfg) return fail('Not paired.');
      if (rest[0] !== 'on' && rest[0] !== 'off') return fail('Usage: npm run agent -- autoapply on|off');
      saveConfig({ ...cfg, autoApply: rest[0] === 'on' });
      say(`Paste incoming copies automatically: ${rest[0]}`);
      return 0;
    }
    case 'unpair': {
      const cfg = loadConfig();
      let removed = false;
      if (cfg) {
        try {
          await new HubApi({ host: cfg.host, port: cfg.port, token: cfg.deviceToken }).disconnect();
          removed = true;
        } catch (e) {
          removed = e instanceof HubApiError && e.status === 401; // the hub had already removed it
        }
      }
      deleteConfig();
      console.log(removed ? 'Disconnected from the hub and forgot the pairing on this computer.' : 'Forgot the pairing on this computer, but the hub could not be reached, so it may still list this device. Remove it in the dashboard.');
      return 0;
    }
    default:
      console.log(HELP);
      return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code ?? 0),
    (e) => (console.error(e), process.exit(1)),
  );
}
