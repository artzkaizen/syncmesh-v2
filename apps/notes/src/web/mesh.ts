/**
 * The wiring a browser tab still does by hand, all of it, in this one file: the worker that holds
 * this origin's copy, and the link to it. Nothing here is the app's own and no component imports
 * it: `sync.ts` does.
 *
 * It goes at step 4 of plan/api-redesign.md, section 13, when `createClient` from "syncmesh"
 * starts the worker itself.
 */
import {
  connectClient,
  laterLink,
  openMeshLink,
  type ConnectClientOptions,
  type Router,
} from "syncmesh/internal";

type Options<R extends Router> = Pick<ConnectClientOptions<R>, "schema" | "procedures"> & {
  readonly url: string;
};

const startWorker = () =>
  new Worker(new URL("./mesh-worker.ts", import.meta.url), { type: "module" });

/** A tab's client: the procedures, answered by the worker that holds this origin's copy. */
export const openTabClient = <R extends Router>(options: Options<R>) =>
  connectClient({ ...options, link: laterLink(openMeshLink({ worker: startWorker })) });
