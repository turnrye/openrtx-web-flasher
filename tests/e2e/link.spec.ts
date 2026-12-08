// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Links that lead to a firmware choice: the address names the radio (`#…`) and the
 * firmware (`?…`, src/firmware/link.ts), and follows what is chosen on the page.
 */
import { expect, test } from '@playwright/test';
import { pickBuild, step } from './flow.ts';

test('a link to a fork’s branch opens the lookup filled in, and looks the build up', async ({ page }) => {
  const api = 'https://api.github.com/repos/sp5wwp/OpenRTX';
  const json = (body: unknown) => ({ contentType: 'application/json', body: JSON.stringify(body) });
  let asked = '';
  await page.route(`${api}/**`, (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith('/artifacts')) {
      return r.fulfill(
        json({
          artifacts: [{ id: 5, name: 'openrtx-c62', size_in_bytes: 1234, expired: false, digest: null }],
        }),
      );
    }
    asked = url.searchParams.get('branch') ?? asked;
    return r.fulfill(
      json({
        workflow_runs: [
          {
            id: 91,
            path: '.github/workflows/main.yml',
            head_sha: 'c0ffee0000000000',
            head_branch: 'c62/tetra',
            html_url: 'https://github.com/sp5wwp/OpenRTX/actions/runs/91',
            created_at: '2026-12-01T02:00:00Z',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      }),
    );
  });

  await page.goto('?repo=sp5wwp/OpenRTX&branch=c62/tetra#c62');
  const firmware = step(page, 'step-firmware');
  await expect(firmware).toHaveAttribute('data-mode', 'open');
  await expect(step(page, 'step-radio')).toContainText('Retevis C62');
  await expect(firmware.getByTestId('open-other')).toHaveAttribute('aria-pressed', 'true');
  await expect(firmware.getByTestId('open-ci')).toHaveAttribute('aria-pressed', 'true');
  await expect(firmware.getByTestId('ci-repo')).toHaveValue('sp5wwp/OpenRTX');
  await expect(firmware.getByTestId('ci-ref')).toHaveValue('c62/tetra');
  // Looked up without a click, in the fork and on the branch the link names.
  await expect(firmware.getByTestId('ci-result')).toContainText('c0ffee0');
  expect(asked).toBe('c62/tetra');
  await expect(firmware.getByTestId('ci-download')).toHaveAttribute(
    'href',
    'https://nightly.link/sp5wwp/OpenRTX/actions/runs/91/openrtx-c62.zip',
  );
  // The address is still the link.
  await expect(page).toHaveURL(/\?repo=sp5wwp\/OpenRTX&branch=c62\/tetra#c62$/);
});

test('a link fills the lookup in for a pull request, and for nothing but the choice', async ({ page }) => {
  await page.route('https://api.github.com/**', (r) => r.fulfill({ status: 404, body: '{}' }));
  await page.goto('?pr=588#mod17');
  await expect(page.getByTestId('ci-repo')).toHaveValue('');
  await expect(page.getByTestId('ci-ref')).toHaveValue('#588');
  await expect(page.getByTestId('ci-error')).toBeVisible();

  await page.goto('?firmware=ci#mod17');
  await expect(page.getByTestId('ci-panel')).toBeVisible();
  await expect(page.getByTestId('ci-result')).toHaveCount(0);
  await expect(page.getByTestId('ci-error')).toHaveCount(0);

  await page.goto('?firmware=file#mod17');
  await expect(page.getByTestId('open-local')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('dropzone')).toBeVisible();
});

test('a link chooses the development build, the current release or a past one', async ({ page }) => {
  await page.goto('?firmware=dev#md3x0');
  const firmware = step(page, 'step-firmware');
  await expect(firmware).toHaveAttribute('data-mode', 'folded');
  await expect(firmware.getByTestId('step-state')).toContainText('master');

  await page.goto('?firmware=release#md3x0');
  await expect(firmware).toHaveAttribute('data-mode', 'folded');
  await expect(firmware.getByTestId('step-state')).toContainText(/^v\d/);
  const current = await firmware.getByTestId('step-state').innerText();

  await page.goto('?firmware=v0.4.1#md3x0');
  await expect(firmware).toHaveAttribute('data-mode', 'folded');
  await expect(firmware.getByTestId('step-state')).toContainText('v0.4.1');
  expect(current).not.toContain('v0.4.1');
});

test('the address follows what is chosen, and keeps what else it says', async ({ page }) => {
  await page.goto('?sim=1#md3x0');
  await pickBuild(page);
  await expect(page).toHaveURL(/\?sim=1&firmware=release#md3x0$/);

  await page.getByTestId('open-step-firmware').click();
  await page.getByTestId('open-other').click();
  const past = page.getByTestId('past-release');
  await past.selectOption(await past.locator('option', { hasText: /^v0\.4\.1/ }).getAttribute('value'));
  await expect(page).toHaveURL(/\?sim=1&firmware=v0\.4\.1#md3x0$/);

  await page.getByTestId('open-step-firmware').click();
  await page.getByTestId('open-local').click();
  await expect(page).toHaveURL(/\?sim=1&firmware=file#md3x0$/);
  // Choosing another radio keeps the firmware, as the page does.
  await page.getByTestId('open-step-radio').click();
  await page.getByTestId('radio-gd77').click();
  await expect(page).toHaveURL(/\?sim=1&firmware=file#gd77$/);
});

test.describe('in a French browser', () => {
  test.use({ locale: 'fr-FR' });

  test('a link keeps its radio and its firmware on the way to the French page', async ({ page }) => {
    await page.route('https://api.github.com/**', (r) => r.fulfill({ status: 404, body: '{}' }));
    await page.goto('?repo=sp5wwp/OpenRTX&branch=c62/tetra#c62');
    await expect(page).toHaveURL(/\/fr\/\?repo=sp5wwp\/OpenRTX&branch=c62\/tetra#c62$/);
    await expect(page.getByTestId('ci-repo')).toHaveValue('sp5wwp/OpenRTX');
    await expect(page.getByTestId('ci-ref')).toHaveValue('c62/tetra');
  });
});
