// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Firmware flasher for the Icom ID-5100 over a serial line, through Icom's own update
 * loader: the main unit (Renesas RX610) over its [DATA] jack, the controller head
 * (STM32F101) over its 6P6C cable or relayed by the main unit.
 *
 * The protocol is Icom's firmware updater (5100_fu_release_e7.exe), reverse engineered
 * from both ends and run against Icom's loaders and RAM flashers in QEMU: 38400 8N1, a
 * handshake that seeds a running scramble of everything the computer sends from then on,
 * Icom's RAM flasher (taken from the updater, never from this repository), then
 * `FE FE cmd [addr24] data FD` frames for program, sum and reset.
 *
 * Only the application area is written: 0xFFF00000-0xFFFFBFFF on the main unit,
 * 0x08004000-0x080BF7FF on the head. The updater's "System Data" phase, which compares
 * Icom's boot code and rewrites it on a mismatch, is never run, so the RAM flashers never
 * erase it, and the head's calibration page is never written.
 */
import { format, msg, t } from '../i18n/index.ts';
import { type SerialReader, withSerial } from './serial.ts';
import { FlashError, flashError, type FlashContext } from './types.ts';

/** Serial speed of the update port and the head cable; 8 data bits, no parity, 1 stop bit. */
export const ID5100_BAUD_RATE = 38400;

/** Where the main unit's 1 MiB flash starts. */
export const MAIN_BASE = 0xfff00000;
/** The main unit's flash size. */
export const MAIN_SIZE = 0x100000;
/** The last byte of the main unit's application area. */
export const MAIN_APP_END = 0xffffbfff;
/** Icom's boot block: reset code, update loader, vectors. Never written. */
export const MAIN_BOOT = 0xffffc000;
/** Fixed-vector table pointer, interrupt table pointer and signature the boot block reads. */
export const MAIN_HOOK_VECT = 0xffffbfe8;
export const MAIN_HOOK_INTB = 0xffffbfec;
export const MAIN_HOOK_SIG = 0xffffbff0;
/** The signature that makes the boot block start the application. */
export const MAIN_SIGNATURE = 'Icom Inc\0';
/** The version the loader is sent, and the version a later update is compared with. */
export const MAIN_VER_SENT = 0xfff00480;
export const MAIN_VER_INSTALLED = 0xfff00489;

/** Where the head's flash starts. */
export const HEAD_BASE = 0x08000000;
/** The head's application area, the only part written. */
export const HEAD_APP = 0x08004000;
export const HEAD_APP_END = 0x080bf7ff;
/** The head's per-unit calibration page. Never written. */
export const HEAD_CAL = 0x080bf800;
/** Pointers to the installed and the sent version, and the entry word the loader calls. */
export const HEAD_VER_INSTALLED = 0x080bf7f4;
export const HEAD_VER_SENT = 0x080bf7f8;
export const HEAD_ENTRY = 0x080bf7fc;

/** Bytes per program frame. */
const MAIN_UNIT = 0x100;
const HEAD_UNIT = 0x80;
/** Frames carry the main unit's 24-bit program/erase address. */
const MAIN_WIRE_BASE = 0xff000000;

const ACK = 0xaa;
const SYNC = 0x55;
const BLOCK_OK = 0xfb;
const CMD_WRITE = 0x00;
const CMD_SUM = 0x01;
const CMD_QUERY_VERSIONS = 0x04;
const CMD_RESET = 0x0f;
const VERSION_FIELD_BYTES = 8;
const VERSION_REPLY_BYTES = VERSION_FIELD_BYTES * 4;
/** The scramble's counter at the start, the same for every CPU. */
const SCRAMBLE_SEED = 0x54;
/** The loader-generation code for the 10-byte tag at the start of the main unit's boot block. */
const GEN_CODES: Record<string, number> = { 'P-SCAN ON\0': 99, 'CTCSS AGC\0': 30, 'MSK TRAIN\0': 40 };
/** The head loader always takes this generation code. */
const HEAD_GEN_CODE = 30;
/** Characters the version parsers skip: the main unit's loader, and the head's. */
const MAIN_SKIP = '-.AJE';
const HEAD_SKIP = '-.';

/** The stock e7 images and Icom's RAM flashers, as unpacked from the updater. */
export interface Id5100Stock {
  /** The main unit's whole flash, 0xFFF00000-0xFFFFFFFF. */
  main: Uint8Array;
  /** The main unit's RAM flasher (860 bytes). */
  mainFlasher: Uint8Array;
  /** The head's flash from 0x08000000, loader included. */
  head: Uint8Array;
  /** The head's RAM flasher (1080 bytes). */
  headFlasher: Uint8Array;
}

/** How the head is reached. */
export type HeadRoute =
  /** The 6P6C head cable with a 3.3 V USB-TTL adapter. */
  | 'cable'
  /** The main unit's [DATA] jack: the main (stock or OpenRTX) relays to the head after `34 84 02`. */
  | 'main';

/** What sends a running head to its loader over the cable first. */
export type HeadEntry =
  /** Nothing: the head is in its loader already (erased, or an interrupted update). */
  | 'none'
  /** OpenRTX's link message ENTER_LOADER. */
  | 'openrtx'
  /** The stock main unit's "enter update" frame, FE 00 00 01 FD. */
  | 'stock';

/** Options for the flashers; the defaults are the updater's timings. */
export interface Id5100Options {
  /** Stop once the loader accepted the generation and the version: nothing is erased. */
  checkOnly?: boolean;
  /** How long to resend the entry and tag bytes, in milliseconds. */
  enterTimeoutMs?: number;
  /** Resend period of the entry and tag bytes. */
  repeatMs?: number;
  /** Wait for each answer of the handshake. */
  responseTimeoutMs?: number;
  /** Wait for the loader to erase the application area. */
  eraseTimeoutMs?: number;
  /** Wait for the answer to a frame. */
  frameTimeoutMs?: number;
  /** Pause before each frame (the head's RAM flasher needs one). */
  frameGapMs?: number;
  /** Pause after the entry message, while the head starts its loader. */
  enterSettleMs?: number;
  /** A random byte for the handshake; tests fix it. */
  random?: () => number;
}

/** One block of the plan: where it goes and what it holds. */
export interface Id5100Block {
  /** The address on the wire: 24-bit, as the frame carries it. */
  wire: number;
  data: Uint8Array;
}

/** The first `n` bytes at `address` of an image based at `base`. */
function at(image: Uint8Array, base: number, address: number, n: number): Uint8Array {
  return image.subarray(address - base, address - base + n);
}

/** A 32-bit word of `image` at `address`, in the CPU's byte order. */
function word(image: Uint8Array, base: number, address: number, littleEndian: boolean): number {
  return new DataView(image.buffer, image.byteOffset).getUint32(address - base, littleEndian);
}

/** Bytes as text, one character per byte, as the loaders compare them. */
function ascii(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

/** Bytes as a quoted, readable string for messages: "1.21-E00". */
function shown(bytes: Uint8Array): string {
  return JSON.stringify(ascii(bytes).replace(/\0+$/, ''));
}

/** A number as 0x followed by eight hex digits. */
function hex32(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * How the loaders compare version strings: each of the 8 characters shifts the value 4
 * bits; a digit is added, a character in `skip` adds nothing, anything else makes the
 * whole value 0 (which never blocks).
 */
export function parseVersion(bytes: Uint8Array, skip: string): number {
  let value = 0;
  for (const c of bytes.subarray(0, 8)) {
    value = (value * 16) % 0x100000000;
    if (c >= 0x30 && c <= 0x39) value += c - 0x30;
    else if (!skip.includes(String.fromCharCode(c))) return 0;
  }
  return value;
}

/** The 16-bit sum of every byte, as the RAM flashers check it. */
export function sum16(bytes: Uint8Array): number {
  let sum = 0;
  for (const b of bytes) sum += b;
  return sum & 0xffff;
}

/** The four firmware versions reported by Icom's read-only version query. */
export interface Id5100Versions {
  main: string;
  controller: string;
  sub: string;
  dsp: string;
}

/** Options for the read-only version query. */
export interface Id5100VersionOptions {
  /** How long to wait for the full 32-byte reply, in milliseconds. */
  responseTimeoutMs?: number;
}

/**
 * Reads the MAIN, controller, SUB and DSP version strings from Icom's update service.
 * The radio must already be in firmware-update mode. This sends only 34 84 04 and
 * never enters the loader handshake or sends a flash command.
 */
export async function readId5100Versions(
  port: SerialPort,
  options: Id5100VersionOptions = {},
): Promise<Id5100Versions> {
  const responseTimeoutMs = options.responseTimeoutMs ?? 5000;
  return withSerial(port, { baudRate: ID5100_BAUD_RATE }, async (input, output) => {
    await output.write(Uint8Array.of(0x34, 0x84, CMD_QUERY_VERSIONS));
    const reply = new Uint8Array(VERSION_REPLY_BYTES);
    const received = await input.read(reply, 0, responseTimeoutMs);
    if (received === 0) {
      throw flashError(
        msg('The radio did not answer the version query. Is it in Icom firmware-update mode?'),
      );
    }
    if (received !== VERSION_REPLY_BYTES) {
      throw flashError(
        msg('The radio sent an incomplete version reply ({received} of {total} bytes).', {
          received,
          total: VERSION_REPLY_BYTES,
        }),
      );
    }
    const field = (index: number): string => {
      const bytes = reply.subarray(index * VERSION_FIELD_BYTES, (index + 1) * VERSION_FIELD_BYTES);
      let end = bytes.length;
      while (end > 0 && (bytes[end - 1] === 0 || bytes[end - 1] === 0x20)) end--;
      const value = ascii(bytes.subarray(0, end));
      if (!value || [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) > 0x7e)) {
        throw flashError(msg('The radio returned an invalid firmware version string.'));
      }
      return value;
    };
    return {
      main: field(0),
      controller: field(1),
      sub: field(2),
      dsp: field(3),
    };
  });
}

/** The running scramble of everything sent from the RAM flasher download on. */
export class Id5100Scrambler {
  private prev: number;
  private counter = SCRAMBLE_SEED;

  /** Seeded with the handshake's random byte XOR the generation code. */
  constructor(seed: number) {
    this.prev = seed & 0xff;
  }

  /** Scrambles `data`, carrying on from the last call. */
  apply(data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = ((this.prev + this.counter) & 0xff) ^ data[i];
      this.prev = data[i];
      this.counter = (this.counter + 1) & 0xff;
    }
    return out;
  }

  /** Undoes the scramble, carrying on from the last call: what the radio does. */
  undo(data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = ((this.prev + this.counter) & 0xff) ^ data[i];
      this.prev = out[i];
      this.counter = (this.counter + 1) & 0xff;
    }
    return out;
  }
}

/** A frame before the scramble: FE FE cmd [addr24] data FD, every byte above F9 sent as FF, low nibble. */
export function id5100Frame(command: number, address: number | null, data: Uint8Array): Uint8Array {
  const body = address === null ? [] : [(address >> 16) & 0xff, (address >> 8) & 0xff, address & 0xff];
  const out = [0xfe, 0xfe, command];
  for (const b of [...body, ...data]) {
    if (b > 0xf9) out.push(0xff, b & 0x0f);
    else out.push(b);
  }
  out.push(0xfd);
  return Uint8Array.from(out);
}

/** The blocks of `image` (based at `base`) from `start` to `end`, all-FF blocks left out as the updater does. */
function blocks(image: Uint8Array, base: number, start: number, end: number, unit: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let a = start; a + unit - 1 <= end; a += unit) out.push(at(image, base, a, unit));
  return out;
}

/** True when every byte is 0xFF. */
function blank(bytes: Uint8Array): boolean {
  return bytes.every((b) => b === 0xff);
}

/**
 * The main unit's whole flash as it will read after the update. `app` is a 1 MiB image
 * whose boot block equals stock, or the 1008 KiB application area alone. Throws
 * FlashError for anything else.
 */
export function mainImage(app: Uint8Array, stock: Uint8Array): Uint8Array {
  const boot = MAIN_BOOT - MAIN_BASE;
  if (app.length === MAIN_SIZE) {
    const differs = app.subarray(boot).findIndex((b, i) => b !== stock[boot + i]);
    if (differs >= 0) {
      throw flashError(
        msg(
          'This image changes Icom’s boot block (first at {address}). This tool never writes 0xFFFFC000-0xFFFFFFFF. Nothing was sent to the radio.',
          { address: hex32(MAIN_BOOT + differs) },
        ),
      );
    }
    return app;
  }
  if (app.length === boot) {
    const out = new Uint8Array(MAIN_SIZE);
    out.set(app);
    out.set(stock.subarray(boot), boot);
    return out;
  }
  throw flashError(
    msg(
      'This image is {size} bytes. The main unit takes 1048576 (0xFFF00000-0xFFFFFFFF) or 1032192 (the application area). Nothing was sent to the radio.',
      { size: app.length },
    ),
  );
}

/**
 * What is wrong with a main unit image for the boot block and the loader: English
 * messages that `msg()` marked, empty when it is fine.
 */
export function mainProblems(image: Uint8Array, stock: Uint8Array): string[] {
  const problems: string[] = [];
  const u32 = (address: number) => word(image, MAIN_BASE, address, false);
  if (ascii(at(image, MAIN_BASE, MAIN_HOOK_SIG, 9)) !== MAIN_SIGNATURE) {
    problems.push(
      msg(
        'No "Icom Inc" signature at 0xFFFFBFF0: the boot block would stay in its loader instead of starting it.',
      ),
    );
  }
  const vect = u32(MAIN_HOOK_VECT);
  const intb = u32(MAIN_HOOK_INTB);
  if (vect < MAIN_BASE || vect > MAIN_APP_END - 127 || vect % 4 !== 0) {
    problems.push(
      msg(
        'The fixed-vector table pointer at 0xFFFFBFE8 ({pointer}) is not a table in the application area.',
        {
          pointer: hex32(vect),
        },
      ),
    );
  } else {
    const reset = u32(vect + 124);
    if (reset < MAIN_BASE || reset > MAIN_APP_END) {
      problems.push(
        msg('The reset entry ({entry}) is outside the application area.', { entry: hex32(reset) }),
      );
    }
  }
  if (intb < MAIN_BASE || intb > MAIN_APP_END - 1023 || intb % 4 !== 0) {
    problems.push(
      msg('The interrupt table pointer at 0xFFFFBFEC ({pointer}) is not a table in the application area.', {
        pointer: hex32(intb),
      }),
    );
  }
  const sent = at(image, MAIN_BASE, MAIN_VER_SENT, 8);
  const installed = at(image, MAIN_BASE, MAIN_VER_INSTALLED, 8);
  const stockInstalled = at(stock, MAIN_BASE, MAIN_VER_INSTALLED, 8);
  const stockSent = at(stock, MAIN_BASE, MAIN_VER_SENT, 8);
  if (parseVersion(sent, MAIN_SKIP) < parseVersion(stockInstalled, MAIN_SKIP)) {
    problems.push(
      msg(
        'Its version {version} at 0xFFF00480 reads as older than stock {stock}: the loader would refuse it. Stock carries "1.21-E00" there.',
        { version: shown(sent), stock: shown(stockInstalled) },
      ),
    );
  }
  if (parseVersion(installed, MAIN_SKIP) > parseVersion(stockSent, MAIN_SKIP)) {
    problems.push(
      msg(
        'Its version {version} at 0xFFF00489 is newer than stock {stock}: Icom’s firmware could not be put back later. Stock carries "1.20-000" there.',
        { version: shown(installed), stock: shown(stockSent) },
      ),
    );
  }
  if (GEN_CODES[ascii(at(image, MAIN_BASE, MAIN_BOOT, 10))] === undefined) {
    problems.push(msg('Its boot block is not one of Icom’s: the loader generation is unknown.'));
  }
  return problems;
}

/** The main unit's blocks to write: the application area's, all-FF ones left out. */
export function mainPlan(image: Uint8Array): Id5100Block[] {
  const out: Id5100Block[] = [];
  blocks(image, MAIN_BASE, MAIN_BASE, MAIN_APP_END, MAIN_UNIT).forEach((data, i) => {
    if (!blank(data)) out.push({ wire: MAIN_BASE - MAIN_WIRE_BASE + i * MAIN_UNIT, data });
  });
  // Never the boot block, whatever the image holds.
  if (out.some((b) => b.wire + MAIN_UNIT - 1 > MAIN_APP_END - MAIN_WIRE_BASE))
    throw new Error('plan reaches the boot block');
  return out;
}

/**
 * The head's flash from 0x08000000 to 0x080BF7FF as it will read after the update, with
 * Icom's loader in front. `app` starts at 0x08004000, or at 0x08000000 when its first
 * 16 KiB equal Icom's loader. Bytes from 0x080BF800 on are dropped: that is the
 * calibration page.
 */
export function headImage(app: Uint8Array, stock: Uint8Array): Uint8Array {
  const loader = stock.subarray(0, HEAD_APP - HEAD_BASE);
  const area = HEAD_APP_END + 1 - HEAD_APP;
  let body = app;
  if (body.length > area) {
    if (body.subarray(0, loader.length).some((b, i) => b !== loader[i])) {
      throw flashError(
        msg(
          'This head image is larger than the application area, and its first 16 KiB are not Icom’s loader. This tool never writes 0x08000000-0x08003FFF. Nothing was sent to the radio.',
        ),
      );
    }
    body = body.subarray(loader.length);
  }
  const out = new Uint8Array(HEAD_APP_END + 1 - HEAD_BASE).fill(0xff);
  out.set(loader);
  out.set(body.subarray(0, area), loader.length);
  return out;
}

/** The 8-byte version the pointer at `pointer` names, or null when it points outside the application area. */
function headVersion(image: Uint8Array, pointer: number): Uint8Array | null {
  const p = word(image, HEAD_BASE, pointer, true);
  if (p < HEAD_APP || p > HEAD_APP_END - 7) return null;
  return at(image, HEAD_BASE, p, 8);
}

/** What is wrong with a head image for Icom's head loader: English messages that `msg()` marked. */
export function headProblems(image: Uint8Array, stock: Uint8Array): string[] {
  const problems: string[] = [];
  const sp = word(image, HEAD_BASE, HEAD_APP, true);
  const reset = word(image, HEAD_BASE, HEAD_APP + 4, true);
  if (!(sp > 0x20000000 && sp <= 0x20014000 && reset >= HEAD_BASE && reset <= HEAD_APP_END && reset & 1)) {
    problems.push(
      msg('There is no Cortex-M vector table at 0x08004000 (stack {sp}, reset {reset}).', {
        sp: hex32(sp),
        reset: hex32(reset),
      }),
    );
  }
  const entry = word(image, HEAD_BASE, HEAD_ENTRY, true);
  if (!(entry >= HEAD_APP && entry < HEAD_ENTRY && entry & 1)) {
    problems.push(
      msg(
        'The entry word at 0x080BF7FC ({entry}) is not a Thumb address in the application: the loader calls it.',
        {
          entry: hex32(entry),
        },
      ),
    );
  }
  const sent = headVersion(image, HEAD_VER_SENT);
  const stockInstalled = headVersion(stock, HEAD_VER_INSTALLED);
  const stockSent = headVersion(stock, HEAD_VER_SENT);
  if (!sent) {
    problems.push(msg('There is no version pointer at 0x080BF7F8: the loader is sent the version it names.'));
  } else if (stockInstalled && parseVersion(sent, HEAD_SKIP) < parseVersion(stockInstalled, HEAD_SKIP)) {
    problems.push(
      msg('Its version {version} reads as older than stock {stock}: the head loader would refuse it.', {
        version: shown(sent),
        stock: shown(stockInstalled),
      }),
    );
  }
  if (word(image, HEAD_BASE, HEAD_VER_INSTALLED, true) !== 0xffffffff) {
    const installed = headVersion(image, HEAD_VER_INSTALLED);
    if (!installed) {
      problems.push(
        msg('The version pointer at 0x080BF7F4 points outside the application (0xFFFFFFFF means none).'),
      );
    } else if (stockSent && parseVersion(installed, HEAD_SKIP) > parseVersion(stockSent, HEAD_SKIP)) {
      problems.push(
        msg(
          'Its installed version {version} is newer than stock {stock}: Icom’s firmware could not be put back later.',
          {
            version: shown(installed),
            stock: shown(stockSent),
          },
        ),
      );
    }
  }
  return problems;
}

/** The head's blocks to write: the application area's, all-FF ones left out. */
export function headPlan(image: Uint8Array): Id5100Block[] {
  const out: Id5100Block[] = [];
  blocks(image, HEAD_BASE, HEAD_APP, HEAD_APP_END, HEAD_UNIT).forEach((data, i) => {
    if (!blank(data)) out.push({ wire: HEAD_APP - HEAD_BASE + i * HEAD_UNIT, data });
  });
  if (out.some((b) => b.wire < HEAD_APP - HEAD_BASE || b.wire + HEAD_UNIT - 1 > HEAD_APP_END - HEAD_BASE)) {
    throw new Error('plan leaves the head application area');
  }
  return out;
}

/** The version the main unit's loader will be sent, as text. */
export function mainVersion(image: Uint8Array): string {
  return ascii(at(image, MAIN_BASE, MAIN_VER_SENT, 8)).replace(/\0+$/, '');
}

/** The version the head's loader will be sent, as text, or null. */
export function headVersionSent(image: Uint8Array): string | null {
  const v = headVersion(image, HEAD_VER_SENT);
  return v ? ascii(v).replace(/\0+$/, '') : null;
}

/** CRC-16/CCITT-FALSE, as OpenRTX's head link uses it. */
function crc16(bytes: number[]): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

/** CRC-16/AUG-CCITT, as rtxlink frames carry it. */
function crcAug(bytes: number[]): number {
  let crc = 0x1d0f;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

/** The ID-5100's loader port on the core/peer link (id5100_ports.h). */
const PEER_PORT_LOADER = 0x20;

/**
 * What sends a running head to its loader: the stock main's frame, or OpenRTX's
 * loader message, in both forms OpenRTX heads have used, each ignored by the other
 * head: link v1's ENTER_LOADER (COBS, 00 at the end, no 01 in it) and then the
 * core/peer link's (an rtxlink frame: SOH 01, port, length, CRC).
 */
export function enterLoaderMessage(kind: 'openrtx' | 'stock'): Uint8Array {
  if (kind === 'stock') return Uint8Array.of(0xfe, 0x00, 0x00, 0x01, 0xfd);
  const body = [PEER_PORT_LOADER, 0x00, 0x00];
  const aug = crcAug(body);
  const peer = [0x01, ...body, aug >> 8, aug & 0xff];
  const raw = [0x88, 0x00];
  const crc = crc16(raw);
  const data = [...raw, crc & 0xff, crc >> 8];
  const out: number[] = [];
  let block: number[] = [];
  for (const b of data) {
    if (b === 0) {
      out.push(block.length + 1, ...block);
      block = [];
    } else {
      block.push(b);
    }
  }
  out.push(block.length + 1, ...block, 0);
  return Uint8Array.from([...out, ...peer]);
}

/** What one CPU's loader needs to know. */
interface Target {
  /** The model tag the loader waits for. */
  tag: string;
  code: number;
  version: Uint8Array;
  flasher: Uint8Array;
  plan: Id5100Block[];
  sum: number;
  unit: number;
  /** The head prints "EXIT " after the reset. */
  exit: boolean;
}

/** Resolves after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One update of one CPU through Icom's loader and RAM flasher, on an open port. */
async function session(
  input: SerialReader,
  output: WritableStreamDefaultWriter<Uint8Array>,
  target: Target,
  enter: Uint8Array | null,
  ctx: FlashContext,
  options: Id5100Options,
): Promise<void> {
  const repeatMs = options.repeatMs ?? 100;
  const enterTimeoutMs = options.enterTimeoutMs ?? 5000;
  const responseTimeoutMs = options.responseTimeoutMs ?? 5000;
  const frameTimeoutMs = options.frameTimeoutMs ?? 12000;
  const total = target.plan.length * target.unit;

  /** Reads one byte; `silent` and `wrong` are the errors, English that `msg()` marked. */
  const expect = async (want: number, timeoutMs: number, silent: string, wrong: string): Promise<void> => {
    const got = await input.readByte(timeoutMs);
    if (got === null) throw flashError(silent);
    if (got !== want) {
      const answer = `0x${got.toString(16).padStart(2, '0')}`;
      throw new FlashError(t(wrong, { answer }), format(wrong, { answer }));
    }
  };

  /** Sends `bytes` every `repeatMs` until the radio answers `want`; other bytes are skipped. */
  const repeat = async (bytes: Uint8Array, want: number, silent: string): Promise<void> => {
    const deadline = Date.now() + enterTimeoutMs;
    let sends = 0;
    while (Date.now() < deadline) {
      await output.write(bytes);
      sends++;
      const until = Math.min(deadline, Date.now() + repeatMs);
      for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
        const got = await input.readByte(left);
        if (got === want) {
          ctx.log(`Answered 0x${want.toString(16)} after ${sends} sends`);
          return;
        }
      }
    }
    throw flashError(silent);
  };

  ctx.progress({ phase: 'connect', done: 0, total });
  if (enter) {
    await repeat(
      enter,
      ACK,
      msg(
        'The radio did not answer the update request. Is it switched on in update mode, with the cable in the [DATA] jack?',
      ),
    );
    ctx.log('Update service answered');
    if (options.enterSettleMs) await sleep(options.enterSettleMs);
  }
  await repeat(
    new TextEncoder().encode(target.tag),
    SYNC,
    msg('The loader did not answer {tag}. Is the radio in update mode?', { tag: target.tag }),
  );
  ctx.log(`Loader answered ${target.tag}`);

  await input.drain(50, 4096);
  await output.write(Uint8Array.of(0x00));
  await expect(
    0x00,
    responseTimeoutMs,
    msg('The loader stopped answering during the handshake.'),
    msg('The loader answered {answer} during the handshake.'),
  );
  const b1 = (options.random ?? (() => Math.floor(Math.random() * 256)))() & 0xff;
  await output.write(Uint8Array.of(b1));
  await expect(
    b1 ^ 0xff,
    responseTimeoutMs,
    msg('The loader stopped answering during the handshake.'),
    msg('The loader answered {answer} during the handshake.'),
  );
  const scrambler = new Id5100Scrambler(b1 ^ target.code);
  await output.write(Uint8Array.of(target.code));
  await expect(
    ACK,
    responseTimeoutMs,
    msg('The loader stopped answering during the handshake.'),
    msg(
      'The loader refused the loader generation ({answer}): this boot code is not the one the firmware was made for.',
    ),
  );
  await output.write(target.version);
  await expect(
    ACK,
    responseTimeoutMs,
    msg('The loader stopped answering during the handshake.'),
    msg('The loader refused the version ({answer}): it reads as older than what the radio runs.'),
  );
  ctx.log(`Loader accepted generation ${target.code} and version ${JSON.stringify(ascii(target.version))}`);
  if (options.checkOnly) {
    ctx.log('Stopped before the RAM flasher: nothing was erased');
    return;
  }

  const n = target.flasher.length;
  ctx.progress({ phase: 'erase', done: 0, total });
  await output.write(Uint8Array.of(n >> 8, n & 0xff));
  const silent = msg('The loader stopped answering during the handshake.');
  const wrong = msg('The loader answered {answer} during the handshake.');
  await expect(n >> 8, responseTimeoutMs, silent, wrong);
  await expect(n & 0xff, responseTimeoutMs, silent, wrong);
  await output.write(scrambler.apply(target.flasher));
  ctx.log(`RAM flasher sent (${n} bytes); the loader erases the application area`);
  await expect(
    ACK,
    options.eraseTimeoutMs ?? 8000,
    msg('The loader did not report the application area erased.'),
    msg('The loader answered {answer} instead of reporting the application area erased.'),
  );

  /** Sends one frame and returns the answer, or null for none. */
  const frame = async (command: number, address: number | null, data: Uint8Array): Promise<number | null> => {
    if (options.frameGapMs) await sleep(options.frameGapMs);
    await output.write(scrambler.apply(id5100Frame(command, address, data)));
    return input.readByte(frameTimeoutMs);
  };

  ctx.progress({ phase: 'write', done: 0, total });
  for (const [i, block] of target.plan.entries()) {
    const answer = await frame(CMD_WRITE, block.wire, block.data);
    if (answer !== BLOCK_OK) {
      const where = `0x${block.wire.toString(16).padStart(6, '0')}`;
      throw flashError(
        answer === null
          ? msg('Writing stopped at {address}: the RAM flasher no longer answers.', { address: where })
          : msg('Writing failed at {address}: the RAM flasher could not program or verify it.', {
              address: where,
            }),
      );
    }
    ctx.progress({ phase: 'write', done: (i + 1) * target.unit, total });
  }
  ctx.log(`Wrote ${target.plan.length} blocks`);

  ctx.progress({ phase: 'verify', done: 0, total });
  const answer = await frame(CMD_SUM, null, Uint8Array.of(target.sum >> 8, target.sum & 0xff));
  if (answer !== BLOCK_OK) {
    throw flashError(
      answer === null
        ? msg('The RAM flasher did not answer the checksum.')
        : msg('The flash does not add up to the image: the RAM flasher refused the checksum.'),
    );
  }
  ctx.log(`Checksum 0x${target.sum.toString(16).padStart(4, '0')} matches`);
  await output.write(scrambler.apply(id5100Frame(CMD_RESET, null, Uint8Array.of(0x01))));
  if (target.exit) {
    const said = new Uint8Array(5);
    const got = await input.read(said, 0, 3000);
    if (ascii(said.subarray(0, got)) !== 'EXIT ') {
      throw flashError(msg('The head did not confirm the end of the update.'));
    }
  }
  ctx.progress({ phase: 'done', done: total, total });
  ctx.log('Reset sent: the CPU restarts with the new application');
}

/**
 * Flashes the main unit through Icom's loader over the [DATA] jack. `image` is the whole
 * 1 MiB flash as mainImage() made it; `flasher` Icom's RAM flasher for the main unit.
 * Takes a closed port. Throws FlashError, before anything is sent, when the image fails
 * the boot block's contract.
 */
export async function flashId5100Main(
  port: SerialPort,
  image: Uint8Array,
  stock: Id5100Stock,
  ctx: FlashContext,
  options: Id5100Options = {},
): Promise<void> {
  const full = mainImage(image, stock.main);
  const problems = mainProblems(full, stock.main);
  if (problems.length > 0) throw flashError(problems[0]);
  const target: Target = {
    tag: 'ICOM3484M',
    code: GEN_CODES[ascii(at(full, MAIN_BASE, MAIN_BOOT, 10))],
    version: at(full, MAIN_BASE, MAIN_VER_SENT, 8),
    flasher: stock.mainFlasher,
    plan: mainPlan(full),
    sum: sum16(full),
    unit: MAIN_UNIT,
    exit: false,
  };
  await withSerial(port, { baudRate: ID5100_BAUD_RATE }, (input, output) =>
    session(input, output, target, Uint8Array.of(0x34, 0x84, 0x00), ctx, options),
  );
}

/**
 * Flashes the head through Icom's head loader: over its cable, or relayed by the main
 * unit. `image` is what headImage() made. Takes a closed port.
 */
export async function flashId5100Head(
  port: SerialPort,
  image: Uint8Array,
  stock: Id5100Stock,
  route: HeadRoute,
  entry: HeadEntry,
  ctx: FlashContext,
  options: Id5100Options = {},
): Promise<void> {
  const full = headImage(image, stock.head);
  const problems = headProblems(full, stock.head);
  if (problems.length > 0) throw flashError(problems[0]);
  const target: Target = {
    tag: 'ICOM3484F',
    code: HEAD_GEN_CODE,
    version: headVersion(full, HEAD_VER_SENT)!,
    flasher: stock.headFlasher,
    plan: headPlan(full),
    sum: sum16(full),
    unit: HEAD_UNIT,
    exit: true,
  };
  const timing: Id5100Options = {
    eraseTimeoutMs: 30000,
    // The head's RAM flasher turns its receiver off while it answers.
    frameGapMs: 2,
    enterSettleMs: 500,
    ...options,
  };
  await withSerial(port, { baudRate: ID5100_BAUD_RATE }, async (input, output) => {
    if (route === 'cable' && entry !== 'none') {
      await output.write(enterLoaderMessage(entry));
      ctx.log(`Sent the ${entry} message that starts the head's loader`);
      await sleep(timing.enterSettleMs ?? 0);
    }
    const enter = route === 'main' ? Uint8Array.of(0x34, 0x84, 0x02) : null;
    await session(input, output, target, enter, ctx, timing);
  });
}
