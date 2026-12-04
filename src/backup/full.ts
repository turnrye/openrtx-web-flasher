// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The full backup (docs/full-backup.md): today's read through the original firmware,
 * saved on its own at once; then OpenRTX flashed, and the radio's memories read through
 * it over rtxlink; all of it in one bundle. The page and the command line each say what
 * the user does between the steps and pick the devices (`FullHost`); what happens in
 * between is here.
 */
import { flashDevice, type backupDevice, type PickedDevice } from '../flash/run.ts';
import { FlashError, type FlashContext, type Segment } from '../flash/types.ts';
import type { Radio } from '../radios.ts';
import { openRtxReadFor, readThroughOpenRtx } from './openrtx.ts';
import { isAlready, type AlreadyBackedUp, type Known, type RadioBackup } from './types.ts';

/** The steps of a full backup, in order; the user does something with the radio before each. */
export type FullStep =
  /** Today's read, in the radio's backup mode. */
  | 'read'
  /** OpenRTX written through the bootloader: flashing mode. */
  | 'flash'
  /** The read through OpenRTX: the radio restarted, running it. */
  | 'dump';

/** The OpenRTX build flashed between the two reads. */
export interface OpenRtxImage {
  /** What the user knows it as: "v0.4.5", "CI build of my-branch"... */
  label: string;
  data: Uint8Array;
  /** Written in the same run, as `flashDevice` takes them. */
  also: Segment[];
}

/** What the page or the command line does for the runner. */
export interface FullHost {
  ctx: FlashContext;
  /**
   * Tells the user what to do with the radio before `step`, waits for them, and picks
   * the device: the radio's own for 'read' and 'flash', OpenRTX's serial port for 'dump'.
   */
  connect(step: FullStep): Promise<PickedDevice>;
  /** Today's read of the picked device: `backupDevice`, or a stand-in in tests. */
  read: typeof backupDevice;
  /** Called with the first read as soon as it is done, before anything is flashed: it is saved on its own. */
  saveFirst(read: RadioBackup): Promise<void>;
  /** Asked as soon as the radio's ID is known; true ends the read there. */
  known?: Known;
  /** How much of a simulated radio to read. */
  size?: number;
}

/** Whether `radio` can be read through OpenRTX after its first read. */
export function hasFullBackup(radio: Radio): boolean {
  return openRtxReadFor(radio.id) !== null;
}

/** The steps a full backup of `radio` takes. */
export function stepsFor(radio: Radio): FullStep[] {
  return hasFullBackup(radio) ? ['read', 'flash', 'dump'] : ['read'];
}

/**
 * Runs a full backup of `radio` from `from` on: 'dump' when the radio already runs an
 * OpenRTX that can be read. Without `image`, or for a radio OpenRTX cannot be read on,
 * it is today's read. Returns what was read; step 1's backup has been handed to
 * `saveFirst` by then.
 */
export async function runFull(
  radio: Radio,
  host: FullHost,
  image: OpenRtxImage | null,
  from: FullStep = 'read',
): Promise<RadioBackup | AlreadyBackedUp> {
  const full = hasFullBackup(radio);
  if (from !== 'read' && !full) throw new FlashError(`The ${radio.name} cannot be read through OpenRTX yet.`);
  if (from === 'flash' && !image) throw new FlashError('No OpenRTX build was given to flash.');

  let first: RadioBackup | null = null;
  if (from === 'read') {
    const read = await host.read(radio, await host.connect('read'), host.ctx, host.size, host.known);
    if (isAlready(read) || !full || !image) return read;
    first = read;
    await host.saveFirst(first);
  }
  if (image && from !== 'dump') {
    const picked = await host.connect('flash');
    host.ctx.log(`Flashing ${image.label} (${image.data.length} bytes)`);
    await flashDevice(radio, picked, image.data, host.ctx, null, image.also);
  }
  const port = await host.connect('dump');
  if (port.api !== 'serial') throw new FlashError('OpenRTX is read over its serial port.');
  const read = await readThroughOpenRtx(port.device, radio.id, first, host.ctx);
  if (image && first) {
    read.notes.push(
      `Flashed ${image.label} in place of the original firmware` +
        (first.firmware ? ` (${first.firmware}).` : '.') +
        ' To go back, flash the closest original firmware you can find, then restore the memories.',
    );
  }
  return read;
}
