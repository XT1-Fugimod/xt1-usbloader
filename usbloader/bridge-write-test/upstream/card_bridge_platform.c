/* The bridge's clock and reset line. */
#include "card_bridge_platform.h"
#include "card_bridge_facts.h"

/* EXR II GPIO ports are 0x40 bytes apart; word 0 writes the levels of the
 * pins whose bits are set in its high half. */
#define GPIO_PORT_STRIDE 0x40u

#define REG CARD_BRIDGE_REG

void card_bridge_prepare(void)
{
    uint32_t reset = card_bridge_catalog.gpio + FACT_RESET_PORT * GPIO_PORT_STRIDE;
    uint32_t divider = card_bridge_catalog.clocks + FACT_DIVIDER_OFFSET;
    REG(divider) = (REG(divider) & ~FACT_DIVIDER_MASK) | FACT_DIVIDER_VALUE;
    REG(reset) = 1u << (FACT_RESET_PIN + 16u);
    FM_CardBridge_delayMicroseconds(2000u);
    REG(reset) = 1u << (FACT_RESET_PIN + 16u) | 1u << FACT_RESET_PIN;
}
