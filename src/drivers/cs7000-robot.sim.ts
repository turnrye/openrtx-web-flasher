// SPDX-License-Identifier: GPL-3.0-or-later
/** The simulated CS7000-M17 Plus in robot mode, for the command line's `--sim`. */
import { same } from '../bytes.ts';
import { StockCommand, type StockFile } from '../flash/cs7000-stock.ts';
import { parseDfuFile } from '../flash/stm32dfu.ts';
import { SimCs7000Robot } from '../sim/cs7000-robot.ts';
import { broken } from '../sim/support.ts';
import type { Simulator } from './types.ts';

/** Where the simulated radio keeps each kind of Connect Systems file. */
const STOCK_PLACE = {
  fonts: StockCommand.FONTS,
  strings: StockCommand.STRINGS,
  pictures: StockCommand.PICTURES,
} as const;

/** One radio in robot mode: it takes an OpenRTX image, or Connect Systems files. */
export const cs7000RobotSim: Simulator<USBDevice> = {
  make: ({ fail }) => {
    const sim = new SimCs7000Robot({ silent: fail });
    const device = sim as unknown as USBDevice;
    return {
      device: fail ? broken(device) : device,
      probe: {
        verify: (fw) => {
          const problems = [...sim.violations];
          if (!sim.committed) problems.push('the image was not committed');
          if (!same(sim.image, parseDfuFile(fw)[0].data))
            problems.push('received image differs from the firmware');
          return problems;
        },
        verifyStock: (files: StockFile[]) => {
          const problems = [...sim.violations];
          if (!sim.committed) problems.push('the files were not committed');
          for (const file of files) {
            const held = file.kind === 'firmware' ? sim.mainSlot : sim.chip.get(STOCK_PLACE[file.kind]);
            if (!same(file.images[0], held)) problems.push(`received ${file.name} differs from the file`);
          }
          return problems;
        },
      },
    };
  },
};
