import type { FileRef, FileStanding, Files } from "@syncmesh/procedures/device";

import { soleFiles } from "@syncmesh/procedures/device";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "octane";

/**
 * A file, as a component draws it. `url` is set once its bytes are on this device, and before
 * that where the server's store shows the file itself, so a video plays while it is fetched.
 *
 * `status` is `here` once the device holds the file, and before that says why it does not:
 * `fetching` while it arrives, `not-fetched` while it waits its turn or there is no reference,
 * `slow-link` where a device in reach has it over a link too slow for one this large,
 * `unavailable` when nobody in reach has it, and `removed` when no row names it any longer.
 * `progress` is the share of the bytes on this device, from 0 to 1, and `error` says what is wrong.
 */
export interface FileReading extends Omit<FileStanding, "onServer"> {
  readonly url: string | undefined;
}

/** The files of the client a `<SyncProvider>` was given, for the references drawn under it. */
export const FilesContext = createContext<Files | undefined>(undefined);

const NO_REFERENCE: FileStanding = {
  status: "not-fetched",
  progress: 0,
  error: undefined,
  onServer: false,
};

const WHICH_CLIENT: FileStanding = {
  ...NO_REFERENCE,
  status: "unavailable",
  error: new Error(
    "this page has no client, or more than one: draw this under <SyncProvider client={client}> so the file is fetched through that one",
  ),
};

/** How one file stands, read again only when it moved: a store has to answer the same object twice. */
const useStanding = (files: Files | undefined, hash: string | undefined): FileStanding => {
  const last = useRef(NO_REFERENCE);
  const read = useCallback((): FileStanding => {
    const next =
      hash === undefined
        ? NO_REFERENCE
        : files === undefined
          ? WHICH_CLIENT
          : files["~standing"]({ hash });
    const { status, progress, error } = last.current;
    const same = status === next.status && progress === next.progress && error === next.error;
    if (!same) last.current = next;
    return last.current;
  }, [files, hash]);
  const follow = useCallback(
    (listener: () => void) =>
      hash === undefined || files === undefined
        ? () => undefined
        : files["~follow"]({ hash }, listener),
    [files, hash],
  );
  return useSyncExternalStore(follow, read, read);
};

/**
 * A file reference from a row, as something to draw. The device fetches the file while it is on
 * screen, through the client of the nearest `<SyncProvider>`, or the page's own when it has one.
 *
 * @param ref - A file reference, or nothing for a row that names no file.
 *
 * @example
 * const { url, status } = useFile(note.photo);
 * return status === "here" ? <img src={url} /> : <Placeholder status={status} />;
 */
export function useFile(ref: Pick<FileRef, "hash"> | null | undefined): FileReading {
  const provided = useContext(FilesContext);
  const files = provided ?? soleFiles();
  const hash = ref?.hash;
  const { status, progress, error } = useStanding(files, hash);
  const [url, setUrl] = useState<string>();
  const here = status === "here";
  useEffect(() => {
    if (hash === undefined || files === undefined) return setUrl(undefined);
    let live = true;
    if (!here) {
      setUrl(undefined);
      void files["~address"]({ hash }).then((address) => {
        if (live) setUrl(address);
      });
      return () => {
        live = false;
      };
    }
    let made: string | undefined;
    void files.get({ hash }).then(async (got) => {
      if (got.isErr()) return;
      const { url: placed, blob } = got.value;
      // a phone shows a file from where it is; a browser is handed an address for the bytes
      const address = placed === undefined ? undefined : await placed();
      if (address === undefined) made = URL.createObjectURL(await blob());
      if (live) setUrl(address ?? made);
      else if (made !== undefined) URL.revokeObjectURL(made);
    });
    return () => {
      live = false;
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [files, hash, here]);
  return { url, status, progress, error };
}
