// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The full backup (docs/full-backup.md): the read through the original firmware, saved
 * at once, then the chosen OpenRTX build flashed and every memory read through it over
 * rtxlink. Each of the two later steps waits for a click, which the browser's chooser
 * needs.
 */
import { expect, test, type Download, type Page } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { answerRuns, choose, openStep } from './flow.ts';

/** What the test reads from backup.json. */
interface Manifest {
  radioId: string | null;
  source: string;
  firmware?: string;
  full?: boolean;
  notes: string[];
  parts: { file: string; kind: string; complete: boolean; source?: string }[];
}

/** The bundle in a download. */
function bundleOf(download: Download, path: string) {
  const files = unzipSync(readFileSync(path));
  return {
    name: download.suggestedFilename(),
    manifest: JSON.parse(strFromU8(files['backup.json'])) as Manifest,
    files,
  };
}

/** Opens the backup step of `radio` with a simulated radio that runs its original firmware. */
async function toBackup(page: Page, radio: string): Promise<void> {
  await choose(page, radio, '1');
  expect(await openStep(page)).toBe('step-backup');
  await answerRuns(page, 'original');
}

/** Runs a full backup to the end; the first read and the full backup, as downloaded. */
async function backUpEverything(page: Page) {
  const [first] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-full').click()]);
  const firstBundle = bundleOf(first, await first.path());

  // Step 2 waits for the user: flashing mode, then a click.
  await expect(page.getByTestId('backup-full-flash')).toContainText('Put the radio in flashing mode');
  await expect(page.getByTestId('backup-full-steps')).toContainText(`saved ${firstBundle.name}`);
  await page.getByTestId('backup-full-go').click();

  // Step 3: restart into OpenRTX, then a click that picks its port.
  await expect(page.getByTestId('backup-full-dump')).toContainText('It starts OpenRTX');
  const [whole] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    page.getByTestId('backup-full-go').click(),
  ]);
  await expect(page.getByTestId('backup-done')).toBeVisible({ timeout: 60_000 });
  return { firstBundle, bundle: bundleOf(whole, await whole.path()) };
}

/** What the simulated OpenRTX holds, and whether it was restarted out of file transfer mode. */
async function simulatedOpenRtx(page: Page) {
  return page.evaluate(() => {
    const sim = window.__ortxSimOpenRtx!;
    return { areas: sim.areas.map((a) => Array.from(a.data)), rebooted: sim.rebooted };
  });
}

test('gd77: backs up everything, saving the first read first', async ({ page }) => {
  await toBackup(page, 'gd77');
  await expect(page.getByTestId('backup-full-about')).toContainText('External flash, EEPROM');
  // What OpenRTX reads is what the usual backup leaves out: no list of gaps here.
  await expect(page.getByTestId('backup-gaps')).toHaveCount(0);

  const { firstBundle, bundle } = await backUpEverything(page);
  expect(firstBundle.manifest.source).toBe('original-firmware');
  expect(firstBundle.manifest.full).toBeUndefined();
  expect(bundle.name).toMatch(/_full\.zip$/);
  expect(bundle.manifest.full).toBe(true);

  const sim = await simulatedOpenRtx(page);
  expect(sim.rebooted).toBe(true);
  expect(Array.from(bundle.files['openrtx/spi-flash.bin'])).toEqual(sim.areas[0]);
  expect(Array.from(bundle.files['openrtx/eeprom.bin'])).toEqual(sim.areas[1]);
  // Step 1's parts come along, under their own names.
  for (const part of firstBundle.manifest.parts) expect(bundle.files[part.file]).toBeDefined();
  await expect(page.getByTestId('backup-full-after')).toContainText('flashing it again is not needed');
});

test('md9600: the memory chip is checked against the first read, but for what OpenRTX erased', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await toBackup(page, 'md9600');
  const { firstBundle, bundle } = await backUpEverything(page);
  expect(firstBundle.manifest.firmware).toBeTruthy();
  expect(bundle.manifest.full).toBe(true);
  const flash = bundle.manifest.parts.find((p) => p.file === 'openrtx/spi-flash.bin')!;
  expect(flash.complete).toBe(false);
  expect(bundle.manifest.parts.filter((p) => p.file.startsWith('openrtx/security-register'))).toHaveLength(3);
  expect(bundle.manifest.notes.join(' ')).toContain(`(${firstBundle.manifest.firmware})`);
});

test('gd77: stopping before flashing leaves the first read saved', async ({ page }) => {
  await toBackup(page, 'gd77');
  await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-full').click()]);
  await page.getByTestId('backup-full-stop').click();
  await expect(page.getByTestId('backup-error')).toContainText('Stopped before flashing');
  await expect(page.getByTestId('backup-full-failed')).toContainText('The first read is saved');
});

test('mduv3x0: OpenRTX cannot read it yet, so only the usual backup', async ({ page }) => {
  await toBackup(page, 'mduv3x0');
  await expect(page.getByTestId('backup-full')).toHaveCount(0);
  await expect(page.getByTestId('backup')).toHaveText('Back up now');
});
