import type { Result } from "@syncmesh/result";
import type { Accessor } from "solid-js";

import { createComputed, createMemo, createSignal, onCleanup } from "solid-js";

/** The slice of an open document this reads. */
export interface OpenedDoc<D> {
  readonly value: D;
  readonly status: () => "current" | "behind" | "invalidated";
  readonly subscribe: (listener: () => void) => () => void;
  /** Flushes, then lets the handle go. */
  readonly close: () => Promise<object>;
}

/** What `createDocument` opens: `client.documents.ref({ table, key, column })`. */
export interface DocSource<D, E> {
  readonly open: () => Promise<Result<OpenedDoc<D>, E>>;
}

/**
 * Where a document stands: `opening` until it is handed over, then the handle's own status, or
 * `failed` with the reason it could not open. `revision` moves on every remote update or status
 * change, since the document object itself keeps its identity.
 */
export type DocumentReading<D, E> =
  | { readonly status: "opening"; readonly doc?: undefined; readonly revision: number }
  | {
      readonly status: "failed";
      readonly error: E;
      readonly doc?: undefined;
      readonly revision: number;
    }
  | {
      readonly status: "current" | "behind" | "invalidated";
      readonly doc: D;
      readonly revision: number;
    };

/**
 * A document column, opened: closed again, which flushes what was typed, when its owner is
 * disposed or the reference changes. Edit `doc` with the library's own API; `invalidated` means
 * the app opens it again.
 *
 * @example
 * const body = createDocument(() => client.documents.ref<LoroDoc>({ table: "notes", key: id(), column: "body" }));
 * <Show when={body().doc}>{(doc) => <Editor doc={doc()} />}</Show>
 */
export function createDocument<D, E>(
  ref: Accessor<DocSource<D, E> | undefined>,
): Accessor<DocumentReading<D, E>> {
  const [reading, setReading] = createSignal<DocumentReading<D, E>>({
    status: "opening",
    revision: 0,
  });
  const source = createMemo(ref);
  createComputed(() => {
    const held = source();
    setReading((was) => ({ status: "opening", revision: was.revision + 1 }));
    if (held === undefined) return;
    let live = true;
    let handle: OpenedDoc<D> | undefined;
    let unsubscribe = (): void => undefined;
    void held.open().then((opened) => {
      if (opened.isErr()) {
        const { error } = opened;
        if (live) setReading((was) => ({ status: "failed", error, revision: was.revision + 1 }));
        return;
      }
      const doc = opened.value;
      handle = doc;
      // disposed while it opened: the handle is let go at once, never leaked
      if (!live) return void doc.close();
      const read = () =>
        setReading((was) => ({
          status: doc.status(),
          doc: doc.value,
          revision: was.revision + 1,
        }));
      unsubscribe = doc.subscribe(read);
      read();
    });
    onCleanup(() => {
      live = false;
      unsubscribe();
      void handle?.close();
    });
  });
  return reading;
}
