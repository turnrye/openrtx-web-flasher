#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Runs dump.py against a simulated dumper on a pseudo-terminal: the protocol of
dumper.c over random memories, with one corrupted frame to check the retry, then
once with a frame that reads differently on the second pass and once with the
bootloader's flash execute-only.

Usage: test_dump.py"""
import json
import os
import pty
import random
import subprocess
import sys
import tempfile
import threading
import tty
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))


class FakeDumper(threading.Thread):
    def __init__(self, fd, flaky, xacc):
        super().__init__(daemon=True)
        rng = random.Random(77)
        self.fd = fd
        self.mem = {
            "m": bytes(rng.getrandbits(8) for _ in range(0x80000)),
            "e": bytes(rng.getrandbits(8) for _ in range(0x10000)),
            "x": bytes(rng.getrandbits(8) for _ in range(0x100000)),
        }
        self.corrupt_once = ("x", 0x5000)
        self.flaky = flaky
        self.xacc = xacc
        self.reads = {}

    def send(self, b):
        while b:
            b = b[os.write(self.fd, b):]

    def run(self):
        buf = b""
        while True:
            try:
                buf += os.read(self.fd, 256)
            except OSError:
                return
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                self.handle(line.strip().decode())

    def handle(self, line):
        if not line:
            return
        c, args = line[0], line[1:].split()
        if c == "p":
            self.send(b"DMP1 GD-77\r\n")
        elif c == "i":
            self.send(b"25150480 0F0F0F0F 00000000 12345678 9ABCDEF0 "
                      b"11111111 22222222 " + self.xacc.encode() + b"\r\nOK\r\n")
        elif c == "j":
            self.send(b"EF4014\r\nOK\r\n")
        elif c in "mxe":
            addr, n = (int(a, 16) for a in args)
            if c == "m" and addr < 0x4000 and self.xacc != "F" * 16:
                self.send(b"ERR\r\n")  # segments 0 and 1 are execute-only
                return
            data = bytearray(self.mem[c][addr : addr + n])
            crc = zlib.crc32(data)
            key = (c, addr)
            self.reads[key] = self.reads.get(key, 0) + 1
            if key == self.corrupt_once and self.reads[key] == 1:
                data[7] ^= 0xFF  # sent damaged once; the CRC gives it away
            if self.flaky and key == ("e", 0x2000) and self.reads[key] == 2:
                data[0] ^= 1
                crc = zlib.crc32(data)  # consistent but different
            self.send(b"D" + bytes(data) + crc.to_bytes(4, "little") + b"OK\r\n")
        else:
            self.send(b"ERR\r\n")


def run(flaky, xacc="F" * 16):
    master, slave = pty.openpty()
    tty.setraw(slave)
    fake = FakeDumper(master, flaky, xacc)
    fake.start()
    with tempfile.TemporaryDirectory() as out:
        r = subprocess.run(
            [sys.executable, os.path.join(HERE, "dump.py"), os.ttyname(slave), out],
            capture_output=True, text=True, timeout=600)
        print(r.stdout, end="")
        manifest = json.load(open(os.path.join(out, "manifest.json")))
        for name, kind in (("program-memory.bin", "m"), ("eeprom.bin", "e"),
                           ("memory-chip.bin", "x")):
            got = open(os.path.join(out, name), "rb").read()
            want = fake.mem[kind]
            if kind == "m" and xacc != "F" * 16:
                assert got[:0x4000] == b"\xff" * 0x4000
                got, want = got[0x4000:], want[0x4000:]
            assert got == want, name
        assert fake.reads[fake.corrupt_once] == 3, "the bad frame was read again"
        if xacc != "F" * 16:
            pm = manifest["regions"]["program-memory.bin"]
            assert r.returncode == 1 and not pm["complete"]
            assert pm["execute_only"] == ["%X" % a for a in range(0, 0x4000, 0x1000)]
        elif flaky:
            assert r.returncode == 1
            assert manifest["regions"]["eeprom.bin"]["differs"] == ["2000"]
        else:
            assert r.returncode == 0, r.stderr
            assert all(v["complete"] for v in manifest["regions"].values())
    os.close(master)
    os.close(slave)


if __name__ == "__main__":
    run(flaky=False)
    run(flaky=True)
    run(flaky=False, xacc="FFFFFFFFFFFFFFFC")  # XACCL0 bits 0, 1: 0x0-0x3FFF
    print("test_dump.py: all three runs passed")
