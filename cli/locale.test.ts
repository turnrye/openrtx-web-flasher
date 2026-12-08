// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { locale, setLocale } from '../src/i18n/index.ts';
import { backupDevice } from '../src/flash/run.ts';
import { UsageError } from './args.ts';
import { cliLocale } from './locale.ts';
import { main, type Host } from './main.ts';
import { fakeIo, type FakeIo } from './test-support.ts';

describe('the language of the command line', () => {
  it('reads the names locales have in the environment', () => {
    expect(cliLocale(undefined, { LANG: 'fr_FR.UTF-8' })).toBe('fr');
    expect(cliLocale(undefined, { LANG: 'zh_CN' })).toBe('zh-Hans');
    expect(cliLocale(undefined, { LANG: 'es_MX.UTF-8@euro' })).toBe('es');
    expect(cliLocale(undefined, { LANG: 'ja' })).toBe('ja');
  });

  it('speaks English when nothing asks for another language, or for one it does not have', () => {
    expect(cliLocale(undefined, {})).toBe('en');
    expect(cliLocale(undefined, { LANG: '' })).toBe('en');
    expect(cliLocale(undefined, { LANG: 'de_DE.UTF-8' })).toBe('en');
    expect(cliLocale(undefined, { LANG: 'de_DE.UTF-8' }, 'de-DE')).toBe('en');
  });

  it('takes C and POSIX for English, whatever else is set', () => {
    expect(cliLocale(undefined, { LANG: 'C' })).toBe('en');
    expect(cliLocale(undefined, { LANG: 'POSIX' })).toBe('en');
    expect(cliLocale(undefined, { LANG: 'C.UTF-8' })).toBe('en');
    expect(cliLocale(undefined, { LC_ALL: 'C', LANG: 'fr_FR.UTF-8' })).toBe('en');
    expect(cliLocale(undefined, { LC_MESSAGES: 'POSIX', LANG: 'fr_FR.UTF-8' })).toBe('en');
    // gettext's rule: LANGUAGE counts for nothing in the C locale, and nor does the computer's own.
    expect(cliLocale(undefined, { LANGUAGE: 'fr', LANG: 'C' })).toBe('en');
    expect(cliLocale(undefined, { LANG: 'C' }, 'fr-FR')).toBe('en');
  });

  it('puts LC_ALL before LC_MESSAGES before LANG, and passes over the empty ones', () => {
    expect(cliLocale(undefined, { LC_ALL: 'ja_JP.UTF-8', LC_MESSAGES: 'es_ES', LANG: 'fr_FR' })).toBe('ja');
    expect(cliLocale(undefined, { LC_MESSAGES: 'es_ES', LANG: 'fr_FR' })).toBe('es');
    expect(cliLocale(undefined, { LC_ALL: '', LC_MESSAGES: '', LANG: 'fr_FR' })).toBe('fr');
    // LC_ALL decides alone: a language this tool does not have is not passed over for LANG.
    expect(cliLocale(undefined, { LC_ALL: 'de_DE', LANG: 'fr_FR' })).toBe('en');
  });

  it('puts the LANGUAGE list first, and takes the first of it that it has', () => {
    expect(cliLocale(undefined, { LANGUAGE: 'es', LANG: 'fr_FR.UTF-8' })).toBe('es');
    expect(cliLocale(undefined, { LANGUAGE: 'de:pt_BR:ja:fr', LC_ALL: 'fr_FR.UTF-8' })).toBe('ja');
    expect(cliLocale(undefined, { LANGUAGE: 'de:pt', LANG: 'fr_FR.UTF-8' })).toBe('fr');
    expect(cliLocale(undefined, { LANGUAGE: '', LANG: 'fr_FR.UTF-8' })).toBe('fr');
    expect(cliLocale(undefined, { LANGUAGE: 'zh_TW' })).toBe('zh-Hans');
  });

  it('asks the computer only when the environment says nothing', () => {
    expect(cliLocale(undefined, {}, 'fr-CA')).toBe('fr');
    expect(cliLocale(undefined, {}, 'zh-Hant-TW')).toBe('zh-Hans');
    expect(cliLocale(undefined, {}, 'de-DE')).toBe('en');
    expect(cliLocale(undefined, { LANG: 'es_ES.UTF-8' }, 'fr-FR')).toBe('es');
    expect(cliLocale(undefined, { LANG: 'de_DE.UTF-8' }, 'fr-FR')).toBe('fr');
  });

  it('puts --lang before everything', () => {
    const env = { LANGUAGE: 'es', LC_ALL: 'ja_JP.UTF-8', LANG: 'C' };
    expect(cliLocale('fr', env, 'es-ES')).toBe('fr');
    expect(cliLocale('zh_CN', env)).toBe('zh-Hans');
    expect(cliLocale('EN', { LANG: 'fr_FR.UTF-8' })).toBe('en');
  });

  it('refuses a --lang it does not have, naming the ones it has', () => {
    expect(() => cliLocale('tlh', {})).toThrow(UsageError);
    expect(() => cliLocale('tlh', {})).toThrow(
      'There is no language "tlh". --lang takes one of: en, es, fr, ja, zh-Hans.',
    );
    expect(() => cliLocale('', { LANG: 'fr_FR.UTF-8' })).toThrow(UsageError);
  });
});

describe('main', () => {
  afterEach(() => setLocale('en'));

  /** A host that can print and nothing else, in the given environment. */
  function host(env: Record<string, string | undefined>, system?: string): Host & { io: FakeIo } {
    const never = () => Promise.reject(new Error('a test reached past the terminal'));
    return {
      io: fakeIo(),
      fetch: never,
      env,
      locale: system,
      cache: null,
      modules: { usb: never, serial: never, hid: never },
      cskburn: () => Promise.resolve(null),
      readBackup: backupDevice,
      now: () => new Date('2026-11-21T06:05:00'),
      platform: 'linux',
      run: never,
      rulesPath: '/nowhere/70-openrtx-flasher.rules',
      asRoot: 'sudo openrtx-flasher',
    };
  }

  it('speaks the language --lang names', async () => {
    expect(await main(['--lang', 'fr', '--help'], host({ LANG: 'ja_JP.UTF-8' }))).toBe(0);
    expect(locale()).toBe('fr');
  });

  it('speaks the language of the environment, then of the computer, when none is named', async () => {
    expect(await main(['--help'], host({ LANG: 'ja_JP.UTF-8' }))).toBe(0);
    expect(locale()).toBe('ja');
    expect(await main(['--help'], host({}, 'es-419'))).toBe(0);
    expect(locale()).toBe('es');
  });

  it('starts from the environment on every run, so one run leaves the next no language', async () => {
    await main(['--lang', 'fr', '--help'], host({}));
    expect(locale()).toBe('fr');
    const next = host({});
    expect(await main(['--help'], next)).toBe(0);
    expect(locale()).toBe('en');
    expect(next.io.text()).toContain('--lang <code>      the language to speak (en, es, fr, ja, zh-Hans)');
  });

  it('answers a --lang it does not have as a mistake, in the language of the environment', async () => {
    const asked = host({ LANG: 'es_ES.UTF-8' });
    expect(await main(['--lang', 'tlh', 'radios'], asked)).toBe(2);
    expect(locale()).toBe('es');
    expect(asked.io.lines[0]).toContain('tlh');
    expect(asked.io.lines[0]).toContain('en, es, fr, ja, zh-Hans');
  });

  it('answers a mistake in the command line in the language of the environment', async () => {
    expect(await main(['--lang', 'fr', 'flahs'], host({ LANG: 'ja_JP.UTF-8' }))).toBe(2);
    expect(locale()).toBe('ja');
  });
});
