#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Full backup of a GD-77 or DM-1801 through the dumper: the program memory, the
EEPROM and the memory chip, in 4 KiB frames, each checked against the dumper's
CRC-32 and read again on a mismatch, then a second pass over everything that must
give the same bytes.

Usage: dump.py <port> <out dir>

The dumper must be running: flashed through the bootloader, then the radio
switched on normally. It is a USB serial port (1fc9:0094), so no baud rate.
"""
import hashlib
import json
import os
import sys
import time
import zlib

import serial

FRAME = 0x1000
TRIES = 6
PROGRAM_MEMORY = 0x80000
EEPROM = 0x10000
# What the dumper overwrote: the bootloader writes the whole padded image from
# 0x4000 (bin2sgl pads to 0x77001 bytes for the GD-77, 0x78001 for the DM-1801)
WRITTEN_BY_BOOTLOADER = {"GD-77": (0x4000, 0x77001), "DM-1801": (0x4000, 0x78001)}


class Dumper:
    def __init__(self, port):
        self.s = serial.Serial(port, 115200, timeout=0.5)
        # The rest of a frame an earlier run walked away from, if any
        time.sleep(0.5)
        self.s.reset_input_buffer()

    def command(self, line, wait=0.5):
        """Sends a line and returns everything that came back within `wait`."""
        self.s.reset_input_buffer()
        self.s.write(line.encode() + b"\r\n")
        out = b""
        end = time.time() + wait
        while time.time() < end:
            out += self.s.read(self.s.in_waiting or 1)
            if out.endswith(b"OK\r\n") or out.endswith(b"ERR\r\n"):
                break
        return out

    def text(self, line):
        """A command answered by one line of text and OK."""
        reply = self.command(line).decode(errors="replace").split()
        if not reply or reply[-1] != "OK":
            raise RuntimeError("%r answered %r" % (line, reply))
        return reply[:-1]

    def frame(self, kind, addr, n):
        want = 1 + n + 4 + 4
        for attempt in range(TRIES):
            self.s.reset_input_buffer()
            self.s.write(b"%s %X %X\r\n" % (kind.encode(), addr, n))
            buf = b""
            end = time.time() + 5 + n / 2000  # the EEPROM gives ~10 KB/s
            while len(buf) < want and time.time() < end:
                if buf == b"E" or buf.startswith(b"ERR"):
                    break
                buf += self.s.read(want - len(buf))
            if len(buf) == want and buf[:1] == b"D" and buf[-4:] == b"OK\r\n":
                data = buf[1 : 1 + n]
                crc = int.from_bytes(buf[1 + n : 5 + n], "little")
                if zlib.crc32(data) == crc:
                    return data
            print("  again: %s %X (%d of %d bytes, try %d)"
                  % (kind, addr, len(buf), want, attempt + 1))
            time.sleep(0.3)
        raise RuntimeError("frame %s %X failed %d times" % (kind, addr, TRIES))

    def region(self, kind, size, skip=()):
        """Reads a region; frames starting in `skip` are filled with 0xFF."""
        out = bytearray()
        for addr in range(0, size, FRAME):
            n = min(FRAME, size - addr)
            out += b"\xff" * n if addr in skip else self.frame(kind, addr, n)
        return bytes(out)


def execute_only(xacc):
    """Start addresses of the frames in execute-only flash segments, which
    the dumper refuses: 64 segments of 8 KiB, XACCL0 (the last byte) holding
    segments 0 to 7, a 0 bit meaning execute-only."""
    raw = bytes.fromhex(xacc)
    seg_size = PROGRAM_MEMORY // 64
    segs = [seg for seg in range(64) if not raw[7 - seg // 8] >> (seg % 8) & 1]
    return {a for seg in segs
            for a in range(seg * seg_size, (seg + 1) * seg_size, FRAME)}


def memory_chip_size(jedec):
    """Bytes in the memory chip, from the capacity byte of its JEDEC ID."""
    capacity = int(jedec[4:6], 16)
    if not 0x10 <= capacity <= 0x19:
        raise RuntimeError("the memory chip answers JEDEC ID %s" % jedec)
    return 1 << capacity


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    port, out_dir = sys.argv[1], sys.argv[2]
    d = Dumper(port)

    banner = d.command("p").decode(errors="replace").split()
    if len(banner) != 2 or banner[0] != "DMP1":
        sys.exit("No dumper on %s (it answered %r)" % (port, banner))
    model = banner[1]
    info = d.text("i")
    xacc = info[7]
    hidden = execute_only(xacc)
    jedec = d.text("j")[0]
    regions = [
        ("program-memory.bin", "m", PROGRAM_MEMORY),
        ("eeprom.bin", "e", EEPROM),
        ("memory-chip.bin", "x", memory_chip_size(jedec)),
    ]
    print("%s, chip ID %s, memory chip %s" % (model, " ".join(info), jedec))

    os.makedirs(out_dir, exist_ok=True)
    manifest = {
        "model": model,
        "sim": dict(zip(["SDID", "FCFG1", "FCFG2", "UIDH", "UIDMH", "UIDML",
                         "UIDL"], info)),
        "xacc": xacc,
        "jedec": jedec,
        "frame": FRAME,
        "regions": {},
    }
    start = time.time()
    for name, kind, size in regions:
        t = time.time()
        skip = hidden if kind == "m" else set()
        first = d.region(kind, size, skip)
        second = d.region(kind, size, skip)
        bad = [a for a in range(0, size, FRAME)
               if first[a : a + FRAME] != second[a : a + FRAME]]
        with open(os.path.join(out_dir, name), "wb") as f:
            f.write(first)
        manifest["regions"][name] = {
            "size": size,
            "sha256": hashlib.sha256(first).hexdigest(),
            "crc32": "%08X" % zlib.crc32(first),
            "complete": not bad and not skip,
            "differs": ["%X" % a for a in bad],
        }
        if skip:
            manifest["regions"][name]["execute_only"] = [
                "%X" % a for a in sorted(skip)]
            print("  %d KiB of execute-only flash could not be read; it is "
                  "0xFF in the file" % (len(skip) * FRAME // 1024))
        print("%-20s %8d bytes in %5.1f s, CRC-32 %08X%s"
              % (name, size, time.time() - t, zlib.crc32(first),
                 "" if not bad else ", %d frames differ" % len(bad)))

    start_w, length_w = WRITTEN_BY_BOOTLOADER.get(model, (0x4000, 0))
    manifest["regions"]["program-memory.bin"]["dumper"] = {
        "start": "%X" % start_w,
        "end": "%X" % (start_w + length_w),
        "note": "the dumper and the padding the bootloader wrote with it, "
        "not the original firmware",
    }
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    whole = all(r["complete"] for r in manifest["regions"].values())
    print("%s in %.0f s" % ("whole" if whole else "INCOMPLETE",
                            time.time() - start))
    sys.exit(0 if whole else 1)


if __name__ == "__main__":
    main()
