// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Takes the stock images and Icom's RAM flashers out of Icom's ID-5100 firmware updater
 * (the .exe, or the zip Icom ships it in). Nothing of Icom's is kept in this repository:
 * the updater is downloaded from Icom or named by the person, and treated as untrusted
 * data. Every read is bounds-checked, and what comes out must match the pinned
 * checksums of the e7 release before it is used.
 *
 * Container: a PE .exe. A table of four 0x68-byte records sits 0x1B2 bytes before the
 * "ICOM3484M" marker, one per CPU (M, F, S, D). In each, +0x30 points at the image's
 * [start:u32][end:u32], +0x38 at its scrambled bytes, +0x3C/+0x40 at the RAM flasher's
 * start and end words and +0x44 at its scrambled bytes. The scramble is a running sum
 * over a fixed 27-byte table, restarted for every image.
 */
import { unzipSync } from 'fflate';
import pins from '../../vendor.json' with { type: 'json' };
import { sha256Hex } from '../bytes.ts';
import { msg } from '../i18n/index.ts';
import type { Id5100Stock } from './id5100.ts';
import { flashError } from './types.ts';

/** Icom's updater as vendor.json pins it: where Icom offers it, and the zip's SHA-256. */
export const ICOM_UPDATER = pins.downloads['icom-id5100-updater'];

/** The image keystream's table. */
const KEY = new TextEncoder().encode('printf.sprintf.fopen.fclose');
/** The updater is about 3 MB; anything far larger is not one. */
const MAX_EXE = 16 * 1024 * 1024;
/** Images are at most 1 MiB, RAM flashers a few KiB. */
const MAX_IMAGE = 0x200000;
const MAX_FLASHER = 0x2000;

/** One CPU's parts as the updater holds them. */
export interface UpdaterCpu {
  /** M, F, S or D. */
  tag: string;
  /** Where the image goes. */
  target: number;
  image: Uint8Array;
  /** Where the RAM flasher is loaded, and the flasher, when the CPU has one. */
  flasherLoad?: number;
  flasher?: Uint8Array;
}

/** SHA-256 of the parts the flashers use, from the e7 updater. */
export interface StockPins {
  main: string;
  mainFlasher: string;
  head: string;
  headFlasher: string;
}

/** Icom's Release E7 (5100_fu_release_e7.exe). */
export const E7_PINS: StockPins = {
  main: '6e8acacc207cb4efea3e751c0f234de2e5734391a222636fd7c5500ffc7e03ff',
  mainFlasher: '483b17f2ff0c84068d4466c79e91f736405d88559a57515c2bc1c3a0151fa90e',
  head: '09c058f242767035771422c4fa0dc918052dec99455818dd928352f1d565a8e6',
  headFlasher: '5a19ea35f0cb3f4e62b5bb048ba2f80914aa741e9cda9e3d86a103ab1654d15b',
};

/** Undoes the image scramble of one chunk. */
export function descramble(chunk: Uint8Array): Uint8Array {
  const out = new Uint8Array(chunk.length);
  let acc = 0;
  for (let i = 0; i < chunk.length; i++) {
    acc = (acc + KEY[i % KEY.length]) & 0xff;
    out[i] = chunk[i] ^ acc;
  }
  return out;
}

/** The error for a file that is not an updater this tool knows. */
function notUpdater(): Error {
  return flashError(msg('This is not Icom’s ID-5100 firmware updater, or not a release this tool knows.'));
}

/** Reads little-endian words of `data`, refusing anything outside it. */
class Reader {
  constructor(readonly data: Uint8Array) {}

  /** A 16-bit word at `offset`. */
  u16(offset: number): number {
    if (!Number.isInteger(offset) || offset < 0 || offset + 2 > this.data.length) throw notUpdater();
    return this.data[offset] | (this.data[offset + 1] << 8);
  }

  /** A 32-bit word at `offset`. */
  u32(offset: number): number {
    return (this.u16(offset) + this.u16(offset + 2) * 0x10000) >>> 0;
  }

  /** `length` bytes at `offset`. */
  bytes(offset: number, length: number): Uint8Array {
    if (!Number.isInteger(offset) || offset < 0 || length < 0 || offset + length > this.data.length)
      throw notUpdater();
    return this.data.subarray(offset, offset + length);
  }
}

/** Maps a virtual address of the PE to a file offset. */
function addressMap(file: Reader): (va: number) => number {
  if (file.u16(0) !== 0x5a4d) throw notUpdater();
  const pe = file.u32(0x3c);
  if (file.u32(pe) !== 0x00004550) throw notUpdater();
  const sections = file.u16(pe + 6);
  const optional = file.u16(pe + 20);
  const base = file.u32(pe + 24 + 28);
  if (sections > 96) throw notUpdater();
  const table: { va: number; size: number; raw: number }[] = [];
  for (let i = 0; i < sections; i++) {
    const o = pe + 24 + optional + i * 40;
    const vsize = file.u32(o + 8);
    const va = file.u32(o + 12);
    const rsize = file.u32(o + 16);
    const raw = file.u32(o + 20);
    table.push({ va, size: Math.max(vsize, rsize), raw });
  }
  return (va) => {
    const rva = va - base;
    for (const s of table) {
      if (rva >= s.va && rva < s.va + s.size) return s.raw + (rva - s.va);
    }
    throw notUpdater();
  };
}

/** The first index of `needle` in `data`, or -1. */
function find(data: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= data.length; i++) {
    for (let j = 0; j < needle.length; j++) if (data[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** The .exe inside Icom's zip, or the file itself when it is the .exe. */
function exeOf(file: Uint8Array): Uint8Array {
  if (file[0] === 0x4d && file[1] === 0x5a) return file;
  if (file[0] !== 0x50 || file[1] !== 0x4b) throw notUpdater();
  let found: Record<string, Uint8Array>;
  try {
    // Only an .exe of a sane size is unpacked; nothing is written anywhere.
    found = unzipSync(file, {
      filter: (entry) => /\.exe$/i.test(entry.name) && entry.originalSize <= MAX_EXE,
    });
  } catch {
    throw notUpdater();
  }
  const names = Object.keys(found);
  if (names.length !== 1) throw notUpdater();
  return found[names[0]];
}

/** Every CPU's image and RAM flasher in the updater, descrambled. Throws FlashError for anything else. */
export function unpackUpdater(file: Uint8Array): UpdaterCpu[] {
  const exe = exeOf(file);
  if (exe.length > MAX_EXE) throw notUpdater();
  const pe = new Reader(exe);
  const map = addressMap(pe);
  const marker = find(exe, new TextEncoder().encode('ICOM3484M'));
  if (marker < 0x1b2) throw notUpdater();
  const tags = [
    ...String.fromCharCode(...pe.bytes(marker, Math.min(0x40, exe.length - marker))).matchAll(
      /ICOM3484([MFSD])/g,
    ),
  ].map((m) => m[1]);
  if (tags.length !== 4) throw notUpdater();
  const table = marker - 0x1b2;
  return tags.map((tag, i) => {
    const record = table + i * 0x68;
    const header = map(pe.u32(record + 0x30));
    const start = pe.u32(header);
    const end = pe.u32(header + 4);
    const length = end - start + 1;
    if (end < start || length > MAX_IMAGE) throw notUpdater();
    const cpu: UpdaterCpu = {
      tag,
      target: start,
      image: descramble(pe.bytes(map(pe.u32(record + 0x38)), length)),
    };
    const [startVa, endVa, dataVa] = [pe.u32(record + 0x3c), pe.u32(record + 0x40), pe.u32(record + 0x44)];
    if (startVa && dataVa) {
      const load = pe.u32(map(startVa));
      const last = pe.u32(map(endVa));
      if (last < load || last - load + 1 > MAX_FLASHER) throw notUpdater();
      cpu.flasherLoad = load;
      cpu.flasher = descramble(pe.bytes(map(dataVa), last - load + 1));
    }
    return cpu;
  });
}

/**
 * The stock images and RAM flashers from Icom's updater, checked against `pins`. Throws
 * FlashError when the file is not that release.
 */
export async function stockFromUpdater(file: Uint8Array, pins: StockPins = E7_PINS): Promise<Id5100Stock> {
  const cpus = unpackUpdater(file);
  const main = cpus.find((c) => c.tag === 'M');
  const head = cpus.find((c) => c.tag === 'F');
  if (!main?.flasher || !head?.flasher) throw notUpdater();
  const stock: Id5100Stock = {
    main: main.image,
    mainFlasher: main.flasher,
    head: head.image,
    headFlasher: head.flasher,
  };
  for (const key of ['main', 'mainFlasher', 'head', 'headFlasher'] as const) {
    if ((await sha256Hex(stock[key])) !== pins[key]) {
      throw flashError(
        msg(
          'This updater is not Icom’s Release E7, the one this tool was made for. Use 5100_fu_release_e7 from Icom’s download page.',
        ),
      );
    }
  }
  return stock;
}
