/** Where a server's files are reached, under its sync path. */
export const filesPath = (path: string): string => `${path.replace(/\/+$/, "")}/files`;

/** Asks how much of a file the server has, in place of the file. */
export const HELD = "held";
