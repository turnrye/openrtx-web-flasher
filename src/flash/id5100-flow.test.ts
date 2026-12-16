// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { makeBundle } from '../backup/bundle.ts';
import {
  expectedHeadFlash,
  simEeprom,
  simHeadImage,
  simMainImage,
  simStock,
  SimId5100Head,
  SimId5100Main,
} from '../sim/id5100.ts';
import { headImage, MAIN_BASE, MAIN_BOOT } from './id5100.ts';
import {
  breakIntoLoader,
  catIntoLoader,
  eepromBackup,
  eepromOf,
  ID5100,
  id5100Files,
  runId5100,
  type Id5100Hooks,
  type Id5100Job,
} from './id5100-flow.ts';
import { quietContext, WrongRadioError } from './types.ts';

const stock = simStock();
/** OpenRTX's main-unit image as CI builds it: the application area alone. */
const MAIN_APP = simMainImage(6).subarray(0, MAIN_BOOT - MAIN_BASE);
/** OpenRTX's head image as CI builds it: from 0x08004000 on. */
const HEAD = simHeadImage(7).subarray(0x4000, 0xbf800);

/** A job for `action` with nothing chosen but what is given. */
function job(action: Id5100Job['action'], given: Partial<Id5100Job> = {}): Id5100Job {
  return {
    action,
    checkOnly: false,
    mainEntry: 'none',
    headRoute: 'main',
    headEntry: 'none',
    stock,
    image: null,
    eeprom: null,
    ...given,
  };
}

/** Hooks on `main` (and `head` on its cable), recording what was asked. */
function hooks(
  main: SimId5100Main,
  head?: SimId5100Head,
  answers: { restarted?: boolean; setUp?: boolean } = {},
) {
  const asked: string[] = [];
  const backups: Uint8Array[] = [];
  const given: Id5100Hooks = {
    ctx: quietContext(),
    ports: {
      main: () => Promise.resolve(main),
      head: (entry) => {
        asked.push(`head ${entry}`);
        return Promise.resolve(head!);
      },
    },
    restarted: () => {
      asked.push('restarted');
      return Promise.resolve(answers.restarted ?? true);
    },
    backedUp: (eeprom) => {
      backups.push(eeprom);
      return Promise.resolve(answers.setUp ?? true);
    },
  };
  return { given, asked, backups };
}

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

describe('the page’s actions', () => {
  it('installs the application area: flash, wait, back up twice-read, then set up', async () => {
    const sim = new SimId5100Main(stock);
    const { given, backups } = hooks(sim);
    const outcome = await runId5100(job('install', { image: MAIN_APP }), given);
    expect(outcome).toEqual({ kind: 'installed', setUp: true });
    expect(sim.errors).toEqual([]);
    expect(Array.from(sim.flash.subarray(0, MAIN_APP.length))).toEqual(Array.from(MAIN_APP));
    // Icom's boot block came from the updater.
    expect(Array.from(sim.flash.subarray(MAIN_APP.length))).toEqual(
      Array.from(stock.main.subarray(MAIN_APP.length)),
    );
    expect(backups.map((b) => b.length)).toEqual([0x40000]);
    expect(Array.from(backups[0])).toEqual(Array.from(simEeprom()));
    expect(sim.commands.filter((c) => c === 'eedump')).toHaveLength(3);
    expect(sim.initialised).toBe(true);
    expect(sim.forced).toBe(false);
  });

  it('leaves the EEPROM alone when the person says later', async () => {
    const sim = new SimId5100Main(stock);
    const { given } = hooks(sim, undefined, { setUp: false });
    expect(await runId5100(job('install', { image: MAIN_APP }), given)).toEqual({
      kind: 'installed',
      setUp: false,
    });
    expect(sim.initialised).toBe(false);
  });

  it('writes nothing for an image the boot block would not start, before a port is asked for', async () => {
    const bad = MAIN_APP.slice();
    bad[0xfbff0] = 0;
    let asked = false;
    const { given } = hooks(new SimId5100Main(stock));
    given.ports.main = () => {
      asked = true;
      return Promise.reject(new Error('no port'));
    };
    await expect(runId5100(job('flash-main', { image: new Uint8Array(10) }), given)).rejects.toThrow(
      /1032192/,
    );
    await expect(runId5100(job('flash-main', { image: bad }), given)).rejects.toThrow(/Icom Inc/);
    expect(asked).toBe(false);
  });

  it('checks with the loader only, and erases nothing', async () => {
    const sim = new SimId5100Main(stock);
    const { given } = hooks(sim);
    expect(await runId5100(job('flash-main', { image: MAIN_APP, checkOnly: true }), given)).toEqual({
      kind: 'checked',
    });
    expect(Array.from(sim.flash)).toEqual(Array.from(stock.main));
  });

  it('reaches a running OpenRTX with CAT LD;, and a hung one with the break', async () => {
    const cat = new SimId5100Main(stock, { app: 'openrtx', flash: simMainImage(4) });
    expect(
      await runId5100(job('flash-main', { image: MAIN_APP, mainEntry: 'cat' }), hooks(cat).given),
    ).toEqual({ kind: 'written' });
    expect(cat.errors).toEqual([]);

    const hung = new SimId5100Main(stock, { app: 'openrtx', hung: true, flash: simMainImage(4) });
    const { given, asked } = hooks(hung);
    expect(await runId5100(job('flash-main', { image: MAIN_APP, mainEntry: 'break' }), given)).toEqual({
      kind: 'written',
    });
    expect(asked).toEqual(['restarted']);
    expect(hung.errors).toEqual([]);
  });

  it('sends nothing when the person stops during the break', async () => {
    const sim = new SimId5100Main(stock, { app: 'openrtx', hung: true });
    const { given } = hooks(sim, undefined, { restarted: false });
    expect(await runId5100(job('flash-main', { image: MAIN_APP, mainEntry: 'break' }), given)).toEqual({
      kind: 'stopped',
    });
    expect(sim.sessions).toEqual([]);
  });

  it('writes the head through the main unit, and over its cable', async () => {
    const main = new SimId5100Main(stock);
    expect(await runId5100(job('flash-head', { image: HEAD }), hooks(main).given)).toEqual({
      kind: 'written',
    });
    const want = expectedHeadFlash(main.head.before, headImage(HEAD, stock.head));
    expect(main.head.errors).toEqual([]);
    expect(Array.from(main.head.flash)).toEqual(Array.from(want));

    const head = new SimId5100Head(stock, { app: 'openrtx' });
    const cable = hooks(new SimId5100Main(stock), head);
    const outcome = await runId5100(
      job('flash-head', { image: HEAD, headRoute: 'cable', headEntry: 'openrtx' }),
      cable.given,
    );
    expect(outcome).toEqual({ kind: 'written' });
    expect(cable.asked).toEqual(['head openrtx']);
    expect(head.core.errors).toEqual([]);
    expect(Array.from(head.core.flash)).toEqual(
      Array.from(expectedHeadFlash(head.core.before, headImage(HEAD, stock.head))),
    );
  });

  it('takes one action after another on the same radio, as the page keeps it', async () => {
    const sim = new SimId5100Main(stock);
    const run = (given: Partial<Id5100Job> & Pick<Id5100Job, 'action'>) =>
      runId5100(job(given.action, given), hooks(sim).given);
    // A loader left after its checks gives up before the next action.
    expect(await run({ action: 'flash-main', image: MAIN_APP, checkOnly: true })).toEqual({
      kind: 'checked',
    });
    expect(await run({ action: 'flash-main', image: MAIN_APP })).toEqual({ kind: 'written' });
    expect(await run({ action: 'flash-head', image: HEAD, checkOnly: true })).toEqual({ kind: 'checked' });
    expect(await run({ action: 'flash-head', image: HEAD })).toEqual({ kind: 'written' });
    // Once the head is done, the main unit listens to the computer again.
    expect(await run({ action: 'flash-main', image: MAIN_APP, mainEntry: 'cat' })).toEqual({
      kind: 'written',
    });
    expect(sim.errors).toEqual([]);
    expect(sim.running).toBe('openrtx');
  });

  it('puts Icom’s firmware back on either part', async () => {
    const sim = new SimId5100Main(stock, { app: 'openrtx', flash: simMainImage(4) });
    expect(await runId5100(job('stock-main', { mainEntry: 'cat' }), hooks(sim).given)).toEqual({
      kind: 'written',
    });
    expect(sim.running).toBe('stock');
    expect(await runId5100(job('stock-head'), hooks(sim).given)).toEqual({ kind: 'written' });
    expect(sim.head.errors).toEqual([]);
  });

  it('reads the versions, and backs up, restores and sets up the EEPROM', async () => {
    const stockMain = new SimId5100Main(stock);
    expect(await runId5100(job('versions', { stock: null }), hooks(stockMain).given)).toMatchObject({
      kind: 'versions',
      versions: { main: '1.20-E00', controller: '1.00-E00' },
    });

    const sim = new SimId5100Main(stock, { app: 'openrtx' });
    const read = await runId5100(job('backup', { stock: null }), hooks(sim).given);
    expect(read.kind).toBe('backed-up');
    const eeprom = read.kind === 'backed-up' ? read.eeprom : new Uint8Array();
    sim.eeprom.fill(0, 0, 0x80);
    expect(await runId5100(job('restore-backup', { eeprom }), hooks(sim).given)).toEqual({
      kind: 'restored',
      lines: 2,
    });
    expect(await runId5100(job('eeinit', { eeprom }), hooks(sim).given)).toEqual({ kind: 'set-up' });
    expect(sim.initialised).toBe(true);
    await expect(
      runId5100(job('eeinit', { eeprom: simEeprom(22) }), hooks(sim).given),
    ).rejects.toBeInstanceOf(WrongRadioError);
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
