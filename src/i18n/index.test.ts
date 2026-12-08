// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTEXT_SEPARATOR,
  format,
  formatLocale,
  html,
  locale,
  msg,
  rich,
  setLocale,
  t,
  tc,
} from './index.ts';

afterEach(() => setLocale('en'));

describe('format', () => {
  it('fills placeholders in and leaves one without a value as it is', () => {
    expect(format('Reading {radio} at {speed}', { radio: 'GD-77' })).toBe('Reading GD-77 at {speed}');
  });

  it('picks a plural by the rules of the language in use', () => {
    const lines = '{n, plural, =0 {nothing} one {# line} other {# lines}}';
    expect([0, 1, 2].map((n) => format(lines, { n }))).toEqual(['nothing', '1 line', '2 lines']);
    // French counts 0 as one; Japanese has one form for every number.
    setLocale('fr');
    expect(format('{n, plural, one {# ligne} other {# lignes}}', { n: 0 })).toBe('0 ligne');
    setLocale('ja');
    expect(format('{n, plural, other {#行}}', { n: 1 })).toBe('1行');
  });

  it('picks by a word, and fills in what the choice holds', () => {
    const text = '{what, select, flash {Flashing {radio}} other {Backing up {radio}}}';
    expect(format(text, { what: 'flash', radio: 'C62' })).toBe('Flashing C62');
    expect(format(text, { what: 'backup', radio: 'C62' })).toBe('Backing up C62');
  });

  it('keeps apostrophes, and writes quoted braces as braces', () => {
    expect(format("The radio's file is '{'file'}', not {file}", { file: 'a.bin' })).toBe(
      "The radio's file is {file}, not a.bin",
    );
  });

  it('leaves braces that are no placeholder alone', () => {
    expect(format('a } b { c {1} {n, plural, one {x}}', { n: 1 })).toBe('a } b { c {1} {n, plural, one {x}}');
  });
});

describe('t', () => {
  it('gives the English when there is no translation', () => {
    setLocale('fr', {});
    expect(t('Choose a file')).toBe('Choose a file');
    expect(t('{n} bytes', { n: 4 })).toBe('4 bytes');
  });

  it('gives the translation, filled in', () => {
    setLocale('fr', { 'Choose a file': 'Choisir un fichier', '{n} bytes': '{n} octets' });
    expect(t('Choose a file')).toBe('Choisir un fichier');
    expect(t('{n} bytes', { n: 4 })).toBe('4 octets');
    expect(locale()).toBe('fr');
  });

  it('tells the same English apart by its context', () => {
    setLocale('fr', { [`button${CONTEXT_SEPARATOR}Flash`]: 'Flasher', Flash: 'Flash' });
    expect(tc('button', 'Flash')).toBe('Flasher');
    expect(t('Flash')).toBe('Flash');
    expect(tc('unknown context', 'Flash')).toBe('Flash');
  });

  it('translates a text that msg() marked, and one it filled in', () => {
    const marked = msg('Turn the radio off and on again.');
    const filled = msg('{n, plural, one {# byte} other {# bytes}} at 0x{at}', { n: 2, at: '8F000' });
    expect(filled).toBe('2 bytes at 0x8F000');
    setLocale('fr', {
      'Turn the radio off and on again.': 'Éteignez la radio puis rallumez-la.',
      '{n, plural, one {# byte} other {# bytes}} at 0x{at}':
        '{n, plural, one {# octet} other {# octets}} à 0x{at}',
    });
    expect(t(marked)).toBe('Éteignez la radio puis rallumez-la.');
    expect(t(filled)).toBe('2 octets à 0x8F000');
  });

  it('fills msg() in by English rules whatever language is in use', () => {
    setLocale('fr');
    expect(msg('{n, plural, one {# byte} other {# bytes}}', { n: 0 })).toBe('0 bytes');
  });
});

describe('rich', () => {
  const tags = { a: (c: unknown[]) => ({ a: c }), b: (c: unknown[]) => ({ b: c }) };

  it('hands each tag its content', () => {
    expect(rich('See <a>the {what}</a>, <b>now</b>.', tags, { what: 'notes' })).toEqual([
      'See ',
      { a: ['the notes'] },
      ', ',
      { b: ['now'] },
      '.',
    ]);
  });

  it('follows the order of the translation, and nests', () => {
    setLocale('ja', { 'See <a>the notes</a>, <b>now</b>.': '<b>今すぐ<a>メモ</a></b>を見てください。' });
    expect(rich('See <a>the notes</a>, <b>now</b>.', tags)).toEqual([
      { b: ['今すぐ', { a: ['メモ'] }] },
      'を見てください。',
    ]);
  });

  it('keeps the words of a tag nobody named, and of one that is not closed', () => {
    expect(rich('a <i>b</i> <a>c', tags)).toEqual(['a ', 'b', ' <a>c']);
  });
});

describe('html', () => {
  it('writes the tags it was given and escapes everything else', () => {
    setLocale('fr', {
      'See <a>the notes</a> & {more}.': 'Voir <a>les notes</a> & {more} <script>x</script>.',
    });
    expect(html('See <a>the notes</a> & {more}.', { a: '<a class="link" href="/x">' }, { more: '<b>' })).toBe(
      'Voir <a class="link" href="/x">les notes</a> &#38; &#60;b&#62; x.',
    );
  });
});

describe('formatLocale', () => {
  it('is the reader’s own in English and the language in use otherwise', () => {
    expect(formatLocale()).toBeUndefined();
    setLocale('zh-Hans');
    expect(formatLocale()).toBe('zh-Hans');
  });
});
