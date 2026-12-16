// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The simulated ID-5100 for `?sim=`: one main unit and one head for the whole visit, as
 * the command line's `--sim` keeps them for a run. Each action finds the radio as the
 * one before left it: after an install the main unit runs OpenRTX and has its EEPROM,
 * and a head written through the main unit is the main unit's own. The images and RAM
 * flashers stand in for Icom's updater (src/sim/id5100.ts).
 */
import { same } from '../bytes.ts';
import {
  headImage,
  mainImage,
  MAIN_BASE,
  MAIN_BOOT,
  type HeadEntry,
  type Id5100Stock,
} from '../flash/id5100.ts';
import {
  expectedHeadFlash,
  simStock,
  SimId5100Head,
  SimId5100Main,
  type SimHeadCore,
} from '../sim/id5100.ts';
import type { Simulator } from './types.ts';

/** The radio of this visit. */
class SimRig {
  readonly stock: Id5100Stock = simStock();
  readonly main: SimId5100Main;
  /** The head on its own cable, once one was asked for. */
  head: SimId5100Head | null = null;

  constructor(private readonly silent: boolean) {
    this.main = new SimId5100Main(this.stock, { silent });
  }

  /** The head on its cable, running what `entry` sends to its loader (nothing: it is in its loader). */
  headOnCable(entry: HeadEntry): SimId5100Head {
    return (this.head ??= new SimId5100Head(this.stock, {
      app: entry === 'none' ? 'loader' : entry,
      silent: this.silent,
    }));
  }

  /** The head that was written last: on its cable, or through the main unit. */
  private writtenHead(): SimHeadCore {
    return this.head && this.head.core.updates > 0 ? this.head.core : this.main.head;
  }

  /**
   * What is wrong with the radio for `image`, a file as the page was given it: a main
   * unit image (the application area or all 1 MB) or, anything smaller, a head image.
   */
  verify(image: Uint8Array): string[] {
    const problems = [...this.main.errors, ...(this.head?.core.errors ?? [])];
    if (image.length >= MAIN_BOOT - MAIN_BASE) {
      if (!same(this.main.flash, mainImage(image, this.stock.main))) {
        problems.push('the main unit’s flash differs from the image');
      }
    } else {
      const core = this.writtenHead();
      if (!same(core.flash, expectedHeadFlash(core.before, headImage(image, this.stock.head)))) {
        problems.push('the head’s flash differs from the image');
      }
    }
    return problems;
  }
}

let rig: SimRig | null = null;

/** The radio of this visit, made on first use; `silent` (`?sim=fail`) for one that never answers. */
function rigFor(silent: boolean): SimRig {
  return (rig ??= new SimRig(silent));
}

/** The main unit, on every pick of a serial port. */
export const id5100SerialSim: Simulator<SerialPort> = {
  make: ({ fail }) => {
    const radio = rigFor(fail);
    return {
      device: radio.main,
      probe: {
        verify: (image) => radio.verify(image),
        read: (address, size) => radio.main.flash.slice(address - MAIN_BASE, address - MAIN_BASE + size),
      },
    };
  },
};

/**
 * The head on its cable, for `entry`. Ask for a port the usual way first: that makes the
 * radio as `?sim=` says, and counts the pick.
 */
export function simulatedId5100Head(entry: HeadEntry): SerialPort {
  return rigFor(false).headOnCable(entry);
}

/** What stands in for Icom's updater: the images every simulated ID-5100 is made with. */
export function simulatedId5100Stock(): Id5100Stock {
  return simStock();
}
