import { connectMesh, openMeshLink } from "@syncmesh/browser";
import { syncmeshReact } from "@syncmesh/react";

import { procedures, schema } from "../sync.js";

const startWorker = () =>
  new Worker(new URL("./mesh-worker.ts", import.meta.url), { type: "module" });

/** This tab's client: the same procedures, answered by the worker that holds the data. */
const open = async () => {
  const link = (await openMeshLink({ worker: startWorker })).unwrap();
  const client = connectMesh({ link, schema, procedures });
  await client.$ready;
  return client;
};

export const mesh = syncmeshReact(open());
