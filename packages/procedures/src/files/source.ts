import type { FileRef } from "@syncmesh/schema";

/** What a file is taken from: a `File` or `Blob` as a form or a drop hands it over, a stream, or bytes. */
export type FileSource = Uint8Array | Blob | ReadableStream<Uint8Array>;

const UNKNOWN_TYPE = "application/octet-stream";

/** One buffer as a stream. */
export const oneStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/** A source's bytes as a stream, and what it says of itself beside them. */
export function readSource(source: FileSource) {
  if (source instanceof Uint8Array)
    return {
      stream: () => oneStream(source),
      size: source.byteLength,
      type: UNKNOWN_TYPE,
      name: undefined,
    };
  if (source instanceof ReadableStream)
    return { stream: () => source, size: undefined, type: UNKNOWN_TYPE, name: undefined };
  // SAFETY: a `File` is a `Blob` with a name, read as the one member it adds
  const { name } = source as Partial<Pick<File, "name">>;
  return {
    stream: (): ReadableStream<Uint8Array> => source.stream(),
    size: source.size,
    type: source.type === "" ? UNKNOWN_TYPE : source.type,
    name: name === "" ? undefined : name,
  };
}

/** A file's bytes, read when asked for: the shape files-sdk hands a file back in. */
export interface StoredFile {
  readonly name?: string;
  readonly type: string;
  readonly size: number;
  readonly stream: () => ReadableStream<Uint8Array>;
  readonly blob: () => Promise<Blob>;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
  readonly text: () => Promise<string>;
  /** An address to show it from without reading it, on a phone. */
  readonly url?: () => Promise<string>;
  /** The bytes from one place to another, for an answer to a request that names a range. */
  readonly "~part": (from: number, end: number) => Promise<ReadableStream<Uint8Array>>;
}

/** A file whose bytes `read` hands over, from one place in it to another. */
export function storedFile(
  { size, type, name }: Omit<FileRef, "hash">,
  read: (from: number, end: number) => Promise<ReadableStream<Uint8Array>>,
): StoredFile {
  const stream = (): ReadableStream<Uint8Array> => {
    // opened once, when somebody first reads
    let opened: Promise<ReadableStream<Uint8Array>> | undefined;
    const source = () => (opened ??= read(0, size));
    return new ReadableStream({
      pull: async (controller) => {
        const reader = (await source()).getReader();
        const { done, value } = await reader.read();
        reader.releaseLock();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: async (cause) => (await source()).cancel(cause),
    });
  };
  const answer = () => new Response(stream(), { headers: { "content-type": type } });
  return {
    type,
    size,
    ...(name !== undefined && { name }),
    stream,
    blob: async () => new Blob([await answer().arrayBuffer()], { type }),
    arrayBuffer: () => answer().arrayBuffer(),
    text: () => answer().text(),
    "~part": read,
  };
}
