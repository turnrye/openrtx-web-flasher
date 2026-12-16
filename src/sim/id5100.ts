// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Simulated Icom ID-5100 main unit and controller head as Web Serial ports, and a
 * stand-in for Icom's updater to test the unpacker with.
 *
 * Strict: they accept exactly the conversation the research tools flash_firmware.py and
 * flash_head.py have with Icom's loaders and RAM flashers, as run in QEMU (see
 * docs/id5100.md): entry, model tag, the four handshake bytes, the RAM flasher (it must
 * be the one the updater ships), then scrambled frames. A frame for an address outside
 * the application area, a compare command (08), or anything out of order is recorded
 * in `errors` and the simulated CPU goes quiet, as a real one would stop or be damaged.
 *
 * Nothing in here is Icom's: the stock images and RAM flashers are synthetic, with the
 * layout (signature, version strings, pointers, boot block tag) the real ones have.
 */
import {
  HEAD_APP,
  HEAD_APP_END,
  HEAD_BASE,
  HEAD_CAL,
  HEAD_ENTRY,
  HEAD_VER_INSTALLED,
  HEAD_VER_SENT,
  Id5100Scrambler,
  MAIN_APP_END,
  MAIN_BASE,
  MAIN_BOOT,
  MAIN_HOOK_INTB,
  MAIN_HOOK_SIG,
  MAIN_HOOK_VECT,
  MAIN_SIZE,
  MAIN_VER_INSTALLED,
  MAIN_VER_SENT,
  enterLoaderMessage,
  parseVersion,
  sum16,
  type Id5100Stock,
} from '../flash/id5100.ts';
import { FakeSerialPort } from './serial.ts';

/** The head's flash as the simulation holds it: 0x08000000-0x080BFFFF, calibration page included. */
const HEAD_SIZE = 0xc0000;

/** Pseudo-random bytes, the same for the same seed. */
function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** Writes a 32-bit word into `image` (based at `base`). */
function put32(image: Uint8Array, base: number, address: number, value: number, littleEndian: boolean): void {
  new DataView(image.buffer, image.byteOffset).setUint32(address - base, value >>> 0, littleEndian);
}

/** Writes text into `image` (based at `base`). */
function putText(image: Uint8Array, base: number, address: number, text: string): void {
  image.set(new TextEncoder().encode(text), address - base);
}

/**
 * A main unit image with the layout of Icom's: interrupt table at 0xFFF00000, fixed
 * table at 0xFFF00400, versions, code, the hook words and signature, and a boot block
 * tagged "CTCSS AGC". `seed` varies the code; the boot block is the same for every seed.
 */
export function simMainImage(seed = 1, version = '1.21-E00', installed = '1.20-000'): Uint8Array {
  const image = new Uint8Array(MAIN_SIZE).fill(0xff);
  const code = 0xfff01000;
  for (let i = 0; i < 256; i++) put32(image, MAIN_BASE, MAIN_BASE + i * 4, code, false);
  for (let i = 0; i < 32; i++) put32(image, MAIN_BASE, 0xfff00400 + i * 4, code, false);
  putText(image, MAIN_BASE, MAIN_VER_SENT, `${version}\0`);
  putText(image, MAIN_BASE, MAIN_VER_INSTALLED, `${installed}\0`);
  image.set(noise(0x3000, seed), code - MAIN_BASE);
  image.set(noise(0x100, seed + 7), 0xfff80000 - MAIN_BASE);
  put32(image, MAIN_BASE, MAIN_HOOK_VECT, 0xfff00400, false);
  put32(image, MAIN_BASE, MAIN_HOOK_INTB, MAIN_BASE, false);
  putText(image, MAIN_BASE, MAIN_HOOK_SIG, 'Icom Inc\0');
  image.set(noise(MAIN_SIZE - (MAIN_BOOT - MAIN_BASE), 99), MAIN_BOOT - MAIN_BASE);
  putText(image, MAIN_BASE, MAIN_BOOT, 'CTCSS AGC\0');
  return image;
}

/**
 * A head image from 0x08000000 with the layout of Icom's: loader, vector table at
 * 0x08004000, code, version pointers and entry word, and the first bytes of the
 * calibration page, as Icom's image carries them.
 */
export function simHeadImage(
  seed = 1,
  version = '1.20-000',
  installed: string | null = '1.20-000',
): Uint8Array {
  const image = new Uint8Array(0xbf820).fill(0xff);
  image.set(noise(HEAD_APP - HEAD_BASE, 98));
  put32(image, HEAD_BASE, HEAD_APP, 0x20014000, true);
  put32(image, HEAD_BASE, HEAD_APP + 4, HEAD_APP + 0x201, true);
  putText(image, HEAD_BASE, HEAD_APP + 0x40, `${version}\0`);
  if (installed) putText(image, HEAD_BASE, HEAD_APP + 0x50, `${installed}\0`);
  image.set(noise(0x4000, seed), HEAD_APP + 0x200 - HEAD_BASE);
  put32(image, HEAD_BASE, HEAD_VER_INSTALLED, installed ? HEAD_APP + 0x50 : 0xffffffff, true);
  put32(image, HEAD_BASE, HEAD_VER_SENT, HEAD_APP + 0x40, true);
  put32(image, HEAD_BASE, HEAD_ENTRY, HEAD_APP + 0x201, true);
  image.set(noise(0x20, 97), HEAD_CAL - HEAD_BASE);
  return image;
}

/** A synthetic stand-in for what Icom's updater holds. */
export function simStock(): Id5100Stock {
  return {
    main: simMainImage(),
    mainFlasher: noise(860, 11),
    head: simHeadImage(),
    headFlasher: noise(1080, 12),
  };
}

/** The image scramble, which is its own inverse. */
function scramble(chunk: Uint8Array): Uint8Array {
  const key = new TextEncoder().encode('printf.sprintf.fopen.fclose');
  const out = new Uint8Array(chunk.length);
  let acc = 0;
  for (let i = 0; i < chunk.length; i++) {
    acc = (acc + key[i % key.length]) & 0xff;
    out[i] = chunk[i] ^ acc;
  }
  return out;
}

/**
 * A minimal PE file laid out like Icom's updater, holding `stock` (and filler for the
 * SUB and DSP CPUs), for the unpacker's tests.
 */
export function simUpdaterExe(stock: Id5100Stock = simStock()): Uint8Array {
  const base = 0x400000;
  const sectionVa = 0x1000;
  const raw = 0x200;
  const parts: Uint8Array[] = [];
  let size = raw;
  /** Places `bytes` in the section and returns its virtual address. */
  const place = (bytes: Uint8Array): number => {
    const va = base + sectionVa + (size - raw);
    parts.push(bytes);
    size += bytes.length;
    return va;
  };
  const words = (...values: number[]) => {
    const out = new Uint8Array(values.length * 4);
    values.forEach((v, i) => put32(out, 0, i * 4, v, true));
    return out;
  };
  const cpus = [
    { target: 0x00f00000, image: stock.main, load: 0x290, flasher: stock.mainFlasher },
    { target: HEAD_BASE, image: stock.head, load: 0x20000008, flasher: stock.headFlasher },
    { target: 0, image: noise(0x1000, 3), load: 0xffe0fc, flasher: noise(64, 4) },
    { target: 0, image: noise(0x1000, 5), load: 0, flasher: null },
  ];
  const records = cpus.map((cpu) => {
    const record = new Uint8Array(0x68);
    const header = place(words(cpu.target, cpu.target + cpu.image.length - 1));
    const data = place(scramble(cpu.image));
    put32(record, 0, 0x30, header, true);
    put32(record, 0, 0x38, data, true);
    if (cpu.flasher) {
      put32(record, 0, 0x3c, place(words(cpu.load)), true);
      put32(record, 0, 0x40, place(words(cpu.load + cpu.flasher.length - 1)), true);
      put32(record, 0, 0x44, place(scramble(cpu.flasher)), true);
    }
    return record;
  });
  const table = new Uint8Array(0x1b2);
  records.forEach((r, i) => table.set(r, i * 0x68));
  place(table);
  place(new TextEncoder().encode('ICOM3484M\0ICOM3484F\0ICOM3484S\0ICOM3484D\0'));
  const exe = new Uint8Array(size);
  exe.set([0x4d, 0x5a]);
  put32(exe, 0, 0x3c, 0x80, true);
  exe.set([0x50, 0x45, 0, 0], 0x80);
  exe.set([1, 0], 0x80 + 6);
  exe.set([0xe0, 0], 0x80 + 20);
  put32(exe, 0, 0x80 + 24 + 28, base, true);
  const section = 0x80 + 24 + 0xe0;
  put32(exe, 0, section + 8, size - raw, true);
  put32(exe, 0, section + 12, sectionVa, true);
  put32(exe, 0, section + 16, size - raw, true);
  put32(exe, 0, section + 20, raw, true);
  let at = raw;
  for (const p of parts) {
    exe.set(p, at);
    at += p.length;
  }
  return exe;
}

/** What one CPU's loader and RAM flasher do. */
interface LoaderSpec {
  tag: string;
  /** The flash as simulated, and where it starts. */
  flash: Uint8Array;
  base: number;
  /** The application area the loader erases and the RAM flasher may program. */
  appStart: number;
  appEnd: number;
  /** Bytes per program frame. */
  unit: number;
  /** Turns a frame's 24-bit address into a flash address. */
  address(wire: number): number;
  /** The range the sum covers. */
  sumEnd: number;
  /** True when the loader takes this generation code. */
  generation(code: number): boolean;
  /** True when the loader takes this version. */
  version(sent: Uint8Array): boolean;
  /** The RAM flasher the updater ships. */
  flasher: Uint8Array;
  /** Frames below this wire address are answered but not written (the head's RAM flasher). */
  ignoreBelow?: number;
  /** What the CPU prints after the reset command, and on a failed frame. */
  exit?: string;
  failed?: string;
}

/** Faults a simulated loader can have. */
export interface SimId5100Faults {
  /** Never answer. */
  silent?: boolean;
  /** Refuse the version (0xFF). */
  refuseVersion?: boolean;
  /** Answer 0xFA to the frame for this flash address. */
  failAt?: number;
  /** Corrupt the byte programmed at this flash address, so the checksum fails. */
  corruptAt?: number;
}

/** One CPU's update loader and RAM flasher, fed byte by byte. */
class LoaderModel {
  /** Mistakes the host made; the loader is quiet after the first. */
  readonly errors: string[] = [];
  /** Flash addresses programmed, in order. */
  readonly written: number[] = [];
  /** True after the reset command. */
  done = false;
  /** True once the application area has been erased. */
  erased = false;

  private stage:
    'tag' | 'zero' | 'b1' | 'code' | 'version' | 'lengthHigh' | 'lengthLow' | 'download' | 'frames' = 'tag';
  private window = '';
  private b1 = 0;
  private code = 0;
  private version: number[] = [];
  private length = 0;
  private download: number[] = [];
  private scrambler: Id5100Scrambler | null = null;
  private frame: number[] | null = null;
  private escape = false;
  private lastFe = false;

  constructor(
    private readonly spec: LoaderSpec,
    private readonly send: (bytes: ArrayLike<number>) => void,
    private readonly faults: SimId5100Faults = {},
  ) {}

  /** Records a mistake and goes quiet. */
  private fail(message: string): void {
    this.errors.push(message);
  }

  /** Takes one byte from the host. */
  take(byte: number): void {
    if (this.errors.length > 0 || this.faults.silent || this.done) return;
    switch (this.stage) {
      case 'tag':
        this.window = (this.window + String.fromCharCode(byte)).slice(-9);
        if (this.window === this.spec.tag) {
          this.stage = 'zero';
          this.send([0x55]);
        }
        return;
      case 'zero':
        // The host may resend the tag before it saw 0x55; the 00 is what counts.
        if (byte !== 0x00) return;
        this.stage = 'b1';
        return this.send([0x00]);
      case 'b1':
        this.b1 = byte;
        this.stage = 'code';
        return this.send([byte ^ 0xff]);
      case 'code':
        this.code = byte;
        if (!this.spec.generation(byte)) return this.send([0xff]);
        this.stage = 'version';
        return this.send([0xaa]);
      case 'version':
        this.version.push(byte);
        if (this.version.length < 8) return;
        if (this.faults.refuseVersion || !this.spec.version(Uint8Array.from(this.version))) {
          this.stage = 'tag';
          return this.send([0xff]);
        }
        this.stage = 'lengthHigh';
        return this.send([0xaa]);
      case 'lengthHigh':
        this.length = byte << 8;
        this.stage = 'lengthLow';
        return this.send([byte]);
      case 'lengthLow':
        this.length |= byte;
        this.stage = 'download';
        this.scrambler = new Id5100Scrambler(this.b1 ^ this.code);
        return this.send([byte]);
      case 'download': {
        this.download.push(this.scrambler!.undo(Uint8Array.of(byte))[0]);
        if (this.download.length < this.length) return;
        const expected = this.spec.flasher;
        if (this.download.length !== expected.length || this.download.some((b, i) => b !== expected[i])) {
          return this.fail('the RAM flasher is not the one the updater ships');
        }
        this.spec.flash.fill(
          0xff,
          this.spec.appStart - this.spec.base,
          this.spec.appEnd + 1 - this.spec.base,
        );
        this.erased = true;
        this.stage = 'frames';
        return this.send([0xaa]);
      }
      case 'frames':
        return this.frameByte(this.scrambler!.undo(Uint8Array.of(byte))[0]);
    }
  }

  /** Assembles frames: FE FE starts one, FF escapes the next byte, FD ends it. */
  private frameByte(b: number): void {
    if (this.frame === null) {
      if (b === 0xfe && this.lastFe) {
        this.frame = [];
        this.lastFe = false;
      } else if (b === 0xfe) {
        this.lastFe = true;
      } else {
        this.fail(`byte 0x${b.toString(16)} outside a frame`);
      }
      return;
    }
    if (this.escape) {
      this.frame.push(b | 0xf0);
      this.escape = false;
    } else if (b === 0xff) {
      this.escape = true;
    } else if (b === 0xfd) {
      const frame = this.frame;
      this.frame = null;
      this.onFrame(frame);
    } else {
      this.frame.push(b);
    }
  }

  /** Acts on one whole frame. */
  private onFrame(frame: number[]): void {
    const [command] = frame;
    const spec = this.spec;
    if (command === 0x00) {
      if (frame.length !== 4 + spec.unit) return this.fail(`program frame of ${frame.length} bytes`);
      const wire = (frame[1] << 16) | (frame[2] << 8) | frame[3];
      const address = spec.address(wire);
      if (spec.ignoreBelow !== undefined && wire < spec.ignoreBelow) return this.send([0xfb]);
      if (address < spec.appStart || address + spec.unit - 1 > spec.appEnd || wire % spec.unit !== 0) {
        return this.fail(`program frame for 0x${address.toString(16)}, outside the application area`);
      }
      if (address === this.faults.failAt) {
        if (spec.failed) this.send(new TextEncoder().encode(spec.failed));
        return this.send([0xfa]);
      }
      const offset = address - spec.base;
      if (spec.flash.subarray(offset, offset + spec.unit).some((x) => x !== 0xff)) {
        return this.fail(`program frame for 0x${address.toString(16)}, which is not erased`);
      }
      spec.flash.set(frame.slice(4), offset);
      if (
        this.faults.corruptAt !== undefined &&
        this.faults.corruptAt >= address &&
        this.faults.corruptAt < address + spec.unit
      ) {
        spec.flash[this.faults.corruptAt - spec.base] ^= 0x01;
      }
      this.written.push(address);
      return this.send([0xfb]);
    }
    if (command === 0x01) {
      if (frame.length !== 3) return this.fail(`sum frame of ${frame.length} bytes`);
      const sum = sum16(spec.flash.subarray(0, spec.sumEnd + 1 - spec.base));
      if (((frame[1] << 8) | frame[2]) === sum) return this.send([0xfb]);
      if (spec.failed) this.send(new TextEncoder().encode(spec.failed));
      return this.send([0xfa]);
    }
    if (command === 0x0f) {
      if (frame.length !== 2 || frame[1] !== 0x01) return this.fail('reset frame is not 0F 01');
      this.done = true;
      if (spec.exit) this.send(new TextEncoder().encode(spec.exit));
      return;
    }
    if (command === 0x08) return this.fail('compare command (08): the RAM flasher would erase the boot code');
    this.fail(`unknown command 0x${command.toString(16)}`);
  }
}

/** The main unit's loader for `flash`. */
function mainLoader(flash: Uint8Array, flasher: Uint8Array): LoaderSpec {
  return {
    tag: 'ICOM3484M',
    flash,
    base: MAIN_BASE,
    appStart: MAIN_BASE,
    appEnd: MAIN_APP_END,
    unit: 0x100,
    address: (wire) => 0xff000000 + wire,
    sumEnd: MAIN_BASE + MAIN_SIZE - 1,
    generation: (code) => {
      const tag = String.fromCharCode(...flash.subarray(MAIN_BOOT - MAIN_BASE, MAIN_BOOT - MAIN_BASE + 10));
      return code === 99 || (code === 30 && tag === 'CTCSS AGC\0');
    },
    version: (sent) =>
      parseVersion(sent, '-.AJE') >=
      parseVersion(
        flash.subarray(MAIN_VER_INSTALLED - MAIN_BASE, MAIN_VER_INSTALLED - MAIN_BASE + 8),
        '-.AJE',
      ),
    flasher,
  };
}

/** The head's loader for `flash`. */
function headLoader(flash: Uint8Array, flasher: Uint8Array): LoaderSpec {
  return {
    tag: 'ICOM3484F',
    flash,
    base: HEAD_BASE,
    appStart: HEAD_APP,
    appEnd: HEAD_APP_END,
    unit: 0x80,
    address: (wire) => HEAD_BASE + wire,
    sumEnd: HEAD_APP_END,
    generation: (code) => code === 30,
    version: (sent) => {
      const view = new DataView(flash.buffer, flash.byteOffset);
      const pointer = view.getUint32(HEAD_VER_INSTALLED - HEAD_BASE, true);
      if (pointer === 0xffffffff || pointer < HEAD_APP || pointer > HEAD_APP_END - 7) return true;
      const installed = flash.subarray(pointer - HEAD_BASE, pointer - HEAD_BASE + 8);
      return parseVersion(sent, '-.') >= parseVersion(installed, '-.');
    },
    flasher,
    ignoreBelow: 0x001000,
    exit: 'EXIT ',
    failed: 'ERROR',
  };
}

/** True when `flash` (the main unit's) holds an application the boot block starts. */
function mainSigned(flash: Uint8Array): boolean {
  const at = MAIN_HOOK_SIG - MAIN_BASE;
  return String.fromCharCode(...flash.subarray(at, at + 9)) === 'Icom Inc\0';
}

/** Options for the simulated head. */
export interface SimId5100HeadOptions extends SimId5100Faults {
  /** What the head runs: Icom's application, OpenRTX, or its loader (erased or interrupted). */
  app?: 'stock' | 'openrtx' | 'loader';
  /** The flash, 0x08000000-0x080BFFFF; Icom's image with a calibration page by default. */
  flash?: Uint8Array;
}

/** The head: its application until something sends it to its loader. Shared by the cable and the main's relay. */
export class SimHeadCore {
  /** The flash, 0x08000000-0x080BFFFF. */
  readonly flash: Uint8Array;
  /** The flash as it was at the start, to check what changed. */
  readonly before: Uint8Array;
  loader: LoaderModel | null = null;
  private app: 'stock' | 'openrtx' | 'loader';
  private recent: number[] = [];
  /** Updates finished. */
  updates = 0;

  constructor(
    stock: Id5100Stock,
    private readonly send: (bytes: ArrayLike<number>) => void,
    private readonly options: SimId5100HeadOptions = {},
  ) {
    this.flash = options.flash ?? new Uint8Array(HEAD_SIZE).fill(0xff);
    if (!options.flash) this.flash.set(stock.head);
    this.before = this.flash.slice();
    this.app = options.app ?? 'stock';
    this.flasher = stock.headFlasher;
    if (this.app === 'loader') this.startLoader();
  }

  private readonly flasher: Uint8Array;

  /** Mistakes the host made. */
  get errors(): string[] {
    return this.loader?.errors ?? [];
  }

  /** Runs the loader. */
  startLoader(): void {
    this.loader = new LoaderModel(headLoader(this.flash, this.flasher), (b) => this.send(b), this.options);
  }

  /** Takes one byte from whoever is connected. */
  take(byte: number): void {
    if (this.loader) {
      this.loader.take(byte);
      if (this.loader.done) {
        this.updates++;
        this.loader = null;
        this.app = 'openrtx';
      }
      return;
    }
    this.recent = [...this.recent, byte].slice(-16);
    const wanted = enterLoaderMessage(this.app === 'stock' ? 'stock' : 'openrtx');
    const tail = this.recent.slice(-wanted.length);
    if (tail.length === wanted.length && tail.every((b, i) => b === wanted[i])) {
      this.recent = [];
      this.startLoader();
    }
  }
}

/** The head on its cable. */
export class SimId5100Head extends FakeSerialPort {
  readonly core: SimHeadCore;
  readonly bauds: number[] = [];

  constructor(stock: Id5100Stock = simStock(), options: SimId5100HeadOptions = {}) {
    super({ usbVendorId: 0x0403, usbProductId: 0x6001 });
    this.core = new SimHeadCore(stock, (b) => this.respond(b), options);
  }

  /**
   * SerialPort.open(); the speed is kept to check. A loader left after its checks, before
   * it erased anything, waits for the model tag again by the time the port is opened again.
   */
  override async open(options: SerialOptions): Promise<void> {
    await super.open(options);
    this.bauds.push(options.baudRate);
    if (this.core.loader && !this.core.loader.erased) this.core.startLoader();
  }

  protected onData(bytes: Uint8Array): void {
    for (const b of bytes) this.core.take(b);
  }
}

/** Options for the simulated main unit. */
export interface SimId5100MainOptions extends SimId5100Faults {
  /** What the main runs: Icom's application, OpenRTX, or nothing (no signature: the boot block's loader). */
  app?: 'stock' | 'openrtx' | 'erased';
  /** The flash; Icom's image by default. */
  flash?: Uint8Array;
  /** The head on the main's link, for the relay of `34 84 02`. */
  head?: SimId5100HeadOptions;
  /** The EEPROM, 256 KB; a stock-looking one by default. */
  eeprom?: Uint8Array;
  /** How many dumps to garble (one byte flipped after the CRC was made). */
  garbleDumps?: number;
  /** OpenRTX without the EEPROM commands. */
  noEepromCommands?: boolean;
  /** Optional reply to the read-only Icom version query. */
  versionReply?: Uint8Array;
  /** OpenRTX that hangs before its console: only a [DATA] break held through a restart reaches the loader. */
  hung?: boolean;
}

const SIM_ID5100_VERSIONS = new TextEncoder().encode('1.20-E001.00-E001.20-0001.11-000');

/** The main unit on its [DATA] jack. */
export class SimId5100Main extends FakeSerialPort {
  readonly flash: Uint8Array;
  readonly before: Uint8Array;
  readonly head: SimHeadCore;
  readonly bauds: number[] = [];
  /** Every loader session, oldest first. */
  readonly sessions: LoaderModel[] = [];
  /** Number of read-only version queries received. */
  versionQueries = 0;
  /** Lines the console received, oldest first. */
  readonly commands: string[] = [];
  /** The EEPROM, 0x00000-0x3FFFF. */
  readonly eeprom: Uint8Array;
  /** Addresses eerestore wrote, oldest first. */
  readonly restored: number[] = [];
  /** Addresses eerestore skipped (the calibration page). */
  readonly refused: number[] = [];
  /** True after eeinit. */
  initialised = false;
  private app: 'stock' | 'openrtx' | 'erased';
  private loader: LoaderModel | null = null;
  /** True while the computer holds the [DATA] line in break. */
  private breaking = false;
  /** Restarted with the line in break, then let go: OpenRTX's startup ran the boot block's loader. */
  private bootLoader = false;
  private relaying = false;
  private recent: number[] = [];
  private line: number[] = [];
  private garbleDumps: number;
  private restoring = false;
  /** Lines written and skipped by this eerestore. */
  private session = [0, 0];
  /** True after a whole eedump, as OpenRTX wants before eeinit. */
  dumped = false;
  /** True when eeinit force was sent, which the host never should. */
  forced = false;

  constructor(
    private readonly stock: Id5100Stock = simStock(),
    private readonly options: SimId5100MainOptions = {},
  ) {
    super({ usbVendorId: 0x0403, usbProductId: 0x6001 });
    this.flash = options.flash ?? stock.main.slice();
    this.before = this.flash.slice();
    this.app = options.app ?? 'stock';
    this.head = new SimHeadCore(stock, (b) => this.relaying && this.respond(b), options.head);
    this.eeprom = options.eeprom ?? simEeprom();
    this.garbleDumps = options.garbleDumps ?? 0;
    if (this.app === 'erased') this.flash.fill(0xff, 0, MAIN_APP_END + 1 - MAIN_BASE);
  }

  /** Mistakes the host made, in every session. */
  get errors(): string[] {
    return [...this.sessions.flatMap((s) => s.errors), ...this.head.errors];
  }

  /** What the main runs now. */
  get running(): 'stock' | 'openrtx' | 'erased' {
    return this.app;
  }

  /**
   * SerialPort.open(); the speed is kept to check. A loader that was left after its
   * checks, before it erased anything, has given up by the time the port is opened again,
   * as the radio's does: the main unit runs its application again, and stops relaying to
   * a head whose loader did the same.
   */
  override async open(options: SerialOptions): Promise<void> {
    await super.open(options);
    this.bauds.push(options.baudRate);
    if (this.loader && !this.loader.erased) {
      this.loader = null;
      this.bootLoader = false;
    }
    if (this.relaying && !this.head.loader?.erased) {
      this.relaying = false;
      this.head.loader = null;
    }
  }

  /** Answers the update service's read-only `34 84 04` version query. */
  private answerVersions(): void {
    this.versionQueries++;
    this.respond(this.options.versionReply ?? SIM_ID5100_VERSIONS);
  }

  /**
   * SerialPort.setSignals(). A break let go on a main that runs OpenRTX models the person
   * restarting the radio meanwhile: OpenRTX's startup then runs the boot block's loader.
   */
  override async setSignals(signals: SerialOutputSignals): Promise<void> {
    await super.setSignals(signals);
    if (signals.break === undefined) return;
    if (this.breaking && !signals.break && this.app === 'openrtx') this.bootLoader = true;
    this.breaking = signals.break;
  }

  /** Starts the boot block's loader, as `34 84 00` does. */
  private startLoader(): void {
    this.loader = new LoaderModel(
      mainLoader(this.flash, this.stock.mainFlasher),
      (b) => this.respond(b),
      this.options,
    );
    this.sessions.push(this.loader);
  }

  protected onData(bytes: Uint8Array): void {
    for (const b of bytes) this.take(b);
  }

  /** One byte from the computer. */
  private take(byte: number): void {
    if (this.options.silent) return;
    if (this.relaying) {
      const updates = this.head.updates;
      this.head.take(byte);
      // The head is done: the main unit restarts, and listens to the computer again.
      if (this.head.updates > updates) this.relaying = false;
      return;
    }
    if (this.loader) {
      this.loader.take(byte);
      if (this.loader.done) {
        this.loader = null;
        this.bootLoader = false;
        // The new application: OpenRTX when it is not Icom's own image, nothing without a signature.
        const app = this.flash.subarray(0, MAIN_BOOT - MAIN_BASE);
        const stockApp = this.stock.main.subarray(0, MAIN_BOOT - MAIN_BASE);
        this.app = !mainSigned(this.flash)
          ? 'erased'
          : app.every((b, i) => b === stockApp[i])
            ? 'stock'
            : 'openrtx';
        if (this.app === 'openrtx') this.respondText('\r\nID-5100 main: OpenRTX radio\r\n');
      }
      return;
    }
    if (this.app === 'erased' || this.bootLoader) {
      // No signature, or OpenRTX's startup saw the break: the boot block's own loop
      // answers update and version requests.
      this.recent = [...this.recent, byte].slice(-3);
      if (this.recent.join() === '52,132,4') {
        this.recent = [];
        return this.answerVersions();
      }
      if (this.recent.join() === '52,132,0') {
        this.recent = [];
        this.respond([0xaa]);
        this.startLoader();
      }
      return;
    }
    if (this.options.hung && this.app === 'openrtx') return;
    this.recent = [...this.recent, byte].slice(-3);
    if (this.recent.join() === '52,132,4' && this.app === 'stock') {
      this.recent = [];
      return this.answerVersions();
    }
    if (this.recent.join() === '52,132,0') {
      this.recent = [];
      this.line = [];
      this.respond([0xaa]);
      return this.startLoader();
    }
    if (this.recent.join() === '52,132,2') {
      // Both relay: stock sends its frame, OpenRTX ENTER_LOADER and then the
      // stock frame, so either head goes to its loader (head_relay.cpp)
      this.recent = [];
      this.line = [];
      this.respond([0xaa]);
      this.relaying = true;
      const enter =
        this.app === 'openrtx'
          ? [enterLoaderMessage('openrtx'), enterLoaderMessage('stock')]
          : [enterLoaderMessage('stock')];
      for (const message of enter) for (const b of message) this.head.take(b);
      return;
    }
    if (this.app === 'openrtx') this.console(byte);
  }

  /** OpenRTX's console on the [DATA] port: one command per line. */
  private console(byte: number): void {
    if (byte !== 0x0d && byte !== 0x0a) {
      if (byte >= 0x20 && byte < 0x7f && this.line.length < 600) this.line.push(byte);
      return;
    }
    const text = String.fromCharCode(...this.line);
    this.line = [];
    if (text) {
      this.commands.push(text);
      this.respond(this.run(text));
    }
  }

  /** OpenRTX's answer to one console line, as platform/targets/ID5100_main/console.cpp gives it. */
  private run(text: string): Uint8Array {
    const say = (line: string) => new TextEncoder().encode(line);
    if (this.restoring) return say(this.restoreLine(text));
    const [word, a, b] = text.split(' ');
    if (this.options.noEepromCommands && word.startsWith('ee')) return say('?\r\n');
    if (word === 'st') return say('A 145000000 sql=closed rssi=-120\r\nB 0 sql=closed rssi=-120\r\nok\r\n');
    if (word === 'eedump') {
      const address = a === undefined ? 0 : parseInt(a, 16);
      const length = a === undefined ? 0x40000 : parseInt(b ?? '', 16);
      if (!(address >= 0 && length > 0 && address + length <= 0x40000)) return say('?\r\n');
      const data = this.eeprom.slice(address, address + length);
      const crc = crc32(data);
      if (this.garbleDumps > 0) {
        this.garbleDumps--;
        data[100] ^= 0x01;
      }
      if (address === 0 && length === 0x40000) this.dumped = true;
      const head = say(`EEDUMP ${hex5(address)} ${hex5(length)}\r\n`);
      const tail = say(`EEDUMP CRC32 ${crc.toString(16).toUpperCase().padStart(8, '0')}\r\n`);
      return Uint8Array.from([...head, ...data, ...tail]);
    }
    if (text === 'eerestore') {
      this.restoring = true;
      this.session = [0, 0];
      return say('EERESTORE READY\r\n');
    }
    if (word === 'eeinit') {
      if (a === 'force') this.forced = true;
      if (!this.dumped && a !== 'force') return say('EEINIT ERR run eedump first, or eeinit force\r\n');
      this.initialised = true;
      return say('EEINIT OK\r\n');
    }
    return say('?\r\n');
  }

  /** One line while restoring: "W AAAAA <hex> CCCC" or "END". */
  private restoreLine(line: string): string {
    if (line === 'END') {
      this.restoring = false;
      return `EERESTORE DONE ${this.session[0]} ${this.session[1]}\r\n`;
    }
    const found = /^W ([0-9A-Fa-f]{5}) ((?:[0-9A-Fa-f]{2}){1,64}) ([0-9A-Fa-f]{4})$/.exec(line);
    if (!found) return 'ERR FORMAT\r\n';
    const address = parseInt(found[1], 16);
    const data = Uint8Array.from(found[2].match(/../g)!, (h) => parseInt(h, 16));
    if (crc16(data) !== parseInt(found[3], 16)) return `ERR ${found[1]} CRC\r\n`;
    if (address >= 0x3fb00) {
      this.refused.push(address);
      this.session[1]++;
      return `SKIP ${found[1]}\r\n`;
    }
    if (address + data.length > 0x3fb00) return `ERR ${found[1]} ADDR\r\n`;
    if (data.some((x, i) => x !== this.eeprom[address + i])) {
      this.eeprom.set(data, address);
      this.restored.push(address);
      this.session[0]++;
    }
    return `OK ${found[1]}\r\n`;
  }

  /** Sends text. */
  respondText(text: string): void {
    if (text) this.respond(new TextEncoder().encode(text));
  }
}

/** The EEPROM of a stock radio: Icom's data, calibration at 0x3FB80 included. */
export function simEeprom(seed = 21): Uint8Array {
  return noise(0x40000, seed);
}

/** CRC-16/CCITT-FALSE. */
function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

/** CRC-32 as zlib makes it. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A number as five upper-case hex digits. */
function hex5(value: number): string {
  return value.toString(16).toUpperCase().padStart(5, '0');
}

/** The main unit's flash expected after writing `image` over `before`: only the application area changes. */
export function expectedMainFlash(image: Uint8Array): Uint8Array {
  return image.slice();
}

/** The head's flash expected after writing `image` (0x08000000-0x080BF7FF) over `before`. */
export function expectedHeadFlash(before: Uint8Array, image: Uint8Array): Uint8Array {
  const out = before.slice();
  out.set(image.subarray(HEAD_APP - HEAD_BASE, HEAD_APP_END + 1 - HEAD_BASE), HEAD_APP - HEAD_BASE);
  return out;
}
