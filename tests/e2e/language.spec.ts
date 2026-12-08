// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The site's languages: a reader gets theirs from the browser, can choose another from
 * the menu or with `?lang=`, and the flasher works in it. What a translation says is the
 * translators' business; these tests look at which page is shown and that it is not the
 * English one.
 */
import { expect, test, type Page } from '@playwright/test';
import { flash, pickBuild, skipToFlash, step } from './flow.ts';

/** The site's top as the tests reach it, with a slash at the end. */
function top(_page: Page, baseURL: string | undefined): string {
  return new URL(baseURL!).pathname;
}

/** The words the English flasher starts with. */
const ENGLISH_INTRO = 'Pick the radio, pick a version';

test.describe('in a French browser', () => {
  test.use({ locale: 'fr-FR' });

  test('the plain address leads to the French page, with the radio and the rest of the address kept', async ({
    page,
    baseURL,
  }) => {
    await page.goto('?sim=1#c62');
    await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}fr/\\?sim=1#c62$`));
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
    await expect(page.getByTestId('flasher')).toBeVisible();
    await expect(page.getByTestId('flasher')).not.toContainText(ENGLISH_INTRO);
    await expect(step(page, 'step-radio')).toContainText('Retevis C62');
    // The other pages are reached in French from there.
    await page.getByTestId('site-nav').locator('a').nth(1).click();
    await expect(page).toHaveURL(/\/fr\/radios\/$/);
    await expect(page.getByTestId('radio-table').locator('tbody tr')).toHaveCount(13);
  });

  test('English chosen from the menu stays chosen', async ({ page, baseURL }) => {
    await page.goto('radios/');
    await expect(page).toHaveURL(/\/fr\/radios\/$/);
    await page.getByTestId('language-menu').locator('summary').click();
    await page.getByTestId('language-menu').locator('a[data-lang="en"]').click();
    await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}radios/$`));
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.goto('');
    await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}$`));
    await expect(page.getByTestId('flasher')).toContainText(ENGLISH_INTRO);
  });

  test('a simulated radio is flashed from the French page', async ({ page }) => {
    await page.goto('?sim=1#gd77');
    await expect(page).toHaveURL(/\/fr\//);
    await pickBuild(page);
    await skipToFlash(page);
    await flash(page);
    await expect(page.getByTestId('done')).not.toContainText('Done.');
    // The console stays in English: it is what a report carries to the maintainers.
    await page.getByTestId('console').locator('summary').click();
    await expect(page.getByTestId('log')).toContainText('Finished.');
  });
});

test('an English browser stays on the English page, and ?lang= chooses another for good', async ({
  page,
  baseURL,
}) => {
  await page.goto('');
  await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}$`));
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  await page.goto('backups/?lang=ja#md9600');
  await expect(page).toHaveURL(/\/ja\/backups\/#md9600$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(page.locator('h1')).not.toHaveText('What a backup keeps');
  // Remembered: the plain address now leads to Japanese.
  await page.goto('');
  await expect(page).toHaveURL(/\/ja\/$/);
  await expect(page.getByTestId('flasher')).not.toContainText(ENGLISH_INTRO);

  // And back, from a Japanese page.
  await page.goto('ja/?lang=en');
  await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}$`));
  await page.goto('');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('an address that names a language is shown in it, whatever the browser speaks', async ({ page }) => {
  await page.goto('es/radios/');
  await expect(page).toHaveURL(/\/es\/radios\/$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.locator('h1')).not.toHaveText('Radios the flasher supports');
  // A radio's name leads to the flasher in the same language.
  await page.getByTestId('radio-table').getByRole('link', { name: 'Module 17' }).click();
  await expect(page).toHaveURL(/\/es\/#mod17$/);
  await expect(step(page, 'step-radio')).toContainText('Module 17');
});

test('the language menu names every language in itself and keeps the chosen radio', async ({ page }) => {
  await page.goto('#gd77');
  const menu = page.getByTestId('language-menu');
  await menu.locator('summary').click();
  await expect(menu.locator('a[data-lang]')).toHaveText([
    'English',
    'Español',
    'Français',
    '日本語',
    '简体中文',
  ]);
  await menu.locator('a[data-lang="zh-Hans"]').click();
  await expect(page).toHaveURL(/\/zh-hans\/#gd77$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans');
  await expect(step(page, 'step-radio')).toContainText('Radioddity GD-77');
});

test.describe('in a browser that speaks Chinese as written in Taiwan', () => {
  test.use({ locale: 'zh-TW' });

  test('the only Chinese there is, is shown', async ({ page }) => {
    await page.goto('credits/');
    await expect(page).toHaveURL(/\/zh-hans\/credits\/$/);
  });
});

test.describe('in a browser whose language the flasher does not speak', () => {
  test.use({ locale: 'de-DE' });

  test('the page is in English, and an unknown ?lang= changes nothing', async ({ page, baseURL }) => {
    await page.goto('?lang=tlh');
    await expect(page).toHaveURL(new RegExp(`${top(page, baseURL)}$`));
    await expect(page.getByTestId('flasher')).toContainText(ENGLISH_INTRO);
  });
});
