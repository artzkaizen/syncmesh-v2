import type { DocAddress } from "@syncmesh/engine";

import { docLineage } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { WriteDeps } from "./write.js";

import { columnAdapter } from "./adapter.js";
import { rowRecord } from "./held-row.js";
import { readLineage } from "./lineages.js";

/** The document at `address` as it stands here, as the bytes a `replace` starts one from. */
export const snapshotNow = (deps: WriteDeps, address: DocAddress) =>
  Result.gen(async function* () {
    const adapter = yield* columnAdapter(deps.docs, deps.adapters, address);
    const lineage = docLineage(await rowRecord(deps.engine, address), address.column);
    const version = yield* Result.await(
      readLineage(deps.engine, adapter, address, lineage, deps.fresh(), deps.blobs),
    );
    return Result.ok(adapter.snapshot(version.value));
  });
