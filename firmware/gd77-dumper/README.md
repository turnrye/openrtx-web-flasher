# GD-77 / DM-1801 dumper

A read-only firmware of about 4 KB that backs up a Radioddity GD-77 or Baofeng DM-1801 completely: the whole
512 KiB program memory (the bootloader included), the 64 KiB EEPROM and the 1 MiB memory chip, with the chip's
unique ID. It closes the three "needs a dumper" rows of these radios in
[backup-coverage.md](../../docs/backup-coverage.md), as [dumper.md](../../docs/dumper.md) plans it. `dump.py` is
the bench host.

**Not run on a radio yet.** It builds and the host is tested against a simulator (`test_dump.py`); the firmware
itself has not been on a GD-77 or a DM-1801.

## How it works

Neither the bootloader nor the original firmware's programming protocol reads the program memory, and the chip
is protected against a debugger. But code running on the chip reads its own flash. So the dumper is flashed
through the bootloader like any firmware (an encrypted `.sgl`, made with OpenRTX's `scripts/bin2sgl.py`), starts
when the radio is switched on normally, and sends everything over the radio's own USB as a serial port.

What that costs: the bootloader erases the whole firmware area (`F-ERASE`) and writes the padded image from
0x4000, so the original firmware is gone from the radio and from the dump between 0x4000 and 0x7B001 (GD-77) or
0x7C001 (DM-1801). Radioddity and Baofeng publish it. Read the radio through its original firmware first, as the
page does today; that backup is the record of the channels and settings as the firmware saw them.

The dumper never gives the flash controller a command; it only reads its execute-only access registers. The memory chip only ever gets the read (03), JEDEC ID (9F) and
release-from-power-down (AB) commands, over bit-banged SPI. The EEPROM only ever gets its address, then a read,
over bit-banged I2C. `m` refuses anything outside the program memory and RAM.

The two radios swap the memory chip's CS and MISO pins and move the green LED (OpenRTX,
`platform/targets/GDx/pinmap_GD77.h` and `pinmap_DM1801.h`), so each has its own image; the bootloader's model
handshake refuses the other's file. The green LED is on while the dumper runs, the red one lights during a read
and stays on for a moment if the dumper stops on a fault, before it restarts. The screen stays dark.

A flash segment the bootloader marked execute-only faults when read as data. `m` refuses any range that touches
one, `i` reports the eight execute-only access bytes, and `dump.py` skips those 8 KiB segments, fills them with
0xFF and lists them in the manifest, which then says the program memory is not whole.

## Protocol (USB serial, 1fc9:0094, no baud rate; numbers in hex)

| Command          | Answer                                                              |
| ---------------- | ------------------------------------------------------------------- |
| `p`              | `DMP1 GD-77` or `DMP1 DM-1801`                                      |
| `i`              | `SIM_SDID FCFG1 FCFG2 UIDH UIDMH UIDML UIDL XACC`, then `OK`        |
| `j`              | the memory chip's JEDEC ID (`EF4014` for the W25Q80), then `OK`     |
| `m <addr> <len>` | `D`, len bytes of program memory or RAM, CRC-32 little-endian, `OK` |
| `x <addr> <len>` | the same from the memory chip                                       |
| `e <addr> <len>` | the same from the EEPROM                                            |
| `b`              | `OK`, then restart                                                  |

`len` is at most 0x10000. A refused command, or an EEPROM that does not answer, gives `ERR`. The framing is the
RT-950 Pro reader's, so one host engine can serve both.

`XACC` is the 16 hex digits of XACCH3 to XACCL0; XACCL0 holds segments 0 to 7, and a 0 bit means execute-only.

USB uses NXP's vendor and product IDs, as OpenRTX's own serial port on these radios does; `p` tells the two apart.
The interface protocol is 0, not AT commands, so ModemManager leaves the port alone on Linux.

## Build

```sh
./build.sh <OpenRTX>/scripts/bin2sgl.py [out dir]      # CROSS=arm-none-eabi- by default
```

It builds `dumper-gd77.{elf,bin,sgl}` and `dumper-dm1801.{elf,bin,sgl}` in `build/`. Any arm-none-eabi GCC does;
the flasher does not build or ship the dumper yet, so no compiler is pinned for it as the RT-950 Pro reader's is.

## Use

1. Back up through the original firmware: `openrtx-flasher backup gd77` (or the page).
2. Put the radio in flashing mode and load the dumper: `openrtx-flasher flash gd77 build/dumper-gd77.sgl`
   (`dm1801` and `dumper-dm1801.sgl` for the DM-1801), or OpenRTX's
   `scripts/gd-77_firmware_loader.py -f build/dumper-gd77.sgl -m GD-77`.
3. Switch the radio off, then on without holding any keys. The green LED lights and a serial port appears
   (`/dev/ttyACM0` on Linux).
4. `python3 dump.py /dev/ttyACM0 gd77-dump/`. Every region is read twice in 4 KiB frames; each frame is checked
   against the dumper's CRC-32 and read again on a mismatch, and the two passes must agree. It writes
   `program-memory.bin`, `eeprom.bin`, `memory-chip.bin` and `manifest.json`, and exits 1 if anything differs.
5. The way back: flash OpenRTX, or the manufacturer's firmware file, through the bootloader as usual.

## What to check on the first radio

- That it enumerates at all, on Linux, Windows and macOS. The device class is 02 with no interface association
  descriptor, which Windows 10 usually binds to usbser; if it shows an unknown device instead, the descriptor needs
  the composite form (class EF/02/01 and an IAD).
- Whether `i` reports any execute-only segment (an XACC other than all F), and so whether the bit order assumed
  for XACC is right.
- The bootloader starts it: it has the stack at the top of RAM, as OpenRTX's images do.
- `j` gives `EF4014` (W25Q80) and `e 0 10` answers: the pins and the EEPROM address (0x50) come from OpenRTX.
- The first 0x4000 bytes of `program-memory.bin` are the bootloader, and 0x7B001 to 0x7FFFF, outside what the
  bootloader writes, may still hold something from the original firmware.
- The calibration at 0x8F000 (GD-77) or 0x6F000 (DM-1801) of `memory-chip.bin` matches what the page's
  normal-mode backup got at programming address 0x7C00, where the firmware gave it.
- Timing, not measured yet: the EEPROM runs at about 100 kHz, so roughly 6 s a pass, at a 120 MHz core clock.
  The delays are counted in loop turns, so a slower clock makes the I2C and SPI slower, not wrong.
