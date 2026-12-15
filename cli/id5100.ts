// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `id5100`: the Icom ID-5100 from the command line. It is not in the page's catalogue:
 * it has two CPUs to flash, Icom's own loader to go through and an EEPROM that OpenRTX
 * backs up itself. The main-unit loader check and version query were tested on one radio;
 * firmware writes, head flashing and EEPROM operations remain untested on hardware.
 *
 * Safety: without --write nothing is sent (a dry run that shows what would be written
 * and what never is); --check connects and stops after the loader's checks; images that
 * would change Icom's boot code, or that the loader or the boot block would not take,
 * are refused before the port is opened. Icom's RAM flashers and stock images come from
 * Icom's updater, downloaded from Icom and checked against vendor.json, or named with
 * --updater.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isBundle, makeBundle, openBundle } from '../src/backup/bundle.ts';
import { fingerprintUnlessBlank, sha256Hex } from '../src/bytes.ts';
import { withSerial } from '../src/flash/serial.ts';
import {
  flashId5100Head,
  flashId5100Main,
  headImage,
  headPlan,
  headProblems,
  headVersionSent,
  ID5100_BAUD_RATE,
  mainImage,
  mainPlan,
  mainProblems,
  mainVersion,
  readId5100Versions,
  sum16,
  type HeadEntry,
  type Id5100Stock,
} from '../src/flash/id5100.ts';
import {
  calibrationOf,
  EEPROM_SIZE,
  initEeprom,
  readEeprom,
  restoreEeprom,
  waitForOpenRtx,
} from '../src/flash/id5100-eeprom.ts';
import { stockFromUpdater } from '../src/flash/id5100-updater.ts';
import { messageOf, WrongRadioError, type FlashContext } from '../src/flash/types.ts';
import { t } from '../src/i18n/index.ts';
import { expectedHeadFlash, simStock, SimId5100Head, SimId5100Main } from '../src/sim/id5100.ts';
import pins from '../vendor.json' with { type: 'json' };
import { UsageError, type Options } from './args.ts';
import { checkWritable, saveBackup } from './backups.ts';
import { formatSize, type Io } from './io.ts';
import type { Host } from './main.ts';
import { nodeEnv } from './node-env.ts';
import { tcpAddress } from './node-tcp.ts';

/** The radio, as a backup names it. */
export const ID5100 = { id: 'id5100', name: 'Icom ID-5100' };

/** Icom's updater as vendor.json pins it. */
export const UPDATER_PIN = pins.downloads['icom-id5100-updater'];

/** The actions of `id5100`, and whether each takes a word after it. */
const ACTIONS: Record<string, 'file' | 'none'> = {
  install: 'file',
  'flash-main': 'file',
  'flash-head': 'file',
  'restore-stock': 'file',
  versions: 'none',
  backup: 'none',
  'restore-backup': 'file',
  eeinit: 'file',
};

/** What sends the main unit to Icom's loader first: nothing, a CAT command to the running
 * OpenRTX, or a [DATA] break held through a restart. */
type MainEntry = 'none' | 'cat' | 'break';

/** How long the break stays on after the person says the radio is plugged in again. */
const BREAK_HOLD_MS = 2000;
/** How long the break stays on when there is nobody to ask. */
const BREAK_UNATTENDED_MS = 120_000;

/** The ports of one run: the radio's, or simulated ones that keep their state for the whole run. */
interface Rig {
  main(): Promise<SerialPort>;
  head(entry: HeadEntry): Promise<SerialPort>;
  /** The simulated main unit and head, when simulated. */
  simMain?: SimId5100Main;
  simHead?: SimId5100Head;
}

/**
 * The ports `options` ask for. A simulated main unit runs OpenRTX at the start when
 * `openrtx`, else Icom's firmware; `stock` is what the simulated radios hold.
 */
function rigFor(options: Options, host: Host, openrtx: boolean, stock: Id5100Stock = simStock()): Rig {
  if (options.sim !== undefined) {
    const silent = options.sim === 'fail';
    const rig: Rig = {
      simMain: new SimId5100Main(stock, { app: openrtx ? 'openrtx' : 'stock', silent }),
      main: () => Promise.resolve(rig.simMain!),
      head: (entry) => {
        const app = entry === 'none' ? 'loader' : entry;
        rig.simHead ??= new SimId5100Head(stock, { app, silent });
        return Promise.resolve(rig.simHead);
      },
    };
    return rig;
  }
  const env = nodeEnv(host.modules, host.io, options.port, host.platform);
  const port = () => env.serial(undefined as never, 'flash');
  return { main: port, head: port };
}

/** The context the flashers run in: their lines are printed, indented. */
function contextFor(io: Io): FlashContext {
  return {
    log: (line) => io.say(`  ${line}`),
    progress: (p) => io.progress(p),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** SHA-256 of `bytes` as hex, at once. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Icom's updater: the copy in the cache, else downloaded from Icom once the person has
 * agreed to Icom's terms. Null when they did not.
 */
async function icomUpdater(options: Options, host: Host): Promise<Uint8Array | null> {
  const { io } = host;
  const cached = host.cache ? join(host.cache, 'files', UPDATER_PIN.file) : null;
  if (cached && existsSync(cached)) {
    const data = new Uint8Array(readFileSync(cached));
    if (sha256(data) === UPDATER_PIN.sha256) return data;
  }
  io.say(
    // i18n: {version} is Icom's name for the release ("Release E7"), {page} the address of Icom's download page
    t(
      'This needs Icom’s ID-5100 firmware updater ({version}): its stock firmware and the small programs Icom’s ' +
        'loader runs come from it, and nothing of Icom’s is in this tool. Icom offers it at {page}, under the terms ' +
        'on that page: you use it at your own risk.',
      { version: UPDATER_PIN.version, page: UPDATER_PIN.page },
    ),
  );
  if (
    !options.yes &&
    !(await io.confirm(t('I have read Icom’s terms and agree: download it from Icom now?')))
  ) {
    io.say(
      // i18n: {file} is the name of Icom's zip
      t('Stopped. Download {file} from Icom’s page yourself and name it with --updater.', {
        file: UPDATER_PIN.file,
      }),
    );
    return null;
  }
  let data: Uint8Array;
  try {
    const response = await host.fetch(UPDATER_PIN.url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = new Uint8Array(await response.arrayBuffer());
  } catch (e) {
    throw new Error(
      // i18n: {why} is the reason as the network library gives it; {file} is the name of Icom's zip
      t('Could not download Icom’s updater ({why}). Download {file} yourself and name it with --updater.', {
        why: messageOf(e),
        file: UPDATER_PIN.file,
      }),
      { cause: e },
    );
  }
  if (sha256(data) !== UPDATER_PIN.sha256) {
    throw new Error(
      t(
        'The download from Icom is not the release this tool was made for, so it was not used. Name a copy with --updater.',
      ),
    );
  }
  if (cached) {
    mkdirSync(join(host.cache!, 'files'), { recursive: true });
    writeFileSync(`${cached}.part`, data);
    renameSync(`${cached}.part`, cached);
  }
  return data;
}

/** The stock images and RAM flashers: simulated ones with --sim. Null when the person stopped. */
async function loadStock(options: Options, host: Host): Promise<Id5100Stock | null> {
  if (options.sim !== undefined) return simStock();
  const file = options.updater
    ? new Uint8Array(readFileSync(options.updater))
    : await icomUpdater(options, host);
  return file ? stockFromUpdater(file) : null;
}

/** Says why an image is refused; true when it is. */
function refused(problems: string[], label: string, io: Io): boolean {
  if (problems.length === 0) return false;
  // i18n: {file} is the image's file name, or "Icom's firmware"
  io.say(
    t('Refused: {file} would not work with Icom’s loader. Nothing was sent to the radio.', { file: label }),
  );
  for (const problem of problems) io.say(`  - ${t(problem)}`);
  return true;
}

/**
 * The person's go-ahead to talk to a real ID-5100. True when simulated, with
 * --experimental, or when they say so.
 */
async function allowed(options: Options, io: Io): Promise<boolean> {
  if (options.sim !== undefined) {
    io.say(t('Simulator: this goes to a simulated radio. Nothing is sent to real hardware.'));
    return true;
  }
  io.say(
    t(
      'The main-unit loader check and version query were tested on one real ID-5100. Firmware writes, head ' +
        'flashing and EEPROM commands have not been tested on a radio. Icom’s update loader and boot code are ' +
        'never written, so Icom’s updater can put the stock firmware back.',
    ),
  );
  if (options.experimental || (await io.confirm(t('I can recover my radio: go on?')))) return true;
  io.say(
    io.interactive
      ? t('Stopped. Nothing was sent to the radio.')
      : t('Stopped: add --experimental to go on. Nothing was sent to the radio.'),
  );
  return false;
}

/** Asks before writing; true to go on. */
async function confirmWrite(question: string, options: Options, io: Io): Promise<boolean> {
  if (options.yes || (await io.confirm(question))) return true;
  io.say(
    io.interactive
      ? t('Stopped. Nothing was sent to the radio.')
      : t('Stopped: add --yes to write without being asked. Nothing was sent to the radio.'),
  );
  return false;
}

/** What a dry run ends with. */
function dryRun(io: Io): void {
  io.say(t('Dry run: nothing was sent. --check connects and runs the loader’s checks only; --write writes.'));
}

/** How the main unit is connected and put in update mode. */
function sayMainSetup(io: Io): void {
  io.say(t('Connect the radio’s [DATA] jack (RS-232) to the computer through a USB-serial adapter.'));
  io.say(
    t(
      'With Icom firmware, enter firmware-update mode: set both sides’ VOL and SQL controls to 9 o’clock, ' +
        'touch and hold QUICK, then hold Power to turn on; the backlight blinks. A main unit running OpenRTX, ' +
        'or one whose update was interrupted, takes the update at any time.',
    ),
  );
}

/** Reads the four Icom firmware versions without erasing or writing anything. */
async function versions(options: Options, host: Host): Promise<number> {
  const { io } = host;
  io.say(t('Reading firmware versions from the ID-5100 update service.'));
  sayMainSetup(io);
  if (!(await allowed(options, io))) return 1;
  try {
    const found = await readId5100Versions(await rigFor(options, host, false).main());
    io.say(t('Firmware versions reported by the radio:'));
    io.say(`  ${t('Main unit (RX610): {version}', { version: found.main })}`);
    io.say(`  ${t('Controller head (STM32F101): {version}', { version: found.controller })}`);
    io.say(`  ${t('SUB (H8S/2000): {version}', { version: found.sub })}`);
    io.say(`  ${t('DSP (TMS320C5517): {version}', { version: found.dsp })}`);
    io.say(t('Read-only query complete. Nothing was erased or written.'));
    return 0;
  } catch (e) {
    io.say(
      t('Could not read the firmware versions: {message} Nothing was erased or written.', {
        message: messageOf(e),
      }),
    );
    return 1;
  }
}

/** How the head is connected for `route`. */
function sayHeadSetup(io: Io, viaMain: boolean): void {
  if (viaMain) {
    io.say(
      t(
        'The head stays on the main unit, whose [DATA] jack goes to the computer through a USB-serial adapter. ' +
          'The main unit must be switched on and run Icom’s firmware or OpenRTX: it passes everything on to the head, ' +
          'then restarts.',
      ),
    );
    return;
  }
  io.say(
    t(
      'Unplug the head from the main unit and connect its 6P6C jack to a 3.3 V USB-TTL adapter: pin 4 (head TX) ' +
        'to the adapter’s RX, pin 5 (head RX) to its TX, pin 3 to ground, and 8 V from a bench supply on pin 6. ' +
        'Check the pins with a meter first: which end of the jack is pin 1 is not yet confirmed.',
    ),
  );
}

/** Says what will be written to the main unit, and what never is. */
function describeMain(image: Uint8Array, label: string, io: Io): void {
  const plan = mainPlan(image);
  // i18n: {file} is the image's file name, or "Icom's firmware"
  io.say(t('Main unit (RX610): {file}', { file: label }));
  // i18n: {hash} is 64 hex digits, {sum} four, {version} a version such as "1.21-E00"
  const about = t('SHA-256 {hash}, sum {sum}, version for the loader "{version}"', {
    hash: sha256(image),
    sum: `0x${sum16(image).toString(16).padStart(4, '0')}`,
    version: mainVersion(image),
  });
  io.say(`  ${about}`);
  // i18n: {blocks} is a number of blocks, {size} such as "237 KB"
  const writes = t(
    'Writes {blocks} blocks of 256 bytes ({size}) in 0xFFF00000-0xFFFFBFFF; blank blocks stay erased.',
    {
      blocks: plan.length,
      size: formatSize(plan.length * 256),
    },
  );
  io.say(`  ${writes}`);
  io.say(`  ${t('Never writes 0xFFFFC000-0xFFFFFFFF: Icom’s boot code and update loader.')}`);
}

/** Says what will be written to the head, and what never is. */
function describeHead(image: Uint8Array, label: string, io: Io): void {
  const plan = headPlan(image);
  io.say(t('Head (STM32F101): {file}', { file: label }));
  const about = t('SHA-256 {hash}, sum {sum}, version for the loader "{version}"', {
    hash: sha256(image),
    sum: `0x${sum16(image).toString(16).padStart(4, '0')}`,
    version: headVersionSent(image) ?? '',
  });
  io.say(`  ${about}`);
  // i18n: {blocks} is a number of blocks, {size} such as "237 KB"
  const writes = t(
    'Writes {blocks} blocks of 128 bytes ({size}) in 0x08004000-0x080BF7FF; blank blocks stay erased.',
    {
      blocks: plan.length,
      size: formatSize(plan.length * 128),
    },
  );
  io.say(`  ${writes}`);
  io.say(
    `  ${t('Never writes 0x08000000-0x08003FFF (Icom’s loader) or 0x080BF800 on (the head’s calibration).')}`,
  );
}

/** The image in `file`, or Icom's own for `stock`. */
function imageOf(file: string): { data: Uint8Array; label: string } {
  return { data: new Uint8Array(readFileSync(file)), label: basename(file) };
}

/** The --enter-loader of an action on the main unit. */
function mainEntry(options: Options): MainEntry {
  const entry = options.enterLoader ?? 'none';
  if (entry !== 'none' && entry !== 'cat' && entry !== 'break') {
    throw new UsageError(t('--enter-loader for the main unit is none, cat, or break.'));
  }
  if (entry === 'break' && options.port && tcpAddress(options.port)) {
    throw new UsageError(t('--enter-loader break needs a serial port: a tcp:// line cannot hold a break.'));
  }
  return entry;
}

/**
 * Holds the [DATA] line in break while the person restarts the radio, then lets go.
 * OpenRTX's startup checks for that before any of its own code runs and starts Icom's
 * loader, so this reaches a main unit whose OpenRTX hangs. False when the person stopped.
 */
async function breakIntoLoader(port: SerialPort, io: Io): Promise<boolean> {
  const ctx = contextFor(io);
  await port.open({ baudRate: ID5100_BAUD_RATE });
  let held = false;
  let go = true;
  try {
    await port.setSignals({ break: true });
    held = true;
    io.say(
      t(
        'The [DATA] line is held in break. Unplug the radio’s DC cable, wait a minute (the main unit runs on ' +
          'for a while), and plug it in again.',
      ),
    );
    if (io.interactive) {
      go = await io.confirm(t('Is the DC cable plugged in again?'));
    } else {
      io.say(t('The break is held for 2 minutes.'));
      await ctx.sleep(BREAK_UNATTENDED_MS);
    }
    if (go) await ctx.sleep(BREAK_HOLD_MS);
  } finally {
    if (held) await port.setSignals({ break: false });
    await port.close();
  }
  if (!go) {
    io.say(t('Stopped. Nothing was sent to the radio.'));
    return false;
  }
  io.say(t('Break released: OpenRTX’s startup hands over to Icom’s loader.'));
  return true;
}

/**
 * Sends OpenRTX's CAT 'LD;' over the [DATA] line: the running firmware resets itself into
 * Icom's loader, the same handoff its console 'bootloader' command makes. The radio's own
 * CAT answers it, so this needs no break and no restart -- but only a main unit that runs
 * OpenRTX knows the command.
 */
async function catIntoLoader(port: SerialPort, io: Io): Promise<boolean> {
  const ctx = contextFor(io);
  await withSerial(port, { baudRate: ID5100_BAUD_RATE }, async (_input, output) => {
    await output.write(new TextEncoder().encode('LD;'));
    return null;
  });
  io.say(t('CAT LD; sent: OpenRTX resets into Icom’s loader.'));
  await ctx.sleep(2000); // the watchdog reset and the loader's start
  return true;
}

/** Writes (or checks) the main unit; true when it worked. Says what it is about to do first. */
async function writeMain(
  image: Uint8Array,
  label: string,
  stock: Id5100Stock,
  rig: Rig,
  options: Options,
  host: Host,
): Promise<boolean> {
  const { io } = host;
  sayMainSetup(io);
  if (
    options.write &&
    !(await confirmWrite(t('Write {file} to the main unit now?', { file: label }), options, io))
  ) {
    return false;
  }
  try {
    const entry = mainEntry(options);
    if (entry === 'cat' && !(await catIntoLoader(await rig.main(), io))) return false;
    if (entry === 'break' && !(await breakIntoLoader(await rig.main(), io))) return false;
    if (options.write) io.say(t('Do not unplug or switch off the radio.'));
    await flashId5100Main(await rig.main(), image, stock, contextFor(io), { checkOnly: !options.write });
  } catch (e) {
    io.say(
      // i18n: {message} is a sentence or more saying what went wrong
      t(
        'Failed: {message} Icom’s boot code is untouched. Switch the radio off and on and run this again: ' +
          'a main unit whose update was cut short starts in Icom’s loader and takes the next one.',
        { message: messageOf(e) },
      ),
    );
    if (options.enterLoader !== 'break' && options.enterLoader !== 'cat') {
      io.say(t('If the main unit runs OpenRTX and does not answer, add --enter-loader cat (or break).'));
    }
    return false;
  }
  if (!options.write) {
    io.say(t('The loader accepted the image. Nothing was erased; the radio leaves its loader by itself.'));
    return true;
  }
  if (rig.simMain) {
    const same = rig.simMain.flash.every((b, i) => b === image[i]);
    const problems = [...rig.simMain.errors, ...(same ? [] : ['the flash differs from the image'])];
    problems.forEach((p) => io.say(`Simulator: ${p}.`));
    if (problems.length > 0) return false;
    io.say(t('Simulator: the simulated radio holds exactly what was written.'));
  }
  return true;
}

/** `flash-main` and `restore-stock main`. */
async function flashMain(file: string | null, options: Options, host: Host): Promise<number> {
  const { io } = host;
  mainEntry(options);
  const stock = await loadStock(options, host);
  if (!stock) return 1;
  const { data, label } = file ? imageOf(file) : { data: stock.main, label: t('Icom’s firmware') };
  const image = mainImage(data, stock.main);
  if (refused(mainProblems(image, stock.main), label, io)) return 1;
  describeMain(image, label, io);
  io.say();
  if (!options.write && !options.check) {
    dryRun(io);
    return 0;
  }
  if (!(await allowed(options, io))) return 1;
  const rig = rigFor(options, host, file === null, stock);
  if (!(await writeMain(image, label, stock, rig, options, host))) return 1;
  if (options.write) {
    io.say(t('Done. The main unit restarts in about 2 seconds.'));
    if (file) {
      io.say(
        t(
          'Before anything else writes its EEPROM, back it up: "openrtx-flasher id5100 backup". OpenRTX leaves ' +
            'Icom’s data alone until "eeinit".',
        ),
      );
    }
  }
  return 0;
}

/** `flash-head` and `restore-stock head`. */
async function flashHead(file: string | null, options: Options, host: Host): Promise<number> {
  const { io } = host;
  if (options.viaMain && options.cable) throw new UsageError(t('Give --cable or --via-main, not both.'));
  const entry = (options.enterLoader ?? 'none') as HeadEntry;
  if (!['none', 'openrtx', 'stock'].includes(entry)) {
    throw new UsageError(t('--enter-loader is none, openrtx or stock.'));
  }
  if (options.viaMain && options.enterLoader) {
    throw new UsageError(
      t('--enter-loader is for the head cable; the main unit sends the head to its loader itself.'),
    );
  }
  const stock = await loadStock(options, host);
  if (!stock) return 1;
  const { data, label } = file ? imageOf(file) : { data: stock.head, label: t('Icom’s firmware') };
  const image = headImage(data, stock.head);
  if (refused(headProblems(image, stock.head), label, io)) return 1;
  describeHead(image, label, io);
  io.say();
  if (!options.write && !options.check) {
    dryRun(io);
    return 0;
  }
  if (!(await allowed(options, io))) return 1;
  sayHeadSetup(io, options.viaMain);
  if (
    options.write &&
    !(await confirmWrite(t('Write {file} to the head now?', { file: label }), options, io))
  ) {
    return 1;
  }
  const rig = rigFor(options, host, false, stock);
  const port = options.viaMain ? await rig.main() : await rig.head(entry);
  if (options.write) io.say(t('Do not unplug or switch off the radio.'));
  const route = options.viaMain ? 'main' : 'cable';
  try {
    await flashId5100Head(port, image, stock, route, entry, contextFor(io), { checkOnly: !options.write });
  } catch (e) {
    io.say(
      // i18n: {message} is a sentence or more saying what went wrong
      t(
        'Failed: {message} Icom’s head loader is untouched. Switch the head off and on and run this again ' +
          'without --enter-loader: a head whose update was cut short starts in its loader.',
        { message: messageOf(e) },
      ),
    );
    return 1;
  }
  if (!options.write) {
    io.say(
      t('The loader accepted the image. Nothing was erased; switch the head off and on to leave its loader.'),
    );
    return 0;
  }
  const core = options.viaMain ? rig.simMain?.head : rig.simHead?.core;
  if (core) {
    const expected = expectedHeadFlash(core.before, image);
    const problems = [
      ...core.errors,
      ...(core.flash.every((b, i) => b === expected[i]) ? [] : ['the flash differs']),
    ];
    problems.forEach((p) => io.say(`Simulator: ${p}.`));
    if (problems.length > 0) return 1;
    io.say(t('Simulator: the simulated radio holds exactly what was written.'));
  }
  io.say(t('Done. The head restarts with the new firmware.'));
  return 0;
}

/** Reads the EEPROM and saves it as a backup zip in --out; returns the zip's bytes and path. */
async function saveEeprom(
  port: SerialPort,
  options: Options,
  host: Host,
): Promise<{ path: string; eeprom: Uint8Array }> {
  const { io } = host;
  io.say(t('Reading the EEPROM twice, to compare: about 2½ minutes at 38400 baud.'));
  const eeprom = await readEeprom(port, contextFor(io), true);
  const radioId = await fingerprintUnlessBlank(calibrationOf(eeprom));
  const { name, zip } = await makeBundle(
    ID5100,
    {
      radioId,
      idKind: radioId ? 'fingerprint' : null,
      parts: [
        {
          file: 'eeprom.bin',
          kind: 'eeprom',
          address: 0,
          data: eeprom,
          complete: true,
          note: 'M24M02 on the main unit, 0x00000-0x3FFFF; Icom calibration at 0x3FB80 (588 bytes).',
        },
      ],
      notes: ['Read twice through OpenRTX on the main unit; both reads were the same.'],
      simulated: options.sim !== undefined || undefined,
    },
    'openrtx-firmware',
    host.now(),
  );
  const path = saveBackup(options.out, name, zip);
  // What is on disk is what was read: opened again and compared.
  const back = await openBundle(new Uint8Array(readFileSync(path)));
  if (!back.parts[0]?.data.every((b, i) => b === eeprom[i])) {
    throw new Error(
      t('The saved backup does not read back as what was read. Keep the radio as it is and try again.'),
    );
  }
  // i18n: {path} is the backup file's path and {size} is such as "1.2 MB"
  io.say(t('Saved {path} ({size}).', { path, size: formatSize(zip.length) }));
  if (radioId) io.say(`  ${t('Radio ID: {id}', { id: radioId })}`);
  io.say(t('Keep it, and keep it private: it is specific to your radio.'));
  return { path, eeprom };
}

/** `backup`: the main unit's EEPROM into a zip. */
async function backup(options: Options, host: Host): Promise<number> {
  const { io } = host;
  checkWritable(options.out);
  io.say(
    t(
      'Backing up the main unit’s EEPROM (256 KB): Icom’s settings, memories and calibration. It is read ' +
        'through OpenRTX on the main unit, so flash that first.',
    ),
  );
  if (!(await allowed(options, io))) return 1;
  sayMainSetup(io);
  const rig = rigFor(options, host, true);
  await saveEeprom(await rig.main(), options, host);
  return 0;
}

/** The EEPROM image of a backup zip, or of a raw 256 KB file. */
async function eepromOf(file: string): Promise<Uint8Array> {
  const data = new Uint8Array(readFileSync(file));
  if (!isBundle(data)) {
    if (data.length === EEPROM_SIZE) return data;
    throw new Error(t('This is not a backup of an ID-5100’s EEPROM.'));
  }
  const { manifest, parts } = await openBundle(data);
  if (manifest.simulated)
    throw new Error(t('This backup is of a simulated radio. It is only written to a simulated one.'));
  const part = parts.find((p) => p.kind === 'eeprom');
  if (manifest.radio !== ID5100.id || part?.data.length !== EEPROM_SIZE) {
    throw new Error(t('This is not a backup of an ID-5100’s EEPROM.'));
  }
  return part.data;
}

/** `restore-backup`: an EEPROM backup back to the main unit. */
async function restoreBackup(file: string, options: Options, host: Host): Promise<number> {
  const { io } = host;
  const eeprom = options.sim !== undefined ? await simEepromOf(file) : await eepromOf(file);
  io.say(
    // i18n: {file} is the backup's file name
    t('{file}: the main unit’s EEPROM, SHA-256 {hash}.', {
      file: basename(file),
      hash: await sha256Hex(eeprom),
    }),
  );
  io.say(
    `  ${t('Sends it in 64-byte lines; the radio rewrites only those that differ. Then reads it all back. Never sends 0x3FB00-0x3FFFF, Icom’s calibration page.')}`,
  );
  io.say();
  if (!options.write) {
    io.say(t('Dry run: nothing was sent. --write writes.'));
    return 0;
  }
  if (!(await allowed(options, io))) return 1;
  sayMainSetup(io);
  if (!(await confirmWrite(t('Write the backup to the EEPROM now?'), options, io))) return 1;
  const rig = rigFor(options, host, true);
  try {
    const written = await restoreEeprom(await rig.main(), eeprom, contextFor(io));
    io.say(
      // i18n: {lines} is a number of lines of the backup
      t(
        'Done: {lines} lines of 64 bytes rewritten, and the EEPROM holds the backup. Switch the radio off and on.',
        {
          lines: written,
        },
      ),
    );
  } catch (e) {
    if (e instanceof WrongRadioError) {
      io.say(e.message);
      return 1;
    }
    throw e;
  }
  return 0;
}

/** A backup for the simulated radio: the file's EEPROM, simulated or not. */
async function simEepromOf(file: string): Promise<Uint8Array> {
  const data = new Uint8Array(readFileSync(file));
  if (!isBundle(data)) return eepromOf(file);
  const { parts } = await openBundle(data);
  const part = parts.find((p) => p.kind === 'eeprom');
  if (!part) throw new Error(t('This is not a backup of an ID-5100’s EEPROM.'));
  return part.data;
}

/** Runs eeinit on the radio whose calibration `eeprom` holds. */
async function setUp(port: SerialPort, eeprom: Uint8Array, io: Io): Promise<void> {
  io.say(t('Reading the EEPROM once more, to check it still matches the backup: about a minute.'));
  await initEeprom(port, eeprom, contextFor(io));
  io.say(t('OpenRTX set up its part of the EEPROM. Icom’s calibration page is untouched.'));
}

/** `eeinit`: OpenRTX may now use its part of the EEPROM. */
async function eeinit(file: string, options: Options, host: Host): Promise<number> {
  const { io } = host;
  const eeprom = options.sim !== undefined ? await simEepromOf(file) : await eepromOf(file);
  io.say(
    t(
      'This lets OpenRTX write its settings and memories over the lower half of the EEPROM, where Icom’s are. ' +
        'The backup named is the way back; it must be of this radio, which is checked by its calibration.',
    ),
  );
  if (!options.write) {
    io.say(t('Dry run: nothing was sent. --write writes.'));
    return 0;
  }
  if (!(await allowed(options, io))) return 1;
  if (!(await confirmWrite(t('Set up the EEPROM for OpenRTX now?'), options, io))) return 1;
  const rig = rigFor(options, host, true);
  try {
    await setUp(await rig.main(), eeprom, io);
  } catch (e) {
    if (e instanceof WrongRadioError) {
      io.say(e.message);
      return 1;
    }
    throw e;
  }
  return 0;
}

/** `install`: the first install on the main unit, in one go. */
async function install(file: string, options: Options, host: Host): Promise<number> {
  const { io } = host;
  mainEntry(options);
  checkWritable(options.out);
  const stock = await loadStock(options, host);
  if (!stock) return 1;
  const { data, label } = imageOf(file);
  const image = mainImage(data, stock.main);
  if (refused(mainProblems(image, stock.main), label, io)) return 1;
  io.say(t('The first install on the main unit, in four steps:'));
  io.say(`  1. ${t('flash {file} through Icom’s loader', { file: label })}`);
  io.say(`  2. ${t('wait for OpenRTX to start')}`);
  // i18n: {folder} is a folder's path
  io.say(
    `  3. ${t('read the EEPROM twice and save it as a backup zip in {folder}', { folder: options.out })}`,
  );
  io.say(`  4. ${t('let OpenRTX set up its part of the EEPROM')}`);
  io.say(t('Then flash the head: "openrtx-flasher id5100 flash-head <head.bin>".'));
  io.say();
  describeMain(image, label, io);
  io.say();
  if (!options.write) {
    io.say(t('Dry run: nothing was sent. --write writes.'));
    return 0;
  }
  if (!(await allowed(options, io))) return 1;
  const rig = rigFor(options, host, false, stock);
  io.say(`1. ${t('Flash the main unit')}`);
  if (!(await writeMain(image, label, stock, rig, options, host))) return 1;
  io.say(`2. ${t('Wait for OpenRTX to start')}`);
  const port = await rig.main();
  await waitForOpenRtx(port, contextFor(io));
  io.say(`3. ${t('Back up the EEPROM')}`);
  const { path, eeprom } = await saveEeprom(port, options, host);
  io.say(`4. ${t('Set up the EEPROM for OpenRTX')}`);
  // i18n: {path} is the backup file's path
  if (
    !(await confirmWrite(
      t('The backup is in {path}. Set up the EEPROM for OpenRTX now?', { path }),
      options,
      io,
    ))
  ) {
    // i18n: {path} is the backup file's path; the part in quotes is a command
    io.say(t('Run "openrtx-flasher id5100 eeinit {path} --write" when you are ready.', { path }));
    return 1;
  }
  await setUp(port, eeprom, io);
  io.say(t('The main unit is done. Next, the head: "openrtx-flasher id5100 flash-head <head.bin>".'));
  return 0;
}

/** Runs `id5100 <action> [file]`; returns the exit code. */
export async function id5100(
  action: string,
  file: string | undefined,
  options: Options,
  host: Host,
): Promise<number> {
  if (!Object.hasOwn(ACTIONS, action)) {
    throw new UsageError(
      t('"id5100" has no action "{action}"; "openrtx-flasher --help" lists them.', { action }),
    );
  }
  if (ACTIONS[action] === 'file' && file === undefined) {
    throw new UsageError(t('"id5100 {action}" needs a file.', { action }));
  }
  if (ACTIONS[action] === 'none' && file !== undefined) {
    throw new UsageError(t('"id5100 {action}" does not take "{word}".', { action, word: file }));
  }
  switch (action) {
    case 'install':
      return install(file!, options, host);
    case 'flash-main':
      return flashMain(file!, options, host);
    case 'flash-head':
      return flashHead(file!, options, host);
    case 'restore-stock':
      if (file === 'main') return flashMain(null, options, host);
      if (file === 'head') return flashHead(null, options, host);
      throw new UsageError(t('"id5100 restore-stock" takes main or head.'));
    case 'versions':
      return versions(options, host);
    case 'backup':
      return backup(options, host);
    case 'restore-backup':
      return restoreBackup(file!, options, host);
    default:
      return eeinit(file!, options, host);
  }
}
