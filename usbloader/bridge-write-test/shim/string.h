/* Freestanding: write_test.c defines memcpy for card_bridge_volume.c. */
#ifndef FM_WRITE_TEST_STRING_H
#define FM_WRITE_TEST_STRING_H
#include <stddef.h>
void *memcpy(void *destination, const void *source, size_t size);
#endif
