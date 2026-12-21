/* Polled driver for an SD card behind the card bridge on the EXR II SATA
 * host, for code that runs without the stock application: no scheduler, no
 * interrupts. It follows the stock X-T1 start-up (host start, program upload,
 * bridge registers, start, IDENTIFY, status query) and reads sectors with
 * PIO.
 *
 * The caller powers the bridge and pulses its reset line first, which are the
 * body's wiring. It supplies the board's addresses, which the body's catalog
 * board holds, and the bridge's inputs: the program the body's firmware
 * uploads, and the body's link values, configuration bytes 0x4341-0x4376. It
 * also defines the delay below. */
#ifndef FM_CARD_BRIDGE_H
#define FM_CARD_BRIDGE_H

#include <stdint.h>

/* Configuration bytes 0x4341-0x4376: host link setup, then nine bridge
 * register values. */
#define FM_CARD_BRIDGE_LINK_FIRST 0x4341u
#define FM_CARD_BRIDGE_LINK_BYTES 54u

struct FM_CardBridge {
    uintptr_t host;              /* SATA host register block */
    uintptr_t presence;          /* slot presence input register */
    uint32_t presence_mask;      /* its bit */
    uint32_t presence_inserted;  /* the bit's value with an SD card in */
};

/* Failure codes. Each names the step that gave up. */
enum {
    FM_CardBridge_NO_CARD = -1,
    FM_CardBridge_HOST = -2,        /* host never reported ready or link up */
    FM_CardBridge_COMMAND = -3,     /* device not ready, timeout or error */
    FM_CardBridge_UPLOAD = -4,
    FM_CardBridge_REGISTER = -5,
    FM_CardBridge_START = -6,
    FM_CardBridge_IDENTIFY = -7,    /* no card capacity within 300 tries */
    FM_CardBridge_STATUS = -8,      /* status query reply not accepted */
};

/* Defined by the program that links this driver: waits at least
 * microseconds. */
void FM_CardBridge_delayMicroseconds(uint32_t microseconds);

/* Whether an SD card is in the slot. */
int FM_CardBridge_present(const struct FM_CardBridge *board);

/* Starts the bridge. program is the bridge program (a whole number of
 * 512-byte sectors, 16-bit aligned); link holds configuration bytes
 * 0x4341-0x4376. identify receives the 256-word IDENTIFY reply. Returns 0 or
 * a failure code. */
int FM_CardBridge_start(const struct FM_CardBridge *board,
                         const uint16_t *program, uint32_t program_bytes,
                         const uint8_t *link, uint16_t *identify);

/* Reads count sectors (1-256) from lba into buffer (16-bit aligned) with
 * READ SECTORS EXT. Returns 0 or FM_CardBridge_COMMAND. */
int FM_CardBridge_read(const struct FM_CardBridge *board, uint32_t lba,
                        uint32_t count, uint16_t *buffer);

#endif
