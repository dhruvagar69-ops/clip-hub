import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AgentConfig {
  host: string;
  port: number;
  hubId: string;
  hubName: string;
  deviceId: string;
  deviceToken: string;
  deviceName: string;
  autoApply: boolean;
}

export function configDir(): string {
  if (process.env.CLIPHUB_HOME) return process.env.CLIPHUB_HOME;
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'ClipHub');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'cliphub');
}

const file = (dir: string) => path.join(dir, 'agent.json');

export function loadConfig(dir = configDir()): AgentConfig | null {
  try {
    return { autoApply: true, ...JSON.parse(fs.readFileSync(file(dir), 'utf8')) };
  } catch {
    return null;
  }
}

/** Holds this device's token: owner-only on Linux, and inside the per-user %APPDATA% folder on Windows. */
export function saveConfig(cfg: AgentConfig, dir = configDir()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file(dir)); // replaces an existing file on Windows too
}

export const deleteConfig = (dir = configDir()) => fs.rmSync(file(dir), { force: true });

export function defaultDeviceName(): string {
  const os_ = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[process.platform as string] ?? process.platform;
  return `${os.hostname()} (${os_})`.slice(0, 40);
}

export const platformName = () => ({ win32: 'windows', linux: 'linux', darwin: 'macos' }[process.platform as string] ?? 'other') as 'windows' | 'linux' | 'macos' | 'other';
