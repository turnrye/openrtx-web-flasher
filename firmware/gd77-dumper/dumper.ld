/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * The dumper goes where the bootloader puts any firmware: 0x4000, after the
 * bootloader's 16 KiB (OpenRTX, platform/mcu/MK22FN512xxx12/linker_script.ld).
 * The initial stack pointer is the top of RAM, 0x20010000: OpenRTX notes that
 * the bootloader refuses to start an image whose stack is elsewhere.
 *
 * Data and the USB buffers live in SRAM_U (0x20000000), which every bus
 * master reaches, below the stack.
 */
ENTRY(reset)

MEMORY
{
    flash(rx) : ORIGIN = 0x4000,     LENGTH = 0x7B800
    ram(rwx)  : ORIGIN = 0x20000000, LENGTH = 64K
}

_stack_top = ORIGIN(ram) + LENGTH(ram);

SECTIONS
{
    .text :
    {
        KEEP(*(.vectors))
        *(.text*)
        *(.rodata*)
        . = ALIGN(4);
    } > flash

    _sidata = LOADADDR(.data);

    .data :
    {
        _sdata = .;
        *(.data*)
        . = ALIGN(4);
        _edata = .;
    } > ram AT > flash

    .bss (NOLOAD) :
    {
        _sbss = .;
        *(.bss*)
        *(COMMON)
        . = ALIGN(4);
        _ebss = .;
    } > ram

    /DISCARD/ : { *(.ARM.*) *(.comment) }
}
