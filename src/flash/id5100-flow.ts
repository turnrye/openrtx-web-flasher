// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What the command line and the page both do with an Icom ID-5100 around the flashers:
 * send a running main unit to Icom's loader, tell a build's main-unit image from its head
 * image, and turn an EEPROM read into a backup and a backup back into an EEPROM image.
 */
import { isBundle, openBundle } from '../backup/bundle.ts';
import type { RadioBackup } from '../backup/types.ts';
import { fingerprintUnlessBlank } from '../bytes.ts';
import { msg } from '../i18n/index.ts';
import { ID5100_BAUD_RATE } from './id5100.ts';
import { calibrationOf, EEPROM_SIZE } from './id5100-eeprom.ts';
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
