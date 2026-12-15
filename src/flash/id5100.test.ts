// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  HEAD_APP,
  HEAD_BASE,
  HEAD_CAL,
  MAIN_BASE,
  MAIN_BOOT,
  enterLoaderMessage,
  flashId5100Head,
  flashId5100Main,
  headImage,
  headPlan,
  headProblems,
  id5100Frame,
  Id5100Scrambler,
  mainImage,
  mainPlan,
  mainProblems,
  parseVersion,
  readId5100Versions,
  sum16,
  type Id5100Options,
} from './id5100.ts';
import { FlashError, quietContext } from './types.ts';
import {
  expectedHeadFlash,
  simHeadImage,
  simMainImage,
  simStock,
  SimId5100Head,
  SimId5100Main,
} from '../sim/id5100.ts';

/** Short timeouts and a fixed random byte, so failures do not wait for a real radio. */
const fast: Id5100Options = {
  enterTimeoutMs: 200,
  repeatMs: 10,
  responseTimeoutMs: 50,
  eraseTimeoutMs: 50,
  frameTimeoutMs: 50,
  frameGapMs: 0,
  enterSettleMs: 0,
  random: () => 0xed,
};

const stock = simStock();

/** An OpenRTX-like main image: another application with stock's versions and hooks. */
function app(seed = 5): Uint8Array {
  return simMainImage(seed);
}

describe('the wire format', () => {
  it('matches a frame and a scramble from the QEMU run against Icom’s RAM flasher', () => {
    expect(Array.from(id5100Frame(0x01, null, Uint8Array.of(0xad, 0x8f)))).toEqual([
      0xfe, 0xfe, 0x01, 0xad, 0x8f, 0xfd,
    ]);
    expect(Array.from(id5100Frame(0x0f, null, Uint8Array.of(1)))).toEqual([0xfe, 0xfe, 0x0f, 0x01, 0xfd]);
    expect(Array.from(id5100Frame(0x00, 0xf00000, Uint8Array.of(0xff, 0xfa, 0xf9)))).toEqual([
      0xfe, 0xfe, 0x00, 0xf0, 0x00, 0x00, 0xff, 0x0f, 0xff, 0x0a, 0xf9, 0xfd,
    ]);
    // The head run (b1 3C, generation 1E): after the 1080-byte RAM flasher, whose last
    // byte was BD, the first program frame went out as b7 75 8c 8f …
    const s = new Id5100Scrambler(0x3c ^ 0x1e);
    s.apply(Uint8Array.from({ length: 1080 }, (_, i) => (i === 1079 ? 0xbd : 0)));
    const data = Uint8Array.of(0x00, 0x40, 0x01, 0x20, 0x49, 0x40, 0x00, 0x08, 0x65, 0x40, 0x00, 0x08, 0x65);
    const wire = s.apply(id5100Frame(0x00, 0x004000, data).subarray(0, 19));
    expect(Array.from(wire)).toEqual([
      0xb7, 0x75, 0x8c, 0x8f, 0xd0, 0xd1, 0x92, 0xd3, 0xd5, 0xb6, 0xff, 0xa0, 0xd8, 0x91, 0xc7, 0x40, 0xdc,
      0x95, 0xc3,
    ]);
    const plain = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 0xff);
    expect(Array.from(new Id5100Scrambler(9).undo(new Id5100Scrambler(9).apply(plain)))).toEqual(
      Array.from(plain),
    );
  });

  it('parses versions as Icom’s loaders do', () => {
    const v = (text: string, skip = '-.AJE') => parseVersion(new TextEncoder().encode(text), skip);
    expect(v('1.21-E00')).toBe(0x10210000);
    expect(v('1.20-000')).toBe(0x10200000);
    expect(v('OPENRTX ')).toBe(0);
    expect(v('1.21-E00', '-.')).toBe(0);
    expect(sum16(Uint8Array.of(0xff, 0xff, 2))).toBe(0x200);
  });

  it('builds OpenRTX’s ENTER_LOADER and the stock main’s frame', () => {
    expect(Array.from(enterLoaderMessage('stock'))).toEqual([0xfe, 0x00, 0x00, 0x01, 0xfd]);
    const both = enterLoaderMessage('openrtx');
    // link v1's ENTER_LOADER, with no SOH for a core/peer head to take up
    const cobs = both.subarray(0, -6);
    expect(cobs[cobs.length - 1]).toBe(0);
    expect(cobs.subarray(0, -1).includes(0)).toBe(false);
    expect(cobs.includes(1)).toBe(false);
    // then core/peer's loader frame (rtxlink: SOH, port 0x20, length 0, CRC-16/AUG-CCITT)
    expect(Array.from(both.subarray(-6))).toEqual([0x01, 0x20, 0x00, 0x00, 0x97, 0xca]);
  });
});

describe('main unit images', () => {
  it('takes a whole image or the application area, never another boot block', () => {
    const image = app();
    expect(mainImage(image, stock.main)).toBe(image);
    expect(Array.from(mainImage(image.subarray(0, MAIN_BOOT - MAIN_BASE), stock.main))).toEqual(
      Array.from(image),
    );
    const bad = image.slice();
    bad[MAIN_BOOT - MAIN_BASE + 0x100] ^= 1;
    expect(() => mainImage(bad, stock.main)).toThrow(/0xffffc100/);
    expect(() => mainImage(new Uint8Array(1000), stock.main)).toThrow(FlashError);
  });

  it('refuses images the boot block or the loader would not take', () => {
    expect(mainProblems(app(), stock.main)).toEqual([]);
    const unsigned = app();
    unsigned[0xffffbff0 - MAIN_BASE] = 0;
    expect(mainProblems(unsigned, stock.main).join()).toMatch(/Icom Inc/);
    expect(mainProblems(simMainImage(1, 'OPENRTX '), stock.main).join()).toMatch(/older than stock/);
    expect(mainProblems(simMainImage(1, '1.00-000'), stock.main).join()).toMatch(/older than stock/);
    expect(mainProblems(simMainImage(1, '1.21-E00', '9.99-000'), stock.main).join()).toMatch(
      /newer than stock/,
    );
    const pointer = app();
    pointer.fill(0, 0xffffbfe8 - MAIN_BASE, 0xffffbfec - MAIN_BASE);
    expect(mainProblems(pointer, stock.main).join()).toMatch(/fixed-vector/);
  });

  it('plans only the application area, all-FF blocks left out', () => {
    const plan = mainPlan(stock.main);
    expect(plan.length).toBeGreaterThan(0);
    for (const block of plan) {
      expect(block.wire).toBeGreaterThanOrEqual(0xf00000);
      expect(block.wire + 0xff).toBeLessThanOrEqual(0xffbfff);
      expect(block.data.every((b) => b === 0xff)).toBe(false);
    }
  });
});

describe('readId5100Versions', () => {
  it('reads the four version strings at 38400 without starting a loader session', async () => {
    const sim = new SimId5100Main(stock);
    await expect(readId5100Versions(sim)).resolves.toEqual({
      main: '1.20-E00',
      controller: '1.00-E00',
      sub: '1.20-000',
      dsp: '1.11-000',
    });
    expect(sim.bauds).toEqual([38400]);
    expect(sim.versionQueries).toBe(1);
    expect(sim.sessions).toHaveLength(0);
    expect(Array.from(sim.flash)).toEqual(Array.from(sim.before));
    expect(sim.opened).toBe(false);
  });

  it('reports no reply, a truncated reply and non-printable version data', async () => {
    const silent = new SimId5100Main(stock, { silent: true });
    await expect(readId5100Versions(silent, { responseTimeoutMs: 10 })).rejects.toThrow(/did not answer/);

    const partial = new SimId5100Main(stock, { versionReply: new Uint8Array(31).fill(0x31) });
    await expect(readId5100Versions(partial, { responseTimeoutMs: 10 })).rejects.toThrow(
      /incomplete version reply/,
    );

    const invalid = new SimId5100Main(stock, { versionReply: new Uint8Array(32).fill(0xff) });
    await expect(readId5100Versions(invalid)).rejects.toThrow(/invalid firmware version string/);
  });
});

describe('flashId5100Main', () => {
  it('writes the application area and nothing else, then resets into it', async () => {
    const sim = new SimId5100Main(stock);
    const image = app();
    const log: string[] = [];
    await flashId5100Main(sim, image, stock, quietContext({ log: (l) => log.push(l) }), fast);
    expect(sim.errors).toEqual([]);
    expect(sim.bauds).toEqual([38400]);
    expect(Array.from(sim.flash)).toEqual(Array.from(image));
    expect(sim.running).toBe('openrtx');
    expect(sim.opened).toBe(false);
    expect(log.at(-1)).toMatch(/Reset sent/);
  });

  it('puts stock back over another application', async () => {
    const sim = new SimId5100Main(stock, { flash: app(), app: 'openrtx' });
    await flashId5100Main(sim, stock.main, stock, quietContext(), fast);
    expect(sim.errors).toEqual([]);
    expect(Array.from(sim.flash)).toEqual(Array.from(stock.main));
    expect(sim.running).toBe('stock');
  });

  it('recovers a main unit whose update was interrupted, through the boot block’s loader', async () => {
    const sim = new SimId5100Main(stock, { app: 'erased' });
    await flashId5100Main(sim, app(), stock, quietContext(), fast);
    expect(sim.errors).toEqual([]);
    expect(sim.running).toBe('openrtx');
  });

  it('stops after the handshake when only checking: nothing erased', async () => {
    const sim = new SimId5100Main(stock);
    await flashId5100Main(sim, app(), stock, quietContext(), { ...fast, checkOnly: true });
    expect(sim.errors).toEqual([]);
    expect(sim.sessions[0].erased).toBe(false);
    expect(Array.from(sim.flash)).toEqual(Array.from(stock.main));
  });

  it('refuses a bad image before opening the port', async () => {
    const sim = new SimId5100Main(stock);
    const bad = app();
    bad[0xffffbff0 - MAIN_BASE] = 0;
    await expect(flashId5100Main(sim, bad, stock, quietContext(), fast)).rejects.toThrow(/Icom Inc/);
    expect(sim.bauds).toEqual([]);
  });

  it('says so when the radio is not in update mode', async () => {
    const sim = new SimId5100Main(stock, { silent: true });
    await expect(flashId5100Main(sim, app(), stock, quietContext(), fast)).rejects.toThrow(/update request/);
  });

  it('reports a refused version, a failed block and a wrong sum', async () => {
    await expect(
      flashId5100Main(new SimId5100Main(stock, { refuseVersion: true }), app(), stock, quietContext(), fast),
    ).rejects.toThrow(/refused the version/);
    await expect(
      flashId5100Main(new SimId5100Main(stock, { failAt: 0xfff01000 }), app(), stock, quietContext(), fast),
    ).rejects.toThrow(/0xf01000/);
    await expect(
      flashId5100Main(
        new SimId5100Main(stock, { corruptAt: 0xfff01005 }),
        app(),
        stock,
        quietContext(),
        fast,
      ),
    ).rejects.toThrow(/add up/);
  });

  it('never sends the RAM flasher anything but Icom’s', async () => {
    const sim = new SimId5100Main(stock);
    const other = { ...stock, mainFlasher: stock.mainFlasher.map((b) => b ^ 1) };
    await expect(flashId5100Main(sim, app(), other, quietContext(), fast)).rejects.toThrow(FlashError);
    expect(sim.errors.join()).toMatch(/RAM flasher/);
  });
});

describe('head images', () => {
  it('keeps Icom’s loader and leaves out the calibration page', () => {
    const image = simHeadImage(3);
    const full = headImage(image.subarray(HEAD_APP - HEAD_BASE, HEAD_CAL - HEAD_BASE), stock.head);
    expect(full.length).toBe(HEAD_CAL - HEAD_BASE);
    expect(Array.from(full.subarray(0, HEAD_APP - HEAD_BASE))).toEqual(
      Array.from(stock.head.subarray(0, 0x4000)),
    );
    expect(headImage(image, stock.head).length).toBe(HEAD_CAL - HEAD_BASE);
    const other = image.slice();
    other[0x100] ^= 1;
    expect(() => headImage(other, stock.head)).toThrow(/0x08000000-0x08003FFF/);
    expect(headProblems(full, stock.head)).toEqual([]);
    for (const block of headPlan(full)) {
      expect(block.wire).toBeGreaterThanOrEqual(0x4000);
      expect(block.wire + 0x7f).toBeLessThanOrEqual(0xbf7ff);
    }
  });

  it('refuses a head image without an entry word or a version', () => {
    const image = headImage(simHeadImage(3), stock.head);
    const noEntry = image.slice();
    noEntry.fill(0xff, 0xbf7fc, 0xbf800);
    expect(headProblems(noEntry, stock.head).join()).toMatch(/entry word/);
    const noVersion = image.slice();
    noVersion.fill(0xff, 0xbf7f8, 0xbf7fc);
    expect(headProblems(noVersion, stock.head).join()).toMatch(/version pointer/);
    expect(headProblems(headImage(simHeadImage(3, '1.00-000'), stock.head), stock.head).join()).toMatch(
      /older/,
    );
  });
});

describe('flashId5100Head', () => {
  it('writes the head over its cable, loader and calibration untouched', async () => {
    const sim = new SimId5100Head(stock, { app: 'loader' });
    const image = simHeadImage(4);
    await flashId5100Head(sim, image, stock, 'cable', 'none', quietContext(), fast);
    expect(sim.core.errors).toEqual([]);
    expect(sim.core.updates).toBe(1);
    const expected = expectedHeadFlash(sim.core.before, headImage(image, stock.head));
    expect(Array.from(sim.core.flash)).toEqual(Array.from(expected));
    expect(Array.from(sim.core.flash.subarray(HEAD_CAL - HEAD_BASE))).toEqual(
      Array.from(sim.core.before.subarray(HEAD_CAL - HEAD_BASE)),
    );
  });

  it('sends a running head to its loader with OpenRTX’s message or the stock frame', async () => {
    const openrtx = new SimId5100Head(stock, { app: 'openrtx' });
    await flashId5100Head(openrtx, simHeadImage(4), stock, 'cable', 'openrtx', quietContext(), fast);
    expect(openrtx.core.updates).toBe(1);
    const stockHead = new SimId5100Head(stock, { app: 'stock' });
    await flashId5100Head(stockHead, simHeadImage(4), stock, 'cable', 'stock', quietContext(), fast);
    expect(stockHead.core.updates).toBe(1);
  });

  it('reaches the head through a stock main unit’s relay', async () => {
    const main = new SimId5100Main(stock);
    await flashId5100Head(main, simHeadImage(6), stock, 'main', 'none', quietContext(), fast);
    expect(main.errors).toEqual([]);
    expect(main.head.updates).toBe(1);
    expect(Array.from(main.flash)).toEqual(Array.from(stock.main));
  });

  it('reaches either head through an OpenRTX main unit’s relay', async () => {
    for (const app of ['openrtx', 'stock'] as const) {
      const main = new SimId5100Main(stock, { app: 'openrtx', head: { app } });
      await flashId5100Head(main, simHeadImage(6), stock, 'main', 'none', quietContext(), fast);
      expect(main.errors).toEqual([]);
      expect(main.head.updates).toBe(1);
    }
  });

  it('says ERROR comes back as a failed block', async () => {
    const sim = new SimId5100Head(stock, { app: 'loader', failAt: 0x08004200 });
    await expect(
      flashId5100Head(sim, simHeadImage(4), stock, 'cable', 'none', quietContext(), fast),
    ).rejects.toThrow(/0x004200/);
  });
});
