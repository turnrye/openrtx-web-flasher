// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * GD-77 / DM-1801 dumper: a read-only firmware that the radio's bootloader
 * installs in place of the original firmware (at 0x4000, as OpenRTX), and that
 * sends the whole program memory, the 64 KiB EEPROM and the 1 MiB memory chip
 * to the computer over a USB serial port. Commands, one per line, numbers in
 * hex:
 *   p                 -> "DMP1 <model>"
 *   i                 -> SDID, FCFG1, FCFG2, UIDH, UIDMH, UIDML, UIDL, then
 *                        the execute-only access bytes XACCH3..XACCL0
 *   j                 -> the memory chip's JEDEC ID
 *   m <addr> <len>    -> 'D', len bytes of program memory or RAM, CRC-32
 *                        (little-endian), "OK"
 *   x <addr> <len>    -> the same from the memory chip
 *   e <addr> <len>    -> the same from the EEPROM
 *   b                 -> restart
 * len is at most 0x10000. A refused command answers "ERR".
 *
 * Nothing here can write or erase any memory it reads: it never gives the
 * flash controller a command (it only reads its execute-only access
 * registers, to refuse reading a segment that would fault), the memory chip only ever gets the read (03), JEDEC
 * ID (9F) and release from power-down (AB) commands, and the EEPROM is only
 * sent its address followed by a read.
 *
 * Pins come from OpenRTX (platform/targets/GDx/pinmap_GD77.h and
 * pinmap_DM1801.h): the two radios swap the memory chip's CS and MISO and
 * move the green LED, so each gets its own build (-DMODEL_GD77 or
 * -DMODEL_DM1801).
 */
#include <stdint.h>
#include "usb_cdc.h"

#define REG16(a) (*(volatile uint16_t *)(a))
#define REG32(a) (*(volatile uint32_t *)(a))

#define SIM 0x40047000u
#define SIM_SDID REG32(SIM + 0x1024)
#define SIM_SCGC5 REG32(SIM + 0x1038)
#define SIM_FCFG1 REG32(SIM + 0x104C)
#define SIM_FCFG2 REG32(SIM + 0x1050)
#define SIM_UIDH REG32(SIM + 0x1054)
#define SIM_UIDMH REG32(SIM + 0x1058)
#define SIM_UIDML REG32(SIM + 0x105C)
#define SIM_UIDL REG32(SIM + 0x1060)
#define SCGC5_PORTA 0x0200u
#define SCGC5_PORTB 0x0400u
#define SCGC5_PORTC 0x0800u
#define SCGC5_PORTE 0x2000u

#define WDOG 0x40052000u
#define WDOG_STCTRLH REG16(WDOG + 0x0)
#define WDOG_REFRESH REG16(WDOG + 0xC)
#define WDOG_UNLOCK REG16(WDOG + 0xE)
#define STCTRLH_WDOGEN 0x0001u
#define STCTRLH_ALLOWUPDATE 0x0010u

#define FTFA 0x40020000u
#define FTFA_XACC(n) (*(volatile uint8_t *)(FTFA + 0x18 + (n)))
#define XACC_SEGMENT (FLASH_SIZE / 64)

#define SCB_VTOR REG32(0xE000ED08)
#define SCB_AIRCR REG32(0xE000ED0C)
#define SYST_CSR REG32(0xE000E010)

/* PORTx_PCRn: MUX in bits 10:8, pull enable and pull select (up) */
#define PORTA 0x40049000u
#define PORTB 0x4004A000u
#define PORTC 0x4004B000u
#define PORTE 0x4004D000u
#define PCR(port, n) REG32((port) + 4u * (n))
#define PCR_GPIO 0x0100u
#define PCR_PULLUP 0x0003u

/* GPIO: data out, set, clear, toggle, data in, direction */
#define PTA 0x400FF000u
#define PTB 0x400FF040u
#define PTC 0x400FF080u
#define PTE 0x400FF100u
#define PSOR(g) REG32((g) + 0x04)
#define PCOR(g) REG32((g) + 0x08)
#define PDIR(g) REG32((g) + 0x10)
#define PDDR(g) REG32((g) + 0x14)

/* Memory chip on bit-banged SPI: CLK PTE5, MOSI PTE4 on both radios */
#define SCK_PORT PORTE
#define SCK_GPIO PTE
#define SCK_PIN 5
#define MOSI_PORT PORTE
#define MOSI_GPIO PTE
#define MOSI_PIN 4
#if defined(MODEL_GD77)
#define MODEL "GD-77"
#define CS_PORT PORTA
#define CS_GPIO PTA
#define CS_PIN 19
#define MISO_PORT PORTE
#define MISO_GPIO PTE
#define MISO_PIN 6
#define GREEN_PORT PORTB
#define GREEN_GPIO PTB
#define GREEN_PIN 18
#elif defined(MODEL_DM1801)
#define MODEL "DM-1801"
#define CS_PORT PORTE
#define CS_GPIO PTE
#define CS_PIN 6
#define MISO_PORT PORTA
#define MISO_GPIO PTA
#define MISO_PIN 19
#define GREEN_PORT PORTA
#define GREEN_GPIO PTA
#define GREEN_PIN 17
#else
#error Build with -DMODEL_GD77 or -DMODEL_DM1801
#endif
#define RED_PORT PORTC
#define RED_GPIO PTC
#define RED_PIN 14

/* EEPROM (AT24C512, I2C address 0x50) on bit-banged I2C: SCL PTE24, SDA PTE25 */
#define SCL_PIN 24
#define SDA_PIN 25
#define EEPROM_WRITE 0xA0u
#define EEPROM_READ 0xA1u
#define EEPROM_SIZE 0x10000u

#define FLASH_SIZE 0x80000u
#define RAM_START 0x1FFF0000u
#define RAM_END 0x20010000u
#define MAX_LEN 0x10000u

enum spi_flash_command {
    SPI_READ = 0x03,
    SPI_JEDEC_ID = 0x9F,
    SPI_RELEASE_POWER_DOWN = 0xAB,
};

#define BIT(n) (1u << (n))

extern uint32_t _stack_top, _sidata, _sdata, _edata, _sbss, _ebss;
void reset(void);
void dumper_main(void);
static void fault(void);
static void nmi(void)
{
}

__attribute__((section(".vectors"), used)) const uint32_t vectors[16] = {
    (uint32_t)&_stack_top,
    (uint32_t)reset,
    (uint32_t)nmi,
    (uint32_t)fault, /* hard fault */
    (uint32_t)fault, /* memory management */
    (uint32_t)fault, /* bus fault */
    (uint32_t)fault, /* usage fault */
    0, 0, 0, 0,
    (uint32_t)fault, /* SVC */
    (uint32_t)fault, /* debug monitor */
    0,
    (uint32_t)fault, /* PendSV */
    (uint32_t)fault, /* SysTick */
};

/*
 * About a quarter of a microsecond per unit at 120 MHz. Nothing sets the core
 * clock, so it is whatever the bootloader left: a slower clock only stretches
 * the delays.
 */
static void delay(uint32_t n)
{
    for (volatile uint32_t d = 0; d < n; d++)
        if ((d & 0xFFFu) == 0)
            wdog_refresh();
}

/* A fault lights the red LED for a moment, then restarts the dumper */
static void fault(void)
{
    PSOR(RED_GPIO) = BIT(RED_PIN);
    delay(2000000);
    SCB_AIRCR = 0x05FA0004;
    for (;;)
        ;
}

static void wdog_disable(void)
{
    /*
     * Unlocking a watchdog whose ALLOWUPDATE is clear resets the chip, so
     * only unlock it when the bootloader left it updatable; otherwise
     * wdog_refresh() keeps it fed.
     */
    if (!(WDOG_STCTRLH & STCTRLH_ALLOWUPDATE))
        return;
    WDOG_UNLOCK = 0xC520;
    WDOG_UNLOCK = 0xD928;
    WDOG_STCTRLH = WDOG_STCTRLH & (uint16_t)~STCTRLH_WDOGEN;
}

void wdog_refresh(void)
{
    if (WDOG_STCTRLH & STCTRLH_WDOGEN) {
        WDOG_REFRESH = 0xA602;
        WDOG_REFRESH = 0xB480;
    }
}

static void gpio_output(uint32_t port, uint32_t gpio, uint32_t pin, int high)
{
    PCR(port, pin) = PCR_GPIO;
    if (high)
        PSOR(gpio) = BIT(pin);
    else
        PCOR(gpio) = BIT(pin);
    PDDR(gpio) |= BIT(pin);
}

static void gpio_input(uint32_t port, uint32_t gpio, uint32_t pin)
{
    PCR(port, pin) = PCR_GPIO | PCR_PULLUP;
    PDDR(gpio) &= ~BIT(pin);
}

/* SPI mode 0, bit-banged: MOSI set while SCK is low, MISO read on the rise */
static uint8_t spi(uint8_t out)
{
    uint8_t in = 0;

    for (int i = 7; i >= 0; i--) {
        if (out & BIT(i))
            PSOR(MOSI_GPIO) = BIT(MOSI_PIN);
        else
            PCOR(MOSI_GPIO) = BIT(MOSI_PIN);
        delay(1);
        PSOR(SCK_GPIO) = BIT(SCK_PIN);
        delay(1);
        in = (uint8_t)((in << 1) | ((PDIR(MISO_GPIO) & BIT(MISO_PIN)) ? 1 : 0));
        PCOR(SCK_GPIO) = BIT(SCK_PIN);
    }
    return in;
}

static void spi_begin(uint8_t command)
{
    PCOR(CS_GPIO) = BIT(CS_PIN);
    spi(command);
}

static void spi_end(void)
{
    PSOR(CS_GPIO) = BIT(CS_PIN);
}

static void spi_init(void)
{
    gpio_output(CS_PORT, CS_GPIO, CS_PIN, 1);
    gpio_output(SCK_PORT, SCK_GPIO, SCK_PIN, 0);
    gpio_output(MOSI_PORT, MOSI_GPIO, MOSI_PIN, 0);
    gpio_input(MISO_PORT, MISO_GPIO, MISO_PIN);

    /* The chip may have been left in deep power-down; tRES1 is 3 us */
    spi_begin(SPI_RELEASE_POWER_DOWN);
    spi_end();
    delay(100);
}

/*
 * I2C, bit-banged, open drain: a line is driven low by making it an output
 * (its data bit stays 0) and released by making it an input. The board has
 * pull-ups, as the hardware I2C OpenRTX uses on the same pins needs them.
 */
#define I2C_HALF 20 /* about 5 us at 120 MHz: 100 kHz */

static void line_low(uint32_t pin)
{
    PDDR(PTE) |= BIT(pin);
}

static void line_release(uint32_t pin)
{
    PDDR(PTE) &= ~BIT(pin);
}

static int sda_high(void)
{
    return (PDIR(PTE) & BIT(SDA_PIN)) != 0;
}

static void i2c_start(void)
{
    line_release(SDA_PIN);
    line_release(SCL_PIN);
    delay(I2C_HALF);
    line_low(SDA_PIN);
    delay(I2C_HALF);
    line_low(SCL_PIN);
}

static void i2c_stop(void)
{
    line_low(SDA_PIN);
    delay(I2C_HALF);
    line_release(SCL_PIN);
    delay(I2C_HALF);
    line_release(SDA_PIN);
    delay(I2C_HALF);
}

/* Sends a byte; true when the device acknowledged it */
static int i2c_write(uint8_t b)
{
    for (int i = 7; i >= 0; i--) {
        if (b & BIT(i))
            line_release(SDA_PIN);
        else
            line_low(SDA_PIN);
        delay(I2C_HALF);
        line_release(SCL_PIN);
        delay(I2C_HALF);
        line_low(SCL_PIN);
    }
    line_release(SDA_PIN);
    delay(I2C_HALF);
    line_release(SCL_PIN);
    delay(I2C_HALF);
    int ack = !sda_high();
    line_low(SCL_PIN);
    return ack;
}

static uint8_t i2c_read(int ack)
{
    uint8_t b = 0;

    line_release(SDA_PIN);
    for (int i = 0; i < 8; i++) {
        delay(I2C_HALF);
        line_release(SCL_PIN);
        delay(I2C_HALF);
        b = (uint8_t)((b << 1) | (sda_high() ? 1 : 0));
        line_low(SCL_PIN);
    }
    if (ack)
        line_low(SDA_PIN);
    delay(I2C_HALF);
    line_release(SCL_PIN);
    delay(I2C_HALF);
    line_low(SCL_PIN);
    line_release(SDA_PIN);
    return b;
}

static void i2c_init(void)
{
    PCR(PORTE, SCL_PIN) = PCR_GPIO | PCR_PULLUP;
    PCR(PORTE, SDA_PIN) = PCR_GPIO | PCR_PULLUP;
    PCOR(PTE) = BIT(SCL_PIN) | BIT(SDA_PIN);
    line_release(SDA_PIN);
    line_release(SCL_PIN);

    /* Clock out whatever transfer a device was left in, then stop */
    for (int i = 0; i < 9; i++) {
        delay(I2C_HALF);
        line_low(SCL_PIN);
        delay(I2C_HALF);
        line_release(SCL_PIN);
    }
    i2c_stop();
}

/* Sets the EEPROM's address pointer and turns the bus round for reading */
static int eeprom_begin(uint32_t addr)
{
    i2c_start();
    if (!i2c_write(EEPROM_WRITE) || !i2c_write((uint8_t)(addr >> 8)) ||
        !i2c_write((uint8_t)addr)) {
        i2c_stop();
        return -1;
    }
    i2c_start();
    if (!i2c_write(EEPROM_READ)) {
        i2c_stop();
        return -1;
    }
    return 0;
}

static uint32_t crc_step(uint32_t crc, uint8_t b)
{
    crc ^= b;
    for (int k = 0; k < 8; k++)
        crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    return crc;
}

static void put_hex(uint32_t v, int digits)
{
    for (int i = digits - 1; i >= 0; i--)
        cdc_putc((uint8_t)"0123456789ABCDEF"[(v >> (4 * i)) & 15]);
}

static void answer(const char *s)
{
    cdc_puts(s);
    cdc_flush();
}

/* Reads one command line; returns its length */
static uint32_t read_line(char *buf, uint32_t size)
{
    uint32_t n = 0;

    for (;;) {
        usb_poll();
        int c = cdc_getc();
        if (c < 0)
            continue;
        if ((c == '\r') || (c == '\n')) {
            if (n == 0)
                continue;
            break;
        }
        if (n < size - 1)
            buf[n++] = (char)c;
    }
    buf[n] = 0;
    return n;
}

static uint32_t parse_hex(const char **p)
{
    uint32_t v = 0;

    while (**p == ' ')
        (*p)++;
    for (;;) {
        char c = **p;
        uint32_t d;
        if ((c >= '0') && (c <= '9'))
            d = (uint32_t)(c - '0');
        else if ((c >= 'a') && (c <= 'f'))
            d = (uint32_t)(c - 'a' + 10);
        else if ((c >= 'A') && (c <= 'F'))
            d = (uint32_t)(c - 'A' + 10);
        else
            break;
        v = (v << 4) | d;
        (*p)++;
    }
    return v;
}

/* True when [addr, addr + len) lies inside [start, end) */
static int inside(uint32_t addr, uint32_t len, uint32_t start, uint32_t end)
{
    return (addr >= start) && (addr <= end) && (len <= end - addr);
}

/*
 * True when the range touches a flash segment marked execute-only, where a
 * data read faults. The 64 segments are 8 KiB each; XACCL0 (the last
 * register) holds segments 0 to 7, as FPROT3 holds the lowest regions, and a
 * 0 bit means execute-only.
 */
static int execute_only(uint32_t addr, uint32_t len)
{
    if ((len == 0) || (addr >= FLASH_SIZE))
        return 0;
    uint32_t last = addr + len - 1;
    if (last >= FLASH_SIZE)
        last = FLASH_SIZE - 1;
    for (uint32_t seg = addr / XACC_SEGMENT; seg <= last / XACC_SEGMENT;
         seg++) {
        uint8_t bits = FTFA_XACC(7 - seg / 8);
        if (!(bits & BIT(seg % 8)))
            return 1;
    }
    return 0;
}

static void send_info(void)
{
    const uint32_t words[] = {
        SIM_SDID, SIM_FCFG1, SIM_FCFG2, SIM_UIDH,
        SIM_UIDMH, SIM_UIDML, SIM_UIDL,
    };

    for (uint32_t k = 0; k < sizeof(words) / sizeof(words[0]); k++) {
        if (k)
            cdc_putc(' ');
        put_hex(words[k], 8);
    }
    cdc_putc(' ');
    for (uint32_t k = 0; k < 8; k++)
        put_hex(FTFA_XACC(k), 2);
    answer("\r\nOK\r\n");
}

static void send_jedec(void)
{
    spi_begin(SPI_JEDEC_ID);
    for (int k = 0; k < 3; k++)
        put_hex(spi(0), 2);
    spi_end();
    answer("\r\nOK\r\n");
}

/*
 * Sends one frame: 'D', the bytes, their CRC-32, "OK". The source is
 * started before the 'D', so a device that does not answer gives "ERR".
 */
static void send_frame(char kind, uint32_t addr, uint32_t len)
{
    uint32_t crc = 0xFFFFFFFFu;

    if (len > MAX_LEN) {
        answer("ERR\r\n");
        return;
    }
    if (kind == 'm') {
        if ((!inside(addr, len, 0, FLASH_SIZE) &&
             !inside(addr, len, RAM_START, RAM_END)) ||
            execute_only(addr, len)) {
            answer("ERR\r\n");
            return;
        }
    } else if (kind == 'x') {
        spi_begin(SPI_READ);
        spi((uint8_t)(addr >> 16));
        spi((uint8_t)(addr >> 8));
        spi((uint8_t)addr);
    } else {
        if (!inside(addr, len, 0, EEPROM_SIZE) || (len == 0) ||
            (eeprom_begin(addr) != 0)) {
            answer("ERR\r\n");
            return;
        }
    }

    PSOR(RED_GPIO) = BIT(RED_PIN);
    cdc_putc('D');
    for (uint32_t k = 0; k < len; k++) {
        uint8_t b;
        if (kind == 'm')
            b = *(const volatile uint8_t *)(addr + k);
        else if (kind == 'x')
            b = spi(0);
        else
            b = i2c_read(k + 1 < len);
        cdc_putc(b);
        crc = crc_step(crc, b);
    }
    if (kind == 'x')
        spi_end();
    else if (kind == 'e')
        i2c_stop();
    PCOR(RED_GPIO) = BIT(RED_PIN);

    crc = ~crc;
    for (int k = 0; k < 4; k++)
        cdc_putc((uint8_t)(crc >> (8 * k)));
    answer("OK\r\n");
}

static void init_memory(void)
{
    uint32_t *dst = &_sdata;
    const uint32_t *src = &_sidata;

    while (dst < &_edata)
        *dst++ = *src++;
    for (dst = &_sbss; dst < &_ebss; dst++)
        *dst = 0;
}

/*
 * Entry: interrupts off and the stack pointer set from the vector table
 * before any C runs, in case the bootloader jumped here without loading it.
 */
__attribute__((naked)) void reset(void)
{
    __asm volatile("cpsid i\n"
                   "ldr r0, =_stack_top\n"
                   "msr msp, r0\n"
                   "b dumper_main\n");
}

__attribute__((noreturn, used)) void dumper_main(void)
{
    char buf[40];

    wdog_disable();
    usb_stop(); /* before the clock changes or RAM is cleared under it */
    SYST_CSR = 0; /* the bootloader may have left SysTick running */
    SCB_VTOR = (uint32_t)vectors;
    init_memory();

    SIM_SCGC5 |= SCGC5_PORTA | SCGC5_PORTB | SCGC5_PORTC | SCGC5_PORTE;
    gpio_output(RED_PORT, RED_GPIO, RED_PIN, 0);
    gpio_output(GREEN_PORT, GREEN_GPIO, GREEN_PIN, 1);
    spi_init();
    i2c_init();
    usb_init();

    for (;;) {
        read_line(buf, sizeof(buf));
        const char *p = buf + 1;
        char c = buf[0];

        if (c == 'p') {
            answer("DMP1 " MODEL "\r\n");
        } else if (c == 'i') {
            send_info();
        } else if (c == 'j') {
            send_jedec();
        } else if ((c == 'm') || (c == 'x') || (c == 'e')) {
            uint32_t addr = parse_hex(&p);
            uint32_t len = parse_hex(&p);
            send_frame(c, addr, len);
        } else if (c == 'b') {
            answer("OK\r\n");
            delay(400000);
            SCB_AIRCR = 0x05FA0004;
            fault();
        } else {
            answer("ERR\r\n");
        }
    }
}
