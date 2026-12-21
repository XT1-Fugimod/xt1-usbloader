/* Block device over a started card bridge. */
#include "fm_card_bridge_volume.h"
#include "card_bridge_transfer.h"

#include <string.h>

#define SECTOR 512u
/* FM_CardBridge_read takes up to 256 sectors, WRITE SECTORS up to 255. */
#define READ_SECTORS 256u
#define WRITE_SECTORS 255u

int FM_CardBridge_write(const struct FM_CardBridge *bridge, uint32_t lba,
                        uint32_t count, const uint16_t *buffer)
{
    uint8_t previous[5] = {0, 0, 0, 0, 0};
    uint8_t current[7] = {0, 0, 0, 0, 0, 0x40u, 0x30u};
    int extended = lba + count >= 0x10000000u || lba + count < lba;

    current[1] = (uint8_t)count;
    current[2] = (uint8_t)lba;
    current[3] = (uint8_t)(lba >> 8);
    current[4] = (uint8_t)(lba >> 16);
    if (extended) {
        previous[1] = (uint8_t)(count >> 8);
        previous[2] = (uint8_t)(lba >> 24);
        current[6] = 0x34u;
    } else {
        current[5] = (uint8_t)(0x40u | (lba >> 24));
    }
    return FM_CardBridge_transfer(bridge->host, extended ? previous : 0, current,
                                  (uint16_t *)buffer, count, 1) == 0
        ? 0 : FM_CardBridge_COMMAND;
}

static int volume_status(void *context)
{
    return ((struct FM_CardBridgeVolume *)context)->sector_count != 0 ? 0 : -1;
}

static int volume_read(void *context, uint32_t lba, uint32_t sectors, void *data)
{
    struct FM_CardBridgeVolume *volume = context;
    uint8_t *destination = data;
    int odd = ((uintptr_t)data & 1u) != 0;

    while (sectors != 0) {
        uint32_t count = odd ? 1u : sectors < READ_SECTORS ? sectors : READ_SECTORS;
        if (FM_CardBridge_read(volume->bridge, lba, count,
                               odd ? volume->sector : (uint16_t *)(void *)destination) != 0)
            return -1;
        if (odd)
            memcpy(destination, volume->sector, SECTOR);
        lba += count;
        sectors -= count;
        destination += count * SECTOR;
    }
    return 0;
}

static int volume_write(void *context, uint32_t lba, uint32_t sectors, const void *data)
{
    struct FM_CardBridgeVolume *volume = context;
    const uint8_t *source = data;
    int odd = ((uintptr_t)data & 1u) != 0;

    while (sectors != 0) {
        uint32_t count = odd ? 1u : sectors < WRITE_SECTORS ? sectors : WRITE_SECTORS;
        if (odd)
            memcpy(volume->sector, source, SECTOR);
        if (FM_CardBridge_write(volume->bridge, lba, count,
                                odd ? volume->sector
                                    : (const uint16_t *)(const void *)source) != 0)
            return -1;
        lba += count;
        sectors -= count;
        source += count * SECTOR;
    }
    return 0;
}

int FM_CardBridgeVolume_open(struct FM_CardBridgeVolume *volume,
                             const struct FM_CardBridge *bridge,
                             struct x70_fatfs_block_device *device)
{
    static const uint8_t identify[7] = {0, 1, 0, 0, 0, 0x40u, 0xecu};
    const uint16_t *words = volume->sector;

    volume->bridge = bridge;
    volume->sector_count = 0;
    /* Word 149 bit 0: the bridge has its SD card. Words 100-103: the size
     * stock uses. */
    if (FM_CardBridge_transfer(bridge->host, 0, identify, volume->sector, 1, 0) != 0
            || (words[149] & 1u) == 0)
        return FM_CardBridge_IDENTIFY;
    volume->sector_count = (words[102] | words[103]) != 0
        ? 0xffffffffu : words[100] | (uint32_t)words[101] << 16;
    if (volume->sector_count == 0)
        return FM_CardBridge_IDENTIFY;
    device->context = volume;
    device->sector_count = volume->sector_count;
    device->initialize = volume_status;
    device->status = volume_status;
    device->read = volume_read;
    device->write = volume_write;
    /* A write completes when the bridge reports it; stock sends no flush. */
    device->sync = 0;
    return 0;
}
