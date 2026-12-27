// the whole of an app's client: no worker file, no host, no link
import { oplog } from "@syncmesh/docs/testing";
import { createClient } from "syncmesh";

import { procedures, schema } from "./schema.js";

export const client = createClient({
  schema,
  procedures,
  url: "/sync",
  documents: { adapters: [oplog()] },
});
export const { api } = client;
