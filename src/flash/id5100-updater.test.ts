// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../bytes.ts';
import { mainProblems, headImage, headProblems } from './id5100.ts';
import { descramble, E7_PINS, stockFromUpdater, unpackUpdater, type StockPins } from './id5100-updater.ts';
import { FlashError } from './types.ts';
import { simStock, simUpdaterExe } from '../sim/id5100.ts';

const stock = simStock();

/** The checksums of the simulated stock, standing in for E7_PINS. */
async function simPins(): Promise<StockPins> {
  return {
    main: await sha256Hex(stock.main),
    mainFlasher: await sha256Hex(stock.mainFlasher),
    head: await sha256Hex(stock.head),
    headFlasher: await sha256Hex(stock.headFlasher),
  };
}

describe('unpackUpdater', () => {
  it('takes every CPU’s image and RAM flasher out of the .exe and out of the zip', async () => {
    const exe = simUpdaterExe(stock);
    for (const file of [exe, zipSync({ '5100_fu_release_e7.exe': exe })]) {
      const cpus = unpackUpdater(file);
      expect(cpus.map((c) => c.tag)).toEqual(['M', 'F', 'S', 'D']);
      expect(cpus[0].target).toBe(0x00f00000);
      expect(cpus[0].flasherLoad).toBe(0x290);
      expect(cpus[3].flasher).toBeUndefined();
      const got = await stockFromUpdater(file, await simPins());
      expect(Array.from(got.main)).toEqual(Array.from(stock.main));
      expect(Array.from(got.headFlasher)).toEqual(Array.from(stock.headFlasher));
    }
  });

  it('refuses another release and anything that is not the updater', async () => {
    await expect(stockFromUpdater(simUpdaterExe(stock))).rejects.toThrow(/Release E7/);
    const garbage = [
      new Uint8Array(0),
      new Uint8Array(100),
      Uint8Array.of(0x4d, 0x5a, 1, 2),
      zipSync({ 'readme.txt': new Uint8Array(10) }),
      zipSync({ 'a.exe': simUpdaterExe(stock), 'b.exe': simUpdaterExe(stock) }),
    ];
    for (const file of garbage) expect(() => unpackUpdater(file)).toThrow(FlashError);
    // A record that points outside the file.
    const broken = simUpdaterExe(stock);
    const marker = broken.findIndex(
      (_, i) => String.fromCharCode(...broken.subarray(i, i + 9)) === 'ICOM3484M',
    );
    broken.fill(0xee, marker - 0x1b2 + 0x30, marker - 0x1b2 + 0x34);
    expect(() => unpackUpdater(broken)).toThrow(FlashError);
  });

  it('descrambles with the running sum over Icom’s table', () => {
    expect(Array.from(descramble(new Uint8Array(3)))).toEqual([0x70, 0xe2, 0x4b]);
  });
});

// Icom's own updater, when a copy is named: ID5100_UPDATER=/path/5100_firmup_release_e7.zip
describe.skipIf(!process.env.ID5100_UPDATER)('Icom’s Release E7 updater', () => {
  it('unpacks to the pinned images, which pass the image checks', async () => {
    const got = await stockFromUpdater(new Uint8Array(readFileSync(process.env.ID5100_UPDATER!)), E7_PINS);
    expect(mainProblems(got.main, got.main)).toEqual([]);
    expect(headProblems(headImage(got.head, got.head), got.head)).toEqual([]);
  });
});
