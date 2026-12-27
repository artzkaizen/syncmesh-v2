import type { FileStore } from "@syncmesh/storage";

import { Directory, File, FileMode, Paths } from "expo-file-system";

/**
 * Files in the app's own documents, one to a file: the phone shows a photo from its address
 * without reading it, and the device's database stays small.
 *
 * @param copy Which copy they belong to, by the name its database has.
 */
export function phoneFileStore(copy: string): FileStore {
  const directory = new Directory(Paths.document, "syncmesh-files", copy);
  const file = (name: string): File => new File(directory, name);
  return {
    held: (name) => {
      const kept = file(name);
      return Promise.resolve(kept.exists ? kept.size : 0);
    },
    read: (name, at, length) => {
      const from = file(name);
      if (!from.exists || at >= from.size) return Promise.resolve(new Uint8Array());
      const handle = from.open(FileMode.ReadOnly);
      try {
        handle.offset = at;
        return Promise.resolve(handle.readBytes(Math.min(length, from.size - at)));
      } finally {
        handle.close();
      }
    },
    append: (name, at, bytes) => {
      directory.create({ intermediates: true, idempotent: true });
      const to = file(name);
      if (!to.exists) to.create();
      const handle = to.open(FileMode.ReadWrite);
      try {
        handle.offset = at;
        handle.writeBytes(bytes);
      } finally {
        handle.close();
      }
      return Promise.resolve();
    },
    remove: (name) => {
      const gone = file(name);
      if (gone.exists) gone.delete();
      return Promise.resolve();
    },
    // SAFETY: expo's file implements `Blob`, and reads the disk when it is used
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- two declarations of one platform class, whose `stream` types differ in name alone
    blob: (name) => Promise.resolve(file(name) as unknown as Blob),
    url: (name) => Promise.resolve(file(name).uri),
  };
}
