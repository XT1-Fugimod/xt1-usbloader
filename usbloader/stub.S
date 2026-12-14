/* usbloader stub: reference source of the words in stub.ts (STUB_CODE).
 *
 * Position-independent A32 for the EXR II Cortex-R5F (ARMv7-R). It is
 * published at vtable[3] and run once by Research(0x10). It contains no
 * firmware address: the four literals at the end are filled by the host
 * (parameter block, signature address, signature value, magic), and every
 * target address travels in the parameter block as data.
 *
 * Parameter block (little endian):
 *   +0  magic 0x4C425355 ("USBL")      +4  op count
 *   +8  status (out)                   +12 ops done (out, progress)
 *   +16 last CALL result r0 (out)      +20 index reached / failing op (out)
 *   +24 word found by a failed CHECK   +28 reserved
 *   +32 ops, 16 bytes each: {kind, a, b, c}; kind bits 0-7 = opcode,
 *       bits 8-31 = small immediate (third CALL argument).
 *     1 CHECK   *a == b, else status 1 and stop
 *     2 WRITE   *a = b, then clean+invalidate D line, invalidate I line
 *     3 CACHE   clean+invalidate D, then invalidate I over [a, a+b)
 *               (same sequence as upstream fm_boot_patch_cache_maintain)
 *     4 CALL    r0 = b, r1 = c, r2 = kind >> 8; blx a; result -> +16
 *     5 IRQOFF  cpsid i
 *     6 IRQRESTORE  restore the I/F bits saved at entry
 * Status: 0 ok, 1 CHECK mismatch, 2 unknown op, 9 bad magic.
 * Signature: *sig = sigval, *(sig+4) = status, written last on every path.
 *
 * Assemble to compare with STUB_CODE:
 *   clang --target=armv7r-none-eabi -c stub.S -o stub.o
 *   llvm-objdump -d stub.o
 */
    .syntax unified
    .arm
    .text
    .global usbloader_stub
usbloader_stub:
    push    {r3-r11, lr}            @ 10 words: keeps the stack 8-byte aligned
    mrs     r11, cpsr
    ldr     r4, lit_param
    ldr     r0, [r4, #0]
    ldr     r1, lit_magic
    cmp     r0, r1
    movne   r0, #9
    bne     finish
    mov     r0, #0
    str     r0, [r4, #8]
    str     r0, [r4, #12]
    ldr     r6, [r4, #4]
    add     r5, r4, #32
    mov     r7, #0
loop:
    cmp     r7, r6
    bhs     done_ok
    ldr     r8, [r5, #0]
    ldr     r0, [r5, #4]
    ldr     r1, [r5, #8]
    ldr     r2, [r5, #12]
    and     r3, r8, #0xff
    cmp     r3, #1
    beq     op_check
    cmp     r3, #2
    beq     op_write
    cmp     r3, #3
    beq     op_cache
    cmp     r3, #4
    beq     op_call
    cmp     r3, #5
    beq     op_irqoff
    cmp     r3, #6
    beq     op_irqrestore
    mov     r0, #2
    b       fail
next:
    add     r7, r7, #1
    str     r7, [r4, #12]
    add     r5, r5, #16
    b       loop
op_check:
    ldr     r3, [r0]
    cmp     r3, r1
    beq     next
    str     r3, [r4, #24]
    mov     r0, #1
    b       fail
op_write:
    str     r1, [r0]
    bic     r0, r0, #31
    mov     r3, #0
    mcr     p15, 0, r0, c7, c14, 1  @ DCCIMVAC
    mcr     p15, 0, r3, c7, c10, 4  @ DSB
    mcr     p15, 0, r0, c7, c5, 1   @ ICIMVAU
    mcr     p15, 0, r3, c7, c10, 4  @ DSB
    mcr     p15, 0, r3, c7, c5, 4   @ ISB
    b       next
op_cache:
    cmp     r1, #0
    beq     next
    add     r1, r0, r1
    bic     r0, r0, #31
    mov     r9, r0
1:  mcr     p15, 0, r9, c7, c14, 1  @ DCCIMVAC
    add     r9, r9, #32
    cmp     r9, r1
    blo     1b
    mov     r3, #0
    mcr     p15, 0, r3, c7, c10, 4  @ DSB
    mov     r9, r0
2:  mcr     p15, 0, r9, c7, c5, 1   @ ICIMVAU
    add     r9, r9, #32
    cmp     r9, r1
    blo     2b
    mcr     p15, 0, r3, c7, c10, 4  @ DSB
    mcr     p15, 0, r3, c7, c5, 4   @ ISB
    b       next
op_call:
    mov     r9, r0
    mov     r0, r1
    mov     r1, r2
    lsr     r2, r8, #8
    blx     r9
    str     r0, [r4, #16]
    b       next
op_irqoff:
    cpsid   i
    b       next
op_irqrestore:
    msr     cpsr_c, r11
    b       next
done_ok:
    mov     r0, #0
fail:
    str     r7, [r4, #20]
finish:
    str     r0, [r4, #8]
    msr     cpsr_c, r11
    ldr     r1, lit_sig
    ldr     r2, lit_sigval
    str     r2, [r1]
    str     r0, [r1, #4]
    mov     r0, #0
    pop     {r3-r11, pc}
lit_param:  .word 0
lit_sig:    .word 0
lit_sigval: .word 0
lit_magic:  .word 0
