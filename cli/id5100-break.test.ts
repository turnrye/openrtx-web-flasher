// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `id5100 --enter-loader break` through the command line's own serial port code, against
 * a simulated main unit whose OpenRTX hangs. Icom's updater is stood in for by the
 * simulator's images, as a real port (not --sim) asks for one.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { backupDevice } from '../src/flash/run.ts';
import { simMainImage, simStock, SimId5100Main } from '../src/sim/id5100.ts';
import { main, type Host } from './main.ts';
import { fakeIo, folder, removeFolders, serialOver } from './test-support.ts';

vi.mock(import('../src/flash/id5100-updater.ts'), async (importOriginal) => {
  const sim = await import('../src/sim/id5100.ts');
  return { ...(await importOriginal()), stockFromUpdater: () => Promise.resolve(sim.simStock()) };
});

afterAll(removeFolders);

/** A package that reaches real devices; no test here may get that far. */
function untouchable(): Promise<never> {
  return Promise.reject(new Error('a test reached for a real device'));
}

/** Runs `id5100 flash-main` with the break on `port`, the serial package being `serial`. */
async function flashWithBreak(port: string, serial: Host['modules']['serial'], answers?: boolean[]) {
  const dir = folder();
  const image = join(dir, 'openrtx_id5100_main_full.bin');
  writeFileSync(image, simMainImage(5));
  const updater = join(dir, '5100_fu_release_e7.exe');
  writeFileSync(updater, new Uint8Array(16));
  const io = fakeIo(answers);
  const host: Host = {
    io,
    fetch: () => Promise.reject(new Error('a test reached for the network')),
    env: {},
    cache: null,
    modules: { usb: untouchable, serial, hid: untouchable },
    cskburn: () => Promise.resolve(null),
    readBackup: backupDevice,
    now: () => new Date('2026-12-12T10:00:00'),
    platform: 'linux',
    run: () => Promise.reject(new Error('a test ran a command')),
    rulesPath: join(dir, '70-openrtx-flasher.rules'),
    asRoot: 'sudo node openrtx-flasher.mjs',
  };
  const argv = [
    'id5100',
    'flash-main',
    image,
    '--port',
    port,
    '--updater',
    updater,
    '--enter-loader',
    'break',
  ];
  const code = await main([...argv, '--write', '--yes', '--experimental'], host);
  return { code, text: io.text() };
}

describe('id5100 --enter-loader break', () => {
  it('reaches the loader of a main unit whose OpenRTX hangs, with a break held through a restart', async () => {
    const sim = new SimId5100Main(simStock(), { app: 'openrtx', hung: true });
    const serial = serialOver(sim);
    const { code, text } = await flashWithBreak('/dev/fake', () => Promise.resolve(serial), [true]);
    expect(text).toContain('held in break. Unplug the radio’s DC cable');
    expect(text).toContain('Break released');
    expect(code).toBe(0);
    expect(serial.signals).toEqual([{ brk: true }, { brk: false }]);
    expect(sim.errors).toEqual([]);
    expect(Array.from(sim.flash)).toEqual(Array.from(simMainImage(5)));
  }, 15_000);

  it('lets go and sends nothing when the person stops', async () => {
    const sim = new SimId5100Main(simStock(), { app: 'openrtx', hung: true });
    const serial = serialOver(sim);
    const { code, text } = await flashWithBreak('/dev/fake', () => Promise.resolve(serial), [false]);
    expect(code).toBe(1);
    expect(text).toContain('Stopped. Nothing was sent to the radio.');
    expect(serial.signals).toEqual([{ brk: true }, { brk: false }]);
    expect(sim.sessions).toEqual([]);
  });

  it('refuses tcp://, which cannot hold a break', async () => {
    const { code, text } = await flashWithBreak('tcp://127.0.0.1:1', untouchable);
    expect(code).toBe(2);
    expect(text).toContain('a tcp:// line cannot hold a break');
  });
});
