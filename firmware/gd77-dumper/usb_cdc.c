// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * A polled USB CDC-ACM serial port on the MK22FN512's full-speed USB
 * controller (the "USB-FS" or KHCI module, chapter 46 of the K22 reference
 * manual, K22P121M120SF7RM).
 *
 * Register offsets and bits are those of NXP's MK22F51212.h (as carried in
 * OpenRTX, platform/mcu/CMSIS/Device/NXP/MK22FN512xxx12/Include). The clock
 * set-up (IRC48M with clock recovery) is the one OpenRTX's usb_vcom.c uses on
 * the same radios. The buffer-descriptor handling of endpoint 0 follows the
 * order PJRC's Teensy 3 core (usb_dev.c) uses on the same controller; the
 * code here is our own.
 *
 * Endpoints: 0 control, 1 IN interrupt (CDC notifications, never sent),
 * 2 IN bulk (to the host), 3 OUT bulk (from the host). 64-byte packets.
 */
#include "usb_cdc.h"

#define REG8(a) (*(volatile uint8_t *)(a))
#define REG32(a) (*(volatile uint32_t *)(a))

#define USB0 0x40072000u
#define USB_OTGISTAT REG8(USB0 + 0x010)
#define USB_ISTAT REG8(USB0 + 0x080)
#define USB_INTEN REG8(USB0 + 0x084)
#define USB_ERRSTAT REG8(USB0 + 0x088)
#define USB_ERREN REG8(USB0 + 0x08C)
#define USB_STAT REG8(USB0 + 0x090)
#define USB_CTL REG8(USB0 + 0x094)
#define USB_ADDR REG8(USB0 + 0x098)
#define USB_BDTPAGE1 REG8(USB0 + 0x09C)
#define USB_BDTPAGE2 REG8(USB0 + 0x0B0)
#define USB_BDTPAGE3 REG8(USB0 + 0x0B4)
#define USB_ENDPT(n) REG8(USB0 + 0x0C0 + 4 * (n))
#define USB_USBCTRL REG8(USB0 + 0x100)
#define USB_CONTROL REG8(USB0 + 0x108)
#define USB_USBTRC0 REG8(USB0 + 0x10C)
#define USB_CLK_RECOVER_CTRL REG8(USB0 + 0x140)
#define USB_CLK_RECOVER_IRC_EN REG8(USB0 + 0x144)

#define ISTAT_USBRST 0x01u
#define ISTAT_ERROR 0x02u
#define ISTAT_SOFTOK 0x04u
#define ISTAT_TOKDNE 0x08u
#define ISTAT_SLEEP 0x10u
#define ISTAT_RESUME 0x20u
#define ISTAT_STALL 0x80u
#define CTL_USBENSOFEN 0x01u
#define CTL_ODDRST 0x02u
#define STAT_ODD 0x04u
#define STAT_TX 0x08u
#define ENDPT_EPHSHK 0x01u
#define ENDPT_EPSTALL 0x02u
#define ENDPT_EPTXEN 0x04u
#define ENDPT_EPRXEN 0x08u
#define ENDPT_EPCTLDIS 0x10u
#define USBTRC0_RESERVED6 0x40u /* "software must set this bit" */
#define CONTROL_DPPULLUPNONOTG 0x10u
#define CLK_RECOVER_EN 0x80u
#define IRC_EN_REG_EN 0x01u
#define IRC_EN_IRC_EN 0x02u

#define SIM 0x40047000u
#define SIM_SOPT2 REG32(SIM + 0x1004)
#define SIM_SCGC4 REG32(SIM + 0x1034)
#define SIM_CLKDIV2 REG32(SIM + 0x1048)
#define SOPT2_PLLFLLSEL_MASK 0x30000u
#define SOPT2_PLLFLLSEL_IRC48M 0x30000u
#define SOPT2_USBSRC 0x40000u
#define SCGC4_USBOTG 0x40000u

/* Buffer descriptor control word */
#define BD_OWN 0x80u
#define BD_DATA1 0x40u
#define BD_DTS 0x08u
#define BD_BC(n) ((uint32_t)(n) << 16)
#define BD_PID(d) (((d) >> 2) & 0x0Fu)
#define BD_LEN(d) (((d) >> 16) & 0x3FFu)

#define PID_OUT 0x1u
#define PID_IN 0x9u
#define PID_SETUP 0xDu

#define EP0_SIZE 64u
#define BULK_SIZE 64u
#define NOTIFY_SIZE 16u
#define EP_NOTIFY 1u
#define EP_TX 2u
#define EP_RX 3u

#define RX_RING 256u /* a power of two */

enum descriptor_type {
    DESC_DEVICE = 1,
    DESC_CONFIGURATION = 2,
    DESC_STRING = 3,
};

enum standard_request {
    REQ_GET_STATUS = 0,
    REQ_CLEAR_FEATURE = 1,
    REQ_SET_FEATURE = 3,
    REQ_SET_ADDRESS = 5,
    REQ_GET_DESCRIPTOR = 6,
    REQ_GET_CONFIGURATION = 8,
    REQ_SET_CONFIGURATION = 9,
    REQ_GET_INTERFACE = 10,
    REQ_SET_INTERFACE = 11,
};

enum cdc_request {
    CDC_SET_LINE_CODING = 0x20,
    CDC_GET_LINE_CODING = 0x21,
    CDC_SET_CONTROL_LINE_STATE = 0x22,
    CDC_SEND_BREAK = 0x23,
};

struct bd {
    volatile uint32_t desc;
    void *volatile addr;
};

struct setup {
    uint8_t bmRequestType;
    uint8_t bRequest;
    uint16_t wValue;
    uint16_t wIndex;
    uint16_t wLength;
};

/* NXP's VID/PID, as OpenRTX's own USB serial port on these radios uses them */
static const uint8_t device_desc[18] = {
    18, DESC_DEVICE, 0x00, 0x02, /* USB 2.0 */
    0x02, 0x00, 0x00,            /* class: CDC */
    EP0_SIZE, 0xC9, 0x1F,        /* VID 1FC9 */
    0x94, 0x00,                  /* PID 0094 */
    0x00, 0x01,                  /* device release 1.00 */
    1, 2, 0,                     /* strings: maker, product, no serial */
    1,                           /* configurations */
};

#define CONFIG_LEN 67u
static const uint8_t config_desc[CONFIG_LEN] = {
    /* configuration */
    9, DESC_CONFIGURATION, CONFIG_LEN, 0, 2, 1, 0, 0x80, 50,
    /* interface 0: communications, ACM */
    /* protocol 0, not AT commands, so ModemManager leaves the port alone */
    9, 4, 0, 0, 1, 0x02, 0x02, 0x00, 0,
    5, 0x24, 0x00, 0x10, 0x01, /* header, CDC 1.10 */
    5, 0x24, 0x01, 0x00, 1,    /* call management: data interface 1 */
    4, 0x24, 0x02, 0x02,       /* ACM: line coding and serial state */
    5, 0x24, 0x06, 0, 1,       /* union: master 0, slave 1 */
    7, 5, 0x80 | EP_NOTIFY, 0x03, NOTIFY_SIZE, 0, 16,
    /* interface 1: data */
    9, 4, 1, 0, 2, 0x0A, 0x00, 0x00, 0,
    7, 5, 0x80 | EP_TX, 0x02, BULK_SIZE, 0, 0,
    7, 5, EP_RX, 0x02, BULK_SIZE, 0, 0,
};

static const uint8_t lang_desc[4] = { 4, DESC_STRING, 0x09, 0x04 };
static const char *const strings[] = { 0, "OpenRTX", "Radio dumper" };

/* The BDT needs 512-byte alignment; only endpoints 0 to 3 are used */
static struct bd bdt[16] __attribute__((aligned(512)));

/* Packet buffers word-aligned for the controller's DMA */
#define ALIGNED __attribute__((aligned(4)))
static uint8_t ep0_rx[2][EP0_SIZE] ALIGNED;
static uint8_t ep0_tx[2][EP0_SIZE] ALIGNED;
static uint8_t rx_buf[2][BULK_SIZE] ALIGNED;
static uint8_t tx_buf[2][BULK_SIZE] ALIGNED;
static uint8_t str_buf[EP0_SIZE] ALIGNED;
static uint8_t line_coding[7] = { 0x00, 0xC2, 0x01, 0x00, 0, 0, 8 };

static struct setup setup;
static const uint8_t *ep0_ptr;
static uint32_t ep0_left;
static uint8_t ep0_active;   /* a data stage to the host is under way */
static uint8_t ep0_zlp;      /* it ends with a zero-length packet */
static uint8_t ep0_tx_bank;  /* the bank primed next */
static uint8_t ep0_hw_bank;  /* the bank the controller sends next */
static uint8_t ep0_tx_data1; /* the toggle of the next packet */
static uint8_t pending_addr; /* applied once the status stage is sent */
static uint8_t want_line;    /* SET_LINE_CODING data is due */
static uint8_t configured;

static uint8_t tx_bank;    /* the bank filled next */
static uint8_t tx_hw_bank; /* the bank the controller sends next */
static uint8_t tx_data1;
static uint32_t tx_pos;
static uint8_t tx_last_full; /* the last packet sent was full-sized */

static uint8_t ring[RX_RING];
static uint32_t ring_head, ring_tail;

static inline uint32_t idx(uint32_t ep, uint32_t tx, uint32_t odd)
{
    return (ep << 2) | (tx << 1) | odd;
}

static void copy(uint8_t *dst, const uint8_t *src, uint32_t n)
{
    while (n--)
        *dst++ = *src++;
}

static void ep0_prime(const uint8_t *p, uint32_t n)
{
    struct bd *b = &bdt[idx(0, 1, ep0_tx_bank)];

    copy(ep0_tx[ep0_tx_bank], p, n);
    b->addr = ep0_tx[ep0_tx_bank];
    b->desc = BD_BC(n) | BD_OWN | BD_DTS | (ep0_tx_data1 ? BD_DATA1 : 0);
    ep0_tx_data1 ^= 1;
    ep0_tx_bank ^= 1;
}

/* Sends the next packet of the data stage, if there is one */
static void ep0_next(void)
{
    if (!ep0_active)
        return;

    uint32_t n = (ep0_left > EP0_SIZE) ? EP0_SIZE : ep0_left;
    ep0_prime(ep0_ptr, n);
    ep0_ptr += n;
    ep0_left -= n;
    if ((n < EP0_SIZE) || ((ep0_left == 0) && !ep0_zlp))
        ep0_active = 0;
}

/* Starts a data stage to the host, cut to what the host asked for */
static void ep0_send(const uint8_t *p, uint32_t n)
{
    if (n > setup.wLength)
        n = setup.wLength;
    ep0_ptr = p;
    ep0_left = n;
    ep0_zlp = (n < setup.wLength) && ((n % EP0_SIZE) == 0);
    ep0_active = 1;
    ep0_next();
}

static void ep0_status(void)
{
    ep0_prime(0, 0);
}

static void ep0_stall(void)
{
    USB_ENDPT(0) = ENDPT_EPSTALL | ENDPT_EPRXEN | ENDPT_EPTXEN | ENDPT_EPHSHK;
}

static void rx_prime(uint32_t odd)
{
    struct bd *b = &bdt[idx(EP_RX, 0, odd)];

    b->addr = rx_buf[odd];
    b->desc = BD_BC(BULK_SIZE) | BD_OWN;
}

/*
 * Drops what is queued for the host and starts again at DATA0, on the bank
 * the controller will use next (only ODDRST rewinds its bank pointer).
 */
static void tx_reset(void)
{
    bdt[idx(EP_TX, 1, 0)].desc = 0;
    bdt[idx(EP_TX, 1, 1)].desc = 0;
    tx_bank = tx_hw_bank;
    tx_data1 = 0;
    tx_pos = 0;
    tx_last_full = 0;
}

static void configure(uint8_t value)
{
    configured = value;
    bdt[idx(EP_NOTIFY, 1, 0)].desc = 0;
    bdt[idx(EP_NOTIFY, 1, 1)].desc = 0;
    tx_reset();
    ring_head = ring_tail = 0;
    if (!value) {
        USB_ENDPT(EP_NOTIFY) = 0;
        USB_ENDPT(EP_TX) = 0;
        USB_ENDPT(EP_RX) = 0;
        return;
    }
    USB_ENDPT(EP_NOTIFY) = ENDPT_EPCTLDIS | ENDPT_EPTXEN | ENDPT_EPHSHK;
    USB_ENDPT(EP_TX) = ENDPT_EPCTLDIS | ENDPT_EPTXEN | ENDPT_EPHSHK;
    USB_ENDPT(EP_RX) = ENDPT_EPCTLDIS | ENDPT_EPRXEN | ENDPT_EPHSHK;
    rx_prime(0);
    rx_prime(1);
}

static void send_string(uint32_t index)
{
    if (index == 0) {
        ep0_send(lang_desc, sizeof(lang_desc));
        return;
    }
    if (index >= sizeof(strings) / sizeof(strings[0])) {
        ep0_stall();
        return;
    }

    const char *s = strings[index];
    uint32_t n = 2;
    while (*s && (n + 2 <= sizeof(str_buf))) {
        str_buf[n++] = (uint8_t)*s++;
        str_buf[n++] = 0;
    }
    str_buf[0] = (uint8_t)n;
    str_buf[1] = DESC_STRING;
    ep0_send(str_buf, n);
}

static void standard_request(void)
{
    static uint8_t reply[2];

    switch (setup.bRequest) {
    case REQ_GET_DESCRIPTOR:
        switch (setup.wValue >> 8) {
        case DESC_DEVICE:
            ep0_send(device_desc, sizeof(device_desc));
            break;
        case DESC_CONFIGURATION:
            ep0_send(config_desc, sizeof(config_desc));
            break;
        case DESC_STRING:
            send_string(setup.wValue & 0xFFu);
            break;
        default:
            ep0_stall();
            break;
        }
        break;
    case REQ_SET_ADDRESS:
        pending_addr = (uint8_t)(setup.wValue & 0x7Fu);
        ep0_status();
        break;
    case REQ_SET_CONFIGURATION:
        if (setup.wValue > 1) {
            ep0_stall();
            break;
        }
        configure((uint8_t)setup.wValue);
        ep0_status();
        break;
    case REQ_GET_CONFIGURATION:
        reply[0] = configured;
        ep0_send(reply, 1);
        break;
    case REQ_GET_STATUS:
    case REQ_GET_INTERFACE:
        reply[0] = 0;
        reply[1] = 0;
        ep0_send(reply, (setup.bRequest == REQ_GET_STATUS) ? 2 : 1);
        break;
    case REQ_CLEAR_FEATURE:
        /* Endpoint halt: back to DATA0 and out of the stall */
        if ((setup.bmRequestType & 0x1Fu) == 2) {
            uint32_t ep = setup.wIndex & 0x0Fu;
            USB_ENDPT(ep) &= (uint8_t)~ENDPT_EPSTALL;
            if (ep == EP_TX)
                tx_reset();
        }
        ep0_status();
        break;
    case REQ_SET_INTERFACE:
        if (setup.wValue != 0) {
            ep0_stall(); /* no alternate settings */
            break;
        }
        if (setup.wIndex == 1)
            tx_reset();
        ep0_status();
        break;
    case REQ_SET_FEATURE:
        ep0_status();
        break;
    default:
        ep0_stall();
        break;
    }
}

static void class_request(void)
{
    switch (setup.bRequest) {
    case CDC_SET_LINE_CODING:
        want_line = 1; /* the status follows the data, in on_ep0() */
        break;
    case CDC_GET_LINE_CODING:
        ep0_send(line_coding, sizeof(line_coding));
        break;
    case CDC_SET_CONTROL_LINE_STATE:
    case CDC_SEND_BREAK:
        ep0_status();
        break;
    default:
        ep0_stall();
        break;
    }
}

static void on_setup(struct bd *b)
{
    const uint8_t *p = (const uint8_t *)b->addr;

    setup.bmRequestType = p[0];
    setup.bRequest = p[1];
    setup.wValue = (uint16_t)(p[2] | (p[3] << 8));
    setup.wIndex = (uint16_t)(p[4] | (p[5] << 8));
    setup.wLength = (uint16_t)(p[6] | (p[7] << 8));
    b->desc = BD_BC(EP0_SIZE) | BD_OWN;

    /* A new request ends any stall of the last one */
    USB_ENDPT(0) = ENDPT_EPRXEN | ENDPT_EPTXEN | ENDPT_EPHSHK;

    /*
     * Drop what was left of an earlier request, priming from the bank the
     * controller will use (an abandoned IN never moved it); the first IN
     * is DATA1.
     */
    bdt[idx(0, 1, 0)].desc = 0;
    bdt[idx(0, 1, 1)].desc = 0;
    ep0_tx_bank = ep0_hw_bank;
    ep0_active = 0;
    ep0_tx_data1 = 1;
    want_line = 0;

    switch (setup.bmRequestType & 0x60u) {
    case 0x00:
        standard_request();
        break;
    case 0x20:
        class_request();
        break;
    default:
        ep0_stall();
        break;
    }

    /* A SETUP freezes token processing until this bit is cleared */
    USB_CTL = CTL_USBENSOFEN;
}

static void on_ep0(struct bd *b, uint32_t tx, uint32_t odd)
{
    uint32_t pid = BD_PID(b->desc);

    if (tx) {
        ep0_hw_bank = (uint8_t)(odd ^ 1);
        if (pending_addr) {
            USB_ADDR = pending_addr;
            pending_addr = 0;
        }
        ep0_next();
        return;
    }
    if (pid == PID_SETUP) {
        on_setup(b);
        return;
    }
    if (want_line) {
        uint32_t n = BD_LEN(b->desc);
        copy(line_coding, (const uint8_t *)b->addr,
             (n < sizeof(line_coding)) ? n : sizeof(line_coding));
        want_line = 0;
        ep0_status();
    }
    b->desc = BD_BC(EP0_SIZE) | BD_OWN;
}

static void on_rx(struct bd *b, uint32_t odd)
{
    uint32_t n = BD_LEN(b->desc);
    const uint8_t *p = rx_buf[odd];

    /* Commands are short and wait for their answer; a full ring drops */
    for (uint32_t k = 0; k < n; k++) {
        if (ring_head - ring_tail >= RX_RING)
            break;
        ring[ring_head++ & (RX_RING - 1)] = p[k];
    }
    rx_prime(odd);
}

static void bus_reset(void)
{
    USB_CTL |= CTL_ODDRST;
    for (uint32_t k = 0; k < sizeof(bdt) / sizeof(bdt[0]); k++)
        bdt[k].desc = 0;
    bdt[idx(0, 0, 0)].addr = ep0_rx[0];
    bdt[idx(0, 0, 0)].desc = BD_BC(EP0_SIZE) | BD_OWN;
    bdt[idx(0, 0, 1)].addr = ep0_rx[1];
    bdt[idx(0, 0, 1)].desc = BD_BC(EP0_SIZE) | BD_OWN;
    ep0_tx_bank = 0;
    ep0_hw_bank = 0;
    ep0_active = 0;
    pending_addr = 0;
    want_line = 0;
    tx_hw_bank = 0;
    configure(0);
    for (uint32_t ep = 1; ep < 16; ep++)
        USB_ENDPT(ep) = 0;
    USB_ENDPT(0) = ENDPT_EPRXEN | ENDPT_EPTXEN | ENDPT_EPHSHK;
    USB_ERRSTAT = 0xFF;
    /* Writing TOKDNE pops one status FIFO entry; drop them all */
    while (USB_ISTAT & ISTAT_TOKDNE)
        USB_ISTAT = ISTAT_TOKDNE;
    USB_ISTAT = 0xFF;
    USB_ADDR = 0;
    USB_CTL = CTL_USBENSOFEN; /* also clears ODDRST */
}

void usb_stop(void)
{
    if (!(SIM_SCGC4 & SCGC4_USBOTG))
        return; /* never clocked: nothing runs */
    USB_CONTROL = 0;
    USB_CTL = 0;
    USB_INTEN = 0;
}

/*
 * The order is OpenRTX's vcom_init() followed by what NXP's KHCI driver does
 * (usb_device_khci.c: USB_DeviceKhciInit, USB_DeviceKhciSetDefaultState and
 * kUSB_DeviceControlRun). Like it, this never sets USBTRC0's USBRESET: the
 * controller is put back in order register by register instead.
 */
void usb_init(void)
{
    /* USB clocked from IRC48M, trimmed against the host's SOF */
    SIM_CLKDIV2 = 0;
    SIM_SOPT2 = (SIM_SOPT2 & ~SOPT2_PLLFLLSEL_MASK) | SOPT2_USBSRC |
                SOPT2_PLLFLLSEL_IRC48M;
    SIM_SCGC4 |= SCGC4_USBOTG;
    USB_CLK_RECOVER_IRC_EN = IRC_EN_REG_EN | IRC_EN_IRC_EN;
    USB_CLK_RECOVER_CTRL |= CLK_RECOVER_EN;

    /* Off the bus for a moment, so a host that saw the bootloader lets go */
    USB_CONTROL = 0;
    USB_CTL = 0;
    USB_INTEN = 0; /* polled */
    USB_ERREN = 0;
    for (volatile uint32_t d = 0; d < 2000000; d++)
        ;

    uint32_t base = (uint32_t)bdt;
    USB_BDTPAGE1 = (uint8_t)(base >> 8);
    USB_BDTPAGE2 = (uint8_t)(base >> 16);
    USB_BDTPAGE3 = (uint8_t)(base >> 24);

    USB_ISTAT = 0xFF;
    USB_ERRSTAT = 0xFF;
    USB_OTGISTAT = 0xFF;
    USB_USBTRC0 |= USBTRC0_RESERVED6;
    bus_reset();

    USB_USBCTRL = 0; /* not suspended, no pull-downs */
    USB_CONTROL = CONTROL_DPPULLUPNONOTG;
}

void usb_poll(void)
{
    uint8_t status = USB_ISTAT;

    wdog_refresh();
    if (status & ISTAT_USBRST) {
        bus_reset();
        return;
    }
    if (status & ISTAT_STALL) {
        USB_ENDPT(0) = ENDPT_EPRXEN | ENDPT_EPTXEN | ENDPT_EPHSHK;
        USB_ISTAT = ISTAT_STALL;
    }
    if (status & ISTAT_ERROR) {
        USB_ERRSTAT = 0xFF;
        USB_ISTAT = ISTAT_ERROR;
    }
    if (status & (ISTAT_SOFTOK | ISTAT_SLEEP | ISTAT_RESUME))
        USB_ISTAT = status & (ISTAT_SOFTOK | ISTAT_SLEEP | ISTAT_RESUME);

    while (USB_ISTAT & ISTAT_TOKDNE) {
        uint8_t stat = USB_STAT;
        uint32_t ep = stat >> 4;
        uint32_t tx = (stat & STAT_TX) ? 1 : 0;
        uint32_t odd = (stat & STAT_ODD) ? 1 : 0;
        struct bd *b = &bdt[idx(ep, tx, odd)];

        if (ep == 0)
            on_ep0(b, tx, odd);
        else if ((ep == EP_RX) && !tx)
            on_rx(b, odd);
        else if ((ep == EP_TX) && tx)
            tx_hw_bank = (uint8_t)(odd ^ 1); /* cdc_putc() watches BD_OWN */
        USB_ISTAT = ISTAT_TOKDNE; /* pops the status FIFO */
    }
}

int usb_configured(void)
{
    return configured;
}

int cdc_getc(void)
{
    if (ring_head == ring_tail)
        return -1;
    return ring[ring_tail++ & (RX_RING - 1)];
}

/* Waits for the current bank to be ours again; false if the host left */
static int tx_wait(void)
{
    while (configured && (bdt[idx(EP_TX, 1, tx_bank)].desc & BD_OWN))
        usb_poll();
    return configured;
}

static void tx_submit(uint32_t n)
{
    struct bd *b = &bdt[idx(EP_TX, 1, tx_bank)];

    b->addr = tx_buf[tx_bank];
    b->desc = BD_BC(n) | BD_OWN | BD_DTS | (tx_data1 ? BD_DATA1 : 0);
    tx_data1 ^= 1;
    tx_bank ^= 1;
    tx_pos = 0;
    tx_last_full = (n == BULK_SIZE);
}

void cdc_putc(uint8_t c)
{
    if ((tx_pos == 0) && !tx_wait())
        return;
    tx_buf[tx_bank][tx_pos++] = c;
    if (tx_pos == BULK_SIZE)
        tx_submit(BULK_SIZE);
}

void cdc_puts(const char *s)
{
    while (*s)
        cdc_putc((uint8_t)*s++);
}

void cdc_flush(void)
{
    /* A partial packet ends the transfer; after a full one, a ZLP does */
    if ((tx_pos > 0) || tx_last_full) {
        if ((tx_pos == 0) && !tx_wait())
            return;
        tx_submit(tx_pos);
    }
}
