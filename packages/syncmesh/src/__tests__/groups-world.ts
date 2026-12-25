import type { DeviceClient, OpenRadios } from "@syncmesh/procedures/device";
import type { FrameLink, Transport } from "@syncmesh/transport";

import { createPlaintextVault } from "@syncmesh/client";
import { ble, openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { createFrameTransport, loopbackPair } from "@syncmesh/transport";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { until } from "./fixtures.js";
import { notes, schema, site } from "./groups-schema.js";

const { query, mutation } = schema;
const id = z.object({ id: z.string() });
export const procedures = {
  list: query.partition(site).handler(({ db }) => db.select().from(notes)),
  add: mutation
    .partition(site)
    .input(id)
    .handler(async ({ db, input, user }) => {
      await db.insert(notes).values({ id: input.id, body: "hello", authorId: user.id });
    }),
  remove: mutation
    .partition(site)
    .input(id)
    .handler(async ({ db, input }) => {
      await db.delete(notes).where(eq(notes.id, input.id));
    }),
};
export type Device = DeviceClient<typeof procedures>;

export const storage = (driver = bunSqliteDriver(":memory:")) => ({
  dialect: "sqlite" as const,
  // reopened by a later client over the same database, as a restart is
  driver: { ...driver, close: () => Promise.resolve() },
});
export const quiet = { schema, procedures, log: () => undefined };
// a phone's own key store seals its keys; here they are kept as they are
export const vault = { vault: createPlaintextVault() };

/** One end of a link that keeps what arrives until somebody listens, as a radio's buffer does. */
const buffered = (link: FrameLink): FrameLink => {
  const early: Uint8Array[] = [];
  const off = link.onFrame((frame) => void early.push(frame));
  return {
    ...link,
    onFrame: (listener) => {
      off();
      for (const frame of early.splice(0)) listener(frame);
      return link.onFrame(listener);
    },
  };
};

/** One device's end of a link, and how each tells the other that it hung up. */
interface End {
  readonly link: FrameLink;
  /** What to do once the far side has hung up. */
  ended: () => void;
  readonly hangUp: () => void;
}

/** Two ends of a link between devices in reach of each other: one that ends, ends for both. */
const inReach = () => {
  const { a, b, control } = loopbackPair();
  const one: End = { link: buffered(a), ended: () => undefined, hangUp: () => other.ended() };
  const other: End = { link: buffered(b), ended: () => undefined, hangUp: () => one.ended() };
  return { one, other, control };
};

/** A radio that hears one end of a link. */
const radioOver = (end: End, name = `radio-${crypto.randomUUID()}`): Transport => {
  let close = (): void => undefined;
  return createFrameTransport({
    name,
    kind: "ble",
    open: (_ctx, _attach, upgrade) => {
      const upgraded = upgrade.frames(end.link, { onClosed: end.hangUp });
      close = upgraded.close;
      end.ended = upgraded.close;
    },
    close: () => {
      close();
      end.hangUp();
      return Promise.resolve();
    },
  });
};

/** Has a device hear one end of a link. */
const listen = async (device: Device, end: End): Promise<void> => {
  const { transports } = await device["~mesh"].opened;
  (await transports.add(radioOver(end))).unwrap();
};

/**
 * Keeps devices in reach of each other until something is so: their radios find one another again
 * whenever a link ends, as real ones do.
 */
export const near = async (
  pairs: readonly (readonly [Device, Device])[],
  reached: () => Promise<boolean> | boolean,
  turns = 12,
): Promise<boolean> => {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.all(pairs.map(([one, other]) => meet(one, other)));
    for (let look = 0; look < 15; look += 1) {
      if (await reached()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return false;
};

/** A radio between two devices that are in reach of each other. */
export const meet = async (one: Device, other: Device) => {
  const reach = inReach();
  await Promise.all([listen(one, reach.one), listen(other, reach.other)]);
  return reach.control;
};
export const ids = async (device: Device) =>
  (await device.api.list()).unwrap().data.map((n) => n.id);
export const sees = (device: Device, wanted: string) =>
  until(async () => (await ids(device)).includes(wanted));

/** The radio of a device in no group: what it asks over, until its own copy is open. */
export const strangersRadio = () => {
  let on = (_use: (radio: Transport) => void): void => undefined;
  const opened = new Promise<(radio: Transport) => void>((resolve) => (on = resolve));
  const radios: OpenRadios = (_choice, _mesh, use) => {
    on(use);
    return Promise.resolve({
      status: { get: () => ({ state: "on", message: "" }), subscribe: () => () => undefined },
      request: () => Promise.resolve(),
      close: () => undefined,
    });
  };
  /** Comes into reach of somebody once. */
  const pass = async (whom: Device): Promise<void> => {
    const { one, other } = inReach();
    (await opened)(radioOver(one));
    await listen(whom, other);
  };
  return { radios, pass };
};

/** A phone of a group with no server, in none until it says which. */
export const phone = (kept = storage(), more = {}) =>
  openClient({ ...quiet, storage: kept, transports: [ble()] }, { ...vault, ...more });
