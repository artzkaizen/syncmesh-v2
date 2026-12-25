import type { FileRef, FileStanding, Files } from "@syncmesh/procedures/device";
import type { Accessor } from "solid-js";

import { soleFiles } from "@syncmesh/procedures/device";
import { createComputed, createContext, createSignal, onCleanup, useContext } from "solid-js";

/**
 * A file, as a component draws it; every field is reactive. `url` is set once its bytes are on
 * this device, and before that where the server's store shows the file itself, so a video plays
 * while it is fetched.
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
export const FilesContext = createContext<Files>();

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

const sameStanding = (a: FileStanding, b: FileStanding): boolean =>
  a.status === b.status && a.progress === b.progress && a.error === b.error;

/**
 * A file reference from a row, as something to draw. The device fetches the file while it is on
 * screen, through the client of the nearest `<SyncProvider>`, or the page's own when it has one.
 *
 * @param ref - Reads a file reference, or nothing for a row that names no file.
 *
 * @example
 * const photo = createFile(() => props.note.photo);
 * <Show when={photo.status === "here"} fallback={<Placeholder />}><img src={photo.url} /></Show>
 */
export function createFile(ref: Accessor<Pick<FileRef, "hash"> | null | undefined>): FileReading {
  const provided = useContext(FilesContext);
  const [standing, setStanding] = createSignal(NO_REFERENCE, { equals: sameStanding });
  const [url, setUrl] = createSignal<string>();

  createComputed(() => {
    const files = provided ?? soleFiles();
    const hash = ref()?.hash;
    if (hash === undefined) return void setStanding(NO_REFERENCE);
    if (files === undefined) return void setStanding(WHICH_CLIENT);
    setStanding(files["~standing"]({ hash }));
    onCleanup(files["~follow"]({ hash }, () => setStanding(files["~standing"]({ hash }))));
  });

  createComputed(() => {
    const files = provided ?? soleFiles();
    const hash = ref()?.hash;
    const here = standing().status === "here";
    setUrl(undefined);
    if (hash === undefined || files === undefined) return;
    let live = true;
    let made: string | undefined;
    onCleanup(() => {
      live = false;
      if (made !== undefined) URL.revokeObjectURL(made);
    });
    if (!here) {
      void files["~address"]({ hash }).then((address) => {
        if (live) setUrl(address);
      });
      return;
    }
    void files.get({ hash }).then(async (got) => {
      if (got.isErr()) return;
      const { url: placed, blob } = got.value;
      // a phone shows a file from where it is; a browser is handed an address for the bytes
      const address = placed === undefined ? undefined : await placed();
      if (address === undefined) made = URL.createObjectURL(await blob());
      if (live) setUrl(address ?? made);
      else if (made !== undefined) URL.revokeObjectURL(made);
    });
  });

  return {
    get url() {
      return url();
    },
    get status() {
      return standing().status;
    },
    get progress() {
      return standing().progress;
    },
    get error() {
      return standing().error;
    },
  };
}
