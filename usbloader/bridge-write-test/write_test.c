/* SD card write test through the X-T1 card bridge, from RAM, on a camera
 * running stock. It runs upstream's driver (justjake/x70view#4140:
 * card_bridge.c starts the bridge, card_bridge_volume.c's FM_CardBridge_write
 * writes) the way upstream's ram_test.c runs it: as an ordinary stock thread,
 * under stock's SATA host lock, on stock's clock, with a deadline.
 *
 * It writes one sector only, and only one that no file system uses: the last
 * sector of the gap between the MBR and the first partition. It reads the
 * sector first, writes a pattern, reads it back, writes the original back
 * and reads that back. If anything stops it between the two writes, the
 * pattern stays in that unused sector and MODE_RESTORE puts the original back
 * from the buffer.
 *
 * Modes:
 * - MODE_NONE: returns; checks the call path.
 * - MODE_READ: starts the bridge, reads the MBR and the target. No write.
 * - MODE_WRITE: as MODE_READ, then the write cycle. The host must send the
 *   target and the original's CRC-32 that MODE_READ reported, and the write
 *   key; anything else is refused before any write.
 * - MODE_RESTORE: writes the original kept in the buffer back to the target,
 *   after the same checks. */
#include "card_bridge_platform.h"
#include "fm_card_bridge_volume.h"
#include <string.h>

#define REG CARD_BRIDGE_REG

#define REQUEST_ABI 0x57540001u /* 'WT', version 1 */
#define WRITE_KEY 0x46574b31u   /* 'FWK1' */

enum { MODE_NONE, MODE_READ, MODE_WRITE, MODE_RESTORE };

/* Results besides the driver's own codes (-1 .. -8). */
enum {
    TEST_DONE = 0,
    TEST_REQUEST = -100,   /* not a request this build understands */
    TEST_TIMER = -101,     /* the timer is not in stock's mode */
    TEST_DEADLINE = -103,  /* a step ran past the deadline */
    TEST_BUSY = -104,      /* stock's SATA interrupt handler is installed */
    TEST_NO_MBR = -110,    /* sector 0 has no 0x55AA signature */
    TEST_LAYOUT = -111,    /* no unused sector before the first partition */
    TEST_TARGET = -112,    /* target or original differ from the host's */
    TEST_READ = -113,
    TEST_WRITE = -114,
    TEST_MISMATCH = -115,  /* the pattern did not read back */
    TEST_RESTORE_WRITE = -116,
    TEST_RESTORE_MISMATCH = -117,
};

/* Steps, so a failure says where it stopped. */
enum {
    STEP_NONE, STEP_START, STEP_MBR, STEP_ORIGINAL, STEP_PATTERN, STEP_READBACK,
    STEP_RESTORE, STEP_RESTORED, STEP_DONE,
};

#define STOCK_RELOAD 30000u
#define STOCK_CONTROL 0x23u
#define STOCK_COUNTS_PER_US 3u

#define SECTOR 512u
/* The buffer: MBR, original, pattern, the sector read back. */
#define AT_MBR 0u
#define AT_ORIGINAL 512u
#define AT_PATTERN 1024u
#define AT_CHECK 1536u
#define BUFFER_BYTES 2048u

struct request {
    /* Set by the host. */
    uint32_t abi;
    uint32_t mode;
    uint32_t deadline_ms;
    uint32_t program;
    uint32_t program_bytes;
    uint32_t link;
    uint32_t lock;
    uint32_t unlock;
    uint32_t handler;
    uint32_t tick;
    uint32_t buffer;
    uint32_t buffer_bytes;
    uint32_t key;            /* WRITE_KEY for MODE_WRITE and MODE_RESTORE */
    uint32_t expect_target;  /* MODE_READ's target */
    uint32_t expect_crc32;   /* MODE_READ's original CRC-32 */
    /* Written by the test. */
    uint32_t calls;
    int32_t status;
    uint32_t step;
    uint32_t started_ms;
    uint32_t ended_ms;
    uint32_t sectors;
    uint32_t mbr_signature;
    uint32_t first_type;
    uint32_t first_start;
    uint32_t target;
    uint32_t original_crc32;
    uint32_t pattern_crc32;
    uint32_t readback_crc32;
    uint32_t restored_crc32;
    uint32_t write_ms;
    uint32_t restore_ms;
    uint32_t sector_reads;
    uint32_t sector_writes;
    /* Working memory. */
    uint32_t stack;
    uint32_t begin_tick;
    uint16_t identify[256];
};

static struct request *active;

uint32_t ram_test_mask_interrupts(void);
void ram_test_restore_interrupts(uint32_t cpsr);
int ram_test_try(int (*step)(void *), void *argument, uint32_t *stack);
void ram_test_abort(uint32_t stack, int value) __attribute__((noreturn));

/* card_bridge_volume.c copies odd buffers; this test never passes one. */
void *memcpy(void *destination, const void *source, size_t size)
{
    uint8_t *to = destination;
    const uint8_t *from = source;
    while (size--)
        *to++ = *from++;
    return destination;
}

static uint32_t counts(void)
{
    return REG(card_bridge_catalog.timers);
}

static uint32_t elapsed_ms(void)
{
    return REG(active->tick) - active->begin_tick;
}

/* As ram_test.c: at least microseconds on stock's timer, then the deadline. */
void ram_test_delay_us(uint32_t microseconds)
{
    uint32_t wanted = microseconds * STOCK_COUNTS_PER_US;
    uint32_t last = counts();
    uint32_t passed = 0;
    while (passed < wanted) {
        uint32_t now = counts();
        passed += now >= last ? now - last : now + STOCK_RELOAD - last;
        last = now;
    }
    if (elapsed_ms() > active->deadline_ms)
        ram_test_abort(active->stack, TEST_DEADLINE);
}

static uint32_t crc32(const uint8_t *data, uint32_t size)
{
    uint32_t crc = 0xffffffffu;
    while (size--) {
        uint32_t bit;
        crc ^= *data++;
        for (bit = 0; bit < 8; ++bit)
            crc = crc >> 1 ^ (0xedb88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

static int same(const uint8_t *a, const uint8_t *b)
{
    uint32_t i;
    for (i = 0; i < SECTOR; ++i)
        if (a[i] != b[i])
            return 0;
    return 1;
}

static uint32_t le32(const uint8_t *p)
{
    return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static uint8_t *at(struct request *r, uint32_t offset)
{
    return (uint8_t *)r->buffer + offset;
}

static int read_sector(struct request *r, uint32_t lba, uint32_t offset)
{
    r->sector_reads++;
    return FM_CardBridge_read(&card_bridge_catalog.board, lba, 1, (uint16_t *)(void *)at(r, offset));
}

static int write_sector(struct request *r, uint32_t lba, uint32_t offset)
{
    r->sector_writes++;
    return FM_CardBridge_write(&card_bridge_catalog.board, lba, 1, (const uint16_t *)(const void *)at(r, offset));
}

/* The target: the last sector before the first partition, if it lies in no
 * partition, is not sector 0, and the card is not GPT. */
static int find_target(struct request *r)
{
    const uint8_t *mbr = at(r, AT_MBR);
    uint32_t first = 0xffffffffu;
    uint32_t target;
    uint32_t entry;

    r->mbr_signature = mbr[510] | (uint32_t)mbr[511] << 8;
    if (r->mbr_signature != 0xaa55u)
        return TEST_NO_MBR;
    for (entry = 0; entry < 4; ++entry) {
        const uint8_t *e = mbr + 446 + 16 * entry;
        uint32_t start = le32(e + 8);
        if (e[4] == 0)
            continue;
        if (e[4] == 0xee)
            return TEST_LAYOUT;
        if (start < first) {
            first = start;
            r->first_type = e[4];
        }
    }
    r->first_start = first;
    if (first == 0xffffffffu || first < 2 || first > r->sectors)
        return TEST_LAYOUT;
    target = first - 1;
    for (entry = 0; entry < 4; ++entry) {
        const uint8_t *e = mbr + 446 + 16 * entry;
        uint32_t start = le32(e + 8);
        uint32_t size = le32(e + 12);
        if (e[4] != 0 && target >= start && target - start < size)
            return TEST_LAYOUT;
    }
    r->target = target;
    return 0;
}

/* A pattern that differs from the original in every 32-bit word. */
static void make_pattern(struct request *r)
{
    uint32_t *pattern = (uint32_t *)(void *)at(r, AT_PATTERN);
    const uint32_t *original = (const uint32_t *)(const void *)at(r, AT_ORIGINAL);
    uint32_t seed = 0x464d5754u ^ r->target ^ REG(r->tick);
    uint32_t i;
    for (i = 0; i < SECTOR / 4; ++i) {
        uint32_t word = seed ^ (i * 0x9e3779b1u);
        pattern[i] = word != original[i] ? word : ~word;
    }
}

static int checked(struct request *r)
{
    if (r->key != WRITE_KEY || r->target != r->expect_target
            || r->original_crc32 != r->expect_crc32)
        return TEST_TARGET;
    return 0;
}

/* Writes the original back and reads it back. */
static int restore(struct request *r)
{
    uint32_t begin;
    r->step = STEP_RESTORE;
    begin = elapsed_ms();
    if (write_sector(r, r->target, AT_ORIGINAL) != 0)
        return TEST_RESTORE_WRITE;
    r->restore_ms = elapsed_ms() - begin;
    r->step = STEP_RESTORED;
    if (read_sector(r, r->target, AT_CHECK) != 0)
        return TEST_READ;
    r->restored_crc32 = crc32(at(r, AT_CHECK), SECTOR);
    return same(at(r, AT_CHECK), at(r, AT_ORIGINAL)) ? 0 : TEST_RESTORE_MISMATCH;
}

static int run(void *argument)
{
    struct request *r = argument;
    int status;
    uint32_t begin;
    uint32_t cpsr = ram_test_mask_interrupts();
    card_bridge_prepare();
    ram_test_restore_interrupts(cpsr);

    r->step = STEP_START;
    status = FM_CardBridge_start(&card_bridge_catalog.board, (const uint16_t *)r->program,
                                 r->program_bytes, (const uint8_t *)r->link, r->identify);
    r->started_ms = elapsed_ms();
    if (status != 0)
        return status;
    r->sectors = r->identify[60] | (uint32_t)r->identify[61] << 16;

    if (r->mode == MODE_RESTORE) {
        /* The original from the earlier run is still in the buffer. */
        r->target = r->expect_target;
        r->original_crc32 = crc32(at(r, AT_ORIGINAL), SECTOR);
        if ((status = checked(r)) != 0)
            return status;
        return restore(r);
    }

    r->step = STEP_MBR;
    if (read_sector(r, 0, AT_MBR) != 0)
        return TEST_READ;
    if ((status = find_target(r)) != 0)
        return status;
    r->step = STEP_ORIGINAL;
    if (read_sector(r, r->target, AT_ORIGINAL) != 0)
        return TEST_READ;
    r->original_crc32 = crc32(at(r, AT_ORIGINAL), SECTOR);
    if (r->mode == MODE_READ)
        return TEST_DONE;

    if ((status = checked(r)) != 0)
        return status;
    make_pattern(r);
    r->pattern_crc32 = crc32(at(r, AT_PATTERN), SECTOR);
    r->step = STEP_PATTERN;
    begin = elapsed_ms();
    status = write_sector(r, r->target, AT_PATTERN);
    r->write_ms = elapsed_ms() - begin;
    if (status != 0) {
        /* The sector may hold part of the pattern: put the original back. */
        restore(r);
        return TEST_WRITE;
    }
    r->step = STEP_READBACK;
    status = read_sector(r, r->target, AT_CHECK) != 0 ? TEST_READ : 0;
    if (status == 0) {
        r->readback_crc32 = crc32(at(r, AT_CHECK), SECTOR);
        if (!same(at(r, AT_CHECK), at(r, AT_PATTERN)))
            status = TEST_MISMATCH;
    }
    {
        int restored = restore(r);
        if (restored != 0)
            return restored;
    }
    if (status != 0)
        return status;
    r->step = STEP_DONE;
    return TEST_DONE;
}

static int test(struct request *r)
{
    int status;
    if (REG(card_bridge_catalog.timers + 0x4) != STOCK_RELOAD
            || REG(card_bridge_catalog.timers + 0x8) != STOCK_CONTROL)
        return TEST_TIMER;
    if (r->buffer_bytes < BUFFER_BYTES || (r->buffer & 3u) != 0)
        return TEST_REQUEST;
    ((void (*)(void))r->lock)();
    r->begin_tick = REG(r->tick);
    status = REG(r->handler) != 0 ? TEST_BUSY : ram_test_try(run, r, &r->stack);
    r->ended_ms = elapsed_ms();
    ((void (*)(void))r->unlock)();
    return status;
}

void ram_test_run(struct request *r)
{
    active = r;
    if (r->abi != REQUEST_ABI)
        r->status = TEST_REQUEST;
    else if (r->mode == MODE_NONE)
        r->status = TEST_DONE;
    else if (r->mode == MODE_READ || r->mode == MODE_WRITE || r->mode == MODE_RESTORE)
        r->status = test(r);
    else
        r->status = TEST_REQUEST;
    r->calls++;
}
