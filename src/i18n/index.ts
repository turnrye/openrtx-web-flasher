// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Translation of everything the flasher says, on the page and on the command line.
 *
 * The English text in the source is the message itself, as in gettext: `t('Choose a
 * file')` gives the sentence in the language in use, and the English when there is no
 * translation. scripts/i18n-extract.mjs collects every such text into
 * locales/messages.pot; a language is one `locales/<code>.po` file, which Weblate and
 * any PO editor can work on (README, "Languages").
 *
 * A message is written in a small part of ICU MessageFormat:
 * - `{name}` is replaced by a value: `t('Reading {radio}', { radio: 'GD-77' })`
 * - `{n, plural, one {# line} other {# lines}}` picks by the language's plural rules;
 *   `=0 {…}` matches one number exactly, and `#` is the number
 * - `{kind, select, flash {…} backup {…} other {…}}` picks by a word
 * - `'{'` and `'}'` are braces; any other apostrophe is an apostrophe
 *
 * A text with tags, such as `See <a>the notes</a>.`, is for {@link rich} and
 * {@link html}: the caller says what each tag becomes, and a translation moves the tags
 * with the words.
 *
 * One language is in use at a time (`setLocale`), which fits a browser tab and a
 * terminal. The site's build writes every language's pages one after another and sets
 * the language at the start of each (site/i18n.ts).
 */
import { DEFAULT_LOCALE, type Locale } from './locales.ts';

/** The values a message is filled in with. */
export type Params = Record<string, string | number>;

/** One language's translations: the English text (after its context and \u0004, if it has one) to the translation. */
export type Catalog = Readonly<Record<string, string>>;

/** What separates a message's context from its text in a catalog, as in gettext's .mo files. */
export const CONTEXT_SEPARATOR = '\u0004';

let current: Locale = DEFAULT_LOCALE;
let catalog: Catalog = {};
let plurals = new Intl.PluralRules(DEFAULT_LOCALE);

/** Puts a language in use. English needs no catalog. */
export function setLocale(locale: Locale, translations: Catalog = {}): void {
  current = locale;
  catalog = translations;
  plurals = new Intl.PluralRules(locale);
}

/** The language in use, as a BCP 47 tag: "en", "fr", "zh-Hans". */
export function locale(): Locale {
  return current;
}

/**
 * The language for dates and numbers: the one in use, or, in English, the reader's own
 * (undefined), so that an English page still writes dates the way the reader's system does.
 */
export function formatLocale(): string | undefined {
  return current === DEFAULT_LOCALE ? undefined : current;
}

/** A parsed message: text, and the places a value or a choice goes. */
type Node =
  | string
  | { arg: string }
  | { arg: string; kind: 'plural' | 'select'; cases: Record<string, Node[]> }
  /** `#` inside a plural: the number. */
  | { number: true };

const parsed = new Map<string, Node[]>();

/**
 * Parses `text` from `at` to the end or, inside a choice (`depth` above 0), to the `}` that
 * closes it; returns the nodes and where it stopped.
 */
function parse(text: string, at: number, inPlural: boolean, depth = 0): [Node[], number] {
  const nodes: Node[] = [];
  let literal = '';
  const flush = () => {
    if (literal) nodes.push(literal);
    literal = '';
  };
  while (at < text.length) {
    const ch = text[at];
    if (ch === "'" && (text.startsWith("'{'", at) || text.startsWith("'}'", at))) {
      literal += text[at + 1];
      at += 3;
    } else if (ch === '}' && depth > 0) {
      break;
    } else if (ch === '#' && inPlural) {
      flush();
      nodes.push({ number: true });
      at++;
    } else if (ch === '{') {
      const end = argument(text, at, nodes, flush, depth);
      if (end < 0) {
        // Not a placeholder after all: braces a person wrote, kept as they are.
        literal += ch;
        at++;
      } else {
        at = end;
      }
    } else {
      literal += ch;
      at++;
    }
  }
  flush();
  return [nodes, at];
}

/** Parses one `{…}` at `at` into `nodes`; returns where it ends, or -1 when it is not a placeholder. */
function argument(text: string, at: number, nodes: Node[], flush: () => void, depth: number): number {
  const head = /^\{\s*([A-Za-z_]\w*)\s*(?:(\})|,\s*(plural|select)\s*,)/.exec(text.slice(at));
  if (!head) return -1;
  const [whole, arg, simple, kind] = head;
  if (simple) {
    flush();
    nodes.push({ arg });
    return at + whole.length;
  }
  const cases: Record<string, Node[]> = {};
  let pos = at + whole.length;
  for (;;) {
    const label = /^\s*(=\d+|[A-Za-z_][\w-]*)\s*\{/.exec(text.slice(pos));
    if (!label) break;
    const [body, end] = parse(text, pos + label[0].length, kind === 'plural', depth + 1);
    if (text[end] !== '}') return -1;
    cases[label[1]] = body;
    pos = end + 1;
  }
  const close = /^\s*\}/.exec(text.slice(pos));
  if (!close || !cases.other) return -1;
  flush();
  nodes.push({ arg, kind: kind as 'plural' | 'select', cases });
  return pos + close[0].length;
}

/** Fills a parsed message in. A value that was not given stays as `{name}`. */
function fill(nodes: Node[], params: Params, number?: number): string {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') out += node;
    else if ('number' in node) out += String(number);
    else if (!('kind' in node)) out += node.arg in params ? String(params[node.arg]) : `{${node.arg}}`;
    else {
      const value = params[node.arg];
      const chosen =
        node.kind === 'plural'
          ? (node.cases[`=${value}`] ?? node.cases[plurals.select(Number(value))])
          : node.cases[String(value)];
      out += fill(chosen ?? node.cases.other, params, node.kind === 'plural' ? Number(value) : number);
    }
  }
  return out;
}

/** Fills the placeholders of `text` in with `params`, by the rules of the language in use. */
export function format(text: string, params: Params = {}): string {
  let nodes = parsed.get(text);
  if (!nodes) {
    [nodes] = parse(text, 0, false);
    parsed.set(text, nodes);
  }
  return fill(nodes, params);
}

/**
 * English texts that {@link msg} filled in when a module loaded, with what they were
 * made from, so that {@link t} can make the same sentence in another language later.
 */
const filled = new Map<string, { text: string; params: Params }>();

/** The translation of `text` as it stands in the catalog, placeholders and all; the English when there is none. */
function lookup(text: string, context?: string): string {
  return catalog[context === undefined ? text : context + CONTEXT_SEPARATOR + text] ?? text;
}

/**
 * The text in the language in use. `text` is the English, written out where it is used so
 * that the extractor finds it, or a text that {@link msg} marked elsewhere.
 * @param text the English message
 * @param params values for its placeholders
 */
export function t(text: string, params?: Params): string {
  const made = params === undefined ? filled.get(text) : undefined;
  if (made) return format(lookup(made.text), made.params);
  return format(lookup(text), params);
}

/**
 * {@link t} for a text that needs telling apart from the same English elsewhere, or
 * explaining to a translator: `tc('step of the page', 'Flash')`.
 * @param context what the text is, for the translator; part of the message's identity
 * @param text the English message
 * @param params values for its placeholders
 */
export function tc(context: string, text: string, params?: Params): string {
  return format(lookup(text, context), params);
}

/**
 * Marks an English text for translation and returns it in English. For tables that are
 * built when a module loads, before the language is known: whoever shows the text passes
 * it to {@link t}. With `params` the English is filled in at once, and `t` of the result
 * still finds the translation.
 * @param text the English message
 * @param params values for its placeholders
 */
export function msg(text: string, params?: Params): string {
  if (params === undefined) return text;
  const english = formatEnglish(text, params);
  filled.set(english, { text, params });
  return english;
}

/** {@link msg} for a text with a context; whoever shows it passes both to {@link tc}. */
export function msgc(_context: string, text: string): string {
  return text;
}

/** Fills `text` in by English rules, whatever language is in use. */
function formatEnglish(text: string, params: Params): string {
  const saved = plurals;
  plurals = new Intl.PluralRules(DEFAULT_LOCALE);
  try {
    return format(text, params);
  } finally {
    plurals = saved;
  }
}

/** One piece of a text with tags: words, or a tag with what is inside it. */
type Piece = string | { tag: string; inside: Piece[] };

/** Splits `text` at its `<tag>…</tag>` pairs. A tag that is not closed is words. */
function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  const open = /<([a-z][a-z0-9]*)>/g;
  let at = 0;
  for (let found = open.exec(text); found; found = open.exec(text)) {
    const close = `</${found[1]}>`;
    const end = text.indexOf(close, open.lastIndex);
    if (end < 0) continue;
    if (found.index > at) out.push(text.slice(at, found.index));
    out.push({ tag: found[1], inside: pieces(text.slice(open.lastIndex, end)) });
    at = open.lastIndex = end + close.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * A translated text with tags, as a list to put in JSX: each `<name>…</name>` becomes
 * what `tags.name` makes of its content. A tag the caller did not name is left out, its
 * content kept.
 *
 *     rich('See <a>the notes</a>.', { a: (c) => <Out href={url}>{c}</Out> })
 * @param text the English message
 * @param tags what each tag becomes, given its content
 * @param params values for the placeholders
 * @param context as for {@link tc}
 */
export function rich<T>(
  text: string,
  tags: Record<string, (content: (string | T)[]) => T>,
  params: Params = {},
  context?: string,
): (string | T)[] {
  const build = (list: Piece[]): (string | T)[] =>
    list.flatMap((piece) => {
      if (typeof piece === 'string') return [format(piece, params)];
      const inside = build(piece.inside);
      const make = tags[piece.tag];
      return make ? [make(inside)] : inside;
    });
  return build(pieces(lookup(text, context)));
}

/** `text` with the characters HTML reads as markup written out. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/**
 * A translated text with tags, as HTML, for the site's pages (`set:html`). `tags.name` is
 * the opening tag to write for `<name>`; the words, the values and any tag not named
 * there are escaped, so a translation cannot add markup of its own.
 *
 *     html('See <a>the notes</a>.', { a: `<a href="${url}">` })
 * @param text the English message
 * @param tags the opening tag for each name, as trusted HTML
 * @param params values for the placeholders
 */
export function html(text: string, tags: Record<string, string> = {}, params: Params = {}): string {
  const build = (list: Piece[]): string =>
    list
      .map((piece) => {
        if (typeof piece === 'string') return escapeHtml(format(piece, params));
        const open = tags[piece.tag];
        const inside = build(piece.inside);
        const name = open ? /^<([a-z][a-z0-9]*)/.exec(open)?.[1] : undefined;
        return name ? `${open}${inside}</${name}>` : inside;
      })
      .join('');
  return build(pieces(lookup(text)));
}
