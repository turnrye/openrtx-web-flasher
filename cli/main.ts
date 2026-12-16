// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The command line: what the page does, from a terminal. It walks the same steps with
 * the same catalogue, flashers, readers and backup format, and keeps the page's
 * safeguards: it asks before it writes, it does not talk to a radio nobody has checked
 * it on without being told to, and the flashers refuse a radio in the wrong state.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeBundle } from '../src/backup/bundle.ts';
import type { RadioBackup } from '../src/backup/types.ts';
import { COVERAGE_DOC_URL, gapLine, gapsFor, openRtxLimit } from '../src/coverage.ts';
import type { DeviceEnv } from '../src/devices.ts';
import { driverFor } from '../src/drivers/index.ts';
import { asksForSuccess, reportUrl, type Report } from '../src/feedback.ts';
import { companionsFor, fileForRadio, sha256Hex, type Build } from '../src/firmware/builds.ts';
import type { Fetcher } from '../src/firmware/github.ts';
import type { CskModuleLoader } from '../src/flash/csk.ts';
import {
  flashDevice,
  pickDevice,
  restoreRefusal,
  setCskburnLoader,
  SIMULATED_BACKUP,
  type PickedDevice,
  type Purpose,
} from '../src/flash/run.ts';
import { messageOf, WrongRadioError, type FlashContext, type Segment } from '../src/flash/types.ts';
import { useLocale } from '../src/i18n/catalogs.ts';
import { t, tc } from '../src/i18n/index.ts';
import {
  apiFor,
  backupFor,
  checksFor,
  filesFor,
  forCommandLine,
  idIsPerUnit,
  radioById,
  RADIOS,
  type Radio,
} from '../src/radios.ts';
import { parse, usage, UsageError, type Options } from './args.ts';
import { checkWritable, knownBackups, saveBackup } from './backups.ts';
import { nativeCskburn, platformName, wasmCskburn } from './cskburn.ts';
import { DEFAULT_REPO, developmentRun, fileData, releases, resolveBuild, type Source } from './firmware.ts';
import { id5100 } from './id5100.ts';
import { formatSize, type Io } from './io.ts';
import { cliLocale } from './locale.ts';
import { NoAccessError, nodeEnv, portLabel, type NodeModules } from './node-env.ts';
import type { NodeSerialPort } from './node-serial.ts';
import { backupProblems, flashProblems, simDevices, type SimProbes } from './sim.ts';
import { installSteps, rulesState, shown, udevRules } from './udev.ts';

/**
 * The shape of `backupDevice`: told which radios are already backed up, it says so
 * instead of reading one of them again.
 */
export type ReadBackup = (
  radio: Radio,
  picked: PickedDevice,
  ctx: FlashContext,
  size?: number,
  known?: (radioId: string) => boolean,
) => Promise<RadioBackup | { known: string }>;

/** Everything the command line takes from its surroundings, so tests can stand in for it. */
export interface Host {
  io: Io;
  fetch: Fetcher;
  /** The environment: GITHUB_TOKEN, FEEDBACK_URL and the variables that name a language are looked at. */
  env: Record<string, string | undefined>;
  /**
   * The computer's own language, as Intl reports it. The language spoken is --lang, else
   * what LANGUAGE, LC_ALL, LC_MESSAGES and LANG ask for, else this, else English.
   */
  locale?: string;
  /** The per-user cache folder; null keeps nothing. */
  cache: string | null;
  /** The packages that reach real devices. */
  modules: NodeModules;
  /** The cskburn program for this computer, or null when there is none. */
  cskburn(): Promise<string | null>;
  /** Reads a radio for a backup. */
  readBackup: ReadBackup;
  /** The time, for a backup's name. */
  now(): Date;
  /** The operating system, as process.platform names it. */
  platform: string;
  /** Runs a command with the terminal attached, so sudo can ask for a password; resolves to its exit code. */
  run(command: string, args: string[]): Promise<number>;
  /** Where "setup" installs the udev rule file. */
  rulesPath: string;
  /** This same command line under sudo, with the paths of this Node and this program, ready to print. */
  asRoot: string;
}

/** The devices of one run: real ones, or the simulators. */
interface Devices {
  env: DeviceEnv;
  /** The cskburn to run for a C62 on `port`. */
  cskburn(port: SerialPort): Promise<CskModuleLoader>;
  /** The simulated radios' probes; absent with real hardware. */
  probes?: SimProbes;
}

/** An environment variable's value; an empty one counts as not set. */
function setting(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

/** "2026-10-04" from an ISO date; empty for none. */
function day(iso?: string): string {
  return iso ? iso.slice(0, 10) : '';
}

/** The devices `options` ask for. */
function devicesFor(options: Options, host: Host): Devices {
  if (options.sim !== undefined) {
    return { ...simDevices(options.sim), cskburn: () => Promise.resolve(wasmCskburn()) };
  }
  return {
    env: nodeEnv(host.modules, host.io, options.port, host.platform),
    cskburn: async (port) => {
      const binary = options.cskburn ?? (await host.cskburn());
      if (!binary) {
        throw new Error(
          // i18n: {platform} is the computer's kind as Node names it: linux-arm64
          t(
            'There is no ready-made cskburn for this computer ({platform}). ' +
              'Build it from https://github.com/LISTENAI/cskburn and name it with --cskburn.',
            { platform: platformName() },
          ),
        );
      }
      return nativeCskburn(binary, (port as unknown as NodeSerialPort).path);
    },
  };
}

/**
 * Shows the udev rule file and offers to install it: on Linux, the way to reach a radio
 * without sudo. True once it is installed. Without a terminal to ask in, or when the
 * person says no, it prints the commands instead and changes nothing.
 */
async function offerSetup(host: Host): Promise<boolean> {
  const { io } = host;
  if (rulesState(host.rulesPath) === 'outdated') {
    // i18n: {file} is the path of the udev rule file
    io.say(t('{file} is from another version of this tool; this one replaces it.', { file: host.rulesPath }));
  }
  io.say(
    // i18n: {file} is the path of the udev rule file, which is printed below this
    t(
      'Linux gives a new USB device to root. A udev rule hands radios in flashing mode to whoever is ' +
        'logged in at this computer, so this tool can reach them as you. It is one file, {file}:',
      { file: host.rulesPath },
    ),
  );
  io.say();
  udevRules()
    .trimEnd()
    .split('\n')
    .forEach((line) => io.say(`  ${line}`));
  io.say();
  const source = join(mkdtempSync(join(tmpdir(), 'openrtx-flasher-')), '70-openrtx-flasher.rules');
  writeFileSync(source, udevRules());
  const steps = installSteps(source, host.rulesPath);
  // i18n: two lines of at most 100 characters; break the translation where it fits
  t(
    'Installing it takes three commands: copy the file into place, reload the rules, apply them to\n' +
      'devices already connected.',
  )
    .split('\n')
    .forEach((line) => io.say(line));
  steps.forEach((step) => io.say(`  ${shown(step)}`));
  if (!io.interactive || !(await io.confirm(t('Run them now? sudo asks for your password.')))) {
    io.say(
      // i18n: {file} is the path of a copy of the udev rule file
      t('Nothing was changed. Run the commands above yourself, then try again. {file} holds the file.', {
        file: source,
      }),
    );
    return false;
  }
  for (const step of steps) {
    io.say(`$ ${shown(step)}`);
    const code = await host.run(step.command, step.args);
    if (code !== 0) {
      io.say(t('That failed (exit code {code}), and the rest was not run.', { code }));
      return false;
    }
  }
  io.say(t('Installed {file}. Delete it to undo this.', { file: host.rulesPath }));
  return true;
}

/** What to say when the rule file is there and the radio is still refused. */
function stillRefused(host: Host): string {
  // i18n: {file} is the path of the udev rule file; {command} is a command to type, on a line of its own
  return t(
    '{file} is installed, and the radio is still refused. The rule gives devices to someone ' +
      'logged in at this computer: not over SSH, and not where systemd-logind does not run. Unplug the ' +
      'radio, put it in flashing mode again and try once more. If it is still refused, run this once as root:\n  {command}',
    { file: host.rulesPath, command: host.asRoot },
  );
}

/**
 * Finds the radio's device, and for a C62 points the flasher at the cskburn that goes
 * with it. When there is no device to use it says why and returns null: nothing has
 * been sent to a radio then, so it is not a failed flash or backup. A radio this user
 * may not open, on Linux, is offered the udev rule and looked for once more.
 */
async function pick(
  radio: Radio,
  devices: Devices,
  purpose: Purpose,
  host: Host,
  options: Options,
): Promise<PickedDevice | null> {
  const { io } = host;
  for (let attempt = 0; ; attempt++) {
    try {
      const picked = await pickDevice(radio, devices.env, purpose);
      const driver = driverFor(radio);
      if (picked.api === 'serial' && driver.api === 'serial' && driver.cskburn) {
        setCskburnLoader(await devices.cskburn(picked.device));
      }
      return picked;
    } catch (e) {
      io.say(messageOf(e));
      if (!(e instanceof NoAccessError) || options.sim !== undefined) return null;
      if (attempt > 0 || rulesState(host.rulesPath) === 'current') {
        io.say(stillRefused(host));
        return null;
      }
      if (!(await offerSetup(host))) return null;
      io.say(t('Looking for the {radio} again.', { radio: radio.name }));
    }
  }
}

/** The radio called `id`, whatever its case. */
function radioNamed(id: string): Radio {
  const radio = radioById(id.toLowerCase());
  if (!radio) throw new Error(t('There is no radio "{id}". "openrtx-flasher radios" lists them.', { id }));
  return forCommandLine(radio);
}

/** What this computer needs before it can reach `radio`, when that is something. */
function platformNote(radio: Radio): string | null {
  const driver = driverFor(radio);
  if (driver.api === 'usb' && driver.massStorage) {
    if (process.platform === 'win32') {
      return t(
        'Windows keeps this kind of USB device to itself. Use the Connect Systems Factory Tool with the .bin file instead.',
      );
    }
    if (process.platform === 'darwin' && process.getuid?.() !== 0) {
      return t(
        'macOS keeps USB drives to itself, and only an administrator can take one over. Run this command with "sudo" in front.',
      );
    }
    return null;
  }
  return process.platform === 'win32' && driver.api === 'usb'
    ? t(
        'On Windows the radio needs the WinUSB driver. Install it once with Zadig while the radio is in flashing mode.',
      )
    : null;
}

/** The command of the radio's usual tool for `file`; undefined when the tool has none. */
function manualCommand(radio: Radio, file: string): string | undefined {
  return radio.manual.command?.replace('{file}', file).replace('{model}', radio.hidModel ?? '');
}

/** How a radio is connected, in a word or two. */
function connection(radio: Radio): string {
  const api = apiFor(radio.method);
  return api === 'serial'
    ? tc('how a radio is connected', 'serial programming cable')
    : api === null
      ? tc('how a radio is connected', 'USB drive')
      : tc('how a radio is connected', 'USB');
}

/** The radio's name, with what else it is known as. */
function fullName(radio: Radio): string {
  return `${radio.name}${radio.aka ? ` (${radio.aka})` : ''}`;
}

/** The steps into flashing mode, numbered. */
function sayEnter(radio: Radio, io: Io): void {
  radio.enter.forEach((step, i) => io.say(`  ${i + 1}. ${t(step)}`));
}

/** What a backup of `radio` is, in a few words. */
function backupSummary(radio: Radio): string {
  const backup = backupFor(radio);
  if (backup.how === 'none') return tc('what a backup of a radio is', 'not possible');
  if (backup.how !== 'read') return tc('what a backup of a radio is', 'copy a file off its drive');
  // i18n: what a backup of a radio is, after "backup:"; {time} is how long it takes, such as "about 2 minutes"
  return t(
    'read in {mode, select, normal {normal} other {flashing}} mode, {time}; ' +
      '{restorable, select, yes {can be flashed back} other {a record, cannot be written back}}',
    { mode: backup.mode, time: backup.time, restorable: backup.restorable ? 'yes' : 'no' },
  );
}

/**
 * Says what a backup of `radio` leaves out, from the coverage record. `linked` is true
 * when a line before this one already gave the address of the coverage document.
 */
function sayGaps(radio: Radio, io: Io, indent: string, linked: boolean): void {
  const gaps = gapsFor(radio);
  if (gaps.length === 0) {
    io.say(`${indent}${t('That is every memory the radio has.')}`);
  } else {
    // i18n: heads a list of the memories of the radio that a backup does not hold completely
    io.say(`${indent}${t('Not saved whole, each a critical gap:')}`);
    for (const gap of gaps) io.say(`${indent}  - ${gapLine(gap)}`);
    if (!linked) {
      const lost = t('What is lost, and how each gap can be closed: {url}', { url: COVERAGE_DOC_URL });
      io.say(`${indent}${lost}`);
    }
  }
  const limit = openRtxLimit(radio);
  if (limit) io.say(`${indent}${limit}`);
}

/** The line that says what is known about `radio` on real hardware: this tool, and the page. */
function checkedSummary(radio: Radio): string {
  const { page, commandLine } = checksFor(radio);
  const { flash: flashed, backup: backedUp } = commandLine;
  // i18n: {flashed}, {backedUp} and {pageDate} are dates: 2026-11-26; "one" is the radio
  return t(
    'On real hardware: {tool, select, ' +
      'both {this tool was checked on a real one for flashing ({flashed}) and backing up ({backedUp})} ' +
      'flash {this tool was checked on a real one for flashing ({flashed})} ' +
      'backup {this tool was checked on a real one for backing up ({backedUp})} ' +
      'other {this tool has not been checked on a real one}}; ' +
      '{page, select, yes {the web page was ({pageDate})} other {nor has the web page}}',
    {
      tool: flashed && backedUp ? 'both' : flashed ? 'flash' : backedUp ? 'backup' : 'none',
      flashed: flashed?.date ?? '',
      backedUp: backedUp?.date ?? '',
      page: page ? 'yes' : 'no',
      pageDate: page?.date ?? '',
    },
  );
}

/** `radios`: every radio in two lines, or one radio in full. */
function showRadios(id: string | undefined, { io }: Host): number {
  if (id === undefined) {
    // i18n: <radio> is a word of the command line and stays as it is
    io.say(t('Radios, by the name to use for <radio>:'));
    io.say();
    const wide = Math.max(...RADIOS.map((radio) => radio.id.length)) + 1;
    for (const radio of RADIOS.map(forCommandLine)) {
      io.say(`  ${radio.id.padEnd(wide)} ${fullName(radio)}`);
      // i18n: one line about a radio: {connection} is how it is connected ("USB"), {backup} what a backup of it is ("not possible")
      const about = t('{connection}; backup: {backup}', {
        connection: connection(radio),
        backup: backupSummary(radio),
      });
      io.say(`  ${''.padEnd(wide)} ${about}`);
    }
    io.say();
    for (const purpose of ['flash', 'backup'] as const) {
      const radios = RADIOS.filter((radio) => checksFor(radio).commandLine[purpose])
        .map((radio) => radio.id)
        .join(', ');
      if (purpose === 'flash' && radios) {
        // i18n: {radios} is a list of radios' names for the command line: c62, mduv3x0
        io.say(t('Flashing was checked with this tool on real hardware for: {radios}.', { radios }));
      } else if (purpose === 'flash') {
        io.say(t('Flashing was checked with this tool on real hardware for: none of them yet.'));
      } else if (radios) {
        // i18n: {radios} is a list of radios' names for the command line: c62, mduv3x0
        io.say(t('Backing up was checked with this tool on real hardware for: {radios}.', { radios }));
      } else {
        io.say(t('Backing up was checked with this tool on real hardware for: none of them yet.'));
      }
    }
    // i18n: the part in quotes is a command to type and stays as it is
    io.say(t('"openrtx-flasher radios <radio>" says what one of them needs.'));
    return 0;
  }
  const radio = radioNamed(id);
  const backup = backupFor(radio);
  io.say(fullName(radio));
  // i18n: {connection} is how the radio is connected: "USB", "USB drive", "serial programming cable"
  io.say(`  ${t('Connection: {connection}', { connection: connection(radio) })}`);
  // i18n: {ext} is the ending of a file's name: bin
  io.say(`  ${t('Firmware: a .{ext} file', { ext: radio.ext })}`);
  for (const c of radio.alsoWrites ?? []) {
    // i18n: {file} is a file's name, {what} says what the file is ("DSP image") and {address} is a hex number
    const also = t('Also needs {file} from the same build: the {what}, written at 0x{address}', {
      file: c.file,
      what: t(c.what),
      address: c.address.toString(16),
    });
    io.say(`  ${also}`);
  }
  io.say(`  ${checkedSummary(radio)}`);
  io.say();
  // i18n: heads the steps that put the radio in flashing mode
  const heading = t('Flashing mode:');
  io.say(
    radio.enterUnconfirmed
      ? t('Flashing mode (a best guess: the OpenRTX documentation does not say):')
      : heading,
  );
  sayEnter(radio, io);
  // i18n: {after} is a sentence or more about what the radio does once it is flashed
  io.say(t('After flashing: {after}', { after: t(radio.after) }));
  for (const note of radio.flashNotes ?? []) io.say(`  - ${t(note)}`);
  io.say();
  if (backup.how === 'read') {
    // i18n: {summary} is what a backup of the radio is: "read in flashing mode, about 2 minutes; can be flashed back"
    io.say(t('Backup: {summary}.', { summary: backupSummary(radio) }));
    // i18n: {holds} is what the backup holds, as the page words it: "the whole internal flash (1 MB)"
    io.say(`  ${t('It holds {holds}.', { holds: backup.holds })}`);
    if (backup.caveat) io.say(`  ${backup.caveat}`);
    if (backup.notIncluded) io.say(`  ${backup.notIncluded.text} ${backup.notIncluded.url}`);
    if (backup.after) io.say(`  ${backup.after}`);
    sayGaps(radio, io, '  ', backup.notIncluded?.url === COVERAGE_DOC_URL);
  } else {
    // i18n: {text} is a sentence or more about how this radio is backed up, or why it cannot be
    io.say(t('Backup: {text}', { text: backup.text }));
    sayGaps(radio, io, '  ', false);
  }
  io.say();
  // i18n: {tool} is the name of the program people usually flash this radio with, {url} its address
  io.say(t('The usual tool: {tool}, {url}', { tool: radio.manual.tool, url: radio.manual.url }));
  if (radio.manual.command) io.say(`  ${manualCommand(radio, '<file>')}`);
  return 0;
}

/** How firmware is fetched for this host. */
function sourceOf(host: Host): Source {
  return {
    fetch: host.fetch,
    token: setting(host.env.GITHUB_TOKEN),
    cache: host.cache,
    say: (line) => host.io.say(line),
  };
}

/** `firmware`: the releases and the development build of the repository. */
async function showFirmware(options: Options, host: Host): Promise<number> {
  const { io } = host;
  const source = sourceOf(host);
  const repo = options.repo ?? DEFAULT_REPO;
  // i18n: {repo} is a GitHub repository: OpenRTX/OpenRTX; <firmware> is a word of the command line and stays as it is
  io.say(t('Firmware from {repo}, by the word to use for <firmware>:', { repo }));
  io.say();
  const found = await releases(options.repo, source);
  found.forEach((build, i) => {
    io.say(
      `  ${(i === 0 ? 'release' : build.label).padEnd(9)} ${i === 0 ? `${build.label}, ` : ''}${day(build.date)}`,
    );
  });
  if (found.length === 0) io.say(`  ${t('No release has firmware attached.')}`);
  try {
    const run = await developmentRun(options.repo, source);
    // The label of a fork's build starts with its owner; the branch is the word to use.
    const branch = run.label.split(': ').pop()!;
    // i18n: follows the name of a branch; {date} is a date (2026-10-04) and {commit} seven hex digits
    const built = t('the development build of {date}, commit {commit}', {
      date: day(run.date),
      commit: run.sha.slice(0, 7),
    });
    io.say(`  ${branch.padEnd(9)} ${built}`);
  } catch (e) {
    // i18n: {problem} is a sentence saying why the development build could not be looked up
    io.say(`  ${t('The development build: {problem}', { problem: messageOf(e) })}`);
  }
  io.say();
  // i18n: ends the list of what can be typed for <firmware>
  io.say(t('Also: a pull request number, a branch, owner:branch for a fork, or a file.'));
  return 0;
}

/** `ports`: the serial ports of this computer. */
async function showPorts(options: Options, { io, modules }: Host): Promise<number> {
  if (options.sim !== undefined) {
    io.say(t('A simulated radio needs no port.'));
    return 0;
  }
  const ports = await (await modules.serial()).SerialPort.list();
  if (ports.length === 0) io.say(t('This computer has no serial port. Plug in the programming cable.'));
  for (const port of ports) io.say(portLabel(port));
  return 0;
}

/** Why `build` has nothing to write to `radio`. */
function nothingFor(radio: Radio, build: Build): string {
  if (build.backup && build.backup.radio !== radio.id) {
    // i18n: {model} and {radio} are radios' names
    return t('This backup is of a {model}, not a {radio}.', { model: build.backup.model, radio: radio.name });
  }
  if (build.backup) {
    return t(
      'This backup was read through the radio’s original firmware. It is a record of what could be read from ' +
        'the radio and cannot be written back.',
    );
  }
  const names = { build: build.label, radio: radio.name, id: radio.id, ext: radio.ext };
  if (radio.alsoMatches && new RegExp(radio.alsoMatches, 'i').test('zephyr.bin')) {
    // i18n: {build} names a release or a build ("v0.4.5"); the file's name stays as it is
    return t(
      '{build} has no firmware for the {radio}. Its file is called openrtx_{id}_<version>.{ext} (or zephyr.bin).',
      names,
    );
  }
  // i18n: {build} names a release or a build ("v0.4.5"); the file's name stays as it is
  return t(
    '{build} has no firmware for the {radio}. Its file is called openrtx_{id}_<version>.{ext}.',
    names,
  );
}

/** `fetch`: saves the files of a build that belong to a radio. */
async function fetchFiles(radio: Radio, what: string, options: Options, host: Host): Promise<number> {
  const { io } = host;
  const source = sourceOf(host);
  const build = await resolveBuild(what, radio, options.repo, source);
  if (build.backup) throw new Error(t('That is a backup, not firmware.'));
  const names = build.files.map((f) => f.name);
  const wanted = [
    ...filesFor(radio, names),
    ...(radio.alsoWrites ?? []).map((c) => c.file).filter((name) => names.includes(name)),
  ];
  if (wanted.length === 0) throw new Error(nothingFor(radio, build));
  mkdirSync(options.out, { recursive: true });
  for (const name of wanted) {
    const data = await fileData(
      build,
      build.files.find((f) => f.name === name)!,
      source,
    );
    const path = join(options.out, name.split(/[\\/]/).pop()!);
    writeFileSync(path, data);
    io.say(
      // i18n: {path} is a file's path, {size} is such as "237 KB" and {hash} is 64 hex digits
      t('Saved {path} ({size}, SHA-256 {hash})', {
        path,
        size: formatSize(data.length),
        hash: await sha256Hex(data),
      }),
    );
  }
  const command = manualCommand(radio, wanted[0]);
  // i18n: {tool} is the name of the program people usually flash this radio with, {url} its address
  io.say(t('To write it yourself: {tool}, {url}', { tool: radio.manual.tool, url: radio.manual.url }));
  if (command) io.say(`  ${command}`);
  return 0;
}

/**
 * The page's experimental gate: whether to talk to `radio` for `purpose` at all. Yes when
 * it is simulated or this tool was checked on it for that; otherwise only when the person
 * says so.
 */
async function allowed(radio: Radio, purpose: Purpose, options: Options, { io }: Host): Promise<boolean> {
  if (options.sim !== undefined) {
    io.say(t('Simulator: this goes to a simulated radio. Nothing is sent to real hardware.'));
    return true;
  }
  const { commandLine, page } = checksFor(radio);
  const here = commandLine[purpose];
  if (here) {
    const details = [here.version, here.platform, here.date].filter(Boolean).join(', ');
    if (purpose === 'flash') {
      // i18n: {details} is the version, the computer and the date of the check, as they were noted
      io.say(t('Flashing was checked on a real radio: {details}.', { details }));
    } else {
      // i18n: {details} is the version, the computer and the date of the check, as they were noted
      io.say(t('Backing up was checked on a real radio: {details}.', { details }));
    }
    return true;
  }
  io.say(
    purpose === 'flash'
      ? t(
          'Nobody has checked flashing a real {radio} with this command-line tool yet. ' +
            'A failed flash can leave the radio without working firmware until you flash it again with the usual tool.',
          { radio: radio.name },
        )
      : t(
          'Nobody has checked backing up a real {radio} with this command-line tool yet. ' +
            'Reading does not change the radio, but what an unchecked reader saves may be wrong or incomplete.',
          { radio: radio.name },
        ),
  );
  const otherCheck = commandLine[purpose === 'flash' ? 'backup' : 'flash'];
  if (otherCheck) {
    const { date } = otherCheck;
    if (purpose === 'flash') {
      // i18n: "one" is a radio of this kind; {date} is a date: 2026-11-26
      io.say(t('Backing up one was checked ({date}); flashing is another path through this tool.', { date }));
    } else {
      // i18n: "one" is a radio of this kind; {date} is a date: 2026-11-26
      io.say(t('Flashing one was checked ({date}); backing up is another path through this tool.', { date }));
    }
  }
  if (page) io.say(t('The web page was checked on one; this tool reaches the radio another way.'));
  const question =
    purpose === 'flash' ? t('I can recover my radio: go on?') : t('Read the radio all the same?');
  if (options.experimental || (await io.confirm(question))) return true;
  io.say(
    io.interactive
      ? t('Stopped. Nothing was sent to the radio.')
      : t('Stopped: add --experimental to go on. Nothing was sent to the radio.'),
  );
  return false;
}

/** A report link, as the page makes them: it opens the tracker with the report filled in. */
function reportLink(host: Host, report: Omit<Report, 'userAgent' | 'buildId'>): string {
  return reportUrl(setting(host.env.FEEDBACK_URL) ?? __FEEDBACK_URL__, {
    ...report,
    userAgent: `openrtx-flasher command line, Node ${process.version}, ${platformName()}`,
    buildId: __BUILD_ID__,
  });
}

/** The context a flasher or reader runs in: its lines are printed and kept for a report. */
function contextFor(devices: Devices, io: Io, log: string[]): FlashContext {
  return {
    log: (line) => {
      log.push(line);
      io.say(`  ${line}`);
    },
    progress: (p) => io.progress(p),
    sleep: (ms) => devices.env.sleep(ms),
  };
}

/**
 * Says how a simulated radio compares with what was done to it; the exit code is 1 when
 * it differs. `good` is the whole line for when it does not. What differs is said in
 * English, like the simulators' own words: it is for whoever works on this tool.
 */
function simVerdict(io: Io, problems: string[], good: string): number {
  problems.forEach((problem) => io.say(`Simulator: ${problem}.`));
  if (problems.length === 0) io.say(good);
  return problems.length === 0 ? 0 : 1;
}

/** `flash`: writes a build, or a backup, to the radio. */
async function flash(radio: Radio, what: string, options: Options, host: Host): Promise<number> {
  const { io } = host;
  if (radio.method === 'id5100-serial') {
    io.say(
      // i18n: {radio} is the radio's name; the parts in quotes are commands to type and stay as they are
      t(
        'The {radio} has two parts and Icom’s updater to go through, so it has a command of its own: ' +
          '"openrtx-flasher id5100 install <main.bin>", then "openrtx-flasher id5100 flash-head <head.bin>". ' +
          '"openrtx-flasher --help" lists its actions.',
        { radio: radio.name },
      ),
    );
    return 1;
  }
  if (apiFor(radio.method) === null) {
    io.say(t('The {radio} is flashed by copying a file onto its USB drive:', { radio: radio.name }));
    sayEnter(radio, io);
    io.say(
      // i18n: the part in quotes is a command to type; {id} and {firmware} are the words that were typed
      t('Get the file with "openrtx-flasher fetch {id} {firmware}" and copy it onto the drive.', {
        id: radio.id,
        firmware: what,
      }),
    );
    return 1;
  }
  const source = sourceOf(host);
  const build = await resolveBuild(what, radio, options.repo, source);
  const file = fileForRadio(radio, build);
  if (!file) throw new Error(nothingFor(radio, build));
  // Said before anything else: no walk through flashing mode for a write that will not happen.
  const way = backupFor(radio);
  if (build.backup && !(way.how === 'read' && way.restorable)) {
    throw new Error(
      t(
        'This is a backup of the whole flash. The flashing mode this tool uses for the {radio} ' +
          'cannot write one. Nothing was sent to the radio.',
        { radio: radio.name },
      ),
    );
  }
  if (build.backup?.simulated && options.sim === undefined) throw new Error(t(SIMULATED_BACKUP));
  const data = await fileData(build, file, source);
  const hash = file.sha256 ?? (await sha256Hex(data));
  const companions = companionsFor(radio, build);
  const also: Segment[] = [];
  for (const c of companions) {
    if (c.found) also.push({ address: c.address, data: await fileData(build, c.found, source) });
  }

  // i18n: heads what is about to be written: {build} names a release or a build ("v0.4.5"), {radio} is the radio's name
  io.say(t('{build} for the {radio}', { build: build.label, radio: radio.name }));
  io.say(`  ${file.name}, ${formatSize(data.length)}, SHA-256 ${hash}`);
  companions.forEach((c) => {
    if (c.found) {
      // i18n: {file} is a file's name, {size} is such as "237 KB", {what} says what the file is ("DSP image"), {address} is a hex number
      const written = t('{file}, {size}: the {what}, written at 0x{address} in the same run', {
        file: c.file,
        size: formatSize(c.found.size),
        what: t(c.what),
        address: c.address.toString(16),
      });
      io.say(`  ${written}`);
    } else {
      io.say(
        // i18n: {missing} and {file} are files' names; {what} says what the missing file is ("DSP image")
        t(
          'This build has no {missing}. OpenRTX on the {radio} needs its {what} as well as {file}: ' +
            'without it the radio starts with a black screen. Use the build zip, which has both, unless this ' +
            'radio already runs OpenRTX.',
          { missing: c.file, radio: radio.name, what: t(c.what), file: file.name },
        ),
      );
    }
  });
  if (build.backup) io.say(t('This is a backup. Only restore it onto the radio it came from.'));
  for (const note of radio.flashNotes ?? []) io.say(`  - ${t(note)}`);
  const needs = options.sim === undefined ? platformNote(radio) : null;
  if (needs) io.say(needs);
  io.say();
  if (!(await allowed(radio, 'flash', options, host))) return 1;

  io.say(
    radio.enterUnconfirmed
      ? t('Put the radio in flashing mode (a best guess: the OpenRTX documentation does not say):')
      : t('Put the radio in flashing mode:'),
  );
  sayEnter(radio, io);
  // i18n: {file} is the firmware file's name and {radio} is the radio's name
  const write = t('Write {file} to the {radio} now?', { file: file.name, radio: radio.name });
  if (!options.yes && !(await io.confirm(write))) {
    io.say(
      io.interactive
        ? t('Stopped. Nothing was sent to the radio.')
        : t('Stopped: add --yes to write without being asked. Nothing was sent to the radio.'),
    );
    return 1;
  }

  const devices = devicesFor(options, host);
  const log: string[] = [];
  const ctx = contextFor(devices, io, log);
  const about = {
    step: 'flash' as const,
    radio: { id: radio.id, name: radio.name },
    firmware: {
      label: build.label,
      file: [file.name, ...companions.filter((c) => c.found).map((c) => c.file)].join(' + '),
      sha256: hash,
    },
  };
  const picked = await pick(radio, devices, 'flash', host, options);
  if (!picked) return 1;
  // A radio that says who it is before anything is sent: flashDevice would refuse it too.
  const other = build.backup ? restoreRefusal(build.backup, picked) : null;
  if (other) {
    io.say(other);
    return 1;
  }
  try {
    ctx.log(`Flashing ${file.name} (${data.length} bytes) to ${radio.name}`);
    io.say(t('Do not unplug or switch off the radio.'));
    await flashDevice(radio, picked, data, ctx, build.backup ?? null, also);
  } catch (e) {
    const message = messageOf(e);
    // The backup is of another radio: nothing was written, and nothing went wrong to report.
    if (e instanceof WrongRadioError) {
      io.say(message);
      return 1;
    }
    // i18n: {message} is a sentence or more saying what went wrong
    io.say(t('Failed: {message} Put the radio back in flashing mode and try again.', { message }));
    if (!devices.probes) {
      // The report is in English whatever the language: the words of the failure are what was said above.
      const url = reportLink(host, { ...about, outcome: 'failed', error: message, log });
      // i18n: {url} is the address of the issue tracker, with the report filled in
      io.say(t('To report this: {url}', { url }));
    }
    return 1;
  }
  // i18n: {after} is a sentence or more about what the radio does once it is flashed
  io.say(t('Done. {after}', { after: t(radio.after) }));
  if (devices.probes) {
    return simVerdict(
      io,
      flashProblems(devices.probes, data, !!build.backup, also),
      t('Simulator: the simulated radio holds exactly what was written.'),
    );
  }
  const failed = { ...about, outcome: 'failed' as const, log };
  if (asksForSuccess(checksFor(radio).commandLine.flash !== undefined)) {
    io.say(
      t('Did the radio start OpenRTX? Your answer helps get the {radio} checked with this tool.', {
        radio: radio.name,
      }),
    );
    // i18n: an answer to "Did the radio start OpenRTX?", before a link
    const yes = tc('answer to a question', 'Yes:');
    // i18n: an answer to "Did the radio start OpenRTX?", before a link
    const no = tc('answer to a question', 'No:');
    const wide = Math.max(yes.length, no.length);
    io.say(`  ${yes.padEnd(wide)} ${reportLink(host, { ...about, outcome: 'worked' })}`);
    io.say(
      `  ${no.padEnd(wide)} ${reportLink(host, { ...failed, error: 'The tool said done, but the radio did not start OpenRTX.' })}`,
    );
    io.say(
      t(
        'A link opens the issue tracker with the report filled in, for you to read and send. Nothing is sent by itself.',
      ),
    );
  }
  return 0;
}

/** `backup`: reads the radio into a backup zip in --out. */
async function backup(radio: Radio, options: Options, host: Host): Promise<number> {
  const { io } = host;
  const info = backupFor(radio);
  if (info.how !== 'read') {
    io.say(info.text);
    // i18n: the part in quotes is a command to type and stays as it is
    if (radio.method === 'id5100-serial') io.say(t('To back it up now: "openrtx-flasher id5100 backup".'));
    sayGaps(radio, io, '', false);
    return info.how === 'copy' ? 0 : 1;
  }
  // Before anything else: a read is long, and its result must have somewhere to go.
  checkWritable(options.out);
  io.say(
    // i18n: {holds} is what the backup holds ("the whole internal flash (1 MB)"), {time} how long it takes ("about 2 minutes")
    t('Backing up the {radio}: {holds}. It takes {time}.', {
      radio: radio.name,
      holds: info.holds,
      time: info.time,
    }),
  );
  io.say(
    info.restorable
      ? t('The backup is the way back to what the radio runs now: "flash" can write it back.')
      : t(
          'The backup cannot be written back. It is a record of what could be read from the radio, not of everything in it.',
        ),
  );
  if (info.caveat) io.say(info.caveat);
  if (info.notIncluded) io.say(`${info.notIncluded.text} ${info.notIncluded.url}`);
  sayGaps(radio, io, '', info.notIncluded?.url === COVERAGE_DOC_URL);
  io.say();
  if (!(await allowed(radio, 'backup', options, host))) return 1;
  if (info.mode === 'normal') {
    io.say(
      t(
        'The radio must be in normal mode: switched on without holding any keys, with the programming cable connected.',
      ),
    );
  } else {
    io.say(t('The radio must be in flashing mode:'));
    sayEnter(radio, io);
  }

  const devices = devicesFor(options, host);
  const known = options.again ? new Map<string, string>() : knownBackups(options.out, radio.id);
  const log: string[] = [];
  const picked = await pick(radio, devices, 'backup', host, options);
  if (!picked) return 1;
  try {
    io.say(t('Do not unplug or switch off the radio.'));
    const read = await host.readBackup(
      radio,
      picked,
      contextFor(devices, io, log),
      devices.env.backupSize?.(radio),
      (id) => known.has(id),
    );
    if ('known' in read) {
      const earlier = known.get(read.known);
      const where = { id: read.known.slice(-8), folder: options.out };
      if (earlier) {
        io.say(
          // i18n: {id} is the end of the radio's ID, {folder} a folder's path and {file} the backup's file name
          t(
            'This radio (ID ending {id}) already has a backup in {folder}: ' +
              '{file}. Nothing more was read. Add --again to read it anyway.',
            { ...where, file: earlier },
          ),
        );
      } else {
        io.say(
          // i18n: {id} is the end of the radio's ID and {folder} a folder's path
          t(
            'This radio (ID ending {id}) already has a backup in {folder}: ' +
              'see there. Nothing more was read. Add --again to read it anyway.',
            where,
          ),
        );
      }
      return 0;
    }
    const source = info.mode === 'normal' ? 'original-firmware' : 'flashing-mode';
    const { name, zip, manifest } = await makeBundle(radio, read, source, host.now());
    let path;
    try {
      path = saveBackup(options.out, name, zip);
    } catch (e) {
      // The radio was read; it is the saving that failed, so the advice is about the folder.
      io.say(
        // i18n: {folder} is a folder's path and {why} is the operating system's reason, in its own words
        t('The radio was read, but the backup could not be saved in {folder}: {why}', {
          folder: options.out,
          why: messageOf(e),
        }),
      );
      io.say(t('Name a folder you can write to with --out and read the radio again.'));
      return 1;
    }
    // i18n: {path} is the backup file's path and {size} is such as "1.2 MB"
    io.say(t('Saved {path} ({size}).', { path, size: formatSize(zip.length) }));
    const radioId = manifest.radioId
      ? t('Radio ID: {id}', { id: manifest.radioId })
      : t('Radio ID: this radio does not report one');
    io.say(`  ${radioId}`);
    const earlier = manifest.radioId && !idIsPerUnit(radio) ? known.get(manifest.radioId) : undefined;
    if (earlier) {
      // i18n: {file} is the name of an earlier backup's file
      const same = t(
        'That is the ID of {file} as well. It is not yet known whether two of these radios can ' +
          'have the same ID, so the radio was read again.',
        { file: earlier },
      );
      io.say(`  ${same}`);
    }
    if (manifest.firmware) {
      // i18n: {firmware} is the firmware's name and version, as the radio reports it
      io.say(`  ${t('Firmware on the radio: {firmware}', { firmware: manifest.firmware })}`);
    }
    for (const part of manifest.parts.filter((p) => !p.complete)) {
      let incomplete = t('{file} is incomplete.', { file: part.file });
      if (part.note) {
        // i18n: {file} is the name of a file in the backup; {note} is the reader's own note on what is missing
        incomplete = t('{file} is incomplete: {note}', { file: part.file, note: part.note });
      }
      io.say(`  ${incomplete}`);
    }
    // The notes are part of the backup, as its backup.json keeps them: they are not put into another language here.
    for (const note of manifest.notes) io.say(`  ${note}`);
    io.say(t('Keep it, and keep it private: it is specific to your radio.'));
    if (info.after) io.say(info.after);
    if (info.endsFlashingMode) {
      io.say(t('Reading ended flashing mode. Put the radio in flashing mode again before you flash it.'));
    }
    if (devices.probes) {
      return simVerdict(
        io,
        backupProblems(devices.probes, source, read),
        t(
          'Simulator: the backup holds exactly what the simulated radio held, and nothing was written to it.',
        ),
      );
    }
  } catch (e) {
    const message = messageOf(e);
    if (info.mode === 'normal') {
      // i18n: {message} is a sentence or more saying what went wrong
      io.say(t('Failed: {message} Check that the radio is in normal mode and try again.', { message }));
    } else {
      // i18n: {message} is a sentence or more saying what went wrong
      io.say(t('Failed: {message} Put the radio back in flashing mode and try again.', { message }));
    }
    if (!devices.probes) {
      const report = { outcome: 'failed' as const, step: 'backup' as const, error: message, log };
      const url = reportLink(host, { ...report, radio: { id: radio.id, name: radio.name } });
      // i18n: {url} is the address of the issue tracker, with the report filled in
      io.say(t('To report this: {url}', { url }));
    }
    return 1;
  }
  return 0;
}

/** `setup`: what this computer needs before the tool can reach radios, and on Linux, doing it. */
async function setup(options: Options, host: Host): Promise<number> {
  const { io } = host;
  if (options.print) {
    io.say(udevRules().trimEnd());
    return 0;
  }
  switch (host.platform) {
    case 'linux':
      break;
    case 'darwin':
      io.say(
        t(
          'macOS needs no setup. The one exception is the CS7000-M17 Plus in robot mode: it is a USB drive, ' +
            'which macOS keeps to itself, so flash it with "sudo" in front of the command.',
        ),
      );
      return 0;
    case 'win32':
      io.say(
        t(
          'On Windows a USB radio needs the WinUSB driver: install it once with Zadig (https://zadig.akeo.ie) ' +
            'while the radio is in flashing mode. The CS7000-M17 Plus in robot mode cannot be reached from ' +
            'Windows; use the Connect Systems Factory Tool.',
        ),
      );
      return 0;
    default:
      io.say(t('There is nothing to set up here: "setup" is for Linux.'));
      return 0;
  }
  if (rulesState(host.rulesPath) === 'current') {
    // i18n: {file} is the path of the udev rule file
    io.say(t('Already set up: {file} is current. Delete it to undo this.', { file: host.rulesPath }));
  } else if (!(await offerSetup(host))) {
    return 1;
  }
  const serial = RADIOS.filter((r) => apiFor(forCommandLine(r).method) === 'serial').map((r) => r.name);
  io.say();
  io.say(
    // i18n: {radios} is a list of radios' names; the parts in quotes are commands and stay as they are
    t(
      'Radios on a serial cable ({radios}) need none of this: they use a serial port, which ' +
        'Linux gives to the dialout group. If "ports" lists the port but opening it is refused, add yourself ' +
        'to that group with "sudo usermod -aG dialout $USER", then log out and back in.',
      { radios: serial.join(', ') },
    ),
  );
  return 0;
}

/**
 * Runs one command line (`argv` without node and the script) and returns the exit code:
 * 0 done, 1 not done, 2 not understood.
 */
export async function main(argv: string[], host: Host): Promise<number> {
  const { io } = host;
  // Before a word is said: the language the computer is set to. A mistake in the command
  // line is answered in it, since the command line could not be read for another.
  useLocale(cliLocale(undefined, host.env, host.locale));
  let parsed;
  try {
    parsed = parse(argv);
    useLocale(cliLocale(parsed.options.lang, host.env, host.locale));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.say(e.message);
    // i18n: the part in quotes is a command to type and stays as it is
    io.say(t('"openrtx-flasher --help" shows what there is.'));
    return 2;
  }
  const { command, options } = parsed;
  try {
    switch (command.name) {
      case 'help':
        io.say(usage());
        return 0;
      case 'version':
        io.say(t('openrtx-flasher, build {build}', { build: __BUILD_ID__ }));
        return 0;
      case 'radios':
        return showRadios(command.radio, host);
      case 'firmware':
        return await showFirmware(options, host);
      case 'ports':
        return await showPorts(options, host);
      case 'setup':
        return await setup(options, host);
      case 'fetch':
        return await fetchFiles(radioNamed(command.radio), command.firmware, options, host);
      case 'backup':
        return await backup(radioNamed(command.radio), options, host);
      case 'flash':
        return await flash(radioNamed(command.radio), command.firmware, options, host);
      case 'id5100':
        return await id5100(command.action, command.file, options, host);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.say(e.message);
      return 2;
    }
    io.say(messageOf(e));
    return 1;
  }
}
