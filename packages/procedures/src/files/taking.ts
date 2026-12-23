import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";

import { Result, type Result as ResultType } from "@syncmesh/result";
import { MB } from "@syncmesh/schema";
import { bytesToHex, sha256 } from "@syncmesh/wire";

import type { FileSource } from "./source.js";

import { inParts } from "./digest.js";
import { FileFailed, FileTooLarge, type FileError } from "./errors.js";
import { readSource } from "./source.js";

/**
 * Copies a source into a store under the hash of its bytes, reading it once and holding no more
 * than a part of it in memory.
 */
export async function takeSource(
  source: FileSource,
  bytes: FileStore,
  largest: number,
): Promise<ResultType<FileRef, FileError>> {
  const { stream, size: claimed, type, name } = readSource(source);
  const over = new FileTooLarge({
    message: `files of at most ${(largest / MB).toFixed(0)} MB are taken here`,
  });
  if (claimed !== undefined && claimed > largest) return Result.err(over);
  // its name is the hash of all of it, so it is kept under another until the last byte was read
  const arriving = `put-${crypto.randomUUID()}`;
  const taken = await Result.tryPromise({
    try: async () => {
      const hash = sha256.create();
      let at = 0;
      for await (const part of inParts(stream())) {
        if (at + part.byteLength > largest) return undefined;
        hash.update(part);
        await bytes.append(arriving, at, part);
        at += part.byteLength;
      }
      const named = bytesToHex(hash.digest());
      if ((await bytes.held(named)) !== at) {
        await bytes.remove(named);
        for (let from = 0; from < at;) {
          const part = await bytes.read(arriving, from, MB);
          await bytes.append(named, from, part);
          from += part.byteLength;
        }
      }
      return { hash: named, size: at, type, ...(name !== undefined && { name }) };
    },
    catch: (cause) => new FileFailed({ message: "the file could not be kept", cause }),
  });
  await Result.tryPromise(() => bytes.remove(arriving));
  return taken.andThen((ref) => (ref === undefined ? Result.err(over) : Result.ok(ref)));
}
