// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The Icom ID-5100 over Web Serial: the main unit on its [DATA] jack, the head on its
 * cable or through the main unit. It has two parts to write, Icom's updater to go
 * through and an EEPROM that only OpenRTX on the main unit can read, so it is not
 * flashed in one go as the other radios are: the page's ID-5100 step
 * (src/ui/Id5100Step.tsx) and the command line's `id5100` run the flashers in
 * src/flash/id5100*.ts themselves, on the ports `id5100Ports` gives.
 */
import { markSimulated, type DeviceEnv } from '../devices.ts';
import type { HeadEntry } from '../flash/id5100.ts';
import { flashError } from '../flash/types.ts';
import { msg, t } from '../i18n/index.ts';
import type { Radio } from '../radios.ts';
import type { SerialDriver } from './types.ts';

/** The ID-5100's driver. */
export const id5100Serial: SerialDriver = {
  api: 'serial',
  backup: () => ({
    how: 'none',
    text: t(
      'Icom’s settings, memories and calibration are in the main unit’s EEPROM, which only OpenRTX on the main unit can read out. The first install backs it up right after it flashes the main unit, before OpenRTX may write there; OpenRTX leaves it alone until then. Icom’s firmware itself comes back with Icom’s updater.',
    ),
  }),
  flash: () =>
    Promise.reject(
      flashError(
        msg(
          'The ID-5100 has two parts to write and Icom’s updater to go through: it is written in steps of its own.',
        ),
      ),
    ),
  simulator: async () => (await import('../sim/env.ts')).id5100SerialSim,
};

/** The serial ports of one ID-5100: the main unit's [DATA] jack, and the head's cable. */
export interface Id5100Ports {
  main(): Promise<SerialPort>;
  /** The head on its own cable; `entry` is what will send it to its loader, which a simulated head goes by. */
  head(entry: HeadEntry): Promise<SerialPort>;
}

/**
 * The ports of `radio` (the ID-5100) from `env`: each opens the browser's list of serial
 * ports, so ask for one from a click. A simulated head belongs to the simulated radio
 * whose main unit `env` hands out, so that both keep what was written to them.
 */
export function id5100Ports(env: DeviceEnv, radio: Radio): Id5100Ports {
  return {
    main: () => env.serial(radio, 'flash'),
    head: async (entry) => {
      const port = await env.serial(radio, 'flash');
      if (!env.simulated) return port;
      return markSimulated((await import('../sim/env.ts')).simulatedId5100Head(entry));
    },
  };
}
