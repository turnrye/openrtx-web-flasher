// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * rtxlink v2, the computer's side, as far as reading memories goes: OpenRTX's serial
 * port starts in CAT mode, "ZT1;" switches it to frames, FMP Meminfo lists the radio's
 * memories and FMP Dump reads one of them in DAT blocks. The same protocol as
 * OpenRTX's scripts/rtxlink.py:
 *
 *     frame: SOH | port | length (u16 LE) | payload | CRC-16/AUG-CCITT (BE)
 *     FMP request:  cmd | n | n lengths | parameters
 *     FMP response: cmd | errno | n | n lengths | arguments
 *     DAT block:    seq | ~seq | up to 1024 bytes; ACK asks for the next, NAK again
 */
import type { SerialReader } from '../flash/serial.ts';
import { FlashError } from '../flash/types.ts';

const SOH = 0x01;
const PORT_FMP = 0x02;
const PORT_DAT = 0x03;
const MAX_PAYLOAD = 1026;
const ACK = 0x06;
const NAK = 0x15;
/** Wait for a frame, in milliseconds; the radio's DAT timeout is 2000. */
const FRAME_MS = 1000;
/** Blocks asked for again before the transfer is given up, as the radio allows. */
const RETRIES = 10;

/** FMP commands. */
export const FMP = { meminfo: 0x01, dump: 0x02, reboot: 0x11, reset: 0xff } as const;
/** Bytes of one Meminfo entry: name (24, NUL-padded), size, flags. */
const MEMINFO_SIZE = 32;
/** The errno numbers FMP answers with that the flasher explains. */
const ENOTSUP = 95;

/** CRC-16/AUG-CCITT: polynomial 0x1021, starting at 0x1D0F. */
export function crcAugCcitt(bytes: Uint8Array, crc = 0x1d0f): number {
  for (const b of bytes) {
    crc ^= b << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** One frame for `port`. */
export function encodeFrame(port: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length + 2);
  out.set([SOH, port, payload.length & 0xff, payload.length >> 8]);
  out.set(payload, 4);
  const crc = crcAugCcitt(out.subarray(1, 4 + payload.length));
  out[4 + payload.length] = crc >> 8;
  out[5 + payload.length] = crc & 0xff;
  return out;
}

/** An FMP request. */
export function fmpRequest(cmd: number, params: Uint8Array[] = []): Uint8Array {
  const total = params.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(2 + params.length + total);
  out[0] = cmd;
  out[1] = params.length;
  let at = 2 + params.length;
  params.forEach((p, i) => {
    out[2 + i] = p.length;
    out.set(p, at);
    at += p.length;
  });
  return out;
}

/** A 32-bit FMP parameter. */
export function u32(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24]);
}

/** One memory of the radio, as Meminfo lists it. */
export interface MemoryArea {
  index: number;
  name: string;
  size: number;
  writable: boolean;
}

/** One conversation with OpenRTX over rtxlink. */
export class RtxLink {
  constructor(
    private readonly input: SerialReader,
    private readonly output: WritableStreamDefaultWriter<Uint8Array>,
  ) {}

  /**
   * Switches the line from CAT to frames. A radio left in frames by an earlier session
   * ignores the text; it answers an FMP Reset instead.
   */
  async enterFileMode(): Promise<void> {
    await this.input.drainChunks(100, Infinity);
    await this.output.write(new TextEncoder().encode(';ZT1;'));
    let got = '';
    while (!got.endsWith('ZT1;')) {
      const b = await this.input.readByte(FRAME_MS);
      if (b === null) return this.reset();
      got = (got + String.fromCharCode(b)).slice(-16);
    }
  }

  /** FMP Reset, for a radio already in frames. */
  private async reset(): Promise<void> {
    try {
      if ((await this.fmp(FMP.reset)).status === 0) return;
    } catch {
      // Not answering frames either
    }
    throw new FlashError(
      'The radio did not answer on this serial port. Check it runs OpenRTX and is not in a menu.',
    );
  }

  private async send(port: number, payload: Uint8Array): Promise<void> {
    await this.output.write(encodeFrame(port, payload));
  }

  /** The next whole frame, skipping noise and damaged frames; null after `ms` of nothing. */
  async frame(ms = FRAME_MS): Promise<{ port: number; payload: Uint8Array } | null> {
    for (;;) {
      const b = await this.input.readByte(ms);
      if (b === null) return null;
      if (b !== SOH) continue;
      const head = new Uint8Array(3);
      if ((await this.input.read(head, 0, ms)) < 3) return null;
      const length = head[1] | (head[2] << 8);
      if (length > MAX_PAYLOAD) continue;
      const rest = new Uint8Array(length + 2);
      if ((await this.input.read(rest, 0, ms)) < rest.length) return null;
      const covered = new Uint8Array(3 + rest.length);
      covered.set(head);
      covered.set(rest, 3);
      if (crcAugCcitt(covered) !== 0) continue;
      return { port: head[0], payload: rest.subarray(0, length) };
    }
  }

  /** Sends an FMP request; its status (an errno, 0 for success) and arguments. */
  async fmp(cmd: number, params: Uint8Array[] = []): Promise<{ status: number; args: Uint8Array[] }> {
    await this.send(PORT_FMP, fmpRequest(cmd, params));
    for (;;) {
      const f = await this.frame();
      if (!f) throw new FlashError('OpenRTX did not answer the request.');
      if (f.port !== PORT_FMP || f.payload[0] !== cmd || f.payload.length < 3) continue;
      const n = f.payload[2];
      const args: Uint8Array[] = [];
      let at = 3 + n;
      for (let i = 0; i < n; i++) {
        const len = f.payload[3 + i];
        args.push(f.payload.slice(at, at + len));
        at += len;
      }
      return { status: f.payload[1], args };
    }
  }

  /** The radio's memories. */
  async meminfo(): Promise<MemoryArea[]> {
    const { status, args } = await this.fmp(FMP.meminfo);
    if (status === ENOTSUP) {
      throw new FlashError(
        'This OpenRTX build cannot list its memories (FMP Meminfo). Flash a build with rtxlink memory dumps.',
      );
    }
    if (status !== 0) throw new FlashError(`OpenRTX refused to list its memories (error ${status}).`);
    return args
      .filter((a) => a.length >= MEMINFO_SIZE)
      .map((a, index) => {
        const view = new DataView(a.buffer, a.byteOffset, a.byteLength);
        const end = a.indexOf(0);
        return {
          index,
          name: new TextDecoder().decode(a.subarray(0, end < 0 || end > 24 ? 24 : end)),
          size: view.getUint32(24, true),
          writable: (view.getUint32(28, true) & 1) === 1,
        };
      });
  }

  /** `length` bytes of memory `area` from `offset`, read as they are. */
  async dump(
    area: number,
    offset: number,
    length: number,
    onBytes?: (n: number) => void,
  ): Promise<Uint8Array> {
    const { status } = await this.fmp(FMP.dump, [u32(area), u32(offset), u32(length)]);
    if (status !== 0) throw new FlashError(`OpenRTX refused to read memory ${area} (error ${status}).`);
    const out = new Uint8Array(length);
    let got = 0;
    let seq = 0;
    await this.send(PORT_DAT, new Uint8Array([ACK]));
    while (got < length) {
      const block = await this.block(seq);
      out.set(block.subarray(0, length - got), got);
      got += block.length;
      seq++;
      onBytes?.(block.length);
      // Asks for the next block; after the last one it ends the transfer
      await this.send(PORT_DAT, new Uint8Array([ACK]));
    }
    return out;
  }

  /** The DAT block numbered `seq`, asked for again when it does not come. */
  private async block(seq: number): Promise<Uint8Array> {
    for (let tries = 0; tries <= RETRIES; tries++) {
      for (;;) {
        const f = await this.frame();
        if (!f) break;
        const p = f.payload;
        if (f.port !== PORT_DAT || p.length < 2 || (p[0] ^ p[1]) !== 0xff) continue;
        if (p[0] === (seq & 0xff)) return p.slice(2);
      }
      await this.send(PORT_DAT, new Uint8Array([NAK]));
    }
    throw new FlashError('OpenRTX stopped sending the memory.');
  }

  /** Ends file transfer mode: the radio restarts. Its answer may not get through. */
  async reboot(): Promise<void> {
    await this.send(PORT_FMP, fmpRequest(FMP.reboot));
  }
}
