# GD-77 / DM-1801 dumper

A read-only firmware of about 4 KB that backs up a Radioddity GD-77 or Baofeng DM-1801 completely: the whole
512 KiB program memory (the bootloader included), the 64 KiB EEPROM and the 1 MiB memory chip, with the chip's
unique ID. It closes the three "needs a dumper" rows of these radios in
[backup-coverage.md](../../docs/backup-coverage.md), as [dumper.md](../../docs/dumper.md) plans it. `dump.py` is
the bench host.

Run on one GD-77 (2026-12-04, Linux); not yet on a DM-1801, Windows or macOS. The host is also tested against a
simulator (`test_dump.py`).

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
2. Put the radio in flashing mode and load the dumper. The command line takes only a file named like OpenRTX's, so
   copy it first: `cp build/dumper-gd77.sgl openrtx_gd77_dumper.sgl`, then
   `openrtx-flasher flash gd77 openrtx_gd77_dumper.sgl --experimental` (`dm1801` for the DM-1801), or OpenRTX's
   `scripts/gd-77_firmware_loader.py -f build/dumper-gd77.sgl -m GD-77`.
3. Switch the radio off, then on without holding any keys. The green LED lights and a serial port appears
   (`/dev/ttyACM0` on Linux).
4. `python3 dump.py /dev/ttyACM0 gd77-dump/`. Every region is read twice in 4 KiB frames; each frame is checked
   against the dumper's CRC-32 and read again on a mismatch, and the two passes must agree. It writes
   `program-memory.bin`, `eeprom.bin`, `memory-chip.bin` and `manifest.json`, and exits 1 if anything differs.
5. The way back: flash OpenRTX, or the manufacturer's firmware file, through the bootloader as usual.

## Measured on a radio (2026-12-04, GD-77, stock V4.03.09, Linux)

- Loaded with the command line; it enumerated as "OpenRTX Radio dumper" (cdc_acm) on the first start.
- `i`: SDID 22001E98; XACC all F, so no segment is execute-only and the whole program memory was read.
- `j`: 684014, a Boya BY25Q80 (1 MiB), not a Winbond part.
- Full dump, both passes equal, no frame read again: program memory 6.5 s, EEPROM 45 s, memory chip 108 s;
  160 s in all. The core clock the bootloader leaves is slower than 120 MHz.
- Checked against the normal-mode backup taken just before:
  - the calibration the firmware gives at programming address 0x7C00 is the memory chip at 0x8F000, byte for
    byte (copies also at 0x50100 and 0x6D000);
  - programming addresses 0x0080 to 0x7BFF and 0x8000 to 0xAFFF are the EEPROM at the same addresses;
  - programming addresses 0x10000 to 0x1EE9F are the memory chip at 0x80000; 0xC000 to 0xFFFF are the memory
    chip at 0x1C100 (a second copy at 0x5C500).
- Program memory: the bootloader is 0x0000 to 0x3FFF; after the dumper and the padding, 0x7B001 to 0x7B003
  hold three bytes the bootloader writes after an image (`4A 94 20`, not from the stock image), and 0x7F800 to
  0x7F823 hold 36 bytes that the erase did not touch.
- The stock V4.3.9 image, decrypted from Radioddity's `.sgl`, runs from 0x4000 to 0x7C800, past the 0x7B001
  the dumper's image reaches.

## Still to check

- Windows and macOS. The device class is 02 with no interface association descriptor, which Windows 10 usually
  binds to usbser; if it shows an unknown device instead, the descriptor needs the composite form (class EF/02/01
  and an IAD).
- A DM-1801: its swapped pins, and its calibration at 0x6F000 of the memory chip.
- The bit order assumed for XACC, on a radio that reports an execute-only segment; this GD-77 had none.
- Faster I2C and SPI: the EEPROM takes 45 s a pass at the clock the bootloader leaves, and the delays could be
  shortened now that the clock is known to be slow.
