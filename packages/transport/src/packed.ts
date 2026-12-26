import { Result } from "@syncmesh/result";
import { decodeCbor, encodeCbor } from "@syncmesh/wire";
import { deflateSync, inflateSync } from "fflate";

import { KIND, frameClass } from "./frame-parts.js";

/*
 * Access records that go together, made smaller together. A person's record says their account,
 * device and dates twice, and the next person's says the same partition and role again: of some
 * 420 bytes about 240 are left.
 *
 * Only these are packed. Beside a text somebody else chooses, the length of a packed one tells
 * something of what it says, so nothing a person wrote is.
 */

/** So many go as one, which stays under what counts as small on a slow radio. */
const TOGETHER = 16;
/** More than any that is sent unpacks to: what claims to be larger is not unpacked. */
const MOST_BYTES = 1 << 18;

/** The frames that carry these records: `[grant, length, packed]`, or each as it is. */
export const packedGrants = (
  wires: readonly Uint8Array[],
  alone: (wire: Uint8Array) => Uint8Array,
): readonly Uint8Array[] => {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < wires.length; at += TOGETHER) {
    const some = wires.slice(at, at + TOGETHER);
    const whole = encodeCbor([...some]);
    const packed = deflateSync(whole);
    if (some.length > 1 && whole.length <= MOST_BYTES && packed.length < whole.length)
      frames.push(encodeCbor([KIND.grant, whole.length, packed]));
    else frames.push(...some.map(alone));
  }
  return frames;
};

/** The records of a frame that carries several, or nothing for any other frame. */
export const unpackedGrants = (frame: Uint8Array): readonly Uint8Array[] | undefined => {
  if (frameClass(frame) !== KIND.grant) return undefined;
  const outer = decodeCbor(frame).unwrapOr(undefined);
  if (!Array.isArray(outer)) return undefined;
  const [, length, packed] = outer;
  if (!(packed instanceof Uint8Array) || !Number.isSafeInteger(length)) return undefined;
  const claimed = Number(length);
  if (claimed <= 0 || claimed > MOST_BYTES) return [];
  const whole = Result.try(() => inflateSync(packed, { out: new Uint8Array(claimed) }));
  const wires = whole.andThen(decodeCbor).unwrapOr(undefined);
  if (!Array.isArray(wires)) return [];
  return wires.filter((each): each is Uint8Array => each instanceof Uint8Array);
};
