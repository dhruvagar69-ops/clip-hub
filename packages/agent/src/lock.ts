import fs from 'node:fs';
import path from 'node:path';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // exists, but belongs to someone else
  }
};

/** One agent per device: a lock file holding the running process id. A leftover file from a crash is taken over. */
export function acquireLock(dir: string, pid = process.pid): { ok: true; release(): void } | { ok: false; heldBy: number } {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'agent.lock');
  try {
    const other = Number(fs.readFileSync(file, 'utf8'));
    if (other && other !== pid && alive(other)) return { ok: false, heldBy: other };
  } catch {}
  fs.writeFileSync(file, String(pid));
  return {
    ok: true,
    release() {
      try {
        if (Number(fs.readFileSync(file, 'utf8')) === pid) fs.rmSync(file, { force: true });
      } catch {}
    },
  };
}
