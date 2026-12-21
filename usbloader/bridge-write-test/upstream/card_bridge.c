#include "fm_card_bridge.h"
#include "card_bridge_transfer.h"

/* ATA status bits. */
#define BUSY 0x80u
#define READY 0x40u
#define REQUEST 0x08u
#define ERROR 0x01u

/* Task file: features, count, LBA low, LBA mid, LBA high, device, command. */
#define TASK_FILE 0x204u
#define DEVICE_STATUS 0x21cu
#define DATA 0x200u

#define POLL_US 10u
#define MS(milliseconds) ((milliseconds) * 1000u)

static volatile uint8_t *reg8(uintptr_t host, uint32_t offset)
{
    return (volatile uint8_t *)(host + offset);
}

static volatile uint16_t *reg16(uintptr_t host, uint32_t offset)
{
    return (volatile uint16_t *)(host + offset);
}

static volatile uint32_t *reg32(uintptr_t host, uint32_t offset)
{
    return (volatile uint32_t *)(host + offset);
}

/* Waits until (register & mask) == want, reading a byte or a word every 10
 * microseconds for at most limit microseconds. Returns 0, or -1 on timeout. */
static int poll(uintptr_t address, int word, uint32_t mask, uint32_t want, uint32_t limit)
{
    uint32_t waited;
    for (waited = 0; waited <= limit; waited += POLL_US) {
        uint32_t value = word ? *(volatile uint32_t *)address : *(volatile uint8_t *)address;
        if ((value & mask) == want)
            return 0;
        FM_CardBridge_delayMicroseconds(POLL_US);
    }
    return -1;
}

static uint32_t link32(const uint8_t *link, uint32_t offset)
{
    const uint8_t *bytes = link + (offset - FM_CARD_BRIDGE_LINK_FIRST);
    return bytes[0] | (uint32_t)bytes[1] << 8 | (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}

static uint8_t link8(const uint8_t *link, uint32_t offset)
{
    return link[offset - FM_CARD_BRIDGE_LINK_FIRST];
}

/* Pulses the link reset: control +0x248 low nibble 1, then 0. */
static void reset_link(uintptr_t host)
{
    *reg32(host, 0x248) = (*reg32(host, 0x248) & ~0xfu) | 1u;
    *reg32(host, 0x248) = *reg32(host, 0x248) & ~0xfu;
}

/* After a link reset: link up (+0x240 low nibble 3), then device control
 * +0x238 not busy, each within a second. */
static int wait_link(uintptr_t host)
{
    if (poll(host + 0x240, 1, 0xfu, 3u, MS(1010)) != 0
            || poll(host + 0x238, 0, 0x80u, 0, MS(1010)) != 0)
        return -1;
    return 0;
}

/* Stock sata_initialize_controller, polled. */
static int start_host(uintptr_t host, const uint8_t *link)
{
    uint32_t control;

    *reg32(host, 0x10) = link8(link, 0x4341);
    *reg32(host, 0x14) = 0x9154bu;
    *reg32(host, 0x00) = 1u;
    *reg32(host, 0x00) = *reg32(host, 0x00) | 0x80000000u;
    if (poll(host + 0x04, 1, 0x100u, 0, MS(1000)) != 0)
        return -1;
    (void)*reg8(host, 0x218);
    *reg8(host, 0x218) = 0x40u;
    control = *reg32(host, 0x248);
    *reg32(host, 0x248) = (link32(link, 0x4342) & ~0xfu) | (control & 0xfu);
    reset_link(host);
    FM_CardBridge_delayMicroseconds(MS(10));
    *reg32(host, 0x268) = link8(link, 0x4346);
    *reg32(host, 0x26c) = link32(link, 0x4347);
    *reg32(host, 0x270) = link8(link, 0x434b);
    *reg32(host, 0x274) = link32(link, 0x434c);
    *reg16(host, 0x2b8) = link8(link, 0x4350);
    *reg8(host, 0x2a2) = 1u;
    *reg8(host, 0x238) = 0;
    *reg16(host, 0x2b4) = 0xfcu;
    *reg8(host, 0x2a3) = 1u;
    if (poll(host + 0x244, 1, 0x4000000u, 0x4000000u, MS(1010)) != 0)
        return -1;
    *reg8(host, 0x2a3) = 0;
    reset_link(host);
    if (wait_link(host) != 0)
        return -1;
    *reg8(host, 0x238) = 0;
    *reg8(host, 0x2a1) = 1u;
    *reg32(host, 0x244) = 0xffffffffu;
    FM_CardBridge_delayMicroseconds(MS(10));
    return 0;
}

/* Before each command: active link state, then the device selected, ready
 * and not requesting data. */
static int prepare(uintptr_t host)
{
    *reg32(host, 0x248) = (*reg32(host, 0x248) & ~0xf000u) | 0x4000u;
    if (poll(host + 0x240, 1, 0xff00u, 0x100u, MS(100)) != 0
            || poll(host + DEVICE_STATUS, 0, BUSY | REQUEST, 0, MS(100)) != 0)
        return -1;
    *reg8(host, 0x218) = 0x40u;
    if (poll(host + DEVICE_STATUS, 0, BUSY | READY | REQUEST, READY, MS(100)) != 0)
        return -1;
    *reg8(host, 0x238) = 0;
    return 0;
}

/* Writes the task file: optional previous bytes for a 48-bit command
 * (features, count, LBA low, mid, high), then all seven current bytes. */
static void issue(uintptr_t host, const uint8_t *previous, const uint8_t *current)
{
    uint32_t index;
    if (previous)
        for (index = 0; index < 5; ++index)
            *reg8(host, TASK_FILE + 4u * index) = previous[index];
    for (index = 0; index < 7; ++index)
        *reg8(host, TASK_FILE + 4u * index) = current[index];
}

/* Polled form of the stock command interrupt: interrupt status bit 0, then
 * the device status read that acknowledges it. Returns the status, or -1 for
 * a host error or 20 s without completion. */
static int complete(uintptr_t host)
{
    uint32_t waited;
    for (waited = 0; waited <= MS(20000); waited += POLL_US) {
        uint32_t pending = *reg16(host, 0x2b0);
        if (pending & 2u) {
            *reg8(host, 0x2a1) = 1u;
        } else if (pending & 1u) {
            uint32_t status = *reg8(host, DEVICE_STATUS);
            if ((status & BUSY) == 0)
                return (int)status;
        } else if (pending != 0) {
            return -1;
        } else {
            FM_CardBridge_delayMicroseconds(POLL_US);
        }
    }
    return -1;
}

/* A command without data. result, when given, receives the seven task-file
 * bytes after completion. */
static int command(uintptr_t host, const uint8_t *file, uint8_t *result)
{
    int status;
    uint32_t index;
    if (prepare(host) != 0)
        return -1;
    issue(host, 0, file);
    status = complete(host);
    if (status < 0 || (status & ERROR) != 0)
        return -1;
    if (result)
        for (index = 0; index < 7; ++index)
            result[index] = *reg8(host, TASK_FILE + 4u * index);
    return 0;
}

int FM_CardBridge_transfer(uintptr_t host, const uint8_t *previous, const uint8_t *file,
                    uint16_t *buffer, uint32_t sectors, int write)
{
    if (prepare(host) != 0)
        return -1;
    issue(host, previous, file);
    while (sectors-- != 0) {
        uint32_t word;
        int status;
        if (write) {
            if (poll(host + DEVICE_STATUS, 0, BUSY | READY | REQUEST, READY | REQUEST, MS(20000)) != 0)
                return -1;
            for (word = 0; word < 256; ++word)
                *reg16(host, DATA) = buffer[word];
        }
        status = complete(host);
        if (status < 0 || (status & ERROR) != 0)
            return -1;
        if (!write && (status & REQUEST) != 0)
            for (word = 0; word < 256; ++word)
                buffer[word] = *reg16(host, DATA);
        buffer += 256;
    }
    return 0;
}

/* Bridge register write, vendor command 0xFB: the value in features, count,
 * LBA low and LBA mid, the register in LBA high and the device nibble. */
static int write_register(uintptr_t host, uint32_t reg, uint32_t value)
{
    uint8_t file[7];
    file[0] = (uint8_t)value;
    file[1] = (uint8_t)(value >> 8);
    file[2] = (uint8_t)(value >> 16);
    file[3] = (uint8_t)(value >> 24);
    file[4] = (uint8_t)reg;
    file[5] = (uint8_t)(0x40u | ((reg >> 8) & 0xfu));
    file[6] = 0xfbu;
    return command(host, file, 0);
}

/* The 13 bridge registers stock writes after the upload: a configuration
 * word when link is nonzero, otherwise the constant. */
static const struct {
    uint16_t reg;
    uint16_t link;
    uint32_t value;
} bridge_registers[] = {
    {0x008, 0x4353, 0}, {0x018, 0, 0x404062e6u}, {0x104, 0x4357, 0},
    {0x108, 0x435b, 0}, {0x110, 0x435f, 0}, {0x124, 0x4363, 0},
    {0x128, 0x4367, 0}, {0x130, 0x436b, 0}, {0x134, 0x436f, 0},
    {0x13c, 0, 0x1a0u}, {0x50c, 0, 0x6e0000u}, {0x600, 0x4373, 0},
    {0x60c, 0, 0x20u},
};

int FM_CardBridge_present(const struct FM_CardBridge *board)
{
    return (*(volatile uint32_t *)board->presence & board->presence_mask) == board->presence_inserted;
}

int FM_CardBridge_start(const struct FM_CardBridge *board,
                         const uint16_t *program, uint32_t program_bytes,
                         const uint8_t *link, uint16_t *identify)
{
    uintptr_t host = board->host;
    uint8_t file[7] = {0, 0, 0, 0, 0, 0x40u, 0};
    uint8_t reply[7];
    uint32_t index;
    uint32_t tries;

    if (!FM_CardBridge_present(board))
        return FM_CardBridge_NO_CARD;
    if (start_host(host, link) != 0)
        return FM_CardBridge_HOST;

    file[1] = (uint8_t)(program_bytes / 512u);
    file[6] = 0xf7u;
    if (FM_CardBridge_transfer(host, 0, file, (uint16_t *)program, program_bytes / 512u, 1) != 0)
        return FM_CardBridge_UPLOAD;
    for (index = 0; index < sizeof(bridge_registers) / sizeof(bridge_registers[0]); ++index) {
        uint32_t value = bridge_registers[index].link
            ? link32(link, bridge_registers[index].link) : bridge_registers[index].value;
        if (write_register(host, bridge_registers[index].reg, value) != 0)
            return FM_CardBridge_REGISTER;
    }
    FM_CardBridge_delayMicroseconds(MS(120));
    if (write_register(host, 0x24, 1u) != 0)
        return FM_CardBridge_START;
    *reg8(host, 0x2a3) = 0;
    reset_link(host);
    FM_CardBridge_delayMicroseconds(MS(10));
    if (wait_link(host) != 0)
        return FM_CardBridge_START;
    *reg8(host, 0x2a1) = 1u;
    *reg32(host, 0x244) = 0xffffffffu;

    file[1] = 1u;
    file[6] = 0xecu;
    for (tries = 0; tries < 300; ++tries) {
        if (FM_CardBridge_transfer(host, 0, file, identify, 1, 0) == 0 && (identify[149] & 1u) != 0
                && (identify[60] | identify[61]) != 0)
            break;
        FM_CardBridge_delayMicroseconds(MS(10));
    }
    if (tries == 300)
        return FM_CardBridge_IDENTIFY;

    file[1] = 0;
    file[6] = 0xd1u;
    if (command(host, file, reply) != 0
            || ((reply[5] & 7u) != 1u && (reply[5] & 7u) != 4u))
        return FM_CardBridge_STATUS;
    return 0;
}

int FM_CardBridge_read(const struct FM_CardBridge *board, uint32_t lba,
                        uint32_t count, uint16_t *buffer)
{
    uint8_t previous[5];
    uint8_t current[7];
    previous[0] = 0;
    previous[1] = (uint8_t)(count >> 8);
    previous[2] = (uint8_t)(lba >> 24);
    previous[3] = 0;
    previous[4] = 0;
    current[0] = 0;
    current[1] = (uint8_t)count;
    current[2] = (uint8_t)lba;
    current[3] = (uint8_t)(lba >> 8);
    current[4] = (uint8_t)(lba >> 16);
    current[5] = 0x40u;
    current[6] = 0x24u;
    return FM_CardBridge_transfer(board->host, previous, current, buffer, count, 0) == 0 ? 0 : FM_CardBridge_COMMAND;
}
