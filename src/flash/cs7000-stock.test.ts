// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { robotFrame, ROBOT_BLOCK, scramble } from './cs7000-robot.ts';
import {
  checkStockSession,
  flashCs7000Stock,
  parseStockFile,
  STOCK_TABLE,
  StockCommand,
  type StockFile,
} from './cs7000-stock.ts';
import { FlashError, quietContext } from './types.ts';
import {
  dmrImage,
  SimCs7000Robot,
  stockFirmwareFile,
  stockPictures,
  stockSized,
  type SimCs7000RobotOptions,
} from '../sim/cs7000-robot.ts';

const IMAGE = dmrImage(3 * ROBOT_BLOCK + 100);
const FILES = {
  firmware: () => parseStockFile('Plus_HOST.bin', stockFirmwareFile([IMAGE, dmrImage(IMAGE.length)])),
  strings: () => parseStockFile('English.lang', stockSized('FR', 2 * ROBOT_BLOCK + 7)),
  fonts: () => parseStockFile('Fonts.mpack', stockSized('UFL', ROBOT_BLOCK)),
  pictures: () => parseStockFile('Pictures.pic', stockPictures(ROBOT_BLOCK + 1)),
};

/** Writes `files` to a fresh simulated radio and returns what happened. */
async function flashSim(files: StockFile[], options: SimCs7000RobotOptions = {}) {
  const sim = new SimCs7000Robot(options);
  const logs: string[] = [];
  let error: unknown = null;
  try {
    await flashCs7000Stock(sim as unknown as USBDevice, files, quietContext({ log: (m) => logs.push(m) }));
  } catch (e) {
    error = e;
  }
  return { sim, logs, error };
}

describe('Connect Systems files for the CS7000-M17 Plus', () => {
  it('scrambles a stock frame with the stock table', () => {
    const connect = robotFrame(StockCommand.CONNECT, Uint8Array.of(1, 2, 0xff));
    expect(Buffer.from(connect).toString('hex')).toBe('a1054c00030102ff0102a4');
    // XORed by hand with the first eleven bytes of the table: 2d 33 42 45 44 47 48 4a 4b 4d 4e.
    expect(Buffer.from(scramble(connect, STOCK_TABLE)).toString('hex')).toBe('8c360e4547464ab54a4fea');
  });

  it('knows each kind by its header and extension, and unpacks the firmware', () => {
    const firmware = FILES.firmware();
    expect(firmware.kind).toBe('firmware');
    expect(firmware.images).toHaveLength(2);
    expect(firmware.images[0]).toEqual(IMAGE);
    expect(FILES.strings().kind).toBe('strings');
    expect(FILES.fonts().kind).toBe('fonts');
    const picture = FILES.pictures();
    expect(picture.kind).toBe('pictures');
    expect(picture.images[0][0]).toBe(0x56);
  });

  it('refuses a bootloader, reset defaults and anything else before a radio is involved', () => {
    const boot = new Uint8Array(0x200);
    boot[3] = 0x03;
    expect(() => parseStockFile('Plus_BOOT.boot', boot)).toThrow(/bootloader. This tool never writes one/);
    expect(() => parseStockFile('renamed.bin', boot)).toThrow(/bootloader/);
    expect(() => parseStockFile('Defaults.rdbx', new Uint8Array(0x1000))).toThrow(/reset defaults/);
    expect(() => parseStockFile('openrtx.bin', stockFirmwareFile([IMAGE], 0x19))).toThrow(/\.dfu file/);
    expect(() => parseStockFile('other.bin', stockFirmwareFile([IMAGE], 0x17))).toThrow(/another radio/);
    const cut = stockFirmwareFile([IMAGE]).subarray(0, 0x1000);
    expect(() => parseStockFile('cut.bin', cut)).toThrow(/does not match the file/);
    const lowSlot = dmrImage(4096);
    new DataView(lowSlot.buffer).setUint32(4, 0x08000201, true);
    expect(() => parseStockFile('low.bin', stockFirmwareFile([lowSlot]))).toThrow(/main firmware slot/);
    expect(() => parseStockFile('English.lang', stockSized('XX', 100))).toThrow(/not a Connect Systems file/);
    expect(() => parseStockFile('English.lang', stockSized('UFL', 100))).toThrow(
      /not a Connect Systems file/,
    );
    expect(() => parseStockFile('firmware.dfu', new Uint8Array(100))).toThrow(/not a Connect Systems file/);
    expect(() => checkStockSession([FILES.strings(), FILES.strings()])).toThrow(/one strings file at a time/);
    expect(() => checkStockSession([])).toThrow(FlashError);
  });

  it('writes every file in one session, in the Factory Tool’s order', async () => {
    const files = [FILES.pictures(), FILES.strings(), FILES.firmware(), FILES.fonts()];
    const { sim, error } = await flashSim(files);
    expect(error).toBeNull();
    expect(sim.violations).toEqual([]);
    expect(sim.committed).toBe(true);
    expect(sim.mainSlot).toEqual(IMAGE);
    expect([...sim.tags]).toEqual([0x22]);
    expect(sim.chip.get(StockCommand.STRINGS)).toEqual(files[1].images[0]);
    expect(sim.chip.get(StockCommand.FONTS)).toEqual(files[3].images[0]);
    expect(sim.chip.get(StockCommand.PICTURES)).toEqual(files[0].images[0]);
    const order = sim.frames.filter((c, i, all) => all.indexOf(c) === i);
    expect(order).toEqual([
      StockCommand.CONNECT,
      StockCommand.FIRMWARE,
      StockCommand.FONTS,
      StockCommand.STRINGS,
      StockCommand.PICTURES,
      StockCommand.COMMIT,
    ]);
    expect(sim.frames.filter((c) => c === StockCommand.FIRMWARE)).toHaveLength(4);
  });

  it('writes the strings alone', async () => {
    const strings = FILES.strings();
    const { sim, error } = await flashSim([strings]);
    expect(error).toBeNull();
    expect(sim.violations).toEqual([]);
    expect(sim.committed).toBe(true);
    expect(sim.chip.get(StockCommand.STRINGS)).toEqual(strings.images[0]);
    expect(sim.mainSlot).toHaveLength(0);
  });

  it('sends nothing after the connect when software put the radio in robot mode', async () => {
    const { sim, error } = await flashSim([FILES.firmware()], { softwareEntry: true });
    expect(error).toBeInstanceOf(FlashError);
    expect((error as Error).message).toMatch(/software restarted the radio into robot mode/);
    expect(sim.frames).toEqual([StockCommand.CONNECT]);
    expect(sim.violations).toEqual([]);
  });

  it('stops when the radio does not answer', async () => {
    const { sim, error } = await flashSim([FILES.strings()], { silent: true });
    expect((error as Error).message).toBe('The radio did not answer the connect request.');
    expect(sim.frames).toEqual([StockCommand.CONNECT]);
  });
});
