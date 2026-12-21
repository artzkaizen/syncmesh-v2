import type { FileRef, Files } from "@syncmesh/procedures/device";

import { soleFiles } from "@syncmesh/procedures/device";
import { createContext, useContext, useEffect, useState } from "react";

/**
 * A file, as a component draws it. `url` is set once its bytes are on this device.
 *
 * `status` is `not-fetched` with no reference, `fetching` while the device asks for the bytes,
 * `here` once it holds them, and `unavailable` when nobody in reach has them; `error` then says
 * which. `progress` is the share of the bytes on this device, from 0 to 1: a file arrives whole
 * today, so it reads 0 and then 1. The other statuses of plan/api-redesign.md 15.4 (`slow-link`,
 * `removed`, `awaiting-review`) are not reported yet.
 */
export interface FileReading {
  readonly url: string | undefined;
  readonly status: "not-fetched" | "fetching" | "here" | "unavailable";
  readonly progress: number;
  readonly error: Error | undefined;
}

/** The files of the client a `<SyncProvider>` was given, for the references drawn under it. */
export const FilesContext = createContext<Files | undefined>(undefined);

const NOT_FETCHED: FileReading = {
  url: undefined,
  status: "not-fetched",
  progress: 0,
  error: undefined,
};
const FETCHING: FileReading = { ...NOT_FETCHED, status: "fetching" };

const WHICH_CLIENT =
  "this page has no client, or more than one: draw this under <SyncProvider client={client}> so the file is fetched through that one";

const unavailable = (error: Error): FileReading => ({
  url: undefined,
  status: "unavailable",
  progress: 0,
  error,
});

/**
 * A file reference from a row, as something to draw. The bytes are asked for once per reference,
 * through the client of the nearest `<SyncProvider>`, or the page's own client when it has one.
 *
 * @param ref - A file reference, or `undefined` for a row that names no file.
 *
 * @example
 * const { url, status } = useFile(note.photo);
 * return status === "here" ? <img src={url} /> : <Placeholder status={status} />;
 */
export function useFile(ref: Pick<FileRef, "hash"> | null | undefined): FileReading {
  const provided = useContext(FilesContext);
  const hash = ref?.hash;
  const [reading, setReading] = useState(NOT_FETCHED);
  useEffect(() => {
    if (hash === undefined) return setReading(NOT_FETCHED);
    const files = provided ?? soleFiles();
    if (files === undefined) return setReading(unavailable(new Error(WHICH_CLIENT)));
    let live = true;
    let url: string | undefined;
    setReading(FETCHING);
    void files.get({ hash }).then((fetched) => {
      if (!live) return;
      if (fetched.isErr()) return setReading(unavailable(fetched.error));
      // a copy the page owns: the bytes handed over may sit on a buffer a `Blob` will not take
      url = URL.createObjectURL(new Blob([new Uint8Array(fetched.value)]));
      setReading({ url, status: "here", progress: 1, error: undefined });
    });
    return () => {
      live = false;
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [provided, hash]);
  return reading;
}
