// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { withSerial } from '../flash/serial.ts';
import { SimOpenRtx } from '../sim/openrtx.ts';
import { crcAugCcitt, encodeFrame, fmpRequest, RtxLink } from './rtxlink.ts';

/** Bytes counting up from `seed`, wrapping. */
const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff);

const talk = <T>(port: SimOpenRtx, use: (link: RtxLink) => Promise<T>) =>
  withSerial(port, { baudRate: 115200 }, (input, output) => use(new RtxLink(input, output)));

describe('rtxlink frames', () => {
  // The examples OpenRTX's tests/unit/rtxlink.cpp checks the radio's encoder against
  it('are encoded as the specification shows', () => {
    expect([...encodeFrame(2, fmpRequest(0x01))]).toEqual([0x01, 0x02, 0x02, 0x00, 0x01, 0x00, 0x6b, 0x14]);
    expect([...encodeFrame(3, Uint8Array.of(0x06))]).toEqual([0x01, 0x03, 0x01, 0x00, 0x06, 0xc2, 0x3a]);
    const text = encodeFrame(0, new TextEncoder().encode('OpenRTX'));
    expect([text[11], text[12]]).toEqual([0xcf, 0xe0]);
  });

  it('check to zero over port, length, payload and CRC', () => {
    const frame = encodeFrame(3, bytes(100));
    expect(crcAugCcitt(frame.subarray(1))).toBe(0);
  });
});

describe('RtxLink', () => {
  it('lists the memories and reads them as they are', async () => {
    const flash = bytes(5000, 3);
    const eeprom = bytes(300, 9);
    const radio = new SimOpenRtx([
      { name: 'External flash', data: flash },
      { name: 'EEPROM', data: eeprom, writable: false },
    ]);
    await talk(radio, async (link) => {
      await link.enterFileMode();
      expect(await link.meminfo()).toEqual([
        { index: 0, name: 'External flash', size: 5000, writable: true },
        { index: 1, name: 'EEPROM', size: 300, writable: false },
      ]);
      expect(await link.dump(0, 0, 5000)).toEqual(flash);
      expect(await link.dump(0, 1000, 24)).toEqual(flash.slice(1000, 1024));
      expect(await link.dump(1, 0, 300)).toEqual(eeprom);
    });
  });

  it('says what the radio refused', async () => {
    const radio = new SimOpenRtx([{ name: 'EEPROM', data: bytes(16) }]);
    await talk(radio, async (link) => {
      await link.enterFileMode();
      await expect(link.dump(0, 8, 16)).rejects.toThrow(/error 22/);
      await expect(link.dump(4, 0, 1)).rejects.toThrow(/error 19/);
    });
  });

  it('explains a build without memory dumps', async () => {
    const radio = new SimOpenRtx([], { noMeminfo: true });
    await talk(radio, async (link) => {
      await link.enterFileMode();
      await expect(link.meminfo()).rejects.toThrow(/cannot list its memories/);
    });
  });

  it('asks again for a block that did not come', async () => {
    const data = bytes(4096, 1);
    const radio = new SimOpenRtx([{ name: 'External flash', data }], { dropBlock: 2 });
    await talk(radio, async (link) => {
      await link.enterFileMode();
      expect(await link.dump(0, 0, 4096)).toEqual(data);
    });
  });

  it('finds a radio an earlier session left in frames', async () => {
    const radio = new SimOpenRtx([{ name: 'EEPROM', data: bytes(64) }], { inFrames: true });
    await talk(radio, async (link) => {
      await link.enterFileMode();
      expect(radio.commands).toContain(0xff);
      expect((await link.meminfo()).length).toBe(1);
    });
  });

  it('gives up on a port nobody answers', async () => {
    const radio = new SimOpenRtx([], { silent: true });
    await talk(radio, async (link) => {
      await expect(link.enterFileMode()).rejects.toThrow(/did not answer/);
    });
  });
});
