import type { Transport, TransportContext } from "@syncmesh/transport";

import { parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueAnswer } from "@syncmesh/wire";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

/**
 * A device that carried the key holder's answer for another author keeps it in its own database
 * (plan/api-redesign.md, 15.0 part 3): stopped and started again, it still hands the author the
 * answer it was told for it.
 */
const HOLDER = createIdentity(seed(1)).unwrap();
const CARRIER = createIdentity(seed(2)).unwrap();
const AUTHOR = createIdentity(seed(3)).unwrap();
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("org"),
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});

/** A medium that hands over nothing: what it keeps is the context every link is given. */
const listening = () => {
  let context: TransportContext | undefined;
  const transport: Transport = {
    name: "listening",
    start: (given) => {
      context = given;
      return Promise.resolve();
    },
    whenReady: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
  return { transport, answers: () => context?.answers };
};

const open = async (path: string) => {
  const link = listening();
  const mesh = (
    await createMesh({
      schema,
      identity: CARRIER,
      trust: { issuer: HOLDER.peerId, authority: HOLDER.peerId },
      storage: sqlite({ driver: bunSqliteDriver(path) }),
      transports: [link.transport],
    })
  ).unwrap();
  return { mesh, answers: link.answers };
};

const until = async (check: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  return check();
};

test("a carrier that restarts still carries the answer it was told for another author", async () => {
  const dir = mkdtempSync(join(tmpdir(), "syncmesh-carried-"));
  const path = join(dir, "device.db");
  const wire = issueAnswer(HOLDER, {
    author: AUTHOR.peerId,
    seq: parseSeqNum(7).unwrap(),
    verdict: "refused",
    tag: "NotAllowed",
    now: Temporal.Now.instant(),
  });
  try {
    const first = await open(path);
    expect(first.answers()?.take(wire)).toBeUndefined();
    expect(first.answers()?.carried(AUTHOR.peerId)).toEqual([wire]);
    await first.mesh.stop();

    const again = await open(path);
    expect(await until(() => (again.answers()?.carried(AUTHOR.peerId).length ?? 0) === 1)).toBe(
      true,
    );
    // byte for byte: the author checks the key holder's signature over exactly this
    expect(again.answers()?.carried(AUTHOR.peerId)).toEqual([wire]);
    // and for nobody else
    expect(again.answers()?.carried(HOLDER.peerId)).toEqual([]);
    await again.mesh.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
