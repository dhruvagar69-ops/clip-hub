import { fileURLToPath } from 'node:url';
import type { Item } from '@cliphub/protocol';
import { ClientEngine } from './engine.js';

export interface TrayOptions {
  onQuit: () => void;
  onDisconnect?: () => void;
  onAutoApplyChange?: (on: boolean) => void;
  log?: (m: string) => void;
}

const SLOTS = 5;
const STATE_TEXT: Record<string, string> = {
  connecting: 'connecting...',
  online: 'connected',
  offline: 'hub not reachable, retrying',
  unpaired: 'not paired any more',
  stopped: 'stopped',
};

/** Windows ampersands would be read as menu shortcuts, and menu titles must be one short line. */
const label = (i: number, item: Item) => `${i + 1}. ${ClientEngine.preview(item).replace(/&/g, '\uFF06')}`;

/**
 * The notification-area icon: the last 5 items (click one to put it on this computer's clipboard and make it
 * the latest everywhere), a switch for pasting incoming copies automatically, pause, and quit.
 * Uses the optional "systray2" package. If it cannot start, this throws and the agent carries on without a tray.
 */
export async function createTray(engine: ClientEngine, opts: TrayOptions): Promise<{ close(): void }> {
  const mod: any = await import('systray2');
  const SysTray = mod.default?.default ?? mod.default ?? mod;
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const icon = fileURLToPath(new URL(`../assets/${iconFile}`, import.meta.url));

  const ids: (string | null)[] = Array(SLOTS).fill(null);
  const header: any = { title: 'Clip Hub: connecting...', tooltip: '', checked: false, enabled: false };
  const slots: any[] = Array.from({ length: SLOTS }, (_, i) => ({
    title: ' ',
    tooltip: 'Use this item here, and make it the latest on every device',
    checked: false,
    enabled: true,
    hidden: true,
    click: () => {
      const id = ids[i];
      if (id) engine.useItem(id).catch((e) => opts.log?.(`could not use that item: ${(e as Error).message}`));
    },
  }));
  const autoApply: any = {
    title: 'Paste incoming copies automatically',
    tooltip: 'When another device copies something, put it on this clipboard',
    checked: engine.autoApply,
    enabled: true,
    click: () => {
      engine.setAutoApply(!engine.autoApply);
      opts.onAutoApplyChange?.(engine.autoApply);
    },
  };
  const pause: any = {
    title: 'Pause sync',
    tooltip: 'Stop sending and receiving until you switch this off',
    checked: engine.paused,
    enabled: true,
    click: () => engine.setPaused(!engine.paused),
  };
  const disconnect: any = {
    title: 'Disconnect this computer',
    tooltip: 'Remove this computer from Clip Hub. Pairing is needed again to reconnect.',
    checked: false,
    enabled: true,
    click: () => opts.onDisconnect?.(),
  };
  const quit: any = { title: 'Quit Clip Hub', tooltip: '', checked: false, enabled: true, click: () => opts.onQuit() };

  const systray = new SysTray({
    menu: { icon, title: '', tooltip: 'Clip Hub', items: [header, SysTray.separator, ...slots, SysTray.separator, autoApply, pause, disconnect, quit] },
    debug: false,
    copyDir: false,
  });
  systray.onClick((action: any) => action.item?.click?.());
  await systray.ready();

  const push = (item: any) => systray.sendAction({ type: 'update-item', item });
  const refresh = () => {
    header.title = `Clip Hub: ${engine.paused ? 'paused' : (STATE_TEXT[engine.state] ?? engine.state)}${engine.pending ? ` (${engine.pending} waiting)` : ''}`;
    push(header);
    autoApply.checked = engine.autoApply;
    pause.checked = engine.paused;
    push(autoApply);
    push(pause);
  };
  const refreshRecent = (recent: Item[]) => {
    slots.forEach((slot, i) => {
      const item = recent[i];
      ids[i] = item?.id ?? null;
      const title = item ? label(i, item) : ' ';
      const hidden = !item;
      if (slot.title !== title || slot.hidden !== hidden) {
        slot.title = title;
        slot.hidden = hidden;
        push(slot);
      }
    });
  };
  engine.on('state', refresh);
  engine.on('paused', refresh);
  engine.on('autoApply', refresh);
  engine.on('sent', refresh);
  engine.on('recent', refreshRecent);
  refresh();
  refreshRecent(engine.recent);

  return { close: () => systray.kill(false) };
}
