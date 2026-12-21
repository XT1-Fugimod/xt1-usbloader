/* Stand-in for decomp/mods/lib/fatfs/include/x70_fatfs.h: card_bridge_volume.c
 * needs only the block device struct, copied here unchanged, and not FatFs
 * (ff.h). The write test calls FM_CardBridge_write; the volume functions
 * are linked but never called. */
#ifndef X70_FATFS_H
#define X70_FATFS_H

#include <stdint.h>

struct x70_fatfs_block_device {
    void *context;
    uint32_t sector_count;
    int (*initialize)(void *context);
    int (*status)(void *context);
    int (*read)(void *context, uint32_t lba, uint32_t sectors, void *data);
    int (*write)(void *context, uint32_t lba, uint32_t sectors, const void *data);
    int (*sync)(void *context);
};

#endif
