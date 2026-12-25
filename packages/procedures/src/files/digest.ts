import type { FileStore } from "@syncmesh/storage";

import { FILE_PART } from "@syncmesh/storage";
import { bytesToHex, sha256 } from "@syncmesh/wire";

/** The hash of a stream's bytes, over `before` where it is given, without holding them all. */
export async function streamDigest(
  source: ReadableStream<Uint8Array>,
  before?: Uint8Array,
): Promise<string> {
  const hash = sha256.create();
  if (before !== undefined) hash.update(before);
  const reader = source.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytesToHex(hash.digest());
    hash.update(value);
  }
}

/** The parts a store holds under a name, from one place in it to another, as a stream. */
export const storedStream = (
  bytes: Pick<FileStore, "read">,
  name: string,
  from: number,
  end: number,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let at = from;
  return new ReadableStream({
    pull: async (controller) => {
      const part = await bytes.read(name, at, Math.min(FILE_PART, end - at));
      if (part.byteLength === 0) return controller.close();
      at += part.byteLength;
      controller.enqueue(Uint8Array.from(part));
      if (at >= end) controller.close();
    },
  });
};

/** A source's bytes in parts of one size, the last one shorter, whatever it hands over at once. */
export async function* inParts(
  source: ReadableStream<Uint8Array>,
  most = FILE_PART,
): AsyncGenerator<Uint8Array> {
  const reader = source.getReader();
  let waiting: Uint8Array[] = [];
  let size = 0;
  const joined = (): Uint8Array => {
    const whole = new Uint8Array(size);
    let at = 0;
    for (const piece of waiting) {
      whole.set(piece, at);
      at += piece.byteLength;
    }
    waiting = [];
    size = 0;
    return whole;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let at = 0; at < value.byteLength;) {
      const piece = value.subarray(at, at + most - size);
      waiting.push(piece);
      size += piece.byteLength;
      at += piece.byteLength;
      if (size === most) yield joined();
    }
  }
  if (size > 0) yield joined();
}
