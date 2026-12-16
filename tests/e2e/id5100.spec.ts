// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The Icom ID-5100 in a real Chromium, against the page's simulated main unit and head
 * (`?sim=1`): a CI build's two files go in through the firmware picker, the first install
 * flashes the main unit and hands over the EEPROM backup before it sets the EEPROM up,
 * and the head is written through the main unit. The simulated radio is then asked
 * whether it holds exactly those files, with Icom's boot block from the updater's
 * stand-in. Without the simulator, the page asks for Icom's updater and checks it.
 */
import { expect, test, type Page } from '@playwright/test';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { simHeadImage, simMainImage, simUpdaterExe } from '../../src/sim/id5100.ts';
import { pickRadio, step, turnOnExperimental } from './flow.ts';

/** The main unit's image as CI builds it: the application area alone, 0xFFF00000-0xFFFFBFFF. */
const MAIN_APP = simMainImage(6).subarray(0, 0xfc000);
/** The head's image as CI builds it: from 0x08004000 on. */
const HEAD = simHeadImage(7).subarray(0x4000, 0xbf800);
/** The CI artifact: both files, as the ID-5100's build names them. */
const BUILD = Buffer.from(
  zipSync({
    'openrtx_id5100_main_ci-id5100_app.bin': MAIN_APP,
    'openrtx_id5100_head_ci-id5100.bin': HEAD,
  }),
);

/** Opens the page on the ID-5100 and gives it the build zip through "Other" → "File". */
async function chooseBuild(page: Page, sim = true): Promise<void> {
  await page.goto(sim ? '?sim=1#id5100' : '#id5100');
  const firmware = step(page, 'step-firmware');
  await firmware.getByTestId('open-other').click();
  await firmware.getByTestId('open-local').click();
  await firmware
    .getByTestId('file-input')
    .setInputFiles({ name: 'openrtx-id5100.zip', mimeType: 'application/zip', buffer: BUILD });
  await expect(firmware).toHaveAttribute('data-mode', 'folded');
  await expect(step(page, 'step-flash')).toHaveAttribute('data-mode', 'open');
}

/** Asks the simulated radio what is wrong with it for `image`; empty when it holds it. */
async function holds(page: Page, image: Uint8Array): Promise<string[]> {
  return page.evaluate((bytes) => window.__ortxSim!.verify(Uint8Array.from(bytes)), Array.from(image));
}

/** Chooses an action of the ID-5100 step. */
async function choose(page: Page, action: string): Promise<void> {
  await page.getByTestId(`id5100-action-${action}`).check();
}

/** Runs the chosen action and waits until the page says how it ended. */
async function run(page: Page, outcome: string): Promise<void> {
  await page.getByTestId('id5100-run').click();
  await expect(page.getByTestId('id5100-done').locator(`[data-outcome="${outcome}"]`)).toBeVisible({
    timeout: 45_000,
  });
}

test('the ID-5100 is in the radio list under Icom, flashed in its own step', async ({ page }) => {
  await page.goto('?sim=1');
  await pickRadio(page, 'id5100');
  await expect(page.getByTestId('radio-id5100')).toContainText('Icom ID-5100');
  // Radio, firmware, flash: the backup and the update mode come in the ID-5100's step.
  await expect(page.locator('#step-backup')).toHaveCount(0);
  await expect(page.locator('#step-enter')).toHaveCount(0);
});

test('installs on the main unit, backs up the EEPROM before setting it up, then flashes the head', async ({
  page,
}) => {
  await chooseBuild(page);
  const flashStep = step(page, 'step-flash');
  await expect(flashStep.getByTestId('id5100-main-file')).toContainText(
    'openrtx_id5100_main_ci-id5100_app.bin',
  );
  await expect(flashStep.getByTestId('id5100-head-file')).toContainText('openrtx_id5100_head_ci-id5100.bin');
  await expect(flashStep.getByTestId('id5100-updater-ok')).toContainText('Simulator');
  // Writes are experimental, as on the command line.
  await expect(flashStep.getByTestId('needs-experimental')).toBeVisible();
  await expect(flashStep.getByTestId('id5100-run')).toHaveCount(0);
  await turnOnExperimental(page);

  // The first install is the default, and says what it writes and never writes.
  await expect(flashStep.getByTestId('id5100-action-install')).toBeChecked();
  await expect(flashStep.getByTestId('id5100-plan')).toContainText('Never writes 0xFFFFC000-0xFFFFFFFF');
  await expect(flashStep.getByTestId('id5100-check')).toHaveCount(0);

  const downloaded = page.waitForEvent('download');
  await flashStep.getByTestId('id5100-run').click();
  // The backup is handed over, and kept, before the EEPROM is set up.
  const ask = flashStep.getByTestId('id5100-eeinit-ask');
  await expect(ask).toBeVisible({ timeout: 45_000 });
  const download = await downloaded;
  expect(download.suggestedFilename()).toMatch(/^backup_id5100_[0-9a-f]{8}_\d{8}-\d{4}\.zip$/);
  const files = unzipSync(readFileSync(await download.path()));
  const manifest = JSON.parse(strFromU8(files['backup.json'])) as Record<string, unknown>;
  expect(manifest).toMatchObject({ radio: 'id5100', source: 'openrtx-firmware', simulated: true });
  expect(files['eeprom.bin']).toHaveLength(0x40000);
  await expect(page.getByTestId('stored-backups')).toBeVisible();
  await ask.getByTestId('id5100-eeinit-now').click();
  await expect(flashStep.getByTestId('id5100-done').locator('[data-outcome="installed"]')).toContainText(
    'OpenRTX set up its part of the EEPROM',
  );
  expect(await holds(page, MAIN_APP)).toEqual([]);
  const tampered = MAIN_APP.slice();
  tampered[0x1000] ^= 0x5a;
  expect(await holds(page, tampered)).not.toEqual([]);

  // Then the head, through the main unit by default.
  await flashStep.getByTestId('id5100-next-head').click();
  await expect(flashStep.getByTestId('id5100-action-flash-head')).toBeChecked();
  await expect(flashStep.getByTestId('id5100-route-main')).toBeChecked();
  await run(page, 'written');
  expect(await holds(page, HEAD)).toEqual([]);
});

test('checks with the loader only, and reaches a running OpenRTX with CAT LD; or the break', async ({
  page,
}) => {
  await chooseBuild(page);
  await turnOnExperimental(page);
  await choose(page, 'flash-main');
  await page.getByTestId('id5100-check').click();
  await expect(page.getByTestId('id5100-done').locator('[data-outcome="checked"]')).toContainText(
    'Nothing was erased',
  );

  // The simulated main unit runs Icom's firmware; once written, it runs OpenRTX.
  await run(page, 'written');
  await page.getByTestId('id5100-entry-cat').check();
  await run(page, 'written');
  expect(await page.getByTestId('id5100-done').textContent()).toContain('Back up the EEPROM');

  await page.getByTestId('id5100-entry-break').check();
  await page.getByTestId('id5100-run').click();
  const prompt = page.getByTestId('id5100-break');
  await expect(prompt).toContainText('Unplug the radio’s DC cable');
  await prompt.getByTestId('id5100-break-done').click();
  await expect(page.getByTestId('id5100-done').locator('[data-outcome="written"]')).toBeVisible({
    timeout: 45_000,
  });
  expect(await holds(page, MAIN_APP)).toEqual([]);
});

test('backs up the EEPROM, writes it back and sets it up from the copy this browser kept', async ({
  page,
}) => {
  await chooseBuild(page);
  await turnOnExperimental(page);
  // EEPROM commands need OpenRTX on the main unit.
  await choose(page, 'flash-main');
  await run(page, 'written');

  await choose(page, 'backup');
  const downloaded = page.waitForEvent('download');
  await run(page, 'backed-up');
  expect((await downloaded).suggestedFilename()).toMatch(/^backup_id5100_/);

  await choose(page, 'restore-backup');
  // The backup just taken is the one chosen; it can also be taken from this browser's copies.
  const name = (await page.getByTestId('id5100-eeprom-name').textContent()) ?? '';
  expect(name).toMatch(/^backup_id5100_/);
  await page.getByTestId('id5100-eeprom-another').click();
  await page.getByTestId('id5100-eeprom-stored').selectOption(name);
  await expect(page.getByTestId('id5100-eeprom-name')).toHaveText(name);
  await run(page, 'restored');
  await expect(page.getByTestId('id5100-done')).toContainText('the EEPROM holds the backup');

  await choose(page, 'eeinit');
  await run(page, 'set-up');
});

test('says what goes wrong: a main unit that does not answer', async ({ page }) => {
  await page.goto('?sim=fail#id5100');
  const firmware = step(page, 'step-firmware');
  await firmware.getByTestId('open-other').click();
  await firmware.getByTestId('open-local').click();
  await firmware
    .getByTestId('file-input')
    .setInputFiles({ name: 'openrtx-id5100.zip', mimeType: 'application/zip', buffer: BUILD });
  await turnOnExperimental(page);
  await page.getByTestId('id5100-run').click();
  const error = page.getByTestId('id5100-error');
  await expect(error).toContainText('The radio did not answer the update request', { timeout: 30_000 });
  await expect(error).toContainText('Icom’s boot code is untouched');
  await expect(page.getByTestId('still-failing')).toBeVisible();
});

test('without the simulator, asks for Icom’s updater and refuses anything but Release E7', async ({
  page,
}) => {
  await chooseBuild(page, false);
  const updater = page.getByTestId('id5100-updater');
  await expect(updater.getByTestId('id5100-icom-page')).toHaveAttribute(
    'href',
    'https://www.icomamerica.com/support/firmware_driver/2589/',
  );
  await turnOnExperimental(page);
  // Nothing can be written before the updater is given.
  await expect(page.getByTestId('id5100-run')).toBeDisabled();

  await updater.getByTestId('file-input').setInputFiles({
    name: 'notes.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(zipSync({ 'a.txt': new Uint8Array(3) })),
  });
  await expect(page.getByTestId('id5100-updater-error')).toContainText('not Icom’s ID-5100 firmware updater');

  const other = Buffer.from(zipSync({ '5100_fu_release_e9.exe': simUpdaterExe() }));
  await updater
    .getByTestId('file-input')
    .setInputFiles({ name: '5100_firmup_release_e9.zip', mimeType: 'application/zip', buffer: other });
  await expect(page.getByTestId('id5100-updater-error')).toContainText('not Icom’s Release E7');
  await expect(page.getByTestId('id5100-run')).toBeDisabled();
});
