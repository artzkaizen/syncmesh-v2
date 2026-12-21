// an app whose bundler has no syncmesh plugin: the worker file beside this one, and where it is
import { oplog } from "@syncmesh/docs/testing";
import { createClient } from "syncmesh";

import { procedures, schema } from "../schema.js";

export const client = createClient({
  schema,
  procedures,
  url: "/sync",
  // another copy than the one the other page of this origin keeps
  name: "by-hand",
  documents: { adapters: [oplog()] },
  worker: () => new Worker(new URL("./sync-worker.ts", import.meta.url), { type: "module" }),
});
export const { api } = client;
