#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Builds the dumper for the GD-77 and the DM-1801, and wraps each image as the
# encrypted .sgl the bootloader takes, with OpenRTX's scripts/bin2sgl.py.
#
# Usage: build.sh <path to OpenRTX's scripts/bin2sgl.py> [out dir]
# CROSS names the compiler prefix (default arm-none-eabi-).
set -eu

if [ $# -lt 1 ]; then
    echo "Usage: $0 <path to OpenRTX's scripts/bin2sgl.py> [out dir]" >&2
    exit 2
fi
BIN2SGL=$1
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${2:-$HERE/build}
CROSS=${CROSS:-arm-none-eabi-}

mkdir -p "$OUT"
for model in GD77 DM1801; do
    case $model in
    GD77) sgl=GD-77 name=gd77 ;;
    DM1801) sgl=DM-1801 name=dm1801 ;;
    esac
    "${CROSS}gcc" -mcpu=cortex-m4 -mthumb -Os -ffreestanding -nostdlib \
        -fno-pic -ffunction-sections -fdata-sections -Wall -Wextra -Werror \
        -DMODEL_$model -T "$HERE/dumper.ld" -Wl,--gc-sections \
        -o "$OUT/dumper-$name.elf" "$HERE/dumper.c" "$HERE/usb_cdc.c" -lgcc
    "${CROSS}objcopy" -O binary "$OUT/dumper-$name.elf" "$OUT/dumper-$name.bin"
    python3 "$BIN2SGL" --in "$OUT/dumper-$name.bin" \
        --out "$OUT/dumper-$name.sgl" --mode "$sgl"
    printf '%-8s %6d bytes  %s\n' "$sgl" \
        "$(wc -c <"$OUT/dumper-$name.bin")" "$OUT/dumper-$name.sgl"
done
