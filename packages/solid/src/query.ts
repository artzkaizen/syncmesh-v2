import type { ReadCoverage } from "@syncmesh/client";
import type { Accessor } from "solid-js";

import { createMemo } from "solid-js";

import type { Answered } from "./answered.js";
import type { LiveCall, LiveDiff, QueryOptions } from "./live-query.js";

import { LOCAL_ONLY, NONE, NO_DIFF, createLiveQuery } from "./live-query.js";

/** TanStack Query's dialect, plus the one word HTTP-born libraries cannot have (book ch. 9). */
export interface QueryResult<T> {
  /** `undefined` until this device has answered (or while disabled), then the rows (a store). */
  readonly data: readonly T[] | undefined;
  readonly state: ReadonlyMap<string, T>;
  readonly diff: LiveDiff<T>;
  /** No `"idle"`: a subscribed question has been asked. `"disabled"` is the word for not asking. */
  readonly status: "pending" | "error" | "success" | "disabled";
  /** `"none"` → `"local"` → `"settled"`; a disabled query is `"none"`, a read that threw never answers. */
  readonly answered: Answered;
  readonly coverage: ReadCoverage;
  readonly isEnabled: boolean;
  readonly error: Error | undefined;
}

/**
 * The book's `useQuery`, as Solid state: conditional queries disable instead of crashing, no
 * dependency list (the descriptor's key is the identity), and one `answered`.
 *
 * ```tsx
 * const page = createQuery(() => (id() ? mesh.api.pages.get({ id: id()! }) : undefined));
 * <Show when={page.isEnabled} fallback={<PickAPage />}>…</Show>
 * ```
 *
 * `undefined` from the call accessor means "there is no question"; `{ enabled: false }` means "a
 * complete question, held back". Both produce the identical disabled result.
 */
export function createQuery<T>(
  call: Accessor<LiveCall<T> | undefined>,
  options: Accessor<QueryOptions | undefined> = () => undefined,
): QueryResult<T> {
  const live = createLiveQuery(call, options);
  // a memo, so reading a field does not rebuild the descriptor (building one runs the input schema)
  const enabled = createMemo(() => call() !== undefined && options()?.enabled !== false);

  return {
    get data() {
      return enabled() && live.answered !== "none" ? live.data : undefined;
    },
    get state() {
      return enabled() ? live.state : NONE;
    },
    get diff() {
      return enabled() ? live.diff : NO_DIFF;
    },
    get status() {
      return enabled() ? live.status : "disabled";
    },
    get answered() {
      return enabled() ? live.answered : "none";
    },
    get coverage() {
      return enabled() ? live.coverage : LOCAL_ONLY;
    },
    get isEnabled() {
      return enabled();
    },
    get error() {
      return enabled() ? live.error : undefined;
    },
  };
}
