// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The second half of a full backup (docs/full-backup.md): once OpenRTX is on the radio,
 * its memories are read over rtxlink (FMP Dump) and put with the read made through the
 * original firmware before flashing. That first read stays the copy of record for what
 * it holds; the read through OpenRTX adds what it could not reach, and is checked
 * against it where both hold the same bytes.
 *
 * The catalogue below says, per radio, which memories to read and where OpenRTX writes
 * before a computer can read them, so the bundle can say which bytes are not the
 * original firmware's.
 */
import { withSerial } from '../flash/serial.ts';
import { FlashError, type FlashContext } from '../flash/types.ts';
import { RtxLink, type MemoryArea } from './rtxlink.ts';
import type { BackupPart, PartKind, RadioBackup } from './types.ts';

/** One memory to read, by the name OpenRTX's Meminfo gives it. */
export interface OpenRtxMemory {
  /** The name in the radio's nvmTab: "External flash", "EEPROM", "Cal. data 1"... */
  name: string;
  kind: PartKind;
  /** File name in the bundle, under openrtx/. */
  file: string;
  /** True when the read through the original firmware holds it whole: it is compared with that. */
  inFirstRead?: boolean;
  /** Where OpenRTX writes it before it can be read, and why: those bytes are its own. */
  writtenAtBoot?: { offset: number; size: number; why: string };
}

/** How a radio is read through OpenRTX. */
export interface OpenRtxRead {
  memories: OpenRtxMemory[];
  /** When OpenRTX first writes what is read, for the user: read before then. */
  before: string;
  /** Read on a real radio with this tool. Until then it is behind the experimental gate. */
  checked: boolean;
}

const gdx: OpenRtxRead = {
  memories: [
    { name: 'External flash', kind: 'spi-flash', file: 'spi-flash.bin' },
    { name: 'EEPROM', kind: 'eeprom', file: 'eeprom.bin' },
  ],
  // platform/drivers/NVM/nvmem_GDx.c: settings and VFO at 0xE000-0xF3FF of the EEPROM
  before:
    'OpenRTX writes its settings to the EEPROM when it saves them: read before changing a setting or switching off.',
  checked: false,
};

/** Every radio that can be read through OpenRTX, by radio ID. */
export const OPENRTX_READS: Partial<Record<string, OpenRtxRead>> = {
  gd77: gdx,
  dm1801: gdx,
  md9600: {
    memories: [
      {
        name: 'External flash',
        kind: 'spi-flash',
        file: 'spi-flash.bin',
        inFirstRead: true,
        // platform/drivers/NVM/nvmem_MDx.c: eeep_init() erases this when it finds no page of its own
        writtenAtBoot: {
          offset: 0xffb000,
          size: 0x5000,
          why: 'OpenRTX keeps its settings there and erases it when it first starts',
        },
      },
      { name: 'Cal. data 1', kind: 'info', file: 'security-register-1.bin' },
      { name: 'Cal. data 2', kind: 'info', file: 'security-register-2.bin' },
      { name: 'Hardware Info', kind: 'info', file: 'security-register-3.bin' },
    ],
    before: 'The rest is not written until you change a setting.',
    checked: false,
  },
};

/** How `radio` is read through OpenRTX, if it can be. */
export function openRtxReadFor(radioId: string): OpenRtxRead | null {
  return OPENRTX_READS[radioId] ?? null;
}

/** Bytes asked for in one Dump: small enough that a failure costs little. */
export const CHUNK = 0x10000;

/** The part of the first read that holds all of `memory`, if the catalogue says there is one and it is whole. */
function heldBy(first: RadioBackup | null, memory: OpenRtxMemory, size: number): BackupPart | null {
  if (!memory.inFirstRead) return null;
  return (
    first?.parts.find(
      (p) => p.kind === memory.kind && p.complete && (p.address ?? 0) === 0 && p.data.length >= size,
    ) ?? null
  );
}

/** Start offsets of the CHUNK-sized pieces where `a` and `b` differ, outside `skip`. */
export function differences(a: Uint8Array, b: Uint8Array, skip?: { offset: number; size: number }): number[] {
  const out: number[] = [];
  for (let at = 0; at < a.length; at += CHUNK) {
    for (let i = at; i < Math.min(at + CHUNK, a.length); i++) {
      if (skip && i >= skip.offset && i < skip.offset + skip.size) continue;
      if (a[i] !== b[i]) {
        out.push(at);
        break;
      }
    }
  }
  return out;
}

const hex = (n: number) => `0x${n.toString(16).toUpperCase()}`;

/**
 * Reads `radioId`'s memories through OpenRTX on `port`, and puts them with `first`, the
 * read through the original firmware, when there is one. A memory `first` holds whole is
 * read once and compared with it; any other is read twice. Ends file transfer mode, which
 * restarts the radio.
 */
export async function readThroughOpenRtx(
  port: SerialPort,
  radioId: string,
  first: RadioBackup | null,
  ctx: FlashContext,
): Promise<RadioBackup> {
  const plan = openRtxReadFor(radioId);
  if (!plan) throw new FlashError('This radio cannot be read through OpenRTX yet.');

  return withSerial(port, { baudRate: 115200 }, async (input, output) => {
    const link = new RtxLink(input, output);
    ctx.progress({ phase: 'connect', done: 0, total: 1 });
    await link.enterFileMode();
    const areas = await link.meminfo();
    ctx.log(`OpenRTX memories: ${areas.map((a) => `${a.name} (${a.size} bytes)`).join(', ')}`);

    const found = plan.memories.map((m) => {
      const area = areas.find((a) => a.name === m.name);
      if (!area) throw new FlashError(`This OpenRTX build has no memory called "${m.name}".`);
      return { memory: m, area, held: heldBy(first, m, area.size) };
    });
    const done = { bytes: 0, total: found.reduce((n, f) => n + f.area.size * (f.held ? 1 : 2), 0) };
    const onBytes = (n: number) => {
      done.bytes += n;
      ctx.progress({ phase: 'read', done: done.bytes, total: done.total });
    };
    const readArea = async (area: MemoryArea): Promise<Uint8Array> => {
      const out = new Uint8Array(area.size);
      for (let at = 0; at < area.size; at += CHUNK) {
        const n = Math.min(CHUNK, area.size - at);
        out.set(await link.dump(area.index, at, n, onBytes), at);
      }
      return out;
    };

    const parts: BackupPart[] = [];
    const notes: string[] = [];
    let full = true;
    for (const { memory, area, held } of found) {
      ctx.log(`Reading ${memory.name}: ${area.size} bytes${held ? ', once' : ', twice'}`);
      const data = await readArea(area);
      const against = held ? held.data.subarray(0, area.size) : await readArea(area);
      const differ = differences(data, against, memory.writtenAtBoot);
      const notesHere: string[] = [];
      if (differ.length > 0) {
        full = false;
        notesHere.push(
          `${held ? 'Differs from the read through the original firmware' : 'Two reads differ'} at ` +
            `${differ.map(hex).join(', ')}.`,
        );
      }
      const boot = memory.writtenAtBoot;
      if (boot) {
        notesHere.push(
          `${hex(boot.offset)} to ${hex(boot.offset + boot.size)} is OpenRTX's: ${boot.why}.` +
            (held ? ' The read through the original firmware holds what was there.' : ''),
        );
        // Bytes only OpenRTX's read has are not the original's
        if (!held) full = false;
      }
      parts.push({
        file: `openrtx/${memory.file}`,
        kind: memory.kind,
        address: 0,
        data,
        complete: differ.length === 0 && !boot,
        source: 'openrtx',
        ...(notesHere.length > 0 ? { note: notesHere.join(' ') } : {}),
      });
    }
    notes.push(`Read through OpenRTX over rtxlink. ${plan.before}`);

    await link.reboot();
    const own: RadioBackup = {
      radioId: first?.radioId ?? null,
      idKind: first?.idKind ?? null,
      parts,
      notes,
      full,
    };
    return first ? { ...own, ...joined(first, own) } : { ...own, full: false };
  });
}

/** The first read and the read through OpenRTX, as one; the first read's parts come first. */
function joined(first: RadioBackup, own: RadioBackup): RadioBackup {
  return {
    radioId: first.radioId,
    idKind: first.idKind,
    ...(first.firmware ? { firmware: first.firmware } : {}),
    parts: [...first.parts, ...own.parts],
    notes: [...first.notes.map((n) => `First read: ${n}`), ...own.notes],
    ...(first.simulated ? { simulated: true } : {}),
    full: own.full === true,
  };
}
