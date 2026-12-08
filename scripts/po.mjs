// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Reads and writes gettext PO files, as far as the flasher's catalogues (locales/) use
 * the format: one msgid per entry with an optional msgctxt, comments, and the `fuzzy`
 * flag. Plurals are written inside a message (ICU MessageFormat, src/i18n/index.ts), so
 * there is no msgid_plural.
 */

/**
 * One message of a catalogue.
 * @typedef {object} Entry
 * @property {string} [context] msgctxt
 * @property {string} id the English text
 * @property {string} str the translation; empty when there is none
 * @property {string[]} [notes] comments for the translator (`#.`)
 * @property {string[]} [refs] where the text is used (`#:`)
 * @property {string[]} [flags] `#,` flags, such as `fuzzy`
 * @property {string[]} [comments] the translator's own comments (`#`)
 */

/** What separates a message's context from its text in a catalogue's key. */
export const CONTEXT_SEPARATOR = '\u0004';

const ESCAPES = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };

/** The text of one quoted PO string. */
function unquote(quoted) {
  return quoted.slice(1, -1).replace(/\\(.)/g, (_, ch) => ESCAPES[ch] ?? ch);
}

/** `text` as a quoted PO string. */
function quote(text) {
  return `"${text.replace(/[\\"\n\t\r]/g, (ch) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\t': '\\t', '\r': '\\r' })[ch])}"`;
}

/**
 * Parses a PO file.
 * @param {string} text the file
 * @returns {{ header: string, entries: Entry[] }} the header's text (the msgstr of the empty msgid) and the messages
 */
export function parsePo(text) {
  const entries = [];
  let header = '';
  /** @type {Partial<Entry> & { field?: 'context' | 'id' | 'str' }} */
  let entry = {};
  const finish = () => {
    if (entry.id !== undefined) {
      const rest = { ...entry };
      delete rest.field;
      if (rest.id === '' && rest.context === undefined) header = rest.str ?? '';
      else entries.push({ str: '', ...rest });
    }
    entry = {};
  };
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const fail = (why) => {
      throw new Error(`PO line ${index + 1}: ${why}`);
    };
    if (line === '') finish();
    else if (line.startsWith('#~')) continue;
    else if (line.startsWith('#')) {
      // A comment after a message's text starts the next message.
      if (entry.id !== undefined) finish();
      const rest = line.slice(2).trim();
      if (line.startsWith('#.')) (entry.notes ??= []).push(rest);
      else if (line.startsWith('#:')) (entry.refs ??= []).push(...rest.split(/\s+/).filter(Boolean));
      else if (line.startsWith('#,')) (entry.flags ??= []).push(...rest.split(/\s*,\s*/).filter(Boolean));
      else if (line.startsWith('#|')) continue;
      else (entry.comments ??= []).push(line.slice(1).trim());
    } else {
      const keyword = /^(msgctxt|msgid|msgstr)\s+(".*")$/.exec(line);
      if (keyword) {
        const field = { msgctxt: 'context', msgid: 'id', msgstr: 'str' }[keyword[1]];
        if (field !== 'str' && entry.id !== undefined && entry.field === 'str') finish();
        entry.field = field;
        entry[field] = unquote(keyword[2]);
      } else if (/^".*"$/.test(line)) {
        if (!entry.field) fail('a string outside a message');
        entry[entry.field] += unquote(line);
      } else if (/^msgid_plural|^msgstr\[/.test(line)) {
        fail('gettext plurals are not used here: write the plural inside the message');
      } else fail(`cannot read "${line}"`);
    }
  }
  finish();
  return { header, entries };
}

/** One keyword and its text, split over lines at the text's own line breaks, as gettext writes it. */
function field(keyword, text) {
  const lines = text.split(/(?<=\n)/);
  if (lines.length <= 1) return `${keyword} ${quote(text)}`;
  return [`${keyword} ""`, ...lines.map(quote)].join('\n');
}

/**
 * Writes a PO file.
 * @param {string} header the header's text, one `Name: value\n` per line
 * @param {Entry[]} entries the messages, in the order to write them
 * @returns {string} the file
 */
export function serializePo(header, entries) {
  const blocks = [[field('msgid', ''), field('msgstr', header)].join('\n')];
  for (const entry of entries) {
    const lines = [
      ...(entry.comments ?? []).map((c) => `# ${c}`.trimEnd()),
      ...(entry.notes ?? []).map((n) => `#. ${n}`),
      ...(entry.refs ?? []).map((r) => `#: ${r}`),
      ...(entry.flags?.length ? [`#, ${entry.flags.join(', ')}`] : []),
      ...(entry.context === undefined ? [] : [field('msgctxt', entry.context)]),
      field('msgid', entry.id),
      field('msgstr', entry.str),
    ];
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n') + '\n';
}

/** The key of a message in a catalogue: its text, after its context when it has one. */
export function keyOf(entry) {
  return entry.context === undefined ? entry.id : entry.context + CONTEXT_SEPARATOR + entry.id;
}

/**
 * A PO file as the catalogue the flasher loads: each translated message's key to its
 * translation. A message with no translation, or one marked fuzzy, is left out and shows
 * in English.
 * @param {string} text the file
 * @returns {Record<string, string>} the catalogue
 */
export function catalogOf(text) {
  const catalog = {};
  for (const entry of parsePo(text).entries) {
    if (entry.str !== '' && !entry.flags?.includes('fuzzy')) catalog[keyOf(entry)] = entry.str;
  }
  return catalog;
}
