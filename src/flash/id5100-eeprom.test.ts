// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  crc16,
  crc32,
  EEPROM_PROTECTED,
  EEPROM_SIZE,
  initEeprom,
  readEeprom,
  restoreEeprom,
  waitForOpenRtx,
} from './id5100-eeprom.ts';
import { quietContext } from './types.ts';
import { simEeprom, simStock, SimId5100Main, type SimId5100MainOptions } from '../sim/id5100.ts';

const fast = { lineTimeoutMs: 50, attempts: 2 };

/** A main unit running OpenRTX, with a stock EEPROM. */
function openrtx(options: SimId5100MainOptions = {}) {
  return new SimId5100Main(simStock(), { app: 'openrtx', ...options });
}

describe('the EEPROM through OpenRTX’s console', () => {
  it('uses CRC-16/CCITT-FALSE and zlib’s CRC-32', () => {
    const check = new TextEncoder().encode('123456789');
    expect(crc16(check)).toBe(0x29b1);
    expect(crc32(check)).toBe(0xcbf43926);
  });

  it('reads the whole EEPROM twice and gets the radio’s bytes', async () => {
    const sim = openrtx();
    const got = await readEeprom(sim, quietContext(), true, fast);
    expect(got.length).toBe(EEPROM_SIZE);
    expect(Array.from(got)).toEqual(Array.from(sim.eeprom));
    expect(sim.commands).toEqual(['eedump', 'eedump']);
    expect(sim.restored).toEqual([]);
  });

  it('reads a garbled dump again', async () => {
    const sim = openrtx({ garbleDumps: 1 });
    const log: string[] = [];
    const got = await readEeprom(sim, quietContext({ log: (l) => log.push(l) }), false, fast);
    expect(Array.from(got)).toEqual(Array.from(sim.eeprom));
    expect(log.join()).toMatch(/garbled/);
  });

  it('says so when OpenRTX has no EEPROM commands, or the radio does not run OpenRTX', async () => {
    await expect(readEeprom(openrtx({ noEepromCommands: true }), quietContext(), true, fast)).rejects.toThrow(
      /no EEPROM commands/,
    );
    await expect(readEeprom(new SimId5100Main(simStock()), quietContext(), true, fast)).rejects.toThrow(
      /did not answer/,
    );
  });

  it('writes a backup back, never the calibration page, and checks it', async () => {
    const backup = simEeprom(21);
    const sim = openrtx({ eeprom: backup.slice() });
    sim.eeprom.fill(0, 0, 0x50);
    sim.eeprom.fill(0, 0x3fb00, 0x3fb10);
    const written = await restoreEeprom(sim, backup, quietContext(), fast);
    expect(written).toBe(2);
    expect(sim.restored).toEqual([0, 0x40]);
    expect(sim.refused).toEqual([]);
    expect(sim.commands.filter((c) => c.startsWith('W ')).length).toBe(EEPROM_PROTECTED / 64);
    expect(Array.from(sim.eeprom.subarray(0, EEPROM_PROTECTED))).toEqual(
      Array.from(backup.subarray(0, EEPROM_PROTECTED)),
    );
    expect(Array.from(sim.eeprom.subarray(0x3fb00, 0x3fb10))).toEqual(new Array(16).fill(0));
    expect(await restoreEeprom(sim, backup, quietContext(), fast)).toBe(0);
    await expect(restoreEeprom(sim, new Uint8Array(10), quietContext(), fast)).rejects.toThrow(/262144/);
  });

  it('refuses a backup of another radio before writing anything', async () => {
    const sim = openrtx();
    const other = simEeprom(22);
    await expect(restoreEeprom(sim, other, quietContext(), fast)).rejects.toThrow(/another radio/);
    await expect(initEeprom(sim, other, quietContext(), fast)).rejects.toThrow(/another radio/);
    expect(sim.restored).toEqual([]);
    expect(sim.initialised).toBe(false);
  });

  it('sets up the EEPROM only when it matches the backup, and never with force', async () => {
    const sim = openrtx();
    const backup = sim.eeprom.slice();
    const changed = backup.slice();
    changed[0x10] ^= 1;
    await expect(initEeprom(sim, changed, quietContext(), fast)).rejects.toThrow(/no longer matches/);
    expect(sim.initialised).toBe(false);
    await waitForOpenRtx(sim, quietContext(), 500, fast);
    await initEeprom(sim, backup, quietContext(), fast);
    expect(sim.initialised).toBe(true);
    expect(sim.forced).toBe(false);
    await expect(waitForOpenRtx(new SimId5100Main(simStock()), quietContext(), 100, fast)).rejects.toThrow(
      /did not answer/,
    );
  });
});
