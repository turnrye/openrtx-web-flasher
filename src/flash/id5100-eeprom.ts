// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The ID-5100 main unit's EEPROM (M24M02, 256 KB) through OpenRTX's console on the
 * [DATA] jack: back it up before OpenRTX first writes it, write a backup back, and tell
 * OpenRTX it may now use its part.
 *
 * Stock firmware keeps the radio's settings and memories there, and Icom's per-unit
 * calibration at 0x3FB80. OpenRTX on the main unit reads the calibration and leaves a
 * stock EEPROM alone until `eeinit`, which it only takes after a whole `eedump` since
 * it started. The page holding the calibration (0x3FB00-0x3FFFF) is never written: a
 * restore never sends it, and the radio skips it anyway.
 *
 * The console's EEPROM commands (platform/targets/ID5100_main in OpenRTX's ID-5100 port):
 *
 *     eedump [addr len]   "EEDUMP AAAAA LLLLL", the bytes, "EEDUMP CRC32 XXXXXXXX" (zlib's CRC-32)
 *     eerestore           "EERESTORE READY"; then lines "W AAAAA <hex, up to 64 bytes> CCCC"
 *                         (CCCC: CRC-16/CCITT-FALSE of the bytes), each answered "OK AAAAA",
 *                         "SKIP AAAAA" or "ERR …"; "END" answers "EERESTORE DONE <written> <skipped>"
 *     eeinit              "EEINIT OK", or "EEINIT ERR …"
 *
 * What the computer sends is text, so nothing can look like `34 84 00`, the update
 * request the console hands to Icom's loader. Written against the radio side before
 * either was run on a radio.
 */
import { msg, t } from '../i18n/index.ts';
import { ID5100_BAUD_RATE } from './id5100.ts';
import { type SerialReader, withSerial } from './serial.ts';
import { flashError, WrongRadioError, type FlashContext } from './types.ts';

/** The EEPROM's size. */
export const EEPROM_SIZE = 0x40000;
/** The page with Icom's calibration: never written. */
export const EEPROM_PROTECTED = 0x3fb00;
/** Icom's calibration block. */
export const EEPROM_CAL = 0x3fb80;
export const EEPROM_CAL_SIZE = 588;
/** Bytes per restore line. */
export const RESTORE_LINE = 64;

/** Options for the EEPROM commands. */
export interface EepromOptions {
  /** Wait for an answer line, and for the next bytes of a dump, in milliseconds. */
  lineTimeoutMs?: number;
  /** Tries per dump, and per restore line, before giving up. */
  attempts?: number;
}

/** CRC-16/CCITT-FALSE, as OpenRTX's link and console use it. */
export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

/** CRC-32 as zlib makes it. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A number as `digits` upper-case hex digits. */
function hexOf(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, '0');
}

/** One console conversation on an open port. */
class Console {
  constructor(
    private readonly input: SerialReader,
    private readonly output: WritableStreamDefaultWriter<Uint8Array>,
    private readonly timeoutMs: number,
  ) {}

  /** The next line, without its end; null when none comes in time. */
  async line(timeoutMs = this.timeoutMs): Promise<string | null> {
    let text = '';
    for (;;) {
      const b = await this.input.readByte(timeoutMs);
      if (b === null) return null;
      if (b === 0x0a) return text.replace(/\r$/, '');
      if (text.length < 1024) text += String.fromCharCode(b);
    }
  }

  /** Sends one command line. */
  async send(command: string): Promise<void> {
    await this.output.write(new TextEncoder().encode(`${command}\r`));
  }

  /**
   * The next line that starts with one of `prefixes`, other lines (the banner, noise)
   * skipped. Throws FlashError on `?` (OpenRTX without the command) or silence.
   */
  async expect(command: string, ...prefixes: string[]): Promise<string> {
    const word = command.split(' ')[0];
    for (;;) {
      const line = await this.line();
      if (line === null) {
        throw flashError(
          msg(
            'The radio did not answer "{command}". Is OpenRTX running on the main unit, with the cable in the [DATA] jack?',
            { command: word },
          ),
        );
      }
      if (line === '?') {
        throw flashError(
          msg('The radio does not know "{command}": its OpenRTX build has no EEPROM commands.', {
            command: word,
          }),
        );
      }
      if (prefixes.some((p) => line.startsWith(p))) return line;
    }
  }

  /** Reads the whole EEPROM; null when the CRC or the framing is wrong. */
  async dump(ctx: FlashContext, phase: 'read' | 'verify'): Promise<Uint8Array | null> {
    await this.send('eedump');
    const head = await this.expect('eedump', 'EEDUMP ');
    if (head.startsWith('EEDUMP ERR')) throw flashError(msg('The radio could not read its EEPROM.'));
    if (head !== `EEDUMP 00000 ${hexOf(EEPROM_SIZE, 5)}`) return null;
    const data = new Uint8Array(EEPROM_SIZE);
    let got = 0;
    while (got < EEPROM_SIZE) {
      const now = await this.input.read(
        data.subarray(0, Math.min(EEPROM_SIZE, got + 4096)),
        got,
        this.timeoutMs,
      );
      if (now === got) return null;
      got = now;
      ctx.progress({ phase, done: got, total: EEPROM_SIZE });
    }
    const tail = await this.expect('eedump', 'EEDUMP ');
    return tail === `EEDUMP CRC32 ${hexOf(crc32(data), 8)}` ? data : null;
  }
}

/** Opens the [DATA] port and runs `use` with a console on it. */
function withConsole<T>(
  port: SerialPort,
  options: EepromOptions,
  use: (shell: Console) => Promise<T>,
): Promise<T> {
  return withSerial(port, { baudRate: ID5100_BAUD_RATE }, async (input, output) => {
    await input.drain(100, 65536);
    return use(new Console(input, output, options.lineTimeoutMs ?? 5000));
  });
}

/** A whole dump, tried again when garbled. */
async function dumpChecked(
  shell: Console,
  ctx: FlashContext,
  attempts: number,
  phase: 'read' | 'verify',
): Promise<Uint8Array> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const data = await shell.dump(ctx, phase);
    if (data) return data;
    ctx.log(`EEPROM dump garbled (CRC or framing), attempt ${attempt} of ${attempts}`);
    // Whatever is left of the broken answer goes before the next try.
    while ((await shell.line(500)) !== null);
  }
  throw flashError(msg('The EEPROM could not be read cleanly. Check the cable and try again.'));
}

/** Icom's calibration block of an EEPROM image. */
export function calibrationOf(image: Uint8Array): Uint8Array {
  return image.subarray(EEPROM_CAL, EEPROM_CAL + EEPROM_CAL_SIZE);
}

/** True when `a` and `b` hold the same bytes. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The error for a backup of another radio: nothing was written. */
function otherRadio(): WrongRadioError {
  const english =
    'This backup is of another radio: its calibration differs from this main unit’s. Nothing was written.';
  return new WrongRadioError(
    t('This backup is of another radio: its calibration differs from this main unit’s. Nothing was written.'),
    english,
  );
}

/**
 * Waits for OpenRTX's console on the main unit: after a flash the CPU restarts, which
 * takes a few seconds. Takes a closed port. Throws FlashError when it never answers.
 */
export async function waitForOpenRtx(
  port: SerialPort,
  ctx: FlashContext,
  timeoutMs = 30000,
  options: EepromOptions = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await withConsole(port, options, async (shell) => {
    while (Date.now() < deadline) {
      await shell.send('st');
      for (let line = await shell.line(1000); line !== null; line = await shell.line(1000)) {
        if (line === 'ok') {
          ctx.log('OpenRTX answers on the [DATA] port');
          return;
        }
      }
    }
    throw flashError(msg('OpenRTX did not answer on the [DATA] port after the update.'));
  });
}

/**
 * Reads the whole EEPROM, its CRC-32 checked; with `verify` it is read a second time and
 * the two must agree. Takes a closed port.
 */
export async function readEeprom(
  port: SerialPort,
  ctx: FlashContext,
  verify = true,
  options: EepromOptions = {},
): Promise<Uint8Array> {
  const attempts = options.attempts ?? 3;
  return withConsole(port, options, async (shell) => {
    const first = await dumpChecked(shell, ctx, attempts, 'read');
    ctx.log(`Read ${EEPROM_SIZE} bytes, CRC-32 checked`);
    if (verify) {
      const second = await dumpChecked(shell, ctx, attempts, 'read');
      const differs = second.findIndex((b, i) => b !== first[i]);
      if (differs >= 0) {
        throw flashError(
          msg('Two reads of the EEPROM differ (first at 0x{address}). Check the cable and try again.', {
            address: differs.toString(16),
          }),
        );
      }
      ctx.log('Read again: the same');
    }
    ctx.progress({ phase: 'done', done: EEPROM_SIZE, total: EEPROM_SIZE });
    return first;
  });
}

/**
 * Writes `image` (a whole EEPROM backup) back, every line below the calibration page;
 * the radio rewrites only lines that differ. Reads it all first, to refuse a backup whose
 * calibration is not this radio's before anything is written, and after, to check.
 * Takes a closed port. Returns the number of lines the radio rewrote.
 */
export async function restoreEeprom(
  port: SerialPort,
  image: Uint8Array,
  ctx: FlashContext,
  options: EepromOptions = {},
): Promise<number> {
  if (image.length !== EEPROM_SIZE) {
    throw flashError(
      msg('This EEPROM backup is {size} bytes; the main unit’s EEPROM is 262144.', { size: image.length }),
    );
  }
  const attempts = options.attempts ?? 3;
  return withConsole(port, options, async (shell) => {
    const now = await dumpChecked(shell, ctx, attempts, 'read');
    if (!same(calibrationOf(now), calibrationOf(image))) throw otherRadio();
    await shell.send('eerestore');
    await shell.expect('eerestore', 'EERESTORE READY');
    const lines = EEPROM_PROTECTED / RESTORE_LINE;
    for (let i = 0; i < lines; i++) {
      const address = i * RESTORE_LINE;
      const data = image.subarray(address, address + RESTORE_LINE);
      const hex = Array.from(data, (b) => hexOf(b, 2)).join('');
      const ok = `OK ${hexOf(address, 5)}`;
      let answer: string | null = null;
      for (let attempt = 0; attempt < attempts && answer !== ok; attempt++) {
        await shell.send(`W ${hexOf(address, 5)} ${hex} ${hexOf(crc16(data), 4)}`);
        answer = await shell.line();
      }
      if (answer !== ok) {
        await shell.send('END');
        throw flashError(
          msg('Writing the EEPROM failed at 0x{address}: the radio answered "{answer}".', {
            address: hexOf(address, 5),
            answer: answer ?? '',
          }),
        );
      }
      ctx.progress({ phase: 'write', done: (i + 1) * RESTORE_LINE, total: EEPROM_PROTECTED });
    }
    await shell.send('END');
    const done = /^EERESTORE DONE (\d+) (\d+)$/.exec(await shell.expect('eerestore', 'EERESTORE DONE'));
    const written = Number(done?.[1] ?? 0);
    ctx.log(
      `The radio rewrote ${written} lines of ${RESTORE_LINE} bytes; the others already held the backup`,
    );
    const after = await dumpChecked(shell, ctx, attempts, 'verify');
    const differs = after.findIndex((b, i) => i < EEPROM_PROTECTED && b !== image[i]);
    if (differs >= 0) {
      throw flashError(
        msg('The EEPROM does not hold the backup after writing it (first at 0x{address}).', {
          address: differs.toString(16),
        }),
      );
    }
    ctx.progress({ phase: 'done', done: 1, total: 1 });
    return written;
  });
}

/**
 * Tells OpenRTX on the main unit to set up its part of the EEPROM. First reads the whole
 * EEPROM, which must equal `backup` byte for byte: the backup is then the way back, and
 * the radio, which takes eeinit only after a whole eedump, has had one. Takes a closed
 * port.
 */
export async function initEeprom(
  port: SerialPort,
  backup: Uint8Array,
  ctx: FlashContext,
  options: EepromOptions = {},
): Promise<void> {
  await withConsole(port, options, async (shell) => {
    const now = await dumpChecked(shell, ctx, options.attempts ?? 3, 'read');
    if (!same(calibrationOf(now), calibrationOf(backup))) throw otherRadio();
    const differs = now.findIndex((b, i) => b !== backup[i]);
    if (differs >= 0) {
      throw flashError(
        msg(
          'The EEPROM no longer matches the backup (first at 0x{address}). Take a new backup before setting it up.',
          { address: differs.toString(16) },
        ),
      );
    }
    ctx.log('The EEPROM matches the backup');
    await shell.send('eeinit');
    const answer = await shell.expect('eeinit', 'EEINIT');
    if (answer !== 'EEINIT OK') {
      throw flashError(msg('OpenRTX refused to set up the EEPROM: "{answer}".', { answer }));
    }
    ctx.log('OpenRTX set up its EEPROM area');
  });
}
