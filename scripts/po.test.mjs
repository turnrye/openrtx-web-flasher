// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { catalogOf, keyOf, parsePo, serializePo } from './po.mjs';

const SAMPLE = `# Translators: somebody
msgid ""
msgstr ""
"Language: fr\\n"
"Content-Type: text/plain; charset=UTF-8\\n"

#. What the button does.
#: src/a.tsx
#: src/b.tsx
msgid "Choose a file"
msgstr "Choisir un fichier"

#: src/a.tsx
msgctxt "button"
msgid "Flash"
msgstr "Flasher"

#: src/c.ts
#, fuzzy
msgid "Old \\"text\\""
msgstr "Vieux « texte »"

#: src/d.ts
msgid ""
"Two lines:\\n"
"the second"
msgstr ""

#~ msgid "gone"
#~ msgstr "parti"
`;

describe('parsePo', () => {
  const { header, entries } = parsePo(SAMPLE);

  it('reads the header and every message', () => {
    expect(header).toBe('Language: fr\nContent-Type: text/plain; charset=UTF-8\n');
    expect(entries.map((e) => e.id)).toEqual([
      'Choose a file',
      'Flash',
      'Old "text"',
      'Two lines:\nthe second',
    ]);
    expect(entries[0]).toMatchObject({ notes: ['What the button does.'], refs: ['src/a.tsx', 'src/b.tsx'] });
    expect(entries[1].context).toBe('button');
    expect(entries[2].flags).toEqual(['fuzzy']);
  });

  it('refuses gettext plurals, which the flasher writes inside the message', () => {
    expect(() => parsePo('msgid "a"\nmsgid_plural "b"\nmsgstr[0] ""\n')).toThrow(/plural/);
  });

  it('writes back what it read', () => {
    const written = serializePo(header, entries);
    expect(parsePo(written)).toEqual({ header, entries });
    expect(serializePo(header, parsePo(written).entries)).toBe(written);
  });
});

describe('placeholders', () => {
  it('finds values and choices, and not the text of a case', () => {
    expect(
      placeholders(
        "{a} '{'b'}' {mode, select, normal {normal {c}} other {flashing}} {n, plural, one {# x} other {{d}}}",
      ),
    ).toEqual(['a', 'c', 'd', 'mode:select', 'n:plural']);
  });
});

describe('catalogOf', () => {
  it('holds the translated messages, without the fuzzy and the untranslated', () => {
    expect(catalogOf(SAMPLE)).toEqual({
      'Choose a file': 'Choisir un fichier',
      [keyOf({ context: 'button', id: 'Flash' })]: 'Flasher',
    });
  });
});

/**
 * The placeholders of a message, each with its kind when it is a choice: what a
 * translation must keep. Read the way the flasher reads a message (src/i18n/index.ts),
 * so that the text of a case, such as `{normal}` in `{mode, select, normal {normal} …}`,
 * is not taken for a placeholder.
 */
function placeholders(text) {
  const found = new Set();
  /** Reads from `at` to the end, or to the `}` that closes a case; returns where it stopped. */
  const read = (at, inCase) => {
    while (at < text.length) {
      if (text.startsWith("'{'", at) || text.startsWith("'}'", at)) at += 3;
      else if (text[at] === '}' && inCase) return at;
      else if (text[at] === '{') {
        const head = /^\{\s*([A-Za-z_]\w*)\s*(?:(\})|,\s*(plural|select)\s*,)/.exec(text.slice(at));
        if (!head) at++;
        else if (head[2]) {
          found.add(head[1]);
          at += head[0].length;
        } else {
          found.add(`${head[1]}:${head[3]}`);
          at += head[0].length;
          for (;;) {
            const label = /^\s*(=\d+|[A-Za-z_][\w-]*)\s*\{/.exec(text.slice(at));
            if (!label) break;
            at = read(at + label[0].length, true) + 1;
          }
          at = text.indexOf('}', at) + 1 || text.length;
        }
      } else at++;
    }
    return at;
  };
  read(0, false);
  return [...found].sort();
}

/** The tags of a message. */
function tags(text) {
  return [...text.matchAll(/<\/?([a-z][a-z0-9]*)>/g)].map((m) => m[0]).sort();
}

/** True when every `{` of `text` has its `}`. */
function balanced(text) {
  let depth = 0;
  for (const ch of text.replaceAll("'{'", '').replaceAll("'}'", '')) {
    if (ch === '{') depth++;
    if (ch === '}' && --depth < 0) return false;
  }
  return depth === 0;
}

const LOCALES_DIR = new URL('../locales/', import.meta.url);
const template = parsePo(readFileSync(new URL('messages.pot', LOCALES_DIR), 'utf8')).entries;

describe.each(readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.po')))('locales/%s', (file) => {
  const { header, entries } = parsePo(readFileSync(new URL(file, LOCALES_DIR), 'utf8'));

  it('names its language and is UTF-8', () => {
    expect(header).toMatch(/^Language: \w+$/m);
    expect(header).toMatch(/charset=UTF-8/);
  });

  it('has the template’s messages, in its order', () => {
    expect(entries.map(keyOf)).toEqual(template.map(keyOf));
  });

  it('keeps every placeholder and tag of the English in each translation', () => {
    for (const entry of entries) {
      if (entry.str === '') continue;
      expect(placeholders(entry.str), entry.id).toEqual(placeholders(entry.id));
      expect(tags(entry.str), entry.id).toEqual(tags(entry.id));
      expect(balanced(entry.str), entry.id).toBe(true);
    }
  });

  it('has an "other" case in every plural and select', () => {
    for (const entry of entries) {
      const choices = entry.str.match(/,\s*(plural|select)\s*,/g)?.length ?? 0;
      const others = entry.str.match(/\bother\s*\{/g)?.length ?? 0;
      expect(others, entry.id).toBeGreaterThanOrEqual(choices);
    }
  });
});
