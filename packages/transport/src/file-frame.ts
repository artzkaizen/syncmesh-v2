import { decodeCbor, encodeCbor } from "@syncmesh/wire";

import { KIND, frameClass } from "./frame-parts.js";

/** One message of two devices about a file's bytes, as a frame of their session. */
export const fileFrame = (wire: Uint8Array): Uint8Array => encodeCbor([KIND.file, wire]);

/** The message in a frame that carries one; nothing for any other frame. */
export const readFileFrame = (frame: Uint8Array): Uint8Array | undefined => {
  if (frameClass(frame) !== KIND.file) return undefined;
  const parts = decodeCbor(frame).unwrapOr(undefined);
  const wire = Array.isArray(parts) ? parts[1] : undefined;
  return wire instanceof Uint8Array ? wire : undefined;
};
