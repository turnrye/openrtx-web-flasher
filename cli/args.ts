// SPDX-License-Identifier: GPL-3.0-or-later
/** Turns the words after `openrtx-flasher` into a command and its options. */
import { parseArgs } from 'node:util';
import { t } from '../src/i18n/index.ts';
import { LOCALES } from '../src/i18n/locales.ts';

/** The column the explanations start in, after two spaces of indent, in the help's tables. */
const COLUMN = 19;

/** One line of a table in the help. A name too long for its column pushes the explanation along. */
function row(name: string, text: string, column = COLUMN): string {
  return `  ${name.length < column ? name.padEnd(column) : `${name}  `}${text}`;
}

/** What the help shows, in the language in use. */
export function usage(): string {
  // The commands are not translated, so their column is as wide as the longest of them.
  const commands: [string, string][] = [
    ['openrtx-flasher radios [radio]', t('the radios, or what one of them needs')],
    ['openrtx-flasher firmware', t('the releases and the development build')],
    ['openrtx-flasher fetch <radio> <firmware>', t("save a radio's firmware files")],
    ['openrtx-flasher backup <radio>', t('read the radio into a backup zip')],
    ['openrtx-flasher flash <radio> <firmware>', t('write firmware, or a backup zip, to the radio')],
    ['openrtx-flasher ports', t('the serial ports on this computer')],
    ['openrtx-flasher setup', t('let this computer reach radios without sudo (Linux)')],
    // i18n: "id5100" is a word of the command line and stays as it is
    [
      'openrtx-flasher id5100 <action>',
      t('the Icom ID-5100: read versions, flash, back up or restore stock; see below'),
    ],
  ];
  const wide = Math.max(...commands.map(([command]) => command.length)) + 3;
  return [
    t('openrtx-flasher: back up and flash radios with OpenRTX from a terminal.'),
    '',
    ...commands.map(([command, does]) => row(command, does, wide)),
    '',
    // i18n: <radio> and "radios" are words of the command line and stay as they are
    t('<radio> is a name from "radios", such as c62 or mduv3x0.'),
    // i18n: <firmware> is a word of the command line and stays as it is
    t('<firmware> is one of:'),
    row('release', t('the current release')),
    row('v0.4.5', t('a past release')),
    row('master', t('the development build (the latest CI build of master)')),
    // i18n: a list of examples of what can be typed; 588 is a pull request's number
    `  ${t('588, my-branch, owner:branch, or a github.com pull request or branch address')}`,
    row('', t('the CI build of a pull request, branch or fork')),
    // i18n: one of the things <firmware> can be, in a list: "a file" on this computer
    row(t('a file'), t('firmware, a CI zip, or a backup zip made by "backup" or the web page')),
    '',
    t('Options:'),
    row('--port <name>', t('the serial port the radio is on (RT-4D, C62); see "ports"')),
    row('--out <folder>', t('where "backup" and "fetch" save (default: this folder)')),
    row('--again', t('back up a radio that already has a backup in --out')),
    row('--yes', t('do not ask before writing')),
    row('--experimental', t('go on with an experimental radio operation')),
    row('--repo <owner/repo>', t('where firmware comes from (default OpenRTX/OpenRTX)')),
    row('--cskburn <file>', t('use this cskburn for the C62 instead of the pinned download')),
    // i18n: fail, protected, wrongmode and slow are values to type and stay as they are
    row('--sim[=<how>]', t('simulated radio, no hardware: fail, protected, wrongmode or slow')),
    row('--print', t('"setup": print the udev rule file and change nothing')),
    '',
    // i18n: heads the list of what "id5100" does; the words in the list stay as they are
    t(
      'id5100 <action> (main-unit loader check and version query tested on a radio; writes remain experimental):',
    ),
    row('install <main.bin>', t('the first install: flash the main unit, back up its EEPROM, set it up')),
    row('flash-main <main.bin>', t('write OpenRTX to the main unit, over the [DATA] jack')),
    row('flash-head <head.bin>', t('write OpenRTX to the head, over its cable or through the main unit')),
    row('restore-stock main|head', t('put Icom’s firmware back')),
    row('versions', t('read four firmware version strings in update mode; writes nothing')),
    row('backup', t('save the main unit’s EEPROM into a backup zip in --out')),
    row('restore-backup <file>', t('write such a backup back to the EEPROM')),
    row('eeinit <backup>', t('let OpenRTX set up its part of the EEPROM, once it is backed up')),
    row('--write', t('id5100: write (without it, a dry run that sends nothing)')),
    row('--check', t('id5100: connect and run the loader’s checks, erase nothing')),
    row('--updater <file>', t('id5100: Icom’s updater (zip or .exe) instead of downloading it')),
    row('--cable', t('id5100 flash-head: over the head cable (the default)')),
    row('--via-main', t('id5100 flash-head: through a main unit that runs Icom’s firmware')),
    row('--enter-loader <how>', t('id5100 flash-head --cable: none, openrtx or stock (default none)')),
    row('', t('id5100 flash-main, restore-stock main, install: none or break (default none)')),
    row(
      '--lang <code>',
      // i18n: {languages} is a list of language codes: en, es, fr
      t("the language to speak ({languages}); default: this computer's", {
        languages: LOCALES.map((l) => l.id).join(', '),
      }),
    ),
    '  --help, --version',
    '',
    // i18n: two lines of at most 80 characters; break the translation where it fits
    t(
      'Listing and release files need no login. GitHub only gives CI builds to logged-in\n' +
        'users: without GITHUB_TOKEN they are downloaded through nightly.link instead.',
    ),
  ].join('\n');
}

/** A mistake in the command line; the message is for the person who typed it. */
export class UsageError extends Error {}

/** What to do. */
export type Command =
  | { name: 'help' | 'version' | 'firmware' | 'ports' | 'setup' }
  | { name: 'radios'; radio?: string }
  | { name: 'backup'; radio: string }
  | { name: 'fetch' | 'flash'; radio: string; firmware: string }
  | { name: 'id5100'; action: string; file?: string };

/** The options every command shares. */
export interface Options {
  /** The `?sim=` mode of the page; undefined for real hardware. */
  sim?: string;
  port?: string;
  /** The language asked for with --lang, as it was typed. */
  lang?: string;
  out: string;
  repo?: string;
  cskburn?: string;
  yes: boolean;
  experimental: boolean;
  again: boolean;
  print: boolean;
  /** id5100: write, not a dry run. */
  write: boolean;
  /** id5100: run the loader's checks only. */
  check: boolean;
  /** id5100: Icom's updater, named. */
  updater?: string;
  /** id5100 flash-head: through the main unit. */
  viaMain: boolean;
  /** id5100 flash-head: over the head cable. */
  cable: boolean;
  /** id5100: what sends the head, or the main unit, to its loader. */
  enterLoader?: string;
}

/** A parsed command line. */
export interface Parsed {
  command: Command;
  options: Options;
}

/** How many words each command takes after its name: [fewest, most]. */
const WORDS: Record<string, [number, number]> = {
  radios: [0, 1],
  firmware: [0, 0],
  ports: [0, 0],
  setup: [0, 0],
  backup: [1, 1],
  fetch: [2, 2],
  flash: [2, 2],
  id5100: [1, 2],
};

/** Parses `argv` (without node and the script). Throws UsageError on anything it does not understand. */
export function parse(argv: string[]): Parsed {
  let values;
  let words;
  try {
    ({ values, positionals: words } = parseArgs({
      // A bare --sim is the page's ?sim=1.
      args: argv.map((arg) => (arg === '--sim' ? '--sim=1' : arg)),
      allowPositionals: true,
      options: {
        sim: { type: 'string' },
        port: { type: 'string' },
        lang: { type: 'string' },
        out: { type: 'string', default: '.' },
        repo: { type: 'string' },
        cskburn: { type: 'string' },
        yes: { type: 'boolean', short: 'y', default: false },
        experimental: { type: 'boolean', default: false },
        again: { type: 'boolean', default: false },
        print: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        updater: { type: 'string' },
        'via-main': { type: 'boolean', default: false },
        cable: { type: 'boolean', default: false },
        'enter-loader': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
    }));
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message.split('. ')[0] : String(e));
  }
  const { help, version, 'via-main': viaMain, 'enter-loader': enterLoader, ...shared } = values;
  const options: Options = { ...shared, viaMain, enterLoader };
  const [name, ...rest] = words;
  if (help || name === 'help' || (name === undefined && !version))
    return { command: { name: 'help' }, options };
  if (version) return { command: { name: 'version' }, options };

  // Its own entries only: "toString" and "constructor" are in every object, and are no commands.
  if (!Object.hasOwn(WORDS, name)) throw new UsageError(t('There is no "{name}" command.', { name }));
  const takes = WORDS[name];
  if (rest.length < takes[0]) {
    if (name === 'backup') throw new UsageError(t('"backup" needs a radio.'));
    if (name === 'id5100')
      throw new UsageError(t('"id5100" needs an action; "openrtx-flasher --help" lists them.'));
    // i18n: {name} is the command that was typed: fetch or flash
    throw new UsageError(t('"{name}" needs a radio and a firmware.', { name }));
  }
  if (rest.length > takes[1]) {
    // i18n: {name} is a command and {word} is the first word typed after everything the command takes
    throw new UsageError(t('"{name}" does not take "{word}".', { name, word: rest[takes[1]] }));
  }
  const [radio, firmware] = rest;
  switch (name) {
    case 'radios':
      return { command: { name, radio }, options };
    case 'backup':
      return { command: { name, radio }, options };
    case 'fetch':
    case 'flash':
      return { command: { name, radio, firmware }, options };
    case 'id5100':
      return { command: { name, action: radio, file: firmware }, options };
    default:
      return { command: { name: name as 'firmware' | 'ports' | 'setup' }, options };
  }
}
