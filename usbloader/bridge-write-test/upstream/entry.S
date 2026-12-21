/* Entry points of the card bridge RAM test. Stock's diagnostic query callback
 * calls them with r0 = the query's argument and r1 = its two output words, and
 * expects zero in r0. */
    .syntax unified
    .arm

/* Calls output[1](argument) and returns its result in output[0]. The host
 * copies these 32 bytes into a borrowed scratch slot to reach stock's heap
 * before the test has any memory of its own, so they hold no address. */
    .section .start, "ax", %progbits
    .global ram_test_call
ram_test_call:
    push    {r4, lr}
    mov     r4, r1
    ldr     r12, [r1, #4]
    blx     r12
    str     r0, [r4]
    mov     r0, #0
    pop     {r4, pc}
    nop

/* Runs the request r0 points to. */
    .global ram_test_entry
ram_test_entry:
    push    {r4, lr}
    ldr     r12, =ram_test_run
    blx     r12
    mov     r0, #0
    pop     {r4, pc}
    .ltorg

    .text
/* uint32_t ram_test_mask_interrupts(void): masks IRQ and FIQ on this CPU and
 * returns the previous CPSR. */
    .global ram_test_mask_interrupts
    .type ram_test_mask_interrupts, %function
ram_test_mask_interrupts:
    mrs     r0, cpsr
    cpsid   if
    bx      lr

/* void ram_test_restore_interrupts(uint32_t cpsr) */
    .global ram_test_restore_interrupts
    .type ram_test_restore_interrupts, %function
ram_test_restore_interrupts:
    msr     cpsr_c, r0
    bx      lr

/* int ram_test_try(int (*step)(void *), void *argument, uint32_t *stack):
 * calls step. Returns its result, or the value given to ram_test_abort. */
    .global ram_test_try
    .type ram_test_try, %function
ram_test_try:
    push    {r4-r11, lr}
    sub     sp, sp, #4
    str     sp, [r2]
    mov     r12, r0
    mov     r0, r1
    blx     r12
    add     sp, sp, #4
    pop     {r4-r11, pc}

/* void ram_test_abort(uint32_t stack, int value): leaves ram_test_try. */
    .global ram_test_abort
    .type ram_test_abort, %function
ram_test_abort:
    mov     sp, r0
    mov     r0, r1
    add     sp, sp, #4
    pop     {r4-r11, pc}
