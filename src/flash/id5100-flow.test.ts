// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { makeBundle } from '../backup/bundle.ts';
import { simEeprom, simStock, SimId5100Main } from '../sim/id5100.ts';
import {
  breakIntoLoader,
  catIntoLoader,
  eepromBackup,
  eepromOf,
  ID5100,
  id5100Files,
} from './id5100-flow.ts';
import { quietContext } from './types.ts';

const stock = simStock();

describe('the build’s two images', () => {
  it('tells the main unit’s from the head’s, the application area first', () => {
    const names = (...list: string[]) => id5100Files(list.map((name) => ({ name })));
    expect(
      names(
        'openrtx_id5100_head_ci.bin',
        'openrtx_id5100_main_ci_full.bin',
        'openrtx_id5100_main_ci_app.bin',
      ),
    ).toEqual({
      main: { name: 'openrtx_id5100_main_ci_app.bin' },
      head: { name: 'openrtx_id5100_head_ci.bin' },
    });
    expect(names('build/openrtx_id5100_main_full.bin')).toEqual({
      main: { name: 'build/openrtx_id5100_main_full.bin' },
      head: undefined,
    });
    expect(names('openrtx_id5100_main_v1.bin', 'openrtx_id5100_main.map', 'openrtx_id5100_head')).toEqual({
      main: { name: 'openrtx_id5100_main_v1.bin' },
      head: undefined,
    });
  });
});

describe('into Icom’s loader', () => {
  it('sends CAT LD; to a running OpenRTX, which starts the loader', async () => {
    const sim = new SimId5100Main(stock, { app: 'openrtx' });
    await catIntoLoader(sim, quietContext());
    expect(sim.commands).toEqual([]);
    expect(sim.opened).toBe(false);
  });

  it('holds the break until the radio was restarted, and lets go either way', async () => {
    const sim = new SimId5100Main(stock, { app: 'openrtx', hung: true });
    expect(await breakIntoLoader(sim, quietContext(), () => Promise.resolve(false))).toBe(false);
    expect(sim.signals).toEqual([{ break: true }, { break: false }]);
    expect(sim.opened).toBe(false);
    expect(await breakIntoLoader(sim, quietContext(), () => Promise.resolve(true))).toBe(true);
    expect(sim.signals).toHaveLength(4);
  });
});

describe('the EEPROM backup', () => {
  it('is a bundle the page and the command line read back, and a simulated one only for a simulated radio', async () => {
    const eeprom = simEeprom();
    const real = await makeBundle(ID5100, await eepromBackup(eeprom, false), 'openrtx-firmware', new Date());
    expect(real.manifest.idKind).toBe('fingerprint');
    expect(Array.from(await eepromOf(real.zip, false))).toEqual(Array.from(eeprom));
    expect(Array.from(await eepromOf(eeprom, false))).toEqual(Array.from(eeprom));
    const sim = await makeBundle(ID5100, await eepromBackup(eeprom, true), 'openrtx-firmware', new Date());
    expect(sim.manifest.simulated).toBe(true);
    await expect(eepromOf(sim.zip, false)).rejects.toThrow(/simulated radio/);
    expect(Array.from(await eepromOf(sim.zip, true))).toEqual(Array.from(eeprom));
    await expect(eepromOf(new Uint8Array(100), false)).rejects.toThrow(/not a backup of an ID-5100/);
  });
});
