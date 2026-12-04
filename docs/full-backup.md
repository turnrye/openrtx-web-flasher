# Full backup

A design note for the backup that holds everything a radio's memories hold, not only
what its original firmware lets a computer read.

## Why OpenRTX, not a dumper

The first plan loaded a small dumper program per radio in place of the firmware, read
everything through it, then had the user flash OpenRTX. That meant a second firmware
per chip family to write, sign off and keep working, and a second flash of the radio.

OpenRTX already runs on these radios, already drives their memory chips, and already
speaks rtxlink over USB. So the read after the first one is done by OpenRTX itself: FMP
`Meminfo` lists the radio's memories (OpenRTX's `nvmTab`), FMP `Dump` reads one of them
as it is. The radio is flashed once, with the firmware the user came for.

What this gives up: the original firmware itself. OpenRTX overwrites it, and on the
MD-9600 nothing else can read it first. The way back is the closest original firmware
the user can find (the first read records the version the radio ran), then the memories
from this backup. The bootloader is never overwritten, so the radio can always be
flashed again.

## The sequence

`src/backup/full.ts`, run by the page ("Back up everything" in the backup step, which
flashes the build chosen in the firmware step) and by the command line
(`backup <radio> --full <firmware>`):

1. **Read** through the original firmware, as a backup without `--full` does. It is
   saved at once, as a backup on its own, before anything is flashed.
2. **Flash** the OpenRTX build named, with the radio's own flasher.
3. **Dump**: the user restarts the radio into OpenRTX. The flasher finds its serial port,
   switches it to frames (`ZT1;`), lists its memories and reads each one
   (`src/backup/openrtx.ts`), then restarts it (FMP `Reboot`).
4. **Save** one bundle, `…_full.zip`, with the parts of both reads.

`--from-openrtx` runs step 3 alone, for a radio that already runs such a build.

## What is read, per radio

| Radio          | Memory (Meminfo name)                   | Bytes | Checked against                       |
| -------------- | --------------------------------------- | ----- | ------------------------------------- |
| GD-77, DM-1801 | External flash                          | 1 MB  | a second read                         |
|                | EEPROM                                  | 64 KB | a second read                         |
| MD-9600        | External flash                          | 16 MB | the first read, which holds all of it |
|                | Cal. data 1, Cal. data 2, Hardware Info | 256   | a second read                         |

The MD-9600's security registers are its factory calibration as stored: the first read
only has the firmware's copy of it. The GD-77's first read has about 60 KB of the 1 MB
chip.

A memory is complete when both reads agree. Where they do not, the part is kept, marked
incomplete, with the 64 KB chunks that differ named. The bundle is `full` only when
every part is complete.

### Where OpenRTX writes before it can be read

- **MD-9600**: `eeep_init()` erases 0xFFB000–0xFFFFFF of the memory chip the first time
  it starts, for its own settings. The original firmware leaves that range blank, and
  the first read holds what was there: the comparison skips it, and the part says so.
- **GD-77, DM-1801**: OpenRTX writes its settings to the EEPROM (0xE000–0xF3FF) only when
  it saves them: on switching off, or after a setting changes. The user is told to leave
  the radio on its main screen until the read is done.

## Finding OpenRTX's port

OpenRTX enumerates as STMicroelectronics' virtual COM port, 0483:5740, on every radio,
and so does the CS7000. The command line takes the one port with those IDs; where there
is more than one it asks (interactive) or stops and asks for `--openrtx-port`
(non-interactive). It never guesses. The page filters Chrome's chooser to those IDs and
lets the user pick.

## What it needs from OpenRTX

FMP `Meminfo` and `Dump`, and rtxlink on the radio's USB port: the `feat/rtxlink-dump`
branch of OpenRTX, on top of the rtxlink v2 branch. A build without them answers
`Meminfo` with ENOTSUP, and the flasher says so.

`Meminfo` answers one 32-byte argument per memory: the name, NUL-padded to 24 bytes, then
the size and flags (bit 0: writable), little-endian. `Dump` takes the memory's index, an
offset and a length, answers the length, and sends the bytes in DAT blocks as `Read`
does.

## Not done yet

- A run on real radios. On the bench, with the radio's port named by its by-id path:

  ```sh
  openrtx-flasher backup gd77 --full openrtx_gd77_rtxlink-dump.sgl --out backups \
    --openrtx-port /dev/serial/by-id/usb-OpenRTX_…
  openrtx-flasher backup md9600 --full openrtx_md9600_rtxlink-dump.bin --out backups \
    --openrtx-port /dev/serial/by-id/usb-OpenRTX_…
  ```

  then flash the original firmware back and check the radio starts with its channels.

- Restore: writing the memories back needs FMP `Flash`, the write counterpart of `Dump`.
