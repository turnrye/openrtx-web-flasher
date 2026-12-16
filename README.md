# OpenRTX web flasher

A page that puts [OpenRTX](https://openrtx.org) on a radio: pick the radio, pick a
firmware build, follow the steps. Where the browser can talk to the radio it backs it up
and flashes it directly; everywhere else it hands over the right file and the command
for the usual tool. It has a command-line twin, and three pages of its own: the radios
it knows, what a backup keeps, and its licences and credits.

The OpenRTX website, with the users' guide and the hardware pages, is its own project:
[OpenRTX/openrtx.github.io](https://github.com/OpenRTX/openrtx.github.io). It reads the
flasher's radios from `radios.json` (see [For other sites](#for-other-sites-radiosjson)).

This is a community prototype, not an official OpenRTX release. Before the page talks
to a radio model nobody has checked on real hardware, it asks once to turn experimental
flashing on (see [docs/qa.md](docs/qa.md)). The Retevis C62 and the Connect Systems
CS7000-M17 are checked so far; [docs/verification.md](docs/verification.md) has the
record.

![The flasher: before you start, and the radio picker](docs/screenshots/1-radios.png)

More: [choosing firmware](docs/screenshots/2-firmware.png),
[the backup step, with what it will not hold](docs/screenshots/3-backup.png),
[entering flashing mode](docs/screenshots/4-flashing-mode.png),
[after flashing](docs/screenshots/5-flashed.png),
[the radios table](docs/screenshots/6-radio-table.png).

## What it does

| Radio                                                  | In the browser                             | Otherwise                |
| ------------------------------------------------------ | ------------------------------------------ | ------------------------ |
| MD-380 / MD-390, MD-UV380 / MD-UV390, MD-9600, DM-1701 | WebUSB, TYT bootloader                     | radio_tool               |
| GD-77, DM-1801                                         | WebHID                                     | gd-77_firmware_loader.py |
| Module 17, CS7000-M17, CS7000-M17 Plus                 | WebUSB, STM32 DFU                          | dfu-util                 |
| Radtel RT-4D                                           | Web Serial                                 | RT-4D-python-flasher     |
| Radtel RT-950 Pro                                      | Web Serial, Radtel's bootloader            | rt950_flash.py           |
| Retevis C62 / C2                                       | Web Serial, cskburn as WebAssembly         | cskburn                  |
| T-TWR Plus                                             | — (download the UF2, copy it to the drive) | file manager             |
| Icom ID-5100 (main unit and head)                      | Web Serial, Icom's loader                  | `openrtx-flasher id5100` |

Radios with a file in the current OpenRTX release are listed first. The others (today
the MD-9600, RT-4D, RT-950 Pro, T-TWR Plus, C62 and ID-5100) are in a second list, "No release
yet", folded until asked for; they take a development build or a file you bring. The
RT-950 Pro has no OpenRTX build upstream yet: its port is on a
[branch](https://github.com/Marko13-dev/OpenRTX/tree/rt950pro), and the page takes the
`.BTF` that branch builds.

The page is five steps, one open at a time; a finished step folds to its bar and opens
again from there. Radio and Firmware come first, then Back up, Flashing mode and Flash
in the order they happen for the chosen radio. The ID-5100 has three: its Flash step
does what the command line's `id5100` does, with the backup of its EEPROM inside the
first install ([docs/id5100.md](docs/id5100.md)).

A link can lead straight to a radio and a firmware choice. The radio is the address's
`#…`, the firmware its `?…`, and the address follows what is chosen on the page, so it
can be copied at any point:

| Address ends in                             | What opens                                      |
| ------------------------------------------- | ----------------------------------------------- |
| `#c62`                                      | the C62 chosen                                  |
| `?firmware=release#md3x0`                   | the current release chosen                      |
| `?firmware=dev#md3x0`                       | the development build chosen                    |
| `?firmware=v0.4.1#md3x0`                    | that release chosen                             |
| `?repo=sp5wwp/OpenRTX&branch=c62/tetra#c62` | Other, Branch or pull request: filled in, found |
| `?pr=588#mod17`                             | the same for a pull request of OpenRTX itself   |
| `?firmware=ci#c62`, `?firmware=file#c62`    | Other, on that way, with nothing filled in      |

A link to a branch or a pull request looks the build up as if "Find build" was pressed;
the zip is still downloaded and dropped by hand. `?lang=` and `?sim=` go with any of
them.

Firmware is one of three choices:

- **Current release** and **Development build** (the latest master build). Both are
  copied into the site when it is built.
- **Other**: a past release; any branch, pull request or fork that uses OpenRTX's GitHub
  workflow (the page finds the CI build and links the zip, you download it and drop it
  on the page); or a file from your computer.

The backup step reads what the page can read from the radio, or is skipped. Only the C62
and Module 17 are backed up whole. On every other radio at least one memory is not
saved, or only in part. Each of those is a critical gap, and the step names it before the
read. [docs/backup-coverage.md](docs/backup-coverage.md) has every radio memory by
memory, and [docs/dumper.md](docs/dumper.md) the plan for closing the gaps.

- **C62, Module 17**: in flashing mode the page reads the whole flash. That backup can be
  flashed back from the page.
- **CS7000, CS7000 Plus**: in flashing mode the page reads the whole program memory, and
  can flash it back. The memory chip beside the processor is not read. It holds the
  factory calibration, and OpenRTX erases a part of that chip the first time it starts.
  A CS7000 Plus with its Connect Systems firmware refuses the read altogether.
- **MD-380, MD-UV380, MD-9600, DM-1701, GD-77, DM-1801, RT-4D, RT-950 Pro**: their
  bootloaders cannot be read, so the page reads the radio through its original firmware,
  in normal mode, before you put it in flashing mode. It only reads, and the page cannot
  write this backup back. A radio that already runs OpenRTX cannot be read this way at
  all. What the read gives:
  - MD-380, MD-UV380, MD-9600, DM-1701: the factory info blocks, the first 64 KB of the
    program memory (the bootloader; 4 KB on Linux) and the whole 16 MB memory chip. Not
    the firmware, which is the other 960 KB, and not the chip's security registers,
    where the calibration is stored; the backup has the firmware's own copy of it.
  - GD-77, DM-1801: most of the 64 KB EEPROM and about 60 KB of the 1 MB memory chip,
    which is the codeplug, and the calibration where the firmware gives it. Nothing of
    the program memory.
  - RT-4D: the whole 16 MB memory chip, in about half an hour. Nothing of the program
    memory.
  - RT-950 Pro: the first 64 KB of the 4 MB memory chip, which is as far as its
    programming cable reaches. Nothing of the program memory; the step links Radtel's
    firmware downloads. A full backup is in progress on a branch.
- **T-TWR Plus**: the drive holds the firmware as `CURRENT.UF2`, for you to copy. That
  is the firmware only: not the bootloader, the settings area or the rest of the flash.

The C62 takes two images from a build: the application (`zephyr.bin`) and the DSP image
(`dsp_firmware.bin`, written at 0x100000). The page writes both in one run. A build with
only the application is flashed with a warning, because OpenRTX does not start without
its DSP image.

A backup is one zip, `backup_<radio>_<end of its ID>_<date>.zip`: the pieces that were
read and `backup.json`, which says what each piece is, where it came from and its
SHA-256. The page downloads it and keeps a second copy in the browser; the Backups
section at the bottom lists them for every model, to save again, restore or forget. The
copy in the browser is a convenience: it goes when site data is cleared and does not
follow you to another computer. A backup is specific to one radio; keep it private.
Where the radio can say who it is before it is written (the chip ID of a C62, the USB
serial number of an STM32 radio), a backup of another radio is refused. A backup of a
simulated radio says so in `backup.json` and is only written to a simulated radio.

The backup step starts by finding out which radio is connected. When this browser
already holds a complete backup of that radio, the page says so and does not read it
again; a new one can still be taken on request. The radio is told apart by its chip ID
(C62), its unique ID (TYT radios) or its USB serial number (Module 17, CS7000-M17). The
others are read each time: for the CS7000-M17 Plus's serial number and the calibration
fingerprint of the RT-4D and RT-950 Pro it is not yet confirmed that two radios never
share one, and the GD-77 and DM-1801 give theirs only at the end of their one-minute
read.

The page calls a radio's two states flashing mode and normal mode, whatever its maker
calls them.

While the page reads or writes a radio it shows a moving bar, what it is doing with
amounts and a clock (a C62 backup is about ten minutes), the radio's last message, and a
console that can be opened to follow every step.

After a flash the page asks whether the radio started OpenRTX, and a failed flash or
backup offers "Report this". Either opens the project's issue tracker with a report
filled in (radio model, firmware, browser, the page's build, the end of the log) for the
person to read and send; a "Copy report" button gives the same text to take elsewhere.
The page sends nothing by itself, and a report holds no radio ID and nothing out of a
backup. Once a radio is marked as checked on hardware the page stops asking for
successes and only offers to report a problem.

In-browser flashing needs Chrome or Edge on a computer. Firefox and Safari get the
downloads and instructions.

## From a terminal

The same steps without a browser, run straight from this repository. Nothing is
published to npm:

    npx github:turnrye/openrtx-web-flasher radios
    npx github:turnrye/openrtx-web-flasher backup c62 --port /dev/ttyUSB0
    npx github:turnrye/openrtx-web-flasher flash c62 588 --port /dev/ttyUSB0

npm 12 does not fetch git addresses unless told to: `npx --allow-git=all github:…`.
The first run takes a little longer, because npm builds the program from the source.

| Command                    | What it does                                         |
| -------------------------- | ---------------------------------------------------- |
| `radios [radio]`           | the radios, or what one of them needs                |
| `firmware`                 | the releases and the development build               |
| `fetch <radio> <firmware>` | saves a radio's firmware files                       |
| `backup <radio>`           | reads the radio into a backup zip, the page's format |
| `flash <radio> <firmware>` | writes firmware, or a backup zip, to the radio       |
| `ports`                    | the serial ports, for `--port` (RT-4D, RT-950, C62)  |
| `setup`                    | on Linux, lets you reach radios without sudo, once   |
| `id5100 <action>`          | the Icom ID-5100 (experimental): see below           |

`<firmware>` is `release`, a past release (`v0.4.5`), `master` (the development build), a
pull request number, a branch, `owner:branch` for a fork, or a file: firmware, a CI zip,
or a backup zip to restore. Node is not held to a browser's rules, so all of it is
downloaded for you. Listing and release files need no login. GitHub gives CI builds to
logged-in users only: with `GITHUB_TOKEN` set they come from GitHub, without it through
nightly.link.

- It runs the page's flashers, readers, catalogue and backup format, and keeps its
  safeguards. It asks before it writes (`--yes` skips that), and a radio in the wrong
  mode or a file for another radio is refused before anything is sent.
- **Checked on three real radios so far, for flashing: the CS7000-M17 Plus, the
  MD-9600 and the MD-UV390.** The radios marked as checked on the page were checked from Chrome; the
  command line reaches them through other USB, serial and HID libraries. So everything
  else, backing up the MD-9600 included, asks for `--experimental` until someone runs
  the bench check with it.
- `backup` stops early when `--out` already holds a backup of the radio that is
  connected, as the page does and for the same radios; `--again` reads it anyway.
- `--sim` runs any command against the simulated radios, as `?sim=1` does on the page.
- It speaks the language of the terminal (`LANGUAGE`, `LC_ALL`, `LC_MESSAGES`, `LANG`;
  where none is set, as on Windows, the system's language). `--lang fr` chooses one;
  see [Languages](#languages).
- The C62 runs LISTENAI's own release of cskburn, the same commit the page compiles to
  WebAssembly. It is downloaded once and checked against `vendor.json`; `--cskburn`
  names another one. There are builds for Linux and macOS (x64, arm64) and Windows x64.
- On Windows a USB radio needs the WinUSB driver (Zadig). On Linux, run `setup` once;
  [Linux: one setup, then no sudo](#linux-one-setup-then-no-sudo) says what it does and
  why. On macOS the CS7000-M17 Plus in robot mode needs `sudo` in front of the command,
  because macOS keeps USB drives to itself.

The Icom ID-5100 has a command of its own, as on the page it has a step of its own.
`id5100 versions` reads its four firmware versions through Icom's update service;
`install`, `flash-main`, `flash-head`, `restore-stock`, `backup`, `restore-backup` and
`eeinit` handle firmware and EEPROM. The MAIN loader check and version query have passed
on one real radio; firmware writes, head flashing and EEPROM operations remain untested
on hardware. Icom's updater is downloaded from Icom when it is needed.
[docs/id5100.md](docs/id5100.md) has the commands, cables and steps.

### Linux: one setup, then no sudo

**Why anything is needed.** When a radio in flashing mode is plugged in, Linux makes a
device file for it, such as `/dev/bus/usb/005/004`, owned by root:

    $ ls -l /dev/bus/usb/005/004
    crw-rw-r-- 1 root root 189, 515 Nov 26 07:15 /dev/bus/usb/005/004

Everyone may read it (`r`), which is enough for `lsusb` to show the radio, but only root
may write to it, and a flasher has to. Without access the tool says so: "The Connect
Systems CS7000-M17 Plus is connected, but this user may not open it".

**Two ways round it.** Run the tool as root every time (`sudo`), or tell Linux once that
the person at the computer may use these particular devices. This tool does the second,
as the dfu-util and hackrf packages do with the rule files they install:

- It needs root once, to put one text file in place. From then on the tool runs as you.
  With `sudo` every flash would run Node, npm and code just downloaded from GitHub as root.
- `sudo npx …` does not work as typed anyway: `sudo` replaces `PATH` with its own, so a
  Node installed with nvm, and `npx` with it, cannot be found; it also drops
  `GITHUB_TOKEN`.

**The rule file.** udev is the part of Linux that makes those device files, and it
reads rules from `/etc/udev/rules.d/` to decide who gets them. `setup` writes one file,
`/etc/udev/rules.d/70-openrtx-flasher.rules`. `setup --print` shows it; one of its lines:

    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="0483", ATTR{idProduct}=="5720", TAG+="uaccess"

- The left part picks the device: a USB device with vendor ID 0483 and product ID 5720,
  the CS7000-M17 Plus in robot mode (`lsusb` shows the same pair as `0483:5720`). There is
  one line for each bootloader the flashers talk to, made from the same list the tool
  uses to find them. The GD-77's line matches `hidraw`, the device file of a USB HID
  device, because node-hid opens that instead.
- `TAG+="uaccess"` says who gets it: whoever is logged in at this computer, for as long
  as they are. systemd gives that person access when they log in and takes it back when
  they leave, so it is not given to other users or to someone logged in over SSH. Several
  of these IDs are ST's and are used by other devices too; this keeps that to the person
  at the keyboard.
- The 70 matters. udev reads the files in order, and systemd's own
  `73-seat-late.rules` is what turns the tag into access. A file numbered after it, such
  as a `99-…` one, adds the tag too late and nothing happens, without a warning.

**Doing it.**

    npx github:turnrye/openrtx-web-flasher setup

It shows the file and the three commands, and runs them when you say yes; `sudo` asks
for your password:

    sudo install -m 0644 <the file> /etc/udev/rules.d/70-openrtx-flasher.rules
    sudo udevadm control --reload
    sudo udevadm trigger --action=change --subsystem-match=usb --subsystem-match=hidraw

`install` copies the file into place, readable by everyone and writable by root.
`udevadm control --reload` makes udev read its rules again. `udevadm trigger` replays the
rules for USB and HID devices already plugged in, so a radio connected now is covered
without unplugging it. `flash` and `backup` offer the same when they meet a radio they
may not open, and look for it again afterwards. Without a terminal to ask in, or when
you say no, the tool prints the commands and changes nothing. To do it by hand:

    npx github:turnrye/openrtx-web-flasher setup --print | sudo tee /etc/udev/rules.d/70-openrtx-flasher.rules
    sudo udevadm control --reload
    sudo udevadm trigger --action=change --subsystem-match=usb --subsystem-match=hidraw

**Seeing that it worked.** Put the radio in flashing mode and find its device file with
`lsusb` (bus 005, device 004 is `/dev/bus/usb/005/004`):

    $ lsusb | grep 0483:5720
    Bus 005 Device 004: ID 0483:5720 STMicroelectronics Mass Storage Device
    $ udevadm info /dev/bus/usb/005/004 | grep CURRENT_TAGS
    E: CURRENT_TAGS=:uaccess:
    $ getfacl -p /dev/bus/usb/005/004 | grep '^user:'
    user::rw-
    user:you:rw-

`uaccess` among the tags (there may be others) is the rule matching. The `user:you:rw-` line is the result: an
access control list entry, added on top of the `root root` owner, that lets you read and
write the device. `ls -l` hints at it with a `+` after the permissions.

**Undoing it.**

    sudo rm /etc/udev/rules.d/70-openrtx-flasher.rules
    sudo udevadm control --reload

Devices plugged in afterwards are root's alone again. `setup` says when the file is
there and current, and replaces one from an older version of the tool.

**When it is not enough.** Over SSH, or on a system without systemd-logind, nobody is
"at the computer", so `uaccess` gives access to nobody. The tool then says the file is
installed and the radio still refused, and prints the one command that does work: the
same command under `sudo`, with the full paths of Node and of the program, so neither
`PATH` nor nvm matters.

**Radios on a serial cable** (RT-4D, RT-950 Pro, C62) need none of this. They use a
serial port such as `/dev/ttyUSB0`, which Linux gives to the `dialout` group: if
`ports` lists the port but opening it is refused, add yourself with
`sudo usermod -aG dialout $USER`, then log out and back in.

## Develop

    npm ci
    npm run vendor      # fetch and build the pinned third-party parts (see below)
    npm run mirror      # copy firmware from GitHub into public/firmware (optional)
    npm run dev         # http://localhost:4321; add ?sim=1 for simulated radios
    npm run check       # format, lint, types and unit tests: what CI enforces
    npm run i18n        # after changing any text: update locales/ (see Languages)
    SITE_BASE=/sub/path/ npm run build && npm run e2e    # browser tests against the built site
    npm run cli -- radios           # the command line, as `npm ci` last built it

The pages are built by [Astro](https://astro.build) (`astro.config.ts`, `site/pages/`);
the flasher is a Preact app on the first of them. Components come from
[daisyUI](https://daisyui.com) on Tailwind CSS, themed once in `site/styles/theme.css`
with the OpenRTX palette, the same look as the OpenRTX website. Astro writes absolute
links, so a build is made for the path it will be served under (`SITE_BASE`;
[docs/hosting.md](docs/hosting.md)).

`?sim=1` swaps real devices for simulated ones, so the whole flow can be tried without
a radio. `?sim=fail` simulates radios that do not answer, `?sim=protected` STM32 radios
that refuse to be read, `?sim=wrongmode` radios in the wrong state for what is asked,
`?sim=slow` radios that take their time, to watch the progress display and the console.

`ci/build.sh` is the whole pipeline and what both CI workflows run. A change is refused
when Prettier, ESLint (type-aware), stylelint, shellcheck, the TypeScript compiler, a
unit test or a browser test objects. `npm run format` fixes formatting.

## Languages

The page and the command line are in English, Spanish, French, Japanese and Simplified
Chinese. The translations other than English were written by a machine and have not been
checked by people who speak the language and know radios: corrections are welcome.

**On the site** every page exists once per language: English at the top, the others each
in a folder (`/fr/`, `/es/`, `/ja/`, `/zh-hans/`).

- The plain address goes by the browser's languages (`navigator.languages`, in their
  order): a French browser that opens the flasher lands on `/fr/`.
- The language menu in the header, or `?lang=fr` at the end of any address of the site,
  chooses a language. The choice is remembered in that browser and wins over the
  browser's own languages from then on. `?lang=en` goes back to English.
- An address that names a language (`…/ja/radios/`) is shown in that language whatever
  the browser speaks, so a link can be given to someone in theirs.

**On the command line** the language is, in this order: `--lang <code>`, then the
terminal's (`LANGUAGE`, `LC_ALL`, `LC_MESSAGES`, `LANG`), then the system's, then English:

    npx github:turnrye/openrtx-web-flasher --lang ja radios
    LANG=es_ES.UTF-8 npx github:turnrye/openrtx-web-flasher radios

Left in English everywhere: the console's lines while a radio is read or written and the
report a person can send, because both are read by the people who maintain the flasher;
the licence texts; `radios.json`; and the documents in `docs/`.

### How a text gets translated

The English in the source is the text itself, as in gettext: `t('Choose a file')`
(`src/i18n/index.ts` has the functions and the rules). `npm run i18n` collects every such
text into `locales/messages.pot` and brings each language's `locales/<code>.po` in line
with it: new texts are added without a translation, and show in English until they have
one. CI refuses a change that leaves those files out of date (`npm run i18n:check`), a
translation that lost a placeholder or a tag (`scripts/po.test.mjs`), and nothing else:
an untranslated text is not an error.

The PO files are the only copy of a translation. The builds read them directly
(`scripts/vite-po.mjs`); the page downloads the catalogue of its own language only, and
the command line carries all of them.

- A text with values: `t('Reading {radio}', { radio })`. Plurals and choices are written
  inside the text, in ICU MessageFormat:
  `{n, plural, one {# line} other {# lines}}`. A language uses the plural cases it has
  (`other` alone in Japanese and Chinese).
- A text with links or emphasis keeps its tags, `See <a>the notes</a>.`, and a
  translation moves them with the words.
- `tc('button', 'Flash')` tells the same English apart where it needs two translations.
- `// i18n: …` on the line above a call is a note for the translators.
- Tables built before the language is known mark their texts with `msg()`, and whoever
  shows one passes it to `t()`.

### A new language, and Weblate

1. Copy `locales/messages.pot` to `locales/<code>.po` (gettext's spelling: `pt_BR`,
   `de`) and give its header a `Language:` line.
2. Add the language to `LOCALES` in `src/i18n/locales.ts`, and its file to
   `src/i18n/catalogs.ts` and `src/i18n/browser.ts`.
3. Translate. `npm run check` says what is wrong with the file, if anything.

The files are plain gettext PO, so [Weblate](https://weblate.org) can host the
translation as they are: one component, file format "gettext PO file", file mask
`locales/*.po`, template for new translations `locales/messages.pot`, and the
translation flag `icu-message-format` so that it checks placeholders and plurals the way
the flasher reads them. Weblate's own "update PO files to match POT (msgmerge)" add-on
should stay off: `npm run i18n` does that, and writes the files the way CI expects.

## Third-party parts

Nothing from elsewhere is committed. `vendor.json` pins each piece to a commit and, for
single files, a SHA-256; `npm run vendor` fetches them, refuses anything that does not
match, and builds what needs building into `public/` (not in git):

- **cskburn** (LISTENAI, Apache-2.0), compiled to WebAssembly with a pinned Emscripten.
  The only code added is the serial layer in `tools/cskburn-wasm/`.
- **The device mock-ups** by Joshua Murphy (ranguli, VO1RFX), GPL-3.0: the CS7000 and
  MD-380 drawings. The other radios are drawn by `scripts/art.mjs` in the same manner.
- **The OpenRTX logo** and two **screenshots of the OpenRTX UI** for the drawings'
  screens.
- **shellcheck**, the one checker that is not an npm package.
- **cskburn as LISTENAI releases it**, for the command line. It is not part of the build:
  the command line downloads it into the cache the first time a C62 is flashed.
- **Icom's ID-5100 updater**, for the command line: the stock firmware and Icom's RAM
  flashers come out of it. It is not part of the build: the command line downloads it from
  Icom, once the person has agreed to Icom's terms, and checks it against `vendor.json`.

The command line's three device libraries (`usb`, `serialport`, `node-hid`) are optional
npm packages. The page does not use them, and a computer they cannot be installed on
still builds and tests everything.

Downloads are kept in a per-user cache, `~/.cache/openrtx-web-flasher` (or `$ORTX_CACHE`),
shared by every clone and worktree. Once a pin has been fetched, building needs no
network for it: the first cskburn build downloads Emscripten (about 1.8 GB unpacked),
later ones reuse the compiled result. The firmware mirror caches its downloads the same
way, retries, and falls back to the last good copy with a warning when GitHub cannot be
reached (`ci/test-mirror-cache.sh` checks that). CI restores the same cache between
runs. Deleting the cache only costs a download.

npm packages are pinned by `package-lock.json`, CI actions by commit. `vendor.json` also
records which upstream files the ported flashers were written from. To move a pin,
change it and run `npm run vendor -- --update`.

## Layout

    src/radios.ts        the radios: files, flashing mode, fallback tool, and which flashing method
    src/drivers/         one driver per flashing method: device, backup, flasher, reader, simulated radio
    src/coverage.ts      what a backup holds of each radio, memory by memory, and the gaps
    src/firmware/        builds: bundled manifest, GitHub lookup, zips, the firmware choice in the address
    src/flash/           one flasher per bootloader protocol
    src/backup/          readers through the original firmware, the backup zip, the browser store
    src/feedback.ts      the report a user can send
    src/i18n/            languages: the translate functions, the language list, catalogue loading
    locales/             the translations: messages.pot and one .po file per language
    src/sim/             simulated radios, used by tests and ?sim=1
    src/ui/              the flasher's page
    src/radios-json.ts   radios.json, the radios for other sites
    astro.config.ts      the site: its base path
    site/pages/          the flasher, the radios, what a backup keeps, credits (each once per language), radios.json
    site/i18n.ts         the site's pages in every language
    site/layouts/        the header and footer every page has
    site/components/     the radios table, the backup gaps, the licences tables
    site/styles/         the one stylesheet: Tailwind, daisyUI and the OpenRTX palette
    cli/                 the command line: devices, firmware and cskburn for Node
    tests/e2e/           browser tests against the simulated radios
    scripts/             vendor step, drawings, firmware mirror, screenshots, text extraction and PO files
    ci/                  build, test and publish scripts shared by both forges
    tools/cskburn-wasm/  the serial layer cskburn is compiled with
    docs/                hosting, QA, bench notes, the bench record, backup coverage, photo plans
    vendor.json          what comes from elsewhere, and at which version

## Hosting

The build is a folder of static files, made for the path it is served under. See
[docs/hosting.md](docs/hosting.md) for GitHub Pages, Forgejo with git-pages, and any
other static host.

## For other sites: radios.json

Every build writes `radios.json` at the top of the site: each radio the flasher knows,
in catalogue order, with its names and makers, whether the newest release has firmware
for it (`inRelease`), what it needs for M17, and where its drawing and its flasher link
are, relative to `flasher`. The OpenRTX website builds its list of supported radios from
it. `src/radios-json.ts` has the shape; a change that breaks a reader raises `version`.

## Credits and licences

GPL-3.0-or-later. The published site lists what it ships and under which licence on its
"Licences and credits" page; the texts are in `LICENSES/`. `vendor.json` records the
upstream revision each port was written from.

Ported from or built on other people's work:

- TYT flasher: ported from [radio_tool](https://github.com/v0l/radio_tool) by v0l
  (GPL-3.0-or-later).
- GD-77 and DM-1801 flasher: ported from the GD-77 firmware uploader by Roger Clark
  VK3KYY, as carried in OpenRTX's `scripts/gd-77_firmware_loader.py` (GPL-2.0-or-later,
  used here under version 3 or later). Test files are built the way OpenRTX's
  `bin2sgl.py` by Kai Ludwig DG4KLU does (BSD-3-Clause).
- RT-4D flasher: ported from
  [RT-4D-python-flasher](https://github.com/fagci/RT-4D-python-flasher) by Mikhail Yudin
  (GPL-3.0).
- CS7000-M17 Plus robot mode (command line): the bootloader protocol and its table from
  imostlylurk's [cs7000plus_flasher](https://github.com/imostlylurk/cs7000plus_flasher)
  (Apache-2.0).
- RT-950 Pro flasher: follows the bootloader protocol in `scripts/rt950_flash.py` of
  Marko13's [RT-950 Pro port of OpenRTX](https://github.com/Marko13-dev/OpenRTX/tree/rt950pro)
  (GPL-3.0-or-later).
- Icom ID-5100 flasher (command line): Icom's update protocol, worked out from Icom's
  own updater and its loaders, and run against them in an emulator.
- USB DFU: written from the DFU 1.1 specification and ST's AN3156, with two ideas from
  [webdfu](https://github.com/devanlai/webdfu) (ISC).
- C62 flasher: [cskburn](https://github.com/LISTENAI/cskburn) by LISTENAI (Apache-2.0),
  compiled to WebAssembly unchanged, including its burner images.
- TYT backup: ported from [RadioFoundry](https://github.com/RadioFoundry/RadioFoundry)
  (MIT), which measured it on an MD-9600; codeplug ranges from
  [dmrconfig](https://github.com/sergev/dmrconfig) (BSD-3-Clause) and
  [qdmr](https://github.com/hmatuschek/qdmr) (GPL-3.0-or-later).
- GD-77 and DM-1801 backup: the programming protocol as dmrconfig and qdmr speak it.
- RT-4D backup: the read command of DualTachyon's
  [rt-4d-spiflash-cli](https://github.com/DualTachyon/rt-4d-spiflash-cli) (Apache-2.0).
- RT-950 Pro backup: ported from the read path of `cps_flash.py` in Hertzz58's
  [Radtel-RT950-Pro-Firmware](https://github.com/Hertzz58/Radtel-RT950-Pro-Firmware)
  (GPL-3.0).
- Radio drawings: [openrtx-device-mockups](https://github.com/ranguli/openrtx-device-mockups)
  by Joshua Murphy (GPL-3.0) for the CS7000 and MD-380; the rest follow his style.
- Ubuntu and Ubuntu Mono fonts (Ubuntu Font Licence 1.0), VT323 (SIL Open Font
  License 1.1). OpenRTX logo from the OpenRTX website.
- Colours from the OpenRTX UI toolkit's Standard theme.
