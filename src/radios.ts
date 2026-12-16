// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The radios OpenRTX builds for and how each one is flashed.
 *
 * `id` is the OpenRTX target name: CI names its files `openrtx_<id>_<version>.<ext>` and
 * its per-radio artifacts `openrtx-<id>`.
 */
import { DRIVERS, driverFor } from './drivers/index.ts';
import type { Purpose } from './flash/run.ts';
import { msg, t } from './i18n/index.ts';

/** How the bytes get into the radio: the name of a driver (src/drivers/index.ts). */
export type Method = keyof typeof DRIVERS;

/** A flash that was checked on a real radio. Empty until someone does it. */
export interface Verification {
  /** Firmware version that was flashed; left out when the report did not say. */
  version?: string;
  /** Browser and OS, e.g. "Chrome 142, macOS 26"; left out when the report did not say. */
  platform?: string;
  /** ISO date. */
  date: string;
}

/** The fallback: a tool the user runs themselves. */
export interface ManualTool {
  /** Tool name shown to the user. A name, except where it is words ("your file manager"): shown through `t()`. */
  tool: string;
  /** Command line with `{file}` for the firmware file, when there is one. */
  command?: string;
  /** Extra line for people on Windows. English; shown through `t()`. */
  windows?: string;
  /** Where to get the tool. */
  url: string;
}

/** A tool other than this page that flashes a radio. */
export interface OtherTool {
  tool: string;
  url: string;
  /** What it runs on and what to give it, for the user. English; shown through `t()`. */
  text: string;
}

/** A second image a radio needs next to its firmware file. */
export interface Companion {
  /** File name in the build. */
  file: string;
  /** Where it goes in the radio's flash. */
  address: number;
  /** What it is, for people. English; shown through `t()`. */
  what: string;
}

/**
 * What a radio needs for M17, as the website's M17 and development status pages say:
 * - `built-in`: works as it comes
 * - `mod`: works after a hardware modification
 * - `none`: the hardware cannot do it
 * - `not-yet`: the hardware can, OpenRTX does not yet
 * - `unknown`: those pages do not say
 */
export type M17Need = 'built-in' | 'mod' | 'none' | 'not-yet' | 'unknown';

/** M17 on one radio. */
export interface M17Support {
  need: M17Need;
  /** A qualification, such as which band works. English; `m17Label` translates it. */
  note?: string;
  /** The guide to the modification, for `mod`. */
  guide?: string;
}

/** Who makes or sells a radio, as the picker's maker filter names them. */
export const MAKERS = [
  'Tytera',
  'Baofeng',
  'Radioddity',
  'Connect Systems',
  'Retevis',
  'Radtel',
  'LILYGO',
  'M17 Project',
  'Icom',
] as const;

/** One of {@link MAKERS}. */
export type Maker = (typeof MAKERS)[number];

/**
 * Every maker a radio is sold by: the one that makes it, then any that sell it under
 * their own name. The picker's maker filter finds a radio under each.
 * @param radio the radio
 * @returns its makers, its own first
 */
export function makersOf(radio: Pick<Radio, 'maker' | 'alsoSoldBy'>): Maker[] {
  return [radio.maker, ...(radio.alsoSoldBy ?? [])];
}

/**
 * What a radio needs for M17, in a few words of the language in use, and whether that is
 * good news for someone choosing.
 */
export function m17Label(radio: Pick<Radio, 'm17'>): { text: string; tone: 'good' | 'mod' | 'none' } {
  const { need, note } = radio.m17;
  const tone = need === 'built-in' ? 'good' : need === 'mod' ? 'mod' : 'none';
  if (!note) {
    const text = {
      'built-in': t('M17 built in'),
      mod: t('M17 after a hardware mod'),
      none: t('No M17: the hardware cannot'),
      'not-yet': t('M17 not working yet'),
      unknown: t('M17 not known yet'),
    }[need];
    return { text, tone };
  }
  const params = { note: t(note) };
  const text = {
    // i18n: {note} is a qualification, such as "UHF; VHF models receive only".
    'built-in': t('M17 built in ({note})', params),
    // i18n: {note} is a qualification, such as "UHF; VHF models receive only".
    mod: t('M17 after a hardware mod ({note})', params),
    // i18n: {note} is a qualification, such as "UHF; VHF models receive only".
    none: t('No M17: the hardware cannot ({note})', params),
    // i18n: {note} is a qualification, such as "UHF; VHF models receive only".
    'not-yet': t('M17 not working yet ({note})', params),
    // i18n: {note} is a qualification, such as "UHF; VHF models receive only".
    unknown: t('M17 not known yet ({note})', params),
  }[need];
  return { text, tone };
}

/** One supported radio. */
export interface Radio {
  id: string;
  name: string;
  /** Who makes it; the radio picker filters on this. */
  maker: Maker;
  /** Other names the same hardware is sold under. */
  aka?: string;
  /** Makers that sell the same hardware under their own name, as `aka` names them. */
  alsoSoldBy?: Maker[];
  /** What it needs for M17 (the website's M17 page and development status). */
  m17: M17Support;
  method: Method;
  /** Extension of the file to flash in the browser. */
  ext: string;
  /** Extra file names (regex source) this radio accepts, e.g. Zephyr's zephyr.bin. */
  alsoMatches?: string;
  /** Other extensions worth offering for download (for the manual tool). */
  otherExts?: string[];
  /**
   * The CI artifact with every radio of this radio's build system, for a build that has
   * no artifact of the radio's own. Left out for the usual one, `release-bins`.
   */
  ciArtifact?: string;
  /**
   * Files of the same build that must be written as well, each at its own address. The
   * firmware does not start without them.
   */
  alsoWrites?: Companion[];
  /** Load address for raw images sent over STM32 DFU. */
  address?: number;
  /** MCU of radios flashed over STM32 DFU, when it is not the STM32F405: decides the flash size. */
  chip?: 'f405' | 'h743';
  /**
   * Megabytes of the memory chip beside the processor, on the STM32 radios that have one.
   * A backup in flashing mode does not reach it, and says so.
   */
  memoryChipMb?: number;
  /** GD-77 family model string for the HID bootloader. */
  hidModel?: 'GD-77' | 'DM-1801';
  /** True when the radio's "enter" drawing (public/art/<id>-enter.svg) shows the keys to hold in gold. */
  heldKeysDrawn?: boolean;
  /** Steps that put the radio into flashing mode. English; shown through `t()`. */
  enter: string[];
  /** True when OpenRTX's docs do not give the key combination and `enter` is a best guess. */
  enterUnconfirmed?: boolean;
  /** What to do once flashing finished. English; shown through `t()`. */
  after: string;
  /** Things to know at the moment of flashing, shown next to the Flash button. English; shown through `t()`. */
  flashNotes?: string[];
  manual: ManualTool;
  /**
   * For a radio the page cannot flash in the state it usually comes in: why, and the
   * tools to use instead. The page says so before it asks for the radio. `why` is English;
   * shown through `t()`.
   */
  useInstead?: { why: string; tools: OtherTool[] };
  /**
   * Another way into the radio that only the command line has: a kind of USB device that
   * browsers keep from web pages. The command line uses these in place of the radio's own.
   */
  commandLine?: Pick<Radio, 'method' | 'enter' | 'after' | 'flashNotes' | 'manual'>;
  /** Null until a flash through this page was checked on real hardware. */
  verified: Verification | null;
  /**
   * What the command line was checked for on real hardware, by what was done: flashing
   * or backing up. One does not stand for the other: they are different code and, on many
   * radios, a different mode of the radio. Nor does `verified` stand for either: that is
   * the page in Chrome, which reaches the radio through another USB and serial layer.
   * Left out until someone does it.
   */
  commandLineVerified?: Partial<Record<Purpose, Verification>>;
}

/** What is known about a radio on real hardware, whichever tool it was checked with. */
export interface HardwareChecks {
  /** A flash through the page; null when there has been none. */
  page: Verification | null;
  /** The command line, by what was done; empty when nothing was. */
  commandLine: Partial<Record<Purpose, Verification>>;
}

/** The hardware checks on record for `radio`: the page's and the command line's. */
export function checksFor(radio: Pick<Radio, 'verified' | 'commandLineVerified'>): HardwareChecks {
  return { page: radio.verified, commandLine: radio.commandLineVerified ?? {} };
}

/** `radio` as the command line flashes it. */
export function forCommandLine(radio: Radio): Radio {
  const { commandLine, ...rest } = radio;
  return commandLine ? { ...rest, ...commandLine } : radio;
}

const RADIO_TOOL: ManualTool = {
  tool: 'radio_tool',
  command: 'radio_tool -d 0 -f -i {file}',
  windows: msg('On Windows you can also use the manufacturer’s firmware upgrade tool with this file.'),
  url: 'https://github.com/v0l/radio_tool',
};

const GD77_LOADER: ManualTool = {
  tool: 'gd-77_firmware_loader.py',
  command: 'python3 scripts/gd-77_firmware_loader.py -f {file} -m {model}',
  url: 'https://github.com/OpenRTX/OpenRTX/blob/master/scripts/gd-77_firmware_loader.py',
};

/** Every radio, in the order the picker shows them. */
export const RADIOS: Radio[] = [
  {
    id: 'md3x0',
    heldKeysDrawn: true,
    name: 'Tytera MD-380 / MD-390',
    maker: 'Tytera',
    m17: {
      need: 'mod',
      note: msg('UHF; VHF models receive only'),
      guide: 'https://openrtx.org/#/M17/md380_mods',
    },
    aka: 'Retevis RT3 / RT8',
    alsoSoldBy: ['Retevis'],
    method: 'tyt-dfu',
    ext: 'bin',
    enter: [
      msg('Turn the radio off and connect the programming cable.'),
      msg('Hold PTT and the side button above it, then turn the radio on.'),
      msg(
        'The screen stays dark and the LED blinks: the radio is in flashing mode (TYT calls it firmware upgrade mode).',
      ),
    ],
    after: msg('Turn the radio off and on again.'),
    manual: RADIO_TOOL,
    verified: null,
  },
  {
    id: 'mduv3x0',
    heldKeysDrawn: true,
    name: 'Tytera MD-UV380 / MD-UV390',
    maker: 'Tytera',
    m17: { need: 'mod', guide: 'https://openrtx.org/#/M17/mduv380_mods' },
    aka: 'Retevis RT3S',
    alsoSoldBy: ['Retevis'],
    method: 'tyt-dfu',
    ext: 'bin',
    enter: [
      msg('Turn the radio off and connect the programming cable.'),
      msg('Hold PTT and the side button above it, then turn the radio on.'),
      msg(
        'The screen stays dark and the LED blinks: the radio is in flashing mode (TYT calls it firmware upgrade mode).',
      ),
    ],
    after: msg('Turn the radio off and on again.'),
    manual: RADIO_TOOL,
    // docs/verification.md, 2026-11-27: reported working; firmware, browser and system not recorded.
    verified: { date: '2026-11-27' },
    // docs/verification.md, 2026-11-26.
    commandLineVerified: {
      flash: {
        version: 'development build a787a6d8',
        platform: 'Node 24.22, Ubuntu 26.04 on x86_64',
        date: '2026-11-26',
      },
    },
  },
  {
    id: 'md9600',
    heldKeysDrawn: true,
    name: 'Tytera MD-9600',
    maker: 'Tytera',
    m17: { need: 'not-yet' },
    aka: 'Retevis RT90',
    alsoSoldBy: ['Retevis'],
    method: 'tyt-dfu',
    ext: 'bin',
    enter: [
      msg('Remove power and connect the programming cable.'),
      msg(
        'Hold the orange button and P1 (the two keys at the lower left of the front panel), then apply power.',
      ),
      msg(
        'The screen blinks on and off with nothing on it: the radio is in flashing mode (TYT calls it firmware upgrade mode).',
      ),
    ],
    after: msg('Remove power and apply it again.'),
    manual: RADIO_TOOL,
    verified: null,
    // docs/verification.md, 2026-11-25.
    commandLineVerified: {
      flash: {
        version: 'development build 242dcee0',
        platform: 'Node 26.9, macOS on Apple silicon',
        date: '2026-11-25',
      },
    },
  },
  {
    id: 'dm1701',
    heldKeysDrawn: true,
    name: 'Baofeng DM-1701',
    maker: 'Baofeng',
    m17: { need: 'mod', guide: 'https://github.com/M17-Project/DM-1701_mod' },
    aka: 'Retevis RT84',
    alsoSoldBy: ['Retevis'],
    method: 'tyt-dfu',
    ext: 'bin',
    otherExts: ['wrap'],
    enter: [
      msg('Turn the radio off and connect the programming cable.'),
      msg('Hold PTT and the side button above it (SK1), then turn the radio on.'),
      msg('The screen stays dark: the radio is in flashing mode.'),
    ],
    enterUnconfirmed: true,
    after: msg('Turn the radio off and on again.'),
    manual: RADIO_TOOL,
    // docs/verification.md, 2026-11-27: reported working; firmware, browser and system not recorded.
    verified: { date: '2026-11-27' },
  },
  {
    id: 'gd77',
    heldKeysDrawn: true,
    name: 'Radioddity GD-77',
    maker: 'Radioddity',
    m17: { need: 'none' },
    method: 'gd77-hid',
    ext: 'sgl',
    hidModel: 'GD-77',
    enter: [
      msg('Turn the radio off and connect the programming cable.'),
      msg('Hold the two side buttons below PTT, then turn the radio on.'),
      msg('The screen stays dark and the LED lights: the radio is in flashing mode.'),
    ],
    after: msg('Turn the radio off and on again.'),
    manual: GD77_LOADER,
    verified: null,
  },
  {
    id: 'dm1801',
    heldKeysDrawn: true,
    name: 'Baofeng DM-1801',
    maker: 'Baofeng',
    m17: { need: 'none' },
    method: 'gd77-hid',
    ext: 'sgl',
    hidModel: 'DM-1801',
    enter: [
      msg('Turn the radio off and connect the programming cable.'),
      msg('Hold the two side buttons below PTT, then turn the radio on.'),
      msg('The screen stays dark and the LED lights: the radio is in flashing mode.'),
    ],
    after: msg('Turn the radio off and on again.'),
    manual: GD77_LOADER,
    verified: null,
  },
  {
    id: 'cs7000',
    memoryChipMb: 16,
    heldKeysDrawn: true,
    name: 'Connect Systems CS7000-M17',
    maker: 'Connect Systems',
    m17: { need: 'built-in' },
    method: 'stm32-dfu',
    ext: 'dfu',
    otherExts: ['bin'],
    enter: [
      msg('Turn the radio off and connect the USB cable.'),
      msg('Hold the top side key (SK1), then turn the radio on.'),
      msg('The computer sees an “STM32 BOOTLOADER” device.'),
    ],
    enterUnconfirmed: true,
    after: msg('Turn the radio off and on again.'),
    manual: {
      tool: 'dfu-util',
      command: 'dfu-util -d 0483:df11 -a 0 -D {file}',
      windows: msg('On Windows, STM32CubeProgrammer or DfuSe Demo can write the same .dfu file.'),
      url: 'https://dfu-util.sourceforge.net/',
    },
    // docs/verification.md, 2026-11-21: reported working; browser and system not recorded.
    verified: { version: 'a build of the release-v0.5.0 branch', date: '2026-11-21' },
  },
  {
    id: 'cs7000p',
    chip: 'h743',
    memoryChipMb: 32,
    heldKeysDrawn: true,
    name: 'Connect Systems CS7000-M17 Plus',
    maker: 'Connect Systems',
    m17: { need: 'built-in' },
    method: 'stm32-dfu',
    ext: 'dfu',
    otherExts: ['bin'],
    enter: [
      msg('Turn the radio off and connect the USB cable.'),
      msg('Hold the top side key (SK1), then turn the radio on. The screen turns grey.'),
      msg('The computer sees an “STM32 BOOTLOADER” device.'),
    ],
    after: msg(
      'Wait ten seconds, then turn the radio off. Hold SK3 while turning it on to start OpenRTX; ' +
        'without a key it starts the DMR firmware.',
    ),
    flashNotes: [
      msg('OpenRTX goes in the second firmware slot; the Connect Systems bootloader and DMR firmware stay.'),
      msg('Writing takes a while and the radio shows nothing while it happens.'),
      msg(
        'A radio that still has its Connect Systems firmware refuses this flashing mode. Use one of the other tools below.',
      ),
    ],
    manual: {
      tool: 'Connect Systems Factory Tool',
      windows: msg(
        'Use the .bin file with the Factory Tool (hold PTT and the orange button while turning on). ' +
          'The .dfu file works with dfu-util or DfuSe Demo in DFU mode.',
      ),
      command: 'dfu-util -d 0483:df11 -a 0 -D {file}',
      url: 'https://www.connectsystems.com/amateur-software/CS7000_m17_plus_software.html',
    },
    useInstead: {
      why: msg(
        'A radio with its Connect Systems firmware on it, as it comes from the factory, cannot be flashed from ' +
          'a browser: that firmware locks the flashing mode a browser can use. Flash it with one of these tools ' +
          'and the .bin file of the build instead. They write OpenRTX into the second firmware slot and leave ' +
          'the Connect Systems bootloader and DMR firmware in place. The steps on this page are for a radio ' +
          'without that firmware.',
      ),
      tools: [
        {
          tool: 'Connect Systems Factory Tool',
          url: 'https://www.connectsystems.com/amateur-software/CS7000_m17_plus_software.html',
          text: msg(
            'Windows. Hold PTT and the orange button on top while turning the radio on, then load the .bin file.',
          ),
        },
        {
          tool: 'cs7000plus_flasher by imostlylurk',
          url: 'https://github.com/imostlylurk/cs7000plus_flasher',
          text: msg('Linux. The same flashing mode; give it the .bin file.'),
        },
      ],
    },
    commandLine: {
      method: 'cs7000-robot',
      enter: [
        msg('Turn the radio off and connect the USB cable.'),
        msg('Hold PTT and the orange button on top, then turn the radio on.'),
        msg(
          'The LED changes colour in a loop: the radio is in flashing mode (Connect Systems calls it robot mode).',
        ),
      ],
      after: msg(
        'Leave the radio on. Its screen stays grey for about a minute while the bootloader loads the new ' +
          'firmware, then the radio starts it by itself. Do not turn it off while it does.',
      ),
      flashNotes: [
        msg(
          'OpenRTX goes in the second firmware slot; the Connect Systems bootloader and DMR firmware stay.',
        ),
        msg('The radio cannot be read in this mode, so what was written is not compared afterwards.'),
      ],
      manual: {
        tool: 'Connect Systems Factory Tool',
        windows: msg('Use the .bin file with the Factory Tool, with the radio in the same flashing mode.'),
        url: 'https://www.connectsystems.com/amateur-software/CS7000_m17_plus_software.html',
      },
    },
    verified: null,
    // docs/verification.md, 2026-11-24: in robot mode, the command line's own way in.
    commandLineVerified: {
      flash: {
        version: 'development build 9951a7d1',
        platform: 'Node 26.9, macOS on Apple silicon, robot mode',
        date: '2026-11-24',
      },
    },
  },
  {
    id: 'rt4d',
    heldKeysDrawn: true,
    name: 'Radtel RT-4D',
    maker: 'Radtel',
    m17: { need: 'unknown' },
    method: 'rt4d-serial',
    ext: 'bin',
    enter: [
      msg('Turn the radio off and plug the two-pin programming cable into the side of the radio.'),
      msg('Hold PTT, then turn the radio on.'),
      msg('The screen stays dark: the radio is in flashing mode.'),
    ],
    enterUnconfirmed: true,
    after: msg('Turn the radio off and on again.'),
    manual: {
      tool: 'RT-4D-python-flasher',
      command: 'python3 flash.py <serial port> {file}',
      url: 'https://github.com/fagci/RT-4D-python-flasher',
    },
    verified: null,
  },
  {
    id: 'rt950pro',
    heldKeysDrawn: true,
    name: 'Radtel RT-950 Pro',
    maker: 'Radtel',
    m17: { need: 'unknown' },
    method: 'rt950-serial',
    ext: 'btf',
    // The port's build is openrtx_rt950pro.BTF; any .BTF is taken, and the flasher
    // checks the model name inside before it sends anything.
    alsoMatches: '\\.btf$',
    enter: [
      msg('Turn the radio off and plug the programming cable into the side of the radio.'),
      msg('Hold both side keys below the PTT, then turn the radio on.'),
      msg('It does not start as usual: the radio is in flashing mode (Radtel calls it update mode).'),
    ],
    after: msg('The radio restarts by itself with the new firmware.'),
    flashNotes: [
      msg("The radio's own bootloader is kept, so Radtel's update tool can put the original firmware back."),
    ],
    manual: {
      tool: 'rt950_flash.py',
      command: 'python3 scripts/rt950_flash.py upload <serial port> {file} --ptt',
      url: 'https://github.com/Marko13-dev/OpenRTX/tree/rt950pro/platform/targets/rt950pro',
    },
    verified: null,
  },
  {
    id: 'mod17',
    name: 'Module 17',
    maker: 'M17 Project',
    m17: { need: 'built-in' },
    method: 'stm32-dfu',
    ext: 'bin',
    address: 0x08000000,
    enter: [
      msg('Connect the USB cable.'),
      msg(
        'Hold Esc (upper left) and press the reset switch. With the rev 1.0 enclosure, set the rear switch to “FW Update” and press reset.',
      ),
      msg('The computer sees an “STM32 BOOTLOADER” device.'),
    ],
    after: msg('Press reset (and set the rear switch back, if you used it).'),
    manual: {
      tool: 'dfu-util',
      command: 'dfu-util -d 0483:df11 -a 0 -s 0x08000000 -D {file}',
      url: 'https://dfu-util.sourceforge.net/',
    },
    verified: null,
  },
  {
    id: 'ttwrplus',
    name: 'Lilygo T-TWR Plus',
    maker: 'LILYGO',
    m17: { need: 'not-yet' },
    method: 'uf2-copy',
    ext: 'uf2',
    ciArtifact: 'zephyr-release-bins',
    enter: [
      msg('Connect the USB-C cable.'),
      msg('Turn the radio on and press BOOT (Volume −) right after.'),
      msg('A USB drive appears on the computer.'),
    ],
    after: msg(
      'The radio restarts by itself. If it does not, hold the power button for ten seconds and press it again.',
    ),
    flashNotes: [
      msg('The radio module (SA868S) needs the open sa8x8 firmware first; see the OpenRTX T-TWR Plus page.'),
      msg('The original firmware cannot be flashed back.'),
    ],
    manual: {
      tool: msg('your file manager'),
      url: 'https://openrtx.org/#/hardware/ttwrplus',
    },
    verified: null,
  },
  {
    id: 'c62',
    heldKeysDrawn: true,
    name: 'Retevis C62 / C2',
    maker: 'Retevis',
    m17: { need: 'not-yet' },
    method: 'csk-serial',
    ext: 'bin',
    alsoMatches: '(^|/)zephyr\\.bin$',
    // OpenRTX loads its DSP firmware from here at every start; with the original
    // firmware's image there instead, the radio stops at a black screen.
    alsoWrites: [{ file: 'dsp_firmware.bin', address: 0x100000, what: msg('DSP image') }],
    enter: [
      msg('Turn the radio off and plug a K-plug serial programming cable into the side of the radio.'),
      msg('Hold the secondary PTT (the lower side button), turn the radio on, then release.'),
      msg(
        'The screen stays dark: the radio is in flashing mode (LISTENAI calls it burn mode). Do not press the main PTT while flashing.',
      ),
    ],
    after: msg('Turn the radio off and on again.'),
    manual: {
      tool: 'cskburn',
      command: 'cskburn -C 6 -b 115200 -s <serial port> --verify-all 0x100000 dsp_firmware.bin 0x0 {file}',
      url: 'https://github.com/LISTENAI/cskburn',
    },
    // docs/verification.md, 2026-11-21.
    verified: { version: 'a CI build of 20 Nov 2026', platform: 'Chrome 156, macOS', date: '2026-11-21' },
  },
  {
    id: 'id5100',
    heldKeysDrawn: true,
    name: 'Icom ID-5100',
    maker: 'Icom',
    m17: { need: 'unknown' },
    // Two parts, each written through Icom's loader with Icom's updater at hand, and an
    // EEPROM backed up once OpenRTX runs on the main unit: the flash step is the ID-5100's
    // own (src/ui/Id5100Step.tsx). The build has openrtx_id5100_main… and _head… files.
    method: 'id5100-serial',
    ext: 'bin',
    enter: [
      msg('Connect the radio’s [DATA] jack (RS-232) to the computer through a USB-serial adapter.'),
      msg(
        'Set both sides’ VOL and SQL controls to 9 o’clock, touch and hold QUICK, then hold Power to turn the radio on.',
      ),
      msg(
        'The backlight blinks: the radio is in flashing mode (Icom calls it firmware-update mode). A main unit that runs OpenRTX does not need this.',
      ),
    ],
    after: msg('The main unit and the head restart by themselves.'),
    flashNotes: [
      msg(
        'Icom’s boot code, its loaders and the head’s calibration are never written, so Icom’s updater can put the original firmware back.',
      ),
      msg(
        'The main unit and the head are written one at a time. The first install also backs up the main unit’s EEPROM (Icom’s settings, memories and calibration) before OpenRTX may use it.',
      ),
    ],
    manual: {
      tool: msg('Icom’s firmware updater'),
      windows: msg(
        'Icom’s updater runs on Windows and puts the original firmware back on the main unit and the head.',
      ),
      url: 'https://www.icomamerica.com/support/firmware_driver/2589/',
    },
    verified: null,
  },
];

/** Looks a radio up by its OpenRTX target name. */
export function radioById(id: string): Radio | undefined {
  return RADIOS.find((r) => r.id === id);
}

/** True when `fileName` (possibly with a folder prefix) is a build for `radio` with extension `ext`. */
function matches(radio: Radio, fileName: string, ext: string): boolean {
  const parts = fileName.split('/');
  const base = parts.pop()!.toLowerCase();
  // The firmware mirror keeps a radio's plainly named files (zephyr.bin) in a folder
  // named after the radio; such a file is no other radio's.
  const folder = parts.pop();
  if (folder !== undefined && folder !== radio.id && RADIOS.some((r) => r.id === folder)) return false;
  if (base.startsWith(`openrtx_${radio.id}_`) || base === `openrtx_${radio.id}.${ext}`) {
    return base.endsWith(`.${ext}`);
  }
  return ext === radio.ext && !!radio.alsoMatches && new RegExp(radio.alsoMatches, 'i').test(fileName);
}

/** The file from `names` to flash onto `radio` in the browser, if the build has one. */
export function pickFile(radio: Radio, names: string[]): string | undefined {
  return names.find((n) => matches(radio, n, radio.ext));
}

/** Every file in `names` that belongs to `radio`, flashable one first. */
export function filesFor(radio: Radio, names: string[]): string[] {
  const exts = [radio.ext, ...(radio.otherExts ?? [])];
  return exts.flatMap((ext) => names.filter((n) => matches(radio, n, ext)));
}

/** The radio a firmware file name belongs to, for files dropped on the page. */
export function radioForFile(fileName: string): Radio | undefined {
  return RADIOS.find((r) => filesFor(r, [fileName]).length > 0);
}

/** Web API a flashing method needs. */
export function apiFor(method: Method): 'usb' | 'serial' | 'hid' | null {
  return DRIVERS[method].api;
}

/**
 * How what a radio holds now can be saved before it is replaced. Its texts are in the
 * language in use: the drivers translate them when `backupFor` is called.
 */
export type Backup =
  | {
      how: 'read';
      /**
       * The state the radio must be in: flashing mode, or normal mode so that its
       * original firmware answers.
       */
      mode: 'flashing' | 'normal';
      /** How long the read takes, for the user. */
      time: string;
      /** What the backup holds, for the user. */
      holds: string;
      /** What happens to the radio once the read is done, when the user should know. */
      after?: string;
      /** True when reading ends flashing mode, so the radio must be put in it again to flash. */
      endsFlashingMode?: boolean;
      /** True when this page has not run this read on a real radio of this model (docs/bench-notes.md). */
      unchecked?: boolean;
      /** Something the user should know before relying on it. */
      caveat?: string;
      /**
       * What the backup does not hold, said before the read. The link is where to get it
       * instead, or else the coverage table (docs/backup-coverage.md).
       */
      notIncluded?: { text: string; label: string; url: string };
      /** Whether this page can write the backup back to the radio. */
      restorable: boolean;
      /** The same backup with the usual tool, where there is one. */
      command?: string;
    }
  /** The user copies a file themselves. */
  | { how: 'copy'; text: string }
  /** The radio gives nothing up in the mode it is flashed in. */
  | { how: 'none'; text: string };

/**
 * Whether the ID a backup read finds first is known to belong to one radio only. Where it
 * is, a read may stop as soon as the ID matches a backup that exists already. Where that
 * has not been confirmed on radios, the radio is read each time: a second radio with the
 * same ID would otherwise be passed over as already backed up.
 *
 * - C62: the chip's eFuse ID. TYT radios: the MCU's unique ID, as the firmware reports it.
 * - STM32F405 radios in DFU mode: the ROM bootloader's USB serial number, which ST's
 *   bootloader derives from the MCU's unique ID.
 * - STM32H743 (CS7000-M17 Plus): not confirmed that its bootloader's serial number differs
 *   between radios.
 * - RT-4D, RT-950 Pro: the ID is a fingerprint of the calibration; not confirmed that two
 *   radios never share one. GD-77, DM-1801: the fingerprint only comes at the end of the read.
 */
export function idIsPerUnit(radio: Radio): boolean {
  return driverFor(radio).idIsPerUnit?.(radio) ?? false;
}

/**
 * What backing up `radio` involves. The page always reads everything it can, and says
 * what it cannot: src/coverage.ts has the same facts memory by memory.
 */
export function backupFor(radio: Radio): Backup {
  return driverFor(radio).backup(radio);
}
