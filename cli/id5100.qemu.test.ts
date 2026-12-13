// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `id5100 flash-main` from end to end against Icom's own boot block, update loader and
 * RAM flasher, running in QEMU: a build with the `id5100-rx610` machine (RX610 with its
 * flash controller and the ID-5100's serial ports; not part of upstream QEMU). The
 * command line reaches the main unit's [DATA] port through QEMU's socket chardev with
 * `--port tcp://…`. Skipped unless both are named:
 *
 *     ID5100_QEMU=/path/to/qemu-system-rx \
 *     ID5100_UPDATER=/path/to/5100_firmup_release_e7.zip \
 *     npx vitest run cli/id5100.qemu.test.ts
 *
 * ID5100_QEMU_LONG=1 also puts the stock firmware back: 3280 frames, about 20 minutes.
 * ID5100_OPENRTX_MAIN=/path/to/openrtx_id5100_main_full.bin (a build with the EEPROM
 * commands) also runs `install` and `restore-backup` against OpenRTX itself, with the
 * machine's emulated EEPROM, and `flash-main --enter-loader break` (a build with the
 * [DATA] break check, and a QEMU whose machine has `data-break`).
 * ID5100_QEMU_SHOW=1 prints what the command line said.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { openBundle } from '../src/backup/bundle.ts';
import { backupDevice } from '../src/flash/run.ts';
import type { NativePort, SerialModule } from './node-serial.ts';
import { stockFromUpdater } from '../src/flash/id5100-updater.ts';
import type { Id5100Stock } from '../src/flash/id5100.ts';
import { main, type Host } from './main.ts';
import { fakeIo, folder, removeFolders } from './test-support.ts';

const QEMU = process.env.ID5100_QEMU ?? '';
const UPDATER = process.env.ID5100_UPDATER ?? '';
const OPENRTX_MAIN = process.env.ID5100_OPENRTX_MAIN ?? '';
/** Where the stock application decides whether to start its update service, at power-on. */
const UPDATE_DECISION = 0xfff62d54;
/** The boot block's loader branch, which OpenRTX's startup takes on a [DATA] break. */
const BOOT_LOADER_ENTRY = 0xffffc650;
const MINUTE = 60_000;

/** A free TCP port on this computer. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return typeof address === 'object' && address ? address.port : 0;
}

/** Resolves after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The few GDB remote-protocol packets needed: a breakpoint, a memory write, detach. */
class Gdb {
  private buffer = '';
  private waiting: ((packet: string) => void) | null = null;

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => {
      this.buffer += data;
      this.deliver();
    });
  }

  /** Connects to QEMU's gdbstub, trying while QEMU starts. */
  static async open(port: number): Promise<Gdb> {
    for (let attempt = 0; ; attempt++) {
      try {
        const socket = await new Promise<Socket>((resolve, reject) => {
          const s = connect(port, '127.0.0.1', () => resolve(s));
          s.once('error', reject);
        });
        return new Gdb(socket);
      } catch (e) {
        if (attempt > 50) throw e;
        await sleep(100);
      }
    }
  }

  /** Hands a whole packet to whoever waits for one, and acknowledges it. */
  private deliver(): void {
    const found = /\$([^#]*)#[0-9a-fA-F]{2}/.exec(this.buffer);
    if (!found || !this.waiting) return;
    this.buffer = this.buffer.slice(found.index + found[0].length);
    this.socket.write('+');
    const waiting = this.waiting;
    this.waiting = null;
    waiting(found[1]);
  }

  /** Sends one packet and returns the answer. */
  command(data: string): Promise<string> {
    const sum = [...data].reduce((s, c) => s + c.charCodeAt(0), 0) & 0xff;
    const answer = new Promise<string>((resolve) => {
      this.waiting = resolve;
    });
    this.socket.write(`$${data}#${sum.toString(16).padStart(2, '0')}`);
    this.deliver();
    return answer;
  }

  /** Closes the connection. */
  close(): void {
    this.socket.destroy();
  }
}

/** QEMU's machine protocol, for what a person does to the radio: the DC cable, the [DATA] line. */
class Qmp {
  private lines: string[] = [];
  private waiting: (() => void) | null = null;

  private constructor(private readonly socket: Socket) {
    let partial = '';
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      const parts = (partial + data).split('\n');
      partial = parts.pop()!;
      this.lines.push(...parts.filter((l) => l.trim() !== ''));
      this.waiting?.();
    });
  }

  /** Connects, trying while QEMU starts, and leaves capabilities negotiation. */
  static async open(port: number): Promise<Qmp> {
    for (let attempt = 0; ; attempt++) {
      try {
        const socket = await new Promise<Socket>((resolve, reject) => {
          const s = connect(port, '127.0.0.1', () => resolve(s));
          s.once('error', reject);
        });
        const qmp = new Qmp(socket);
        await qmp.answer(); // the greeting
        await qmp.execute('qmp_capabilities');
        return qmp;
      } catch (e) {
        if (attempt > 50) throw e;
        await sleep(100);
      }
    }
  }

  /** The next line that is not an event. */
  private async answer(): Promise<Record<string, unknown>> {
    for (;;) {
      const line = this.lines.shift();
      if (line !== undefined) {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (!('event' in message)) return message;
        continue;
      }
      await new Promise<void>((resolve) => (this.waiting = resolve));
      this.waiting = null;
    }
  }

  /** Runs one command; throws on an error answer. */
  async execute(command: string, args?: Record<string, unknown>): Promise<void> {
    this.socket.write(JSON.stringify({ execute: command, ...(args ? { arguments: args } : {}) }) + '\n');
    const answer = await this.answer();
    if ('error' in answer) throw new Error(`${command}: ${JSON.stringify(answer.error)}`);
  }

  /** Closes the connection. */
  close(): void {
    this.socket.destroy();
  }
}

/**
 * A `serialport` package whose one port is QEMU's [DATA] line at `sci`. A break is the
 * machine's `data-break`; asserting one also restarts the machine, as the person
 * plugging the radio's DC cable back in does.
 */
function dataLine(sci: number, qmp: Qmp): SerialModule {
  /** The port. */
  class Port implements NativePort {
    private socket: Socket | null = null;
    private listeners: { data: ((data: Uint8Array) => void)[]; close: (() => void)[] } = {
      data: [],
      close: [],
    };

    /** Connects to the chardev. */
    open(done: (error?: Error | null) => void): void {
      const socket = connect(sci, '127.0.0.1', () => done(null));
      socket.once('error', done);
      socket.on('data', (data: Buffer) => this.listeners.data.forEach((l) => l(data)));
      socket.on('close', () => this.listeners.close.forEach((l) => l()));
      this.socket = socket;
    }

    /** Disconnects. */
    close(done: (error?: Error | null) => void): void {
      this.socket?.end(() => done(null));
      this.socket = null;
    }

    /** Sends bytes. */
    write(data: Uint8Array, done: (error?: Error | null) => void): void {
      this.socket!.write(Buffer.from(data), (error) => done(error ?? null));
    }

    /** Nothing is buffered here. */
    drain(done: (error?: Error | null) => void): void {
      done(null);
    }

    /** The break, through the machine; DTR and RTS do not exist on [DATA]. */
    set(signals: { brk?: boolean }, done: (error?: Error | null) => void): void {
      if (signals.brk === undefined) return done(null);
      void (async () => {
        await qmp.execute('qom-set', { path: '/machine', property: 'data-break', value: signals.brk });
        if (signals.brk) await qmp.execute('system_reset');
      })().then(() => done(null), done);
    }

    /** Registers a listener. */
    on(event: string, listener: never): unknown {
      if (event === 'data' || event === 'close') this.listeners[event].push(listener);
      return this;
    }
  }
  return { SerialPort: Object.assign(Port, { list: () => Promise.resolve([{ path: '/dev/data' }]) }) };
}

/** One QEMU run of the main unit. */
class Qemu {
  readonly flash: string;
  readonly sci: number;
  readonly qmp: number;
  private readonly process: ChildProcess;

  private constructor(
    image: string,
    dir: string,
    name: string,
    sci: number,
    gdb: number | null,
    eeprom: string | null,
    qmp: number,
  ) {
    this.flash = join(dir, `${name}.flash.bin`);
    this.sci = sci;
    this.qmp = qmp;
    const args = [
      '-M',
      `id5100-rx610,flash-out=${this.flash},sci-log=${join(dir, `${name}.sci.log`)}` +
        (eeprom ? `,eeprom=${eeprom}` : ''),
      '-bios',
      image,
      '-icount',
      'shift=4,sleep=off',
      '-display',
      'none',
      '-monitor',
      'none',
      ...Array.from({ length: 5 }, () => ['-serial', 'null']).flat(),
      '-serial',
      `tcp:127.0.0.1:${sci},server=on,wait=off`,
      ...(gdb === null ? [] : ['-gdb', `tcp:127.0.0.1:${gdb}`, '-S']),
      '-qmp',
      `tcp:127.0.0.1:${qmp},server=on,wait=off`,
    ];
    this.process = spawn(QEMU, args, { stdio: 'ignore' });
  }

  /** Starts QEMU on `image`; with `gdb`, stopped before the first instruction; `eeprom` is its EEPROM's image. */
  static async start(
    image: string,
    dir: string,
    name: string,
    gdb = false,
    eeprom: string | null = null,
  ): Promise<{ qemu: Qemu; gdb: number }> {
    const sci = await freePort();
    const gdbPort = gdb ? await freePort() : 0;
    const qmp = await freePort();
    const qemu = new Qemu(image, dir, name, sci, gdb ? gdbPort : null, eeprom, qmp);
    running.push(qemu);
    await sleep(500);
    return { qemu, gdb: gdbPort };
  }

  /** Ends QEMU. */
  stop(): void {
    this.process.kill();
  }
}

const running: Qemu[] = [];
let stock: Id5100Stock | null = null;

afterEach(() => running.splice(0).forEach((q) => q.stop()));
afterAll(removeFolders);

/** The stock images from Icom's updater, once. */
async function stockImages(): Promise<Id5100Stock> {
  stock ??= await stockFromUpdater(new Uint8Array(readFileSync(UPDATER)));
  return stock;
}

/**
 * A main unit application that only spins, with what the boot block and the loader need
 * (as the research test app has): interrupt and fixed tables, versions, hook, signature.
 */
function spinner(base: Uint8Array): Uint8Array {
  const image = new Uint8Array(0x100000).fill(0xff);
  const view = new DataView(image.buffer);
  const spin = 0xfff00f00;
  const at = (address: number) => address - 0xfff00000;
  // bra.b . after a nop, in the flash's byte order (32-bit words swapped).
  image.set([0x03, 0x03, 0x00, 0x2e], at(spin));
  for (let i = 0; i < 256; i++) view.setUint32(at(0xfff00000) + i * 4, spin);
  for (let i = 0; i < 32; i++) view.setUint32(at(0xfff00400) + i * 4, spin);
  image.set(new TextEncoder().encode('1.21-E00\0'), at(0xfff00480));
  image.set(new TextEncoder().encode('1.20-000\0'), at(0xfff00489));
  view.setUint32(at(0xffffbfe8), 0xfff00400);
  view.setUint32(at(0xffffbfec), 0xfff00000);
  image.set(new TextEncoder().encode('Icom Inc\0'), at(0xffffbff0));
  image.set(base.subarray(0xfc000), 0xfc000);
  return image;
}

/**
 * Starts the stock firmware in `bios` and holds the head's update keys at power-on, as a
 * person would: the stock application then runs its update service.
 */
async function inUpdateMode(bios: string, dir: string): Promise<Qemu> {
  const { qemu, gdb } = await Qemu.start(bios, dir, 'stock', true);
  const g = await Gdb.open(gdb);
  await g.command('?');
  expect(await g.command(`Z0,${UPDATE_DECISION.toString(16)},1`)).toBe('OK');
  await g.command('c');
  // The head's update key combination: key code 4, the four knobs mid-way.
  expect(await g.command('M12003,1:04')).toBe('OK');
  expect(await g.command('M12007,4:30303030')).toBe('OK');
  await g.command(`z0,${UPDATE_DECISION.toString(16)},1`);
  await g.command('D');
  g.close();
  await sleep(1000);
  return qemu;
}

/** Runs the command line against QEMU's [DATA] port, over TCP or through `serial`. */
async function flasher(sci: number, ...words: string[]) {
  return flasherOn(`tcp://127.0.0.1:${sci}`, null, undefined, ...words);
}

/** Runs the command line on `port`; `serial` is the serial package, `answers` what the person says. */
async function flasherOn(
  port: string,
  serial: SerialModule | null,
  answers: boolean[] | undefined,
  ...words: string[]
) {
  const io = fakeIo(answers);
  const host: Host = {
    io,
    fetch: () => Promise.reject(new Error('no network in this test')),
    env: {},
    cache: null,
    modules: {
      usb: () => Promise.reject(new Error('no USB')),
      serial: () =>
        serial ? Promise.resolve(serial) : Promise.reject(new Error('no serial package: tcp:// needs none')),
      hid: () => Promise.reject(new Error('no HID')),
    },
    cskburn: () => Promise.resolve(null),
    readBackup: backupDevice,
    now: () => new Date(),
    platform: process.platform,
    run: () => Promise.reject(new Error('no commands')),
    rulesPath: '/nonexistent',
    asRoot: '',
  };
  const code = await main(
    ['id5100', ...words, '--port', port, '--updater', UPDATER, '--write', '--yes', '--experimental'],
    host,
  );
  if (process.env.ID5100_QEMU_SHOW) process.stderr.write(`${io.text()}\n`);
  return { code, text: io.text() };
}

/** The flash file QEMU writes, once it holds `want` (it is written as the guest programs). */
async function flashBecomes(path: string, want: Uint8Array, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(path) && Buffer.compare(readFileSync(path), want) === 0) return true;
    await sleep(200);
  }
  return false;
}

describe.skipIf(!QEMU || !UPDATER)('id5100 flash-main in QEMU, against Icom’s loader', () => {
  it(
    'writes an application through the stock update service, the way a radio in update mode takes it',
    async () => {
      const dir = folder();
      const icom = await stockImages();
      const bios = join(dir, 'stock.bin');
      writeFileSync(bios, icom.main);
      const qemu = await inUpdateMode(bios, dir);

      const app = spinner(icom.main);
      const file = join(dir, 'spinner.bin');
      writeFileSync(file, app);
      const { code, text } = await flasher(qemu.sci, 'flash-main', file);
      expect(text).toContain('Checksum');
      expect(code).toBe(0);
      expect(await flashBecomes(qemu.flash, app)).toBe(true);
    },
    5 * MINUTE,
  );

  it(
    'recovers a main unit without an application through the boot block’s own loader',
    async () => {
      const dir = folder();
      const icom = await stockImages();
      const erased = icom.main.slice().fill(0xff, 0, 0xfc000);
      const bios = join(dir, 'erased.bin');
      writeFileSync(bios, erased);
      const { qemu } = await Qemu.start(bios, dir, 'erased');
      await sleep(1000);
      const app = spinner(icom.main);
      const file = join(dir, 'spinner.bin');
      writeFileSync(file, app);
      const { code } = await flasher(qemu.sci, 'flash-main', file);
      expect(code).toBe(0);
      expect(await flashBecomes(qemu.flash, app)).toBe(true);
      if (!process.env.ID5100_QEMU_LONG) return;
      // The RAM flasher resets into the spinner, which has no update service: start again
      // from a blank application area and put Icom's firmware back.
      qemu.stop();
      const again = await Qemu.start(bios, dir, 'restore');
      await sleep(1000);
      const back = await flasher(again.qemu.sci, 'restore-stock', 'main');
      expect(back.code).toBe(0);
      expect(await flashBecomes(again.qemu.flash, icom.main)).toBe(true);
    },
    40 * MINUTE,
  );

  it.skipIf(!OPENRTX_MAIN)(
    'installs OpenRTX: flash, back up the EEPROM through OpenRTX, set it up, and restore the backup',
    async () => {
      const dir = folder();
      const icom = await stockImages();
      // A main unit whose update was cut short: the boot block's loader takes this one.
      // (Through the stock update service OpenRTX starts too, but its console answered
      // too slowly in QEMU after that reset for install's 30 s wait.)
      const bios = join(dir, 'erased.bin');
      writeFileSync(bios, icom.main.slice().fill(0xff, 0, 0xfc000));
      // An EEPROM as Icom's firmware might leave it: anything but blank.
      const eeprom = new Uint8Array(0x40000).map((_, i) => (i * 13 + (i >> 8)) & 0xff);
      const eepromFile = join(dir, 'eeprom.bin');
      writeFileSync(eepromFile, eeprom);
      const { qemu } = await Qemu.start(bios, dir, 'install', false, eepromFile);
      await sleep(1000);
      const out = join(dir, 'backups');
      const install = await flasher(qemu.sci, 'install', OPENRTX_MAIN, '--out', out);
      expect(install.text).toContain('OpenRTX set up its part of the EEPROM');
      expect(install.code).toBe(0);
      const zip = join(out, readdirSync(out)[0]);
      const { parts } = await openBundle(new Uint8Array(readFileSync(zip)));
      expect(Buffer.compare(parts[0].data, eeprom)).toBe(0);
      const back = await flasher(qemu.sci, 'restore-backup', zip);
      expect(back.text).toContain('the EEPROM holds the backup');
      expect(back.code).toBe(0);
    },
    120 * MINUTE,
  );

  it.skipIf(!OPENRTX_MAIN)(
    'restarts OpenRTX into the boot block’s loader with a [DATA] break, before any of its own code',
    async () => {
      const dir = folder();
      const icom = await stockImages();
      const { qemu, gdb } = await Qemu.start(OPENRTX_MAIN, dir, 'break', true);
      const g = await Gdb.open(gdb);
      await g.command('?');
      expect(await g.command(`Z0,${BOOT_LOADER_ENTRY.toString(16)},1`)).toBe('OK');
      // OpenRTX starts without a break, and never reaches the loader branch on its own.
      const stopped = g.command('c');
      const qmp = await Qmp.open(qemu.qmp);
      await sleep(3000);
      const app = spinner(icom.main);
      const file = join(dir, 'spinner.bin');
      writeFileSync(file, app);
      const run = flasherOn(
        '/dev/data',
        dataLine(qemu.sci, qmp),
        [true],
        'flash-main',
        file,
        '--enter-loader',
        'break',
      );
      expect(await stopped).toMatch(/^T05/);
      expect(await g.command('D')).toBe('OK');
      g.close();
      const { code, text } = await run;
      qmp.close();
      expect(text).toContain('Break released');
      expect(text).toContain('Checksum');
      expect(code).toBe(0);
      expect(await flashBecomes(qemu.flash, app)).toBe(true);
    },
    10 * MINUTE,
  );
});
