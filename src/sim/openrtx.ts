// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * A simulated radio running OpenRTX, on its USB serial port: CAT until "ZT1;", then
 * rtxlink frames, answering FMP Meminfo, Dump, Reset and Reboot over the memories of a
 * radio, as OpenRTX's Fmp.cpp does. Faults can be switched on to test the reader.
 */
import { crcAugCcitt, encodeFrame } from '../backup/rtxlink.ts';
import { FakeSerialPort } from './serial.ts';

/** One memory, as the radio's nvmTab lists it. */
export interface SimArea {
  name: string;
  data: Uint8Array;
  writable?: boolean;
}

/** What can go wrong, on purpose. */
export interface SimOpenRtxOptions {
  /** The radio answers Meminfo with ENOTSUP: a build without memory dumps. */
  noMeminfo?: boolean;
  /** The first DAT block with this number is lost once. */
  dropBlock?: number;
  /** Every other read of this area gives a different byte at this offset. */
  flicker?: { area: number; offset: number };
  /** The radio does not answer at all. */
  silent?: boolean;
  /** The radio starts in frames already, as an earlier session left it. */
  inFrames?: boolean;
}

const SOH = 0x01;
const PORT_FMP = 0x02;
const PORT_DAT = 0x03;
const BLOCK = 1024;
const EINVAL = 22;
const ENODEV = 19;
const ENOTSUP = 95;

/** A radio running OpenRTX with rtxlink memory dumps. */
export class SimOpenRtx extends FakeSerialPort {
  /** Every FMP command received, oldest first. */
  readonly commands: number[] = [];
  /** True once FMP Reboot came: the radio restarted. */
  rebooted = false;
  private frames: boolean;
  private text = '';
  private rx: number[] = [];
  private transfer: { data: Uint8Array; seq: number; sent: number; started: boolean } | null = null;
  private dropped = false;
  private readonly reads = new Map<number, number>();

  constructor(
    readonly areas: SimArea[],
    private readonly options: SimOpenRtxOptions = {},
  ) {
    // OpenRTX's own USB IDs: STMicroelectronics' virtual COM port
    super({ usbVendorId: 0x0483, usbProductId: 0x5740 });
    this.frames = options.inFrames ?? false;
  }

  protected onData(bytes: Uint8Array): void {
    if (this.options.silent) return;
    for (const b of bytes) {
      if (this.frames) this.frameByte(b);
      else this.textByte(b);
    }
  }

  private textByte(b: number): void {
    this.text += String.fromCharCode(b);
    if (b !== 0x3b) return;
    if (this.text.endsWith('ZT1;')) {
      this.respond(new TextEncoder().encode('ZT1;'));
      this.frames = true;
    }
    this.text = '';
  }

  private frameByte(b: number): void {
    if (this.rx.length === 0 && b !== SOH) return;
    this.rx.push(b);
    if (this.rx.length < 4) return;
    const length = this.rx[2] | (this.rx[3] << 8);
    if (this.rx.length < 6 + length) return;
    const frame = Uint8Array.from(this.rx);
    this.rx = [];
    if (crcAugCcitt(frame.subarray(1)) !== 0) return;
    const payload = frame.subarray(4, 4 + length);
    if (frame[1] === PORT_FMP) this.fmp(payload);
    else if (frame[1] === PORT_DAT) this.dat(payload[0]);
  }

  private send(port: number, payload: ArrayLike<number>): void {
    this.respond(encodeFrame(port, Uint8Array.from(payload)));
  }

  private reply(cmd: number, status: number, args: Uint8Array[] = []): void {
    const out = [cmd, status, args.length, ...args.map((a) => a.length)];
    for (const a of args) out.push(...a);
    this.send(PORT_FMP, out);
  }

  private fmp(req: Uint8Array): void {
    const cmd = req[0];
    this.commands.push(cmd);
    const n = req[1];
    const params: number[] = [];
    let at = 2 + n;
    for (let i = 0; i < n; i++) {
      const len = req[2 + i];
      const v = new DataView(req.buffer, req.byteOffset + at, len);
      params.push(len === 4 ? v.getUint32(0, true) : req[at]);
      at += len;
    }
    switch (cmd) {
      case 0x01:
        return this.options.noMeminfo ? this.reply(cmd, ENOTSUP) : this.reply(cmd, 0, this.areas.map(entry));
      case 0x02:
        return this.dump(cmd, params);
      case 0x11:
        this.reply(cmd, 0);
        this.rebooted = true;
        this.frames = false;
        return;
      case 0xff:
        this.transfer = null;
        return this.reply(cmd, 0);
      default:
        return this.reply(cmd, ENOTSUP);
    }
  }

  private dump(cmd: number, [index, offset, length]: number[]): void {
    const area = this.areas[index];
    if (!area) return this.reply(cmd, ENODEV);
    if (length === 0 || offset + length > area.data.length) return this.reply(cmd, EINVAL);
    const data = area.data.slice(offset, offset + length);
    const flicker = this.options.flicker;
    if (flicker?.area === index) {
      const count = (this.reads.get(index) ?? 0) + 1;
      this.reads.set(index, count);
      const at = flicker.offset - offset;
      if (count % 2 === 0 && at >= 0 && at < length) data[at] ^= 0xff;
    }
    this.transfer = { data, seq: 0, sent: 0, started: false };
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, length, true);
    this.reply(cmd, 0, [size]);
  }

  private dat(control: number): void {
    const t = this.transfer;
    if (!t) return;
    if (control === 0x06) {
      if (t.started) {
        t.sent += Math.min(BLOCK, t.data.length - t.sent);
        t.seq++;
      }
      t.started = true;
      // The ACK after the last block ends the transfer
      if (t.sent >= t.data.length) {
        this.transfer = null;
        return;
      }
    } else if (control !== 0x15) return;
    if (this.options.dropBlock === t.seq && !this.dropped) {
      this.dropped = true;
      return;
    }
    const seq = t.seq & 0xff;
    this.send(PORT_DAT, [seq, seq ^ 0xff, ...t.data.subarray(t.sent, t.sent + BLOCK)]);
  }
}

/** One Meminfo entry: name in 24 bytes, size, flags. */
function entry(area: SimArea): Uint8Array {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(area.name).subarray(0, 23));
  const view = new DataView(out.buffer);
  view.setUint32(24, area.data.length, true);
  view.setUint32(28, area.writable === false ? 0 : 1, true);
  return out;
}

/** Deterministic bytes for a memory the stock read never saw. */
function filler(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed * 2654435761;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/**
 * OpenRTX on a simulated `radioId`, after the simulated stock read whose memories
 * `stock` gives, when there was one: the same radio, with what OpenRTX writes at its
 * first start already written. Null for a radio with no rtxlink memories.
 */
export function simOpenRtxFor(
  radioId: string,
  stock: ((kind: 'spi-flash' | 'eeprom', address: number, size: number) => Uint8Array) | null,
  options: SimOpenRtxOptions = {},
): SimOpenRtx | null {
  const from = (kind: 'spi-flash' | 'eeprom', size: number, seed: number) => {
    const got = stock?.(kind, 0, size);
    return got?.length === size ? got.slice() : filler(size, seed);
  };
  switch (radioId) {
    case 'gd77':
    case 'dm1801':
      return new SimOpenRtx(
        [
          { name: 'External flash', data: filler(0x100000, 31) },
          { name: 'EEPROM', data: from('eeprom', 0x10000, 32) },
        ],
        options,
      );
    case 'md9600': {
      const flash = from('spi-flash', 0x1000000, 33);
      // eeep_init() erases its pages when it finds none of its own
      flash.fill(0xff, 0xffb000);
      return new SimOpenRtx(
        [
          { name: 'External flash', data: flash },
          { name: 'Cal. data 1', data: filler(256, 34), writable: false },
          { name: 'Cal. data 2', data: filler(256, 35), writable: false },
          { name: 'Hardware Info', data: filler(256, 36), writable: false },
        ],
        options,
      );
    }
    default:
      return null;
  }
}
