import { bytesToHex, sha256 } from "@syncmesh/wire";

/** A short name made from `text` that says nothing about it. */
export const digest = (text: string, length: number): string =>
  bytesToHex(sha256(new TextEncoder().encode(text))).slice(0, length);
