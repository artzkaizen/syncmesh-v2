/** A piece of a small frame, which packets came, a piece of a large frame, and that the link is over. */
export const [SMALL, SEEN, LARGE, OVER] = [1, 2, 3, 4] as const;
export type Lane = typeof SMALL | typeof LARGE;
/** `[u8 kind][u16 run]`: all of a last packet. */
export const OVER_BYTES = 3;
/** Which opening of the far side's end a packet came from. */
export const packetRun = (packet: Uint8Array): number =>
  packet.length < OVER_BYTES ? -1 : new DataView(packet.buffer, packet.byteOffset).getUint16(1);

/** Ahead of a large frame: how many small ones were sent before it, which it waits for. */
export const AFTER_BYTES = 2;

/** How far one 16-bit counter is ahead of another, and under zero where it is behind. */
export const ahead = (a: number, b: number): number => (((a - b) & 0xff_ff) ^ 0x80_00) - 0x80_00;
/**
 * `[u8 kind][u16 run][u32 number][u16 frame][u16 piece][u16 pieces]`. The run is picked anew each
 * time a link opens, so a device that started again is not taken for the one it was.
 */
export const HEAD = 13;
/** `[u8 kind][u16 run][u32 newest]`, then one bit for each packet before it. */
export const SEEN_HEAD = 7;
export const SEEN_BITS = 256;
/** What one side holds for the other: past it a sender is told so, and a stranger is not listened to. */
export const MOST_HELD = 8 * 1024 * 1024;
