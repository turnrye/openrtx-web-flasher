// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Puts the Connect Systems files back on a CS7000-M17 Plus in robot mode: the DMR
 * firmware in the main firmware slot, and the strings, pictures and fonts that firmware
 * reads from the memory chip. These are the files Connect Systems publishes for its
 * Factory Tool, loaded the way the Factory Tool loads them. OpenRTX needs the DMR
 * firmware too: it runs that firmware's voice codec where it lies.
 *
 * The frames are those of cs7000-robot.ts, with the stock commands (0x05xx) and the
 * stock table. A session is one connect, every file in turn, and one commit, after
 * which the bootloader restarts and leaves robot mode; so several files go in one
 * session, in the Factory Tool's order (firmware, fonts, strings, pictures).
 *
 * Where each file goes and how it is packed comes from Connect Systems' bootloader
 * B7.06 and the Factory Tool (FlashBurn.exe), read from their machine code; the
 * addresses below are theirs. imostlylurk's cs7000plus_flasher.py
 * (https://github.com/imostlylurk/cs7000plus_flasher, Apache-2.0) found the same from the
 * USB traffic, and its tables are copied here.
 *
 * Never written here: the bootloader (.boot), because a bootloader that fails to write
 * leaves a radio nothing but a debug probe can bring back, and reset defaults (.rdbx),
 * which replace the radio's settings and channels and erase parts of the chip's first
 * 128 KB, where the factory calibration is.
 */
import { hexSpaced } from '../bytes.ts';
import {
  ACCEPTED,
  checkConnected,
  fromHex,
  ROBOT_BLOCK,
  RobotLink,
  robotFrame,
  scramble,
} from './cs7000-robot.ts';
import { FlashError, type FlashContext } from './types.ts';
import { UsbStorage } from './usb-storage.ts';

/** Commands of a stock session. */
export const StockCommand = {
  CONNECT: 0x054c,
  /** A block of the DMR firmware, for the main slot. */
  FIRMWARE: 0x0542,
  COMMIT: 0x0544,
  FONTS: 0x0512,
  STRINGS: 0x0522,
  PICTURES: 0x0523,
} as const;

/**
 * The table frames of a stock session are XORed with, and the one a Connect Systems
 * firmware file's images are XORed with.
 */
export const STOCK_TABLE = fromHex(
  '2d3342454447484a4b4d4e375137545657595a5d5c5e60616264656667686a6b' +
    '7f7e287e7e1d2b7e7d7d7d7c7c7b7b7a2b3c78773c763c7530733a71703a6e6d' +
    '6c6b6a67686665646261605e5d5c5a596c6d6e706f7172737475757677787879' +
    '7a7a7b2b7b7c7d7d7d307e307e307e7e5756545153504e4d4b4a484745444241' +
    '3f3d3c393a3736343331302e2d2b2a282725242122201e1d1c1a191817161413' +
    '123c100e0f0d0c0b0a09090807063a0504040302030201010100000000000000' +
    '0000000000000000000101020203030404050607060809090a0b0c0d0e0f1011' +
    '12132e171618191a1c1d1e202122242527282a2d2b2e303133343637393a3c3d',
);
/** The table a picture packet (.pic) is XORed with in the file; the radio stores it unscrambled. */
export const PICTURE_TABLE = fromHex(
  '3f4142444547484a4b4d4e505153545657595a5c5d5e60616264656667686a6b' +
    '6c6d6e6f7071727374757576777878797a7a7b7b7c7c7d7d7d7e7e7e7e7e7e7e' +
    '7f7e7e7e7e7e7e7e7d7d7d7c7c7b7b7a7a7978787776757574737271706f6e6d' +
    '6c6b6a68676665646261605e5d5c5a595756545351504e4d4b4a484745444241' +
    '3f3d3c3a393736343331302e2d2b2a282725242221201e1d1c1a191817161413' +
    '1211100f0e0d0c0b0a0909080706060504040303020201010100000000000000' +
    '0000000000000000000101020203030404050606070809090a0b0c0d0e0f1011' +
    '121314161718191a1c1d1e202122242527282a2b2d2e303133343637393a3c3d',
);

/** Where the main firmware slot, which holds the DMR firmware, is in the chip's flash. */
export const MAIN_SLOT = 0x08020000;
/** The seven 128 KB sectors the bootloader erases for it (B7.06, 0x0800BA24). */
export const MAIN_SLOT_SIZE = 0xe0000;

/** What a Connect Systems file is. */
export type StockKind = 'firmware' | 'fonts' | 'strings' | 'pictures';

/** A Connect Systems file, checked and unpacked, ready to send. */
export interface StockFile {
  kind: StockKind;
  name: string;
  /**
   * What is sent. For the DMR firmware: its images, one per kind of radio, of which the
   * bootloader's answer to the connect picks one. Otherwise one image.
   */
  images: Uint8Array[];
}

/** Per kind: its command, where the bootloader puts it, how much room there is, and its name. */
const KINDS: Record<StockKind, { command: number; room: number; what: string; where: string }> = {
  // The main slot: B7.06 writes it straight into flash (0x0800BAB8).
  firmware: {
    command: StockCommand.FIRMWARE,
    room: MAIN_SLOT_SIZE,
    what: 'DMR firmware',
    where: 'the main firmware slot',
  },
  // B7.06 writes each block at the base plus 2048 × its number (0x0800B60C), up to the next one.
  fonts: { command: StockCommand.FONTS, room: 0x200000, what: 'fonts', where: 'the memory chip at 0x300000' },
  strings: {
    command: StockCommand.STRINGS,
    room: 0x100000,
    what: 'strings',
    where: 'the memory chip at 0x500000',
  },
  pictures: {
    command: StockCommand.PICTURES,
    room: 0x700000,
    what: 'pictures',
    where: 'the memory chip at 0x700000',
  },
};
/** The order the Factory Tool sends them in, which is the order of its tick boxes. */
const ORDER: StockKind[] = ['firmware', 'fonts', 'strings', 'pictures'];

/** A Connect Systems firmware or bootloader file: a 128-byte header, the images, two bytes. */
const HEADER = 0x80;
const TRAILER = 2;
/** Header byte 2 of a firmware file: its images are in a list (FlashBurn, 0x0040FEE0). */
const FIRMWARE_LIST = 0x0d;
/** Header byte 3 of a bootloader file. */
const BOOTLOADER_FILE = 0x03;
/** Header byte 0x6F: the radio and slot a firmware file is for. */
const PLATFORM = 0x6f;
const PLATFORM_DMR = 0x18;
const PLATFORM_OPENRTX = 0x19;
/** Header offset of the little-endian size of what follows the header. */
const PAYLOAD_SIZE = 0x14;
/** At most this many images in a firmware file's list (FlashBurn, 0x0040FEED). */
const MAX_IMAGES = 4;
/** The RAM the stack of a firmware for this radio starts in: the H743's AXI SRAM. */
const AXI_SRAM = 0x24000000;
const AXI_SRAM_SIZE = 0x80000;

/** A little-endian 32-bit value. */
function u32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

/** `name`'s extension, lower case, with its dot. */
function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

/** Nothing was sent: `why`. */
function refuse(name: string, why: string): never {
  throw new FlashError(`${name}: ${why} Nothing was sent to the radio.`);
}

/** The images of a Connect Systems firmware file, checked to be DMR firmware for the main slot. */
function firmwareImages(name: string, bytes: Uint8Array): Uint8Array[] {
  const size = bytes.length >= HEADER ? u32(bytes, PAYLOAD_SIZE) : -1;
  if (size < 0 || HEADER + size + TRAILER !== bytes.length) {
    refuse(name, 'the size in its header does not match the file. It may be damaged.');
  }
  const list = scramble(bytes.subarray(HEADER, HEADER + size), STOCK_TABLE);
  const images: Uint8Array[] = [];
  for (let at = 0; at + 4 <= list.length && images.length < MAX_IMAGES;) {
    const length = u32(list, at);
    if (length === 0 || at + 4 + length > list.length) break;
    images.push(list.slice(at + 4, at + 4 + length));
    at += 4 + length;
  }
  if (images.length === 0) refuse(name, 'it holds no firmware image. It may be damaged.');
  for (const image of images) {
    const stack = image.length >= 8 ? u32(image, 0) : 0;
    const reset = image.length >= 8 ? u32(image, 4) : 0;
    if (
      image.length > MAIN_SLOT_SIZE ||
      stack <= AXI_SRAM ||
      stack > AXI_SRAM + AXI_SRAM_SIZE ||
      reset < MAIN_SLOT ||
      reset >= MAIN_SLOT + MAIN_SLOT_SIZE
    ) {
      refuse(name, "its firmware is not built for the radio's main firmware slot.");
    }
  }
  return images;
}

/**
 * Checks that `bytes`, the file called `name`, is a Connect Systems file this tool
 * writes, and unpacks it. Throws a FlashError, before anything is sent, for anything
 * else, the bootloader and reset defaults among them.
 */
export function parseStockFile(name: string, bytes: Uint8Array): StockFile {
  const ext = extension(name);
  const head = (n: number) => Array.from(bytes.subarray(0, n), (b) => String.fromCharCode(b)).join('');
  const sized = bytes.length >= 8 && u32(bytes, 4) === bytes.length;
  if (ext === '.boot' || ext === '.fbboot' || (bytes.length >= HEADER && bytes[3] === BOOTLOADER_FILE)) {
    refuse(
      name,
      'this is a bootloader. This tool never writes one: a bootloader that fails to write leaves the ' +
        'radio unable to start or to enter robot mode.',
    );
  }
  if (ext === '.rdbx' || ext === '.rdb') {
    refuse(
      name,
      "reset defaults replace all of the radio's settings and channels, and erase parts of the memory " +
        'chip next to the factory calibration. This tool does not write them.',
    );
  }
  if (ext === '.bin' && bytes.length >= HEADER && bytes[2] === FIRMWARE_LIST) {
    if (bytes[PLATFORM] === PLATFORM_OPENRTX) {
      refuse(name, 'this is OpenRTX packed for the Factory Tool. Give this tool the .dfu file of the build.');
    }
    if (bytes[PLATFORM] !== PLATFORM_DMR) {
      refuse(
        name,
        `this firmware is for another radio (platform ${hexSpaced(bytes.subarray(PLATFORM, PLATFORM + 1))}).`,
      );
    }
    return { kind: 'firmware', name, images: firmwareImages(name, bytes) };
  }
  if (ext === '.lang' && head(2) === 'FR' && sized) return { kind: 'strings', name, images: [bytes] };
  if (ext === '.mpack' && head(3) === 'UFL' && sized) return { kind: 'fonts', name, images: [bytes] };
  if (ext === '.pic' && bytes.length >= 4) {
    const pictures = scramble(bytes, PICTURE_TABLE);
    const count = pictures[0] | (pictures[1] << 8);
    if (count > 0 && count < 0x400) return { kind: 'pictures', name, images: [pictures] };
  }
  return refuse(
    name,
    'this is not a Connect Systems file this tool writes: the DMR firmware (.bin), strings (.lang), ' +
      'pictures (.pic) or fonts (.mpack).',
  );
}

/** Checks `files` as one session: one of each kind at most, each fitting its place. */
export function checkStockSession(files: StockFile[]): StockFile[] {
  if (files.length === 0) throw new FlashError('There is nothing to write.');
  for (const kind of ORDER) {
    if (files.filter((f) => f.kind === kind).length > 1) {
      throw new FlashError(`Give one ${KINDS[kind].what} file at a time. Nothing was sent to the radio.`);
    }
  }
  for (const file of files) {
    if (file.images.some((image) => image.length > KINDS[file.kind].room)) {
      refuse(file.name, `it is larger than the room for ${KINDS[file.kind].what} on the radio.`);
    }
  }
  return ORDER.flatMap((kind) => files.filter((f) => f.kind === kind));
}

/** The data frame for block `index` of `image`, in the clear; `tag` only for the firmware. */
function blockFrame(command: number, image: Uint8Array, index: number, tag: number | null): Uint8Array {
  const head = tag === null ? 8 : 9;
  const payload = new Uint8Array(head + ROBOT_BLOCK).fill(0xff);
  const view = new DataView(payload.buffer);
  let at = 0;
  if (tag !== null) payload[at++] = tag;
  view.setUint16(at, index);
  view.setUint32(at + 2, image.length);
  view.setUint16(at + 6, ROBOT_BLOCK);
  payload.set(image.subarray(index * ROBOT_BLOCK, (index + 1) * ROBOT_BLOCK), head);
  return robotFrame(command, payload);
}

/** What the radio answers a block of `kind` with when it took it (B7.06, 0x0800C07E for the others). */
const RESOURCE_ACCEPTED = 0x01;

/**
 * Writes `files`, Connect Systems files from parseStockFile, to a radio in robot mode in
 * one session. Nothing can be read back in this mode, so the radio's word for every
 * block is all the checking there is.
 */
export async function flashCs7000Stock(dev: USBDevice, files: StockFile[], ctx: FlashContext): Promise<void> {
  const session = checkStockSession(files);
  const firmware = session.find((f) => f.kind === 'firmware');
  // Only the firmware's size is known before the radio picks its image; they are all alike so far.
  const total = session.reduce((sum, f) => sum + Math.max(...f.images.map((i) => i.length)), 0);
  ctx.progress({ phase: 'connect', done: 0, total });
  const storage = await UsbStorage.open(dev);
  try {
    const link = new RobotLink(storage, ctx, STOCK_TABLE);
    // The second byte is what the Factory Tool has at hand: 2 when the firmware comes
    // first, 0 otherwise (FlashBurn, 0x0040FFD4). The bootloader does not read it.
    const connect = Uint8Array.of(0x01, firmware ? 0x02 : 0x00, 0xff);
    const answer = await link.exchange(robotFrame(StockCommand.CONNECT, connect), 'the connect request');
    const state = checkConnected(answer);
    ctx.log(`Connected to the radio's bootloader (it answered ${hexSpaced(answer)}).`);

    let done = 0;
    let unusual = 0;
    const note = (what: string, got: Uint8Array, usual: number) => {
      if (got[0] === usual) return;
      if (unusual++ === 0) {
        ctx.log(
          `The radio answered ${what} with ${hexSpaced(got) || 'nothing'}, not the usual ${hexSpaced(Uint8Array.of(usual))}.`,
        );
      }
    };
    ctx.progress({ phase: 'write', done, total });
    for (const file of session) {
      const { command, what, where } = KINDS[file.kind];
      let image = file.images[0];
      let tag: number | null = null;
      if (file.kind === 'firmware') {
        // The Factory Tool sends image (high half − 2), tagged with the high half and 2
        // (FlashBurn, 0x00409AB8 and 0x00409B75); the bootloader goes by the low half.
        const variant = state >> 4;
        const picked = file.images[variant - 2];
        if (!picked) {
          throw new FlashError(
            `${file.name} has no image for this radio (its bootloader answered ${hexSpaced(answer)}). ` +
              'Nothing was written.',
          );
        }
        image = picked;
        tag = (variant << 4) | 2;
      }
      const blocks = Math.ceil(image.length / ROBOT_BLOCK);
      ctx.log(`Writing ${file.name}, the ${what}: ${image.length} bytes to ${where} in ${blocks} blocks.`);
      for (let index = 0; index < blocks; index++) {
        const at = `block ${index + 1} of ${blocks} of the ${what}`;
        const got = await link.exchange(blockFrame(command, image, index, tag), at);
        note(at, got, tag === null ? RESOURCE_ACCEPTED : ACCEPTED);
        ctx.progress({
          phase: 'write',
          done: done + Math.min((index + 1) * ROBOT_BLOCK, image.length),
          total,
        });
      }
      done += image.length;
    }
    note(
      'the commit',
      await link.exchange(robotFrame(StockCommand.COMMIT, new Uint8Array(0)), 'the commit'),
      ACCEPTED,
    );
    if (unusual > 1) ctx.log(`${unusual} of its answers were unusual in that way.`);
    ctx.log('The radio took every block. This mode cannot read them back to compare.');
    ctx.progress({ phase: 'done', done: total, total });
  } finally {
    await storage.close();
  }
}
