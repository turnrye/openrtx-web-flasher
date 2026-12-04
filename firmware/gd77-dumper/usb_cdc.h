// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * A polled USB CDC-ACM serial port on the MK22FN512's full-speed USB
 * controller. No interrupts: the caller runs usb_poll() often.
 */
#ifndef USB_CDC_H
#define USB_CDC_H

#include <stddef.h>
#include <stdint.h>

/** Stops whatever the bootloader left running on the controller; call first. */
void usb_stop(void);

/** Brings the controller up and connects to the host (pull-up on D+). */
void usb_init(void);

/** Handles everything the controller has finished; call it in every loop. */
void usb_poll(void);

/** True once the host has chosen our configuration. */
int usb_configured(void);

/** Next byte from the host, or -1 when none is waiting. */
int cdc_getc(void);

/** Queues one byte for the host; a full packet goes out at once. */
void cdc_putc(uint8_t c);

/** Queues a NUL-terminated string. */
void cdc_puts(const char *s);

/** Sends what is queued, ending the transfer for the host. */
void cdc_flush(void);

/** Provided by the application: keeps the watchdog quiet; usb_poll() calls it. */
void wdog_refresh(void);

#endif // USB_CDC_H
