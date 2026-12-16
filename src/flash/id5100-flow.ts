// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What the command line and the page both do with an Icom ID-5100 around the flashers:
 * send a running main unit to Icom's loader, tell a build's main-unit image from its head
 * image, and turn an EEPROM read into a backup and a backup back into an EEPROM image.
 * And the page's actions, one per command of the command line's `id5100`, in the same
 * order of steps (`runId5100`).
 */
import { isBundle, openBundle } from '../backup/bundle.ts';
import type { RadioBackup } from '../backup/types.ts';
import { fingerprintUnlessBlank } from '../bytes.ts';
import type { Id5100Ports } from '../drivers/id5100-serial.ts';
import { msg } from '../i18n/index.ts';
import {
  flashId5100Head,
  flashId5100Main,
  headImage,
  headProblems,
  ID5100_BAUD_RATE,
  mainImage,
  mainProblems,
  readId5100Versions,
  type HeadEntry,
  type HeadRoute,
  type Id5100Stock,
  type Id5100Versions,
} from './id5100.ts';
import {
  calibrationOf,
  EEPROM_SIZE,
  initEeprom,
  readEeprom,
  restoreEeprom,
  waitForOpenRtx,
} from './id5100-eeprom.ts';
import { withSerial } from './serial.ts';
import { flashError, type FlashContext } from './types.ts';

/** The radio, as a backup names it. */
export const ID5100 = { id: 'id5100', name: 'Icom ID-5100' };

/**
 * What sends the main unit to Icom's loader first: nothing, a CAT command to the running
 * OpenRTX, or a [DATA] break held through a restart.
 */
export type MainEntry = 'none' | 'cat' | 'break';

/** How long the break stays on after the person says the radio is plugged in again. */
export const BREAK_HOLD_MS = 2000;

/**
 * Sends OpenRTX's CAT 'LD;' over the [DATA] line: the running firmware resets itself into
 * Icom's loader, the same handoff its console 'bootloader' command makes. The radio's own
 * CAT answers it, so this needs no break and no restart -- but only a main unit that runs
 * OpenRTX knows the command. Takes a closed port.
 */
export async function catIntoLoader(port: SerialPort, ctx: FlashContext): Promise<void> {
  await withSerial(port, { baudRate: ID5100_BAUD_RATE }, async (_input, output) => {
    await output.write(new TextEncoder().encode('LD;'));
    return null;
  });
  await ctx.sleep(2000); // the watchdog reset and the loader's start
}

/**
 * Holds the [DATA] line in break while the person restarts the radio, then lets go.
 * OpenRTX's startup checks for that before any of its own code runs and starts Icom's
 * loader, so this reaches a main unit whose OpenRTX hangs. `restarted` is asked while the
 * break is held: true once the radio was plugged in again, false to stop. Takes a closed
 * port; false when the person stopped.
 */
export async function breakIntoLoader(
  port: SerialPort,
  ctx: FlashContext,
  restarted: () => Promise<boolean>,
): Promise<boolean> {
  await port.open({ baudRate: ID5100_BAUD_RATE });
  let held = false;
  let go: boolean;
  try {
    await port.setSignals({ break: true });
    held = true;
    go = await restarted();
    if (go) await ctx.sleep(BREAK_HOLD_MS);
  } finally {
    if (held) await port.setSignals({ break: false });
    await port.close();
  }
  return go;
}

/** A file name without its folder, in lower case. */
function baseName(name: string): string {
  return name.split('/').pop()!.toLowerCase();
}

/**
 * The main-unit and head images among a build's files, by OpenRTX's names for them:
 * openrtx_id5100_main…bin and openrtx_id5100_head…bin. Of the main unit's, the
 * application area alone (_app.bin) is preferred: the boot block comes from Icom's
 * updater either way, and the 1 MB image (_full.bin) must carry exactly that one.
 */
export function id5100Files<F extends { name: string }>(files: readonly F[]): { main?: F; head?: F } {
  const bins = files.filter((f) => baseName(f.name).endsWith('.bin'));
  const mains = bins.filter((f) => baseName(f.name).startsWith('openrtx_id5100_main'));
  const app = mains.find((f) => baseName(f.name).endsWith('_app.bin'));
  const full = mains.find((f) => baseName(f.name).endsWith('_full.bin'));
  return {
    main: app ?? mains.find((f) => f !== full) ?? full,
    head: bins.find((f) => baseName(f.name).startsWith('openrtx_id5100_head')),
  };
}

/** What a backup of the main unit's EEPROM holds, ready for makeBundle with source 'openrtx-firmware'. */
export async function eepromBackup(eeprom: Uint8Array, simulated: boolean): Promise<RadioBackup> {
  const radioId = await fingerprintUnlessBlank(calibrationOf(eeprom));
  return {
    radioId,
    idKind: radioId ? 'fingerprint' : null,
    parts: [
      {
        file: 'eeprom.bin',
        kind: 'eeprom',
        address: 0,
        data: eeprom,
        complete: true,
        note: 'M24M02 on the main unit, 0x00000-0x3FFFF; Icom calibration at 0x3FB80 (588 bytes).',
      },
    ],
    notes: ['Read twice through OpenRTX on the main unit; both reads were the same.'],
    ...(simulated ? { simulated: true } : {}),
  };
}

/** The error for a file that holds no ID-5100 EEPROM. */
function notEeprom(): Error {
  return flashError(msg('This is not a backup of an ID-5100’s EEPROM.'));
}

/**
 * The EEPROM image of a backup zip, or of a raw 256 KB file. A backup read from a
 * simulated radio is only taken `forSimulated`, which takes any backup's EEPROM.
 */
export async function eepromOf(data: Uint8Array, forSimulated: boolean): Promise<Uint8Array> {
  if (!isBundle(data)) {
    if (data.length === EEPROM_SIZE) return data;
    throw notEeprom();
  }
  const { manifest, parts } = await openBundle(data);
  const part = parts.find((p) => p.kind === 'eeprom');
  if (forSimulated) {
    if (!part) throw notEeprom();
    return part.data;
  }
  if (manifest.simulated) {
    throw flashError(msg('This backup is of a simulated radio. It is only written to a simulated one.'));
  }
  if (manifest.radio !== ID5100.id || part?.data.length !== EEPROM_SIZE) throw notEeprom();
  return part.data;
}

/** What the page can do with an ID-5100: the command line's `id5100` actions. */
export type Id5100Action =
  /** `install`: the main unit, then its EEPROM backed up and set up for OpenRTX. */
  | 'install'
  | 'flash-main'
  | 'flash-head'
  /** `restore-stock main` and `restore-stock head`: Icom's firmware from the updater. */
  | 'stock-main'
  | 'stock-head'
  | 'versions'
  /** The main unit's EEPROM, through OpenRTX. */
  | 'backup'
  | 'restore-backup'
  | 'eeinit';

/** True for the actions that write the main unit's flash. */
export function writesMain(action: Id5100Action): boolean {
  return action === 'install' || action === 'flash-main' || action === 'stock-main';
}

/** True for the actions that write the head's flash. */
export function writesHead(action: Id5100Action): boolean {
  return action === 'flash-head' || action === 'stock-head';
}

/** One action as the person set it up. */
export interface Id5100Job {
  action: Id5100Action;
  /** Connect and run the loader's checks only, erasing nothing (`--check`); for the flash actions but `install`. */
  checkOnly: boolean;
  /** What sends the main unit to Icom's loader, for the actions that write it. */
  mainEntry: MainEntry;
  /** How the head is reached, for the actions that write it. */
  headRoute: HeadRoute;
  /** What sends the head to its loader over its cable. */
  headEntry: HeadEntry;
  /** Icom's images and RAM flashers, for the actions that write a flash. */
  stock: Id5100Stock | null;
  /** The file to write for `install`, `flash-main` and `flash-head`, as it was given. */
  image: Uint8Array | null;
  /** The EEPROM image for `restore-backup` and `eeinit`. */
  eeprom: Uint8Array | null;
}

/** What `runId5100` needs from whoever runs it. */
export interface Id5100Hooks {
  ctx: FlashContext;
  ports: Id5100Ports;
  /** Asked while the [DATA] line is held in break: true once the radio was restarted, false to stop. */
  restarted: () => Promise<boolean>;
  /**
   * `install` read the EEPROM: keep it as a backup before anything else. Resolves to
   * whether to set the EEPROM up for OpenRTX now.
   */
  backedUp: (eeprom: Uint8Array) => Promise<boolean>;
}

/** How an action ended. */
export type Id5100Outcome =
  /** The person stopped while the break was held: nothing was sent. */
  | { kind: 'stopped' }
  /** The loader accepted the image; nothing was erased. */
  | { kind: 'checked' }
  | { kind: 'written' }
  /** `install`: written and backed up; `setUp` when the EEPROM was set up as well. */
  | { kind: 'installed'; setUp: boolean }
  | { kind: 'versions'; versions: Id5100Versions }
  | { kind: 'backed-up'; eeprom: Uint8Array }
  | { kind: 'restored'; lines: number }
  | { kind: 'set-up' };

/** What is missing from `job` for its action, as a FlashError; nothing is sent then. */
function needed<T>(value: T | null): T {
  if (value === null)
    throw flashError(msg('Something this needs is missing. Nothing was sent to the radio.'));
  return value;
}

/** Throws the first of `problems` (English that `msg()` marked) as a FlashError, when there is one. */
function refuse(problems: string[]): void {
  if (problems.length > 0) throw flashError(problems[0]);
}

/**
 * Runs one action on the radio, step by step as the command line's `id5100` does:
 * `install` flashes the main unit, waits for OpenRTX, reads the EEPROM twice and hands
 * it to `hooks.backedUp` before it is set up for OpenRTX. An image Icom's loader or boot
 * block would not take is refused before a port is asked for. Throws FlashError (WrongRadioError for a backup of
 * another radio).
 */
export async function runId5100(job: Id5100Job, hooks: Id5100Hooks): Promise<Id5100Outcome> {
  const { ctx, ports } = hooks;
  const { action } = job;
  if (writesMain(action)) {
    const stock = needed(job.stock);
    const image = mainImage(action === 'stock-main' ? stock.main : needed(job.image), stock.main);
    refuse(mainProblems(image, stock.main));
    const port = await ports.main();
    if (job.mainEntry === 'cat') {
      await catIntoLoader(port, ctx);
      ctx.log('CAT LD; sent: OpenRTX resets into Icom’s loader');
    }
    if (job.mainEntry === 'break') {
      ctx.log('The [DATA] line is held in break');
      if (!(await breakIntoLoader(port, ctx, hooks.restarted))) {
        ctx.log('Stopped before anything was sent');
        return { kind: 'stopped' };
      }
      ctx.log('Break released: OpenRTX’s startup hands over to Icom’s loader');
    }
    const checkOnly = job.checkOnly && action !== 'install';
    await flashId5100Main(port, image, stock, ctx, { checkOnly });
    if (checkOnly) return { kind: 'checked' };
    if (action !== 'install') return { kind: 'written' };
    await waitForOpenRtx(port, ctx);
    const eeprom = await readEeprom(port, ctx, true);
    if (!(await hooks.backedUp(eeprom))) return { kind: 'installed', setUp: false };
    await initEeprom(port, eeprom, ctx);
    return { kind: 'installed', setUp: true };
  }
  if (writesHead(action)) {
    const stock = needed(job.stock);
    const image = headImage(action === 'stock-head' ? stock.head : needed(job.image), stock.head);
    refuse(headProblems(image, stock.head));
    const viaMain = job.headRoute === 'main';
    const port = viaMain ? await ports.main() : await ports.head(job.headEntry);
    await flashId5100Head(port, image, stock, job.headRoute, viaMain ? 'none' : job.headEntry, ctx, {
      checkOnly: job.checkOnly,
    });
    return { kind: job.checkOnly ? 'checked' : 'written' };
  }
  const port = await ports.main();
  switch (action) {
    case 'versions':
      return { kind: 'versions', versions: await readId5100Versions(port) };
    case 'backup':
      return { kind: 'backed-up', eeprom: await readEeprom(port, ctx, true) };
    case 'restore-backup':
      return { kind: 'restored', lines: await restoreEeprom(port, needed(job.eeprom), ctx) };
    default:
      await initEeprom(port, needed(job.eeprom), ctx);
      return { kind: 'set-up' };
  }
}
