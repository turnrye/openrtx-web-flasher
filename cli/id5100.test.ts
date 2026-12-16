// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `id5100` from end to end against the simulated main unit and head (--sim), and its
 * safeguards on the way to a real one. No real device and no network is touched.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import { openBundle } from '../src/backup/bundle.ts';
import { backupDevice } from '../src/flash/run.ts';
import { simEeprom, simHeadImage, simMainImage, simUpdaterExe } from '../src/sim/id5100.ts';
import { UPDATER_PIN } from './id5100.ts';
import { main, type Host } from './main.ts';
import { fakeIo, folder, removeFolders, type FakeIo } from './test-support.ts';

/** Writes `data` as `name` into a new folder and returns its path. */
function fileOf(name: string, data: Uint8Array): string {
  const path = join(folder(), name);
  writeFileSync(path, data);
  return path;
}

/** A package that reaches real devices; no test here may get that far. */
function untouchable(): Promise<never> {
  return Promise.reject(new Error('a test reached for a real device'));
}

/** A host with nothing real behind it. */
function host(
  given: Partial<Omit<Host, 'io'>> = {},
  answers?: (boolean | number | null)[],
): Host & { io: FakeIo } {
  return {
    io: fakeIo(answers),
    fetch: () => Promise.reject(new Error('a test reached for the network')),
    env: {},
    cache: null,
    modules: { usb: untouchable, serial: untouchable, hid: untouchable },
    cskburn: () => Promise.resolve(null),
    readBackup: backupDevice,
    now: () => new Date('2026-12-12T10:00:00'),
    platform: 'linux',
    run: () => Promise.reject(new Error('a test ran a command')),
    rulesPath: join(folder(), '70-openrtx-flasher.rules'),
    asRoot: 'sudo node openrtx-flasher.mjs',
    ...given,
  };
}

/** Runs one command line and returns its exit code and what it said. */
async function run(
  argv: string[],
  given: Partial<Omit<Host, 'io'>> = {},
  answers?: (boolean | number | null)[],
) {
  const h = host(given, answers);
  const code = await main(argv, h);
  return { code, text: h.io.text() };
}

const MAIN = fileOf('openrtx_id5100_main_full.bin', simMainImage(5));
const MAIN_APP = fileOf('openrtx_id5100_main_app.bin', simMainImage(6).subarray(0, 0xfc000));
const HEAD = fileOf('openrtx_id5100_head.bin', simHeadImage(7).subarray(0x4000, 0xbf800));
const WRITTEN = 'Simulator: the simulated radio holds exactly what was written.';

afterAll(removeFolders);

describe('id5100: what it is told', () => {
  it('is in the help, marked experimental', async () => {
    const { text } = await run(['--help']);
    expect(text).toContain('id5100 <action> (main-unit loader check and version query tested on a radio');
    expect(text).toContain('restore-stock main|head');
    expect(text).toContain('versions');
  });

  it('reads the four firmware versions without writing', async () => {
    const { code, text } = await run(['id5100', 'versions', '--sim']);
    expect(code).toBe(0);
    expect(text).toContain('Main unit (RX610): 1.20-E00');
    expect(text).toContain('Controller head (STM32F101): 1.00-E00');
    expect(text).toContain('SUB (H8S/2000): 1.20-000');
    expect(text).toContain('DSP (TMS320C5517): 1.11-000');
    expect(text).toContain('Read-only query complete. Nothing was erased or written.');
  });

  it('sends "flash id5100" and "backup id5100" to its own command, before anything is fetched', async () => {
    const flash = await run(['flash', 'id5100', 'master']);
    expect(flash.code).toBe(1);
    expect(flash.text).toContain('"openrtx-flasher id5100 install <main.bin>"');
    const backup = await run(['backup', 'id5100', '--out', folder()]);
    expect(backup.code).toBe(1);
    expect(backup.text).toContain('"openrtx-flasher id5100 backup"');
  });

  it('refuses what it does not understand', async () => {
    expect((await run(['id5100'])).code).toBe(2);
    expect((await run(['id5100', 'nope'])).text).toContain('no action "nope"');
    expect((await run(['id5100', 'flash-main'])).text).toContain('needs a file');
    expect((await run(['id5100', 'restore-stock', 'dsp', '--sim'])).code).toBe(2);
    const both = await run(['id5100', 'flash-head', HEAD, '--cable', '--via-main', '--sim']);
    expect(both.code).toBe(2);
    expect(both.text).toContain('not both');
    expect((await run(['id5100', 'flash-head', HEAD, '--enter-loader', 'x', '--sim'])).code).toBe(2);
    const main = await run(['id5100', 'flash-main', MAIN, '--enter-loader', 'stock', '--sim']);
    expect(main.code).toBe(2);
    expect(main.text).toContain('none, cat, or break');
  });
});

describe('id5100: the main unit', () => {
  it('shows what it would write and sends nothing without --write', async () => {
    const { code, text } = await run(['id5100', 'flash-main', MAIN, '--sim']);
    expect(code).toBe(0);
    expect(text).toMatch(/Writes \d+ blocks of 256 bytes/);
    expect(text).toContain('Never writes 0xFFFFC000-0xFFFFFFFF');
    expect(text).toContain('Dry run: nothing was sent.');
    expect(text).not.toContain('Simulator: this goes to a simulated radio');
  });

  it('writes a whole image, or the application area alone', async () => {
    for (const file of [MAIN, MAIN_APP]) {
      const { code, text } = await run(['id5100', 'flash-main', file, '--sim', '--write', '--yes']);
      expect(text).toContain(WRITTEN);
      expect(text).toContain('id5100 backup');
      expect(code).toBe(0);
    }
  });

  it('runs the loader’s checks only with --check', async () => {
    const { code, text } = await run(['id5100', 'flash-main', MAIN, '--sim', '--check']);
    expect(code).toBe(0);
    expect(text).toContain('The loader accepted the image. Nothing was erased');
  });

  it('refuses an image without the boot block’s hook, before anything is sent', async () => {
    const bad = simMainImage(5);
    bad[0xfbff0] = 0;
    const { code, text } = await run([
      'id5100',
      'flash-main',
      fileOf('bad.bin', bad),
      '--sim',
      '--write',
      '--yes',
    ]);
    expect(code).toBe(1);
    expect(text).toContain('Refused');
    expect(text).toContain('Icom Inc');
    expect(text).not.toContain('Simulator: this goes');
  });

  it('says how to recover when the radio stops answering', async () => {
    const { code, text } = await run(['id5100', 'flash-main', MAIN, '--sim=fail', '--write', '--yes']);
    expect(code).toBe(1);
    expect(text).toContain('Failed: The radio did not answer the update request.');
    expect(text).toContain('Switch the radio off and on');
  }, 15_000);

  it('puts Icom’s firmware back', async () => {
    const { code, text } = await run(['id5100', 'restore-stock', 'main', '--sim', '--write', '--yes']);
    expect(text).toContain('Main unit (RX610): Icom’s firmware');
    expect(text).toContain(WRITTEN);
    expect(code).toBe(0);
  });
});

describe('id5100: the head', () => {
  it('writes the head over its cable, whatever it runs', async () => {
    for (const how of [[], ['--enter-loader', 'openrtx'], ['--enter-loader', 'stock']]) {
      const { code, text } = await run(['id5100', 'flash-head', HEAD, '--sim', '--write', '--yes', ...how]);
      expect(text).toContain('Never writes 0x08000000-0x08003FFF');
      expect(text).toContain('pin 4 (head TX)');
      expect(text).toContain(WRITTEN);
      expect(code).toBe(0);
    }
  });

  it('writes the head through a stock main unit, and puts the stock head back', async () => {
    const via = await run(['id5100', 'flash-head', HEAD, '--via-main', '--sim', '--write', '--yes']);
    expect(via.text).toContain(WRITTEN);
    expect(via.code).toBe(0);
    const back = await run(['id5100', 'restore-stock', 'head', '--sim', '--write', '--yes']);
    expect(back.text).toContain(WRITTEN);
    expect(back.code).toBe(0);
  });
});

describe('id5100: the EEPROM', () => {
  it('installs: flash, wait, back up twice-read, set up', async () => {
    const out = folder();
    const { code, text } = await run(['id5100', 'install', MAIN, '--sim', '--write', '--yes', '--out', out]);
    expect(text).toContain('1. Flash the main unit');
    expect(text).toContain('OpenRTX answers on the [DATA] port');
    expect(text).toContain('Read again: the same');
    expect(text).toContain('OpenRTX set up its part of the EEPROM');
    expect(code).toBe(0);
    const [name] = readdirSync(out);
    expect(name).toMatch(/^backup_id5100_[0-9a-f]{8}_20261212-1000\.zip$/);
    const { manifest, parts } = await openBundle(new Uint8Array(readFileSync(join(out, name))));
    expect(manifest.source).toBe('openrtx-firmware');
    expect(manifest.simulated).toBe(true);
    expect(Array.from(parts[0].data)).toEqual(Array.from(simEeprom()));
  });

  it('stops before eeinit when the person says no, and says how to finish', async () => {
    const out = folder();
    const { code, text } = await run(['id5100', 'install', MAIN, '--sim', '--write', '--out', out], {}, [
      true,
      false,
    ]);
    expect(code).toBe(1);
    expect(text).toContain('id5100 eeinit');
    expect(readdirSync(out)).toHaveLength(1);
  });

  it('backs up, writes the backup back, and sets up from it', async () => {
    const out = folder();
    expect((await run(['id5100', 'backup', '--sim', '--out', out])).code).toBe(0);
    const zip = join(out, readdirSync(out)[0]);
    const dry = await run(['id5100', 'restore-backup', zip, '--sim']);
    expect(dry.text).toContain('Never sends 0x3FB00-0x3FFFF');
    expect(dry.text).toContain('Dry run');
    const restore = await run(['id5100', 'restore-backup', zip, '--sim', '--write', '--yes']);
    expect(restore.text).toContain('the EEPROM holds the backup');
    expect(restore.code).toBe(0);
    const init = await run(['id5100', 'eeinit', zip, '--sim', '--write', '--yes']);
    expect(init.text).toContain('OpenRTX set up its part');
    expect(init.code).toBe(0);
  });

  it('refuses a backup of another radio, and a simulated backup for a real one', async () => {
    const other = fileOf('other.bin', simEeprom(22));
    const restore = await run(['id5100', 'restore-backup', other, '--sim', '--write', '--yes']);
    expect(restore.code).toBe(1);
    expect(restore.text).toContain('another radio');
    const init = await run(['id5100', 'eeinit', other, '--sim', '--write', '--yes']);
    expect(init.code).toBe(1);
    const out = folder();
    await run(['id5100', 'backup', '--sim', '--out', out]);
    const simulated = await run(['id5100', 'restore-backup', join(out, readdirSync(out)[0])]);
    expect(simulated.code).toBe(1);
    expect(simulated.text).toContain('simulated radio');
  });
});

describe('id5100: on the way to a real radio', () => {
  it('asks for Icom’s updater, and downloads nothing without a yes', async () => {
    const { code, text } = await run(['id5100', 'flash-main', MAIN]);
    expect(code).toBe(1);
    expect(text).toContain(UPDATER_PIN.page);
    expect(text).toContain('name it with --updater');
  });

  it('refuses a download that is not the pinned release', async () => {
    let asked = '';
    const fetch = (url: string) => {
      asked = url;
      return Promise.resolve(new Response(new Uint8Array(10)));
    };
    const { code, text } = await run(['id5100', 'flash-main', MAIN, '--yes'], { fetch });
    expect(asked).toBe(UPDATER_PIN.url);
    expect(code).toBe(1);
    expect(text).toContain('not the release this tool was made for');
  });

  it('refuses an updater that is not Release E7', async () => {
    const zip = fileOf('5100_fu_release_e9.zip', zipSync({ '5100_fu_release_e9.exe': simUpdaterExe() }));
    const { code, text } = await run(['id5100', 'flash-main', MAIN, '--updater', zip]);
    expect(code).toBe(1);
    expect(text).toContain('not Icom’s Release E7');
  });

  it('reads and writes nothing on a real radio without --experimental', async () => {
    const out = folder();
    const { code, text } = await run(['id5100', 'backup', '--out', out]);
    expect(code).toBe(1);
    expect(text).toContain(
      'Firmware writes, head flashing and EEPROM commands have not been tested on a radio.',
    );
    expect(text).toContain('add --experimental');
    expect(readdirSync(out)).toEqual([]);
  });
});
