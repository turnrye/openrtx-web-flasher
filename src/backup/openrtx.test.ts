// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { FlashContext } from '../flash/types.ts';
import { SimOpenRtx } from '../sim/openrtx.ts';
import { CHUNK, differences, readThroughOpenRtx } from './openrtx.ts';
import type { RadioBackup } from './types.ts';

const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed) & 0xff);

const ctx: FlashContext = {
  progress: () => {},
  log: () => {},
  sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
} as unknown as FlashContext;

/** A GD-77 the size of a test: the names are the real ones. */
const gd77 = (options = {}) =>
  new SimOpenRtx(
    [
      { name: 'External flash', data: bytes(3 * CHUNK + 100, 1) },
      { name: 'EEPROM', data: bytes(0x10000, 2) },
    ],
    options,
  );

describe('differences', () => {
  it('names the chunks that differ, outside what is skipped', () => {
    const a = bytes(3 * CHUNK);
    const b = a.slice();
    b[10] ^= 1;
    b[2 * CHUNK + 5] ^= 1;
    expect(differences(a, b)).toEqual([0, 2 * CHUNK]);
    expect(differences(a, b, { offset: 2 * CHUNK, size: 16 })).toEqual([0]);
  });
});

describe('readThroughOpenRtx', () => {
  it('reads every memory twice when there is no first read, and is never full', async () => {
    const radio = gd77();
    const read = await readThroughOpenRtx(radio, 'gd77', null, ctx);
    expect(read.parts.map((p) => [p.file, p.data.length, p.complete, p.source])).toEqual([
      ['openrtx/spi-flash.bin', 3 * CHUNK + 100, true, 'openrtx'],
      ['openrtx/eeprom.bin', 0x10000, true, 'openrtx'],
    ]);
    expect(read.parts[0].data).toEqual(radio.areas[0].data);
    // Twice per area, in chunks: 4 chunks of flash and 1 of EEPROM
    expect(radio.commands.filter((c) => c === 0x02).length).toBe(10);
    expect(radio.rebooted).toBe(true);
    expect(read.full).toBe(false);
  });

  it('puts the first read first and is full when both reads agree', async () => {
    const first: RadioBackup = {
      radioId: 'abc',
      idKind: 'fingerprint',
      parts: [{ file: 'eeprom.bin', kind: 'eeprom', address: 0x80, data: bytes(16), complete: true }],
      notes: ['a note'],
      firmware: 'R4.0',
    };
    const read = await readThroughOpenRtx(gd77(), 'gd77', first, ctx);
    expect(read.parts.map((p) => p.file)).toEqual([
      'eeprom.bin',
      'openrtx/spi-flash.bin',
      'openrtx/eeprom.bin',
    ]);
    expect(read.radioId).toBe('abc');
    expect(read.firmware).toBe('R4.0');
    expect(read.notes[0]).toBe('First read: a note');
    expect(read.full).toBe(true);
  });

  it('says where two reads differ', async () => {
    const read = await readThroughOpenRtx(gd77({ flicker: { area: 1, offset: 0x1234 } }), 'gd77', null, ctx);
    const eeprom = read.parts[1];
    expect(eeprom.complete).toBe(false);
    expect(eeprom.note).toMatch(/Two reads differ at 0x0/);
  });

  it('checks the MD-9600 flash against the first read, but for what OpenRTX erased', async () => {
    const size = 0x1000000;
    const stock = bytes(size, 5);
    const now = stock.slice();
    now.fill(0xff, 0xffb000);
    const radio = new SimOpenRtx([
      { name: 'External flash', data: now },
      { name: 'Cal. data 1', data: bytes(256, 1), writable: false },
      { name: 'Cal. data 2', data: bytes(256, 2), writable: false },
      { name: 'Hardware Info', data: bytes(256, 3), writable: false },
    ]);
    const first: RadioBackup = {
      radioId: 'uid',
      idKind: 'mcu-uid',
      parts: [
        { file: 'spi-flash.bin', kind: 'spi-flash', data: stock, complete: true },
        { file: 'info-07.bin', kind: 'info', data: bytes(512, 9), complete: true },
      ],
      notes: [],
    } as unknown as RadioBackup;
    const read = await readThroughOpenRtx(radio, 'md9600', first, ctx);
    const flash = read.parts.find((p) => p.file === 'openrtx/spi-flash.bin')!;
    expect(flash.note).not.toMatch(/Differs/);
    expect(flash.note).toMatch(/0xFFB000 to 0x1000000 is OpenRTX's/);
    // The flash is read once, the security registers twice
    expect(radio.commands.filter((c) => c === 0x02).length).toBe(size / CHUNK + 6);
    expect(
      read.parts.filter((p) => p.file.startsWith('openrtx/security-register')).every((p) => p.complete),
    ).toBe(true);
    expect(read.full).toBe(true);
  }, 60_000);

  it('refuses a radio it has no plan for', async () => {
    await expect(readThroughOpenRtx(gd77(), 'c62', null, ctx)).rejects.toThrow(
      /cannot be read through OpenRTX/,
    );
  });
});
