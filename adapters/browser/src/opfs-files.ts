import type { FileStore } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";

/** A file's own handle with the exclusive way to write it, which only a worker has. */
interface WritableHandle extends FileSystemFileHandle {
  readonly createSyncAccessHandle?: () => Promise<{
    readonly write: (bytes: Uint8Array, options: { readonly at: number }) => number;
    readonly flush: () => void;
    readonly close: () => void;
  }>;
}

/** The directory at a path of the origin's private files, made where it is not there. */
const directoryAt = async (path: string): Promise<FileSystemDirectoryHandle> => {
  let at = await navigator.storage.getDirectory();
  for (const name of path.split("/").filter(Boolean))
    at = await at.getDirectoryHandle(encodeURIComponent(name), { create: true });
  return at;
};

/**
 * Files in the origin's private file system, one to a file: the platform hands a page a handle on
 * one without reading it, and the device's database stays small.
 *
 * @param path The directory, which is this copy's own.
 */
export function opfsFileStore(path: string): FileStore {
  let opening: Promise<FileSystemDirectoryHandle> | undefined;
  const directory = () => (opening ??= directoryAt(path));
  /** The file as it is on disk now; nothing where there is none. */
  const file = async (name: string): Promise<File | undefined> => {
    const found = await Result.tryPromise({
      try: async () => (await (await directory()).getFileHandle(name)).getFile(),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (found.isOk()) return found.value;
    if (found.error.name === "NotFoundError") return undefined;
    throw found.error;
  };
  return {
    held: async (name) => (await file(name))?.size ?? 0,
    read: async (name, at, length) => {
      const part = (await file(name))?.slice(at, at + length);
      return part === undefined ? new Uint8Array() : new Uint8Array(await part.arrayBuffer());
    },
    append: async (name, at, bytes) => {
      const handle: WritableHandle = await (
        await directory()
      ).getFileHandle(name, { create: true });
      if (handle.createSyncAccessHandle !== undefined) {
        const open = await handle.createSyncAccessHandle();
        open.write(bytes, { at });
        open.flush();
        open.close();
        return;
      }
      const writing = await handle.createWritable({ keepExistingData: true });
      await writing.write({ type: "write", position: at, data: Uint8Array.from(bytes) });
      await writing.close();
    },
    remove: async (name) => {
      const gone = await Result.tryPromise({
        try: async () => (await directory()).removeEntry(name),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (gone.isErr() && gone.error.name !== "NotFoundError") throw gone.error;
    },
    // a slice of all of it is the same bytes on disk, under the type the row says
    blob: async (name, type) =>
      (await file(name))?.slice(0, undefined, type) ?? new Blob([], { type }),
  };
}
