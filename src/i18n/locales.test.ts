// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOGS } from './catalogs.ts';
import { LOCALES, matchLocale, pickLocale } from './locales.ts';

describe('matchLocale', () => {
  it.each([
    ['fr', 'fr'],
    ['fr-CA', 'fr'],
    ['FR_fr.UTF-8', 'fr'],
    ['es_MX.UTF-8@euro', 'es'],
    ['ja-JP', 'ja'],
    ['zh-Hans', 'zh-Hans'],
    ['zh_hans', 'zh-Hans'],
    ['zh-CN', 'zh-Hans'],
    ['zh-TW', 'zh-Hans'],
    ['en-GB', 'en'],
  ])('%s is %s', (tag, locale) => expect(matchLocale(tag)).toBe(locale));

  it.each(['de', 'C', 'POSIX', '', '  ', 'french'])('%j is none of ours', (tag) =>
    expect(matchLocale(tag)).toBeNull(),
  );
});

describe('pickLocale', () => {
  it('takes the first that fits, in the order given', () => {
    expect(pickLocale(['de-DE', undefined, 'ja', 'fr'])).toBe('ja');
    expect(pickLocale(['de', 'nl'])).toBeNull();
  });
});

describe('LOCALES', () => {
  it('has a catalogue file for every language but English, and a folder named after its tag', () => {
    for (const l of LOCALES) {
      if (l.id === 'en') continue;
      expect(existsSync(new URL(`../../locales/${l.file}.po`, import.meta.url)), l.file).toBe(true);
      expect(l.path).toBe(l.id.toLowerCase());
      expect(CATALOGS[l.id]).toBeTypeOf('object');
    }
  });
});
