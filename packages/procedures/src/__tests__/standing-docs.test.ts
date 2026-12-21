import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KITS, startServer, until } from "./standing-docs-fixtures.js";

/**
 * Rows as they stand carry the document of every document column of every row they carry
 * (plan/api-redesign.md, 15.1 part 7): a device that joins after the history was trimmed holds
 * the same document as one that replayed it, and the room trims like any other.
 */
for (const kit of KITS)
  describe(`a document column in rows as they stand (${kit.name})`, () => {
    test("a new device holds the document a device that replayed history holds, and takes the edits after", async () => {
      const server = await startServer(kit);
      const first = await server.join(41);
      (await first.create("n1")).unwrap();
      (await first.write("n1", "one")).unwrap();
      (await first.write("n1", "two")).unwrap();
      expect(await until(async () => (await server.words("n1"))?.length === 2)).toBe(true);
      const before = await server.stored();
      expect(before).toBeGreaterThan(0);

      // the room trims like any other: each document is given its snapshot, and its events go
      await server.trim();
      expect(await server.uncovered()).toBe(0);
      expect(await server.stored()).toBe(0);

      const late = await server.join(42);
      expect(await until(async () => (await late.words("n1"))?.length === 2)).toBe(true);
      expect(await late.words("n1")).toEqual(["one", "two"]);
      expect(await late.title("n1")).toBe("one two");
      // it holds the position the rows stood for: the trimmed events are never asked for again
      const position = (await late.mesh.engine.cursors()).unwrap().get(first.mesh.engine.peerId);
      expect(position).toBe(
        (await first.mesh.engine.cursors()).unwrap().get(first.mesh.engine.peerId),
      );
      const head = (await late.mesh.engine.docHead(server.address("n1"))).unwrap();
      expect(head?.mode).toBe("checkpoint");

      // an edit after it joined lands on the same document, from either side
      (await first.write("n1", "three")).unwrap();
      (await late.write("n1", "four")).unwrap();
      const all = ["four", "one", "three", "two"];
      for (const node of [first, late, server])
        expect(await until(async () => (await node.words("n1"))?.length === 4)).toBe(true);
      for (const node of [first, late, server]) expect(await node.words("n1")).toEqual(all);
      await late.mesh.stop();
      await first.mesh.stop();
      await server.stop();
    });

    test("a device that runs no document runtime keeps the checkpoint as the key holder signed it", async () => {
      const server = await startServer(kit);
      const first = await server.join(41);
      (await first.create("n1")).unwrap();
      (await first.write("n1", "one")).unwrap();
      expect(await until(async () => (await server.words("n1"))?.length === 1)).toBe(true);
      await server.trim();
      expect(await server.stored()).toBe(0);

      const plain = await server.join(42, undefined, false);
      const { engine } = plain.mesh;
      const address = server.address("n1");
      expect(
        await until(async () => (await engine.docHead(address)).unwrap()?.version !== undefined),
      ).toBe(true);
      const tail = (await engine.docTail(address)).unwrap();
      expect(tail.head?.mode).toBe("checkpoint");
      expect(tail.snapshot?.bytes.length).toBeGreaterThan(0);
      expect((await engine.cursors()).unwrap().get(first.mesh.engine.peerId)).toBeDefined();
      // what comes after is an event on top of it, as on any device
      (await first.write("n1", "two")).unwrap();
      expect(await until(async () => (await engine.docLog()).unwrap().length === 1)).toBe(true);
      await plain.mesh.stop();
      await first.mesh.stop();
      await server.stop();
    });

    test("a server that runs no document runtime keeps every document update an event, and a new device replays them", async () => {
      const server = await startServer(kit, false);
      const first = await server.join(41);
      (await first.create("n1")).unwrap();
      (await first.write("n1", "one")).unwrap();
      (await first.write("n1", "two")).unwrap();
      expect(await until(async () => (await server.uncovered()) === 2)).toBe(true);
      await server.trim();
      // the insert went; the two document updates no snapshot holds are still events
      expect(await server.stored()).toBe(2);
      const late = await server.join(42);
      expect(await until(async () => (await late.words("n1"))?.length === 2)).toBe(true);
      expect(await late.words("n1")).toEqual(["one", "two"]);
      await late.mesh.stop();
      await first.mesh.stop();
      await server.stop();
    });

    test("a restart without the adapter still serves a document whose events were trimmed", async () => {
      const dir = mkdtempSync(join(tmpdir(), "standing-"));
      const path = join(dir, "server.db");
      try {
        const server = await startServer(kit, true, path);
        const first = await server.join(41);
        try {
          (await first.create("n1")).unwrap();
          (await first.write("n1", "one")).unwrap();
          expect(await until(async () => (await server.words("n1"))?.length === 1)).toBe(true);
          await server.trim();
          expect(await server.stored()).toBe(0);
        } finally {
          await first.mesh.stop();
          await server.stop();
        }

        const reopened = await startServer(kit, false, path);
        const late = await reopened.join(42);
        try {
          expect(await until(async () => (await late.words("n1"))?.length === 1)).toBe(true);
          expect(await late.words("n1")).toEqual(["one"]);
        } finally {
          await late.mesh.stop();
          await reopened.stop();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    for (const materialised of [false, true])
      test(`a device behind the trim floor with edits of its own${materialised ? ", already in its own snapshot," : ""} ends with everyone's`, async () => {
        const server = await startServer(kit);
        const first = await server.join(41);
        const away = await server.join(42);
        (await first.create("n1")).unwrap();
        (await first.write("n1", "one")).unwrap();
        expect(await until(async () => (await away.words("n1"))?.length === 1)).toBe(true);

        await away.offline();
        (await away.write("n1", "mine")).unwrap();
        if (materialised) (await away.mesh.docs?.materialise(server.address("n1")))?.unwrap();
        (await first.write("n1", "two")).unwrap();
        (await first.write("n1", "three")).unwrap();
        expect(await until(async () => (await server.words("n1"))?.length === 3)).toBe(true);
        await server.trim();
        expect(await server.stored()).toBe(0);

        await away.online();
        const all = ["mine", "one", "three", "two"];
        for (const node of [first, away, server])
          expect(await until(async () => (await node.words("n1"))?.length === 4)).toBe(true);
        for (const node of [first, away, server]) expect(await node.words("n1")).toEqual(all);
        await away.mesh.stop();
        await first.mesh.stop();
        await server.stop();
      });

    test("the server's own edit reaches devices, an edit past the inline bound as a file among them", async () => {
      const server = await startServer(kit);
      const first = await server.join(41);
      (await first.create("n1")).unwrap();
      expect(await until(async () => (await server.words("n1")) !== undefined)).toBe(true);
      (await server.write("n1", "from-the-server")).unwrap();
      expect(await until(async () => (await first.words("n1"))?.length === 1)).toBe(true);
      // past what one event carries: the update travels as a file the server's room keeps
      const long = "x".repeat(80 * 1024);
      (await server.write("n1", long)).unwrap();
      expect(await until(async () => (await first.words("n1"))?.length === 2, 8000)).toBe(true);
      expect(await first.words("n1")).toEqual(["from-the-server", long]);
      const late = await server.join(42);
      expect(await until(async () => (await late.words("n1"))?.length === 2, 8000)).toBe(true);
      await late.mesh.stop();
      await first.mesh.stop();
      await server.stop();
    });

    test("a document edit the server refuses is blanked, and its author's document is everyone's again", async () => {
      const server = await startServer(kit);
      const first = await server.join(41);
      const demoted = await server.join(42);
      (await first.create("n1")).unwrap();
      (await first.write("n1", "one")).unwrap();
      expect(await until(async () => (await demoted.words("n1"))?.length === 1)).toBe(true);

      // out of reach, it stops being an editor: its own device still holds the access that says it is
      await demoted.offline();
      server.access(demoted.identity, "viewer");
      (await demoted.write("n1", "refused")).unwrap();
      expect(await demoted.words("n1")).toEqual(["one", "refused"]);
      await demoted.online();
      expect(await until(async () => (await demoted.words("n1"))?.length === 1)).toBe(true);
      expect(await demoted.words("n1")).toEqual(["one"]);
      expect(await server.words("n1")).toEqual(["one"]);
      expect(await first.words("n1")).toEqual(["one"]);
      await demoted.mesh.stop();
      await first.mesh.stop();
      await server.stop();
    });
  });
