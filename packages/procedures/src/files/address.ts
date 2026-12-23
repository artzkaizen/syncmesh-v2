/** Where a server's files are reached, under its sync path. */
export const filesPath = (path: string): string => `${path.replace(/\/+$/, "")}/files`;

/** Asks how much of a file the server has, in place of the file. */
export const HELD = "held";
/** Asks where to send a file to the store itself, in place of sending a part of it. */
export const DIRECT = "direct";
/** Says a file was sent to the store itself. */
export const ARRIVED = "arrived";
/** Asks where the store hands a file out itself, in place of the file. */
export const ADDRESS = "address";
