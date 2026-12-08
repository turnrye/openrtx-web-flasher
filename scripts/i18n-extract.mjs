// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Collects every text the flasher shows into locales/messages.pot, and brings each
 * language's locales/<code>.po in line with it: new texts are added without a
 * translation, texts that are gone are dropped, translations are kept.
 *
 *   node scripts/i18n-extract.mjs           write the files
 *   node scripts/i18n-extract.mjs --check   change nothing; fail when a file is out of date
 *
 * A text is the English given to t(), tc(), msg(), msgc(), rich() or html()
 * (src/i18n/index.ts), written out as a string where the function is called. A line
 * comment `// i18n: …` on the line before the call is passed on to the translators.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { keyOf, parsePo, serializePo } from './po.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCALES_DIR = join(ROOT, 'locales');
const POT = join(LOCALES_DIR, 'messages.pot');

/** Where texts are looked for. */
const FOLDERS = ['src', 'cli', 'site'];

/** The functions that take a text, and which argument is the text; the one before it is then the context. */
const TEXT_ARGUMENT = { t: 0, msg: 0, rich: 0, html: 0, tc: 1, msgc: 1 };
/** The functions that may be handed a text marked elsewhere instead of one written out. */
const TAKES_VARIABLES = new Set(['t', 'tc']);

/** Every source file under `folder`, tests left out. */
function sources(folder) {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((f) => f.isFile() && /\.(ts|tsx|astro)$/.test(f.name) && !/\.test\.ts$|\.d\.ts$/.test(f.name))
    .map((f) => join(f.parentPath, f.name))
    .sort();
}

/** The text of a string written out in the source, or undefined for anything else. */
function literal(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left);
    const right = literal(node.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  return undefined;
}

/** The `// i18n:` comment on the line before `line` (0-based), if there is one. */
function noteBefore(lines, line) {
  // Prettier puts a comment inside a conditional after its `?` or `:`.
  const found = /^\s*(?:[?:]\s*)?(?:\/\/|\{?\/\*)\s*i18n:\s*(.*?)\s*(?:\*\/\}?)?$/.exec(
    lines[line - 1] ?? '',
  );
  return found?.[1];
}

/**
 * The texts in one TypeScript source.
 * @returns {{ context?: string, id: string, note?: string }[]}
 */
function textsInTs(file, code) {
  const found = [];
  const lines = code.split('\n');
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const at = TEXT_ARGUMENT[name];
      if (at !== undefined && node.arguments.length > at) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        const id = literal(node.arguments[at]);
        const context = at === 1 ? literal(node.arguments[0]) : undefined;
        if (id === undefined || (at === 1 && context === undefined)) {
          if (!TAKES_VARIABLES.has(name)) {
            throw new Error(`${file}:${line + 1}: ${name}() needs its text written out as a string`);
          }
        } else {
          // rich() takes its context last.
          const richContext = name === 'rich' && node.arguments[3] ? literal(node.arguments[3]) : undefined;
          found.push({ context: context ?? richContext, id, note: noteBefore(lines, line) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Reads the string, or strings joined by `+`, that start at `at`; undefined when there is none. */
function stringAt(code, at) {
  let text = '';
  let pos = at;
  for (;;) {
    while (/\s/.test(code[pos])) pos++;
    const quote = code[pos];
    if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
    let end = pos + 1;
    let part = '';
    while (end < code.length && code[end] !== quote) {
      if (quote === '`' && code.startsWith('${', end)) return undefined;
      if (code[end] === '\\') {
        const next = code[end + 1];
        part += { n: '\n', t: '\t' }[next] ?? next;
        end += 2;
      } else part += code[end++];
    }
    text += part;
    pos = end + 1;
    while (/\s/.test(code[pos])) pos++;
    if (code[pos] !== '+') return { text, end: pos };
    pos++;
  }
}

/**
 * The texts in one Astro component: its script and the expressions in its template alike.
 * Read as text, not parsed, so the calls there keep to strings written out in full.
 */
function textsInAstro(file, code) {
  const found = [];
  const lines = code.split('\n');
  const call = /(?<![\w.$])(t|tc|msg|msgc|html|rich)\(/g;
  for (let hit = call.exec(code); hit; hit = call.exec(code)) {
    const name = hit[1];
    const line = code.slice(0, hit.index).split('\n').length - 1;
    let first = stringAt(code, call.lastIndex);
    let context;
    if (first && TEXT_ARGUMENT[name] === 1) {
      context = first.text;
      first = code[first.end] === ',' ? stringAt(code, first.end + 1) : undefined;
    }
    if (!first) {
      if (TAKES_VARIABLES.has(name)) continue;
      throw new Error(`${file}:${line + 1}: ${name}() needs its text written out as a string`);
    }
    found.push({ context, id: first.text, note: noteBefore(lines, line) });
  }
  return found;
}

/** Every text of the source, in the order of the files, each once, with the files that use it. */
function extract() {
  const entries = new Map();
  for (const folder of FOLDERS) {
    for (const path of sources(join(ROOT, folder))) {
      const file = relative(ROOT, path).replaceAll('\\', '/');
      const code = readFileSync(path, 'utf8');
      const texts = file.endsWith('.astro') ? textsInAstro(file, code) : textsInTs(file, code);
      for (const { context, id, note } of texts) {
        if (id === '') continue;
        const key = keyOf({ context, id });
        const entry = entries.get(key) ?? { context, id, str: '', notes: [], refs: [] };
        if (!entry.refs.includes(file)) entry.refs.push(file);
        if (note && !entry.notes.includes(note)) entry.notes.push(note);
        entries.set(key, entry);
      }
    }
  }
  return [...entries.values()];
}

const POT_HEADER = [
  'Project-Id-Version: openrtx-web-flasher',
  'Report-Msgid-Bugs-To: https://github.com/turnrye/openrtx-web-flasher/issues',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=UTF-8',
  'Content-Transfer-Encoding: 8bit',
]
  .map((line) => `${line}\n`)
  .join('');

/** A language's file brought in line with `template`: its header and translations kept. */
function merged(template, po) {
  const old = new Map(po.entries.map((entry) => [keyOf(entry), entry]));
  return serializePo(
    po.header,
    template.map((entry) => {
      const had = old.get(keyOf(entry));
      return had ? { ...entry, str: had.str, flags: had.flags, comments: had.comments } : entry;
    }),
  );
}

const check = process.argv.includes('--check');
const template = extract();
const wanted = new Map([[POT, serializePo(POT_HEADER, template)]]);
for (const name of readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.po'))) {
  const path = join(LOCALES_DIR, name);
  wanted.set(path, merged(template, parsePo(readFileSync(path, 'utf8'))));
}

let stale = 0;
for (const [path, text] of wanted) {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) continue;
  stale++;
  if (check) console.error(`${relative(ROOT, path)} is out of date`);
  else writeFileSync(path, text);
}
if (check && stale > 0) {
  console.error('Run "npm run i18n" and commit the result.');
  process.exit(1);
}
console.log(
  `${template.length} texts; ${stale} file${stale === 1 ? '' : 's'} ${check ? 'out of date' : 'written'}.`,
);
