import type { Battery, Phone } from "@syncmesh/client";
import type { SqlDriver } from "@syncmesh/storage";
import type { FrameLink, Transport } from "@syncmesh/transport";

import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { createFrameTransport } from "@syncmesh/transport";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import type { FileRef } from "../index.js";

import { fileRef, partition, ranked, sharedKey, syncSchema } from "../index.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  photo: text({ mode: "json" }).$type<FileRef>(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      files: { photo: {} },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  add: schema.mutation
    .partition(organization)
    .input(z.object({ id: z.string(), photo: fileRef().optional() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values(input);
    }),
  list: schema.query.partition(organization).handler(({ db }) => db.select().from(notes)),
};
/** A phone of the crew, with whatever transports of its own, over a database it may have had before. */
export const phone = (
  transports: readonly Transport[] = [],
  driver: SqlDriver = bunSqliteDriver(":memory:"),
  more: { readonly battery?: Battery; readonly phone?: Phone } = {},
) =>
  openClient(
    {
      transports,
      ...(more.battery !== undefined && { battery: more.battery }),
      schema,
      procedures,
      log: () => undefined,
      storage: { dialect: "sqlite", driver },
      access: sharedKey("a long shared secret", {
        partition: organization.membership("crew", "member"),
      }),
    },
    { vault: createPlaintextVault(), ...(more.phone !== undefined && { phone: more.phone }) },
  );

/** Two ends of a link with a speed and a delay. `cut` loses everything from then on and says so to nobody. */
const wire = (bitsPerSecond: number, delay: number) => {
  let [cut, moved] = [false, 0];
  const end = () => {
    const readers = new Set<(frame: Uint8Array) => void>();
    let early: Uint8Array[] = [];
    return {
      give: (frame: Uint8Array): void => {
        if (readers.size === 0) early.push(frame);
        for (const reader of readers) reader(frame);
      },
      onFrame: (reader: (frame: Uint8Array) => void) => {
        readers.add(reader);
        for (const frame of early) reader(frame);
        early = [];
        return () => void readers.delete(reader);
      },
    };
  };
  const [near, far] = [end(), end()];
  const link = (mine: typeof near, theirs: typeof near): FrameLink => {
    let free = 0;
    return {
      onFrame: mine.onFrame,
      close: () => undefined,
      send: (frame) => {
        moved += frame.length;
        if (cut) return;
        const now = performance.now();
        free = Math.max(free, now) + (frame.length * 8000) / bitsPerSecond;
        const copy = frame.slice();
        setTimeout(() => cut || theirs.give(copy), free - now + delay);
      },
    };
  };
  return {
    ends: [link(near, far), link(far, near)] as const,
    cut: (): void => void (cut = true),
    moved: () => moved,
  };
};

/** Two phones with no server; the first has written a note with a file of this size. */
export const twoPhones = async (bytes: number) => {
  const [one, two] = [phone(), phone()];
  const file = new Uint8Array(bytes);
  for (let at = 0; at < bytes; at += 65_536) crypto.getRandomValues(file.subarray(at, at + 65_536));
  const photo = (await one.files.put(new Blob([file], { type: "video/mp4" }))).unwrap();
  const crew = { organizationId: "crew" };
  (await one.api.add({ ...crew, id: "n1", photo })).unwrap();
  /** Something looked at every few milliseconds until it holds; how long it took. */
  const until = async (holds: () => boolean | Promise<boolean>): Promise<number> => {
    const began = performance.now();
    while (!(await holds())) await Bun.sleep(10);
    return performance.now() - began;
  };
  const add = async (transports: readonly [Transport, Transport]): Promise<void> => {
    const meshes = await Promise.all([one["~mesh"].opened, two["~mesh"].opened]);
    for (const [i, mesh] of meshes.entries())
      (await mesh.transports.add(i === 0 ? transports[0] : transports[1])).unwrap();
  };
  const share = (): number => two.files["~standing"](photo).progress ?? 0;
  return {
    add,
    /** Links the two; `said` is what the medium claims of its speed, and `real` what it carries. */
    link: async (
      name: string,
      speed: { readonly said: number; readonly real: number },
      delay = 5,
    ) => {
      const made = wire(speed.real, delay);
      const transport = (end: FrameLink): Transport =>
        createFrameTransport({
          name,
          route: () => ({ direct: true, bandwidthBps: speed.said }),
          open: (_ctx, _attach, upgrade) => void upgrade.frames(end),
        });
      await add([transport(made.ends[0]), transport(made.ends[1])]);
      return made;
    },
    /** Waits until this share of the file is on the second phone. */
    reached: (part: number) => until(() => share() >= part),
    here: () => until(() => two.files["~standing"](photo).status === "here"),
    /** Writes a note on the first phone; how long until the second one shows it. */
    note: async (id: string) => {
      (await one.api.add({ ...crew, id, photo })).unwrap();
      return until(async () =>
        (await two.api.list(crew)).unwrap().data.some((each) => each.id === id),
      );
    },
    close: () => Promise.all([one.close(), two.close()]),
  };
};
