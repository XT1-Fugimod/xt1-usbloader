/* A started card bridge as a FatFs block device.
 *
 * The loader that read FM_EXR2.BIN leaves the bridge running, so this half of
 * the driver only sends IDENTIFY, reads and writes. It cannot start the bridge
 * again: that takes the program and link values the loader reads from internal
 * storage. A failed transfer is therefore final. */
#ifndef FM_CARD_BRIDGE_VOLUME_H
#define FM_CARD_BRIDGE_VOLUME_H

#include "fm_card_bridge.h"
#include "x70_fatfs.h"

struct FM_CardBridgeVolume {
    const struct FM_CardBridge *bridge;
    uint32_t sector_count;
    /* IDENTIFY data, then the sector an odd buffer address goes through. */
    uint16_t sector[256];
};

/* Writes count sectors (1-255) from buffer (16-bit aligned) to lba, with the
 * command stock selects: WRITE SECTORS below sector 2^28, else WRITE SECTORS
 * EXT. Returns 0 or FM_CardBridge_COMMAND. */
int FM_CardBridge_write(const struct FM_CardBridge *bridge, uint32_t lba,
                        uint32_t count, const uint16_t *buffer);

/* Asks a started bridge for its SD card's size and fills a caller-owned block
 * device whose callbacks use volume. Both must outlive the mounted volume.
 * Returns 0, or FM_CardBridge_IDENTIFY when the bridge does not answer or
 * reports no SD card. */
int FM_CardBridgeVolume_open(struct FM_CardBridgeVolume *volume,
                             const struct FM_CardBridge *bridge,
                             struct x70_fatfs_block_device *device);

#endif
