import { readGrantOrigin } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import type { FrameLink } from "../link.js";

import { bridgeFramedLink } from "../bridge.js";
import { READS_SHORT, unbundled } from "../bundle.js";
import { decodeFrame } from "../frame.js";
import { createGrantExchange } from "../grant-exchange.js";
import { loopbackPair } from "../link.js";
import { unpackedGrants } from "../packed.js";
import { readRecordsFrame } from "../records.js";
import { T0, peer, peerNoteBody, write } from "./fixtures.js";

const until = async (holds: () => boolean): Promise<void> => {
  for (let turns = 0; !holds() && turns < 400; turns += 1) await Bun.sleep(20);
};

/** The access records a frame carries, however they are put together in it. */
const recordsIn = (frame: Uint8Array): readonly Uint8Array[] =>
  unbundled(frame).flatMap((each) => {
    const read = decodeFrame(each).unwrapOr(undefined);
    return unpackedGrants(each) ?? (read?.kind === "grant" ? [read.wire] : []);
  });

/** Random, so that they go one by one: nothing in them can be packed. */
const createRecords = (count: number) =>
  Array.from({ length: count }, () => crypto.getRandomValues(new Uint8Array(80)));
/** What a record that says nothing is read as. */
interface Nobody {
  readonly device?: undefined;
}
/** As much of a registry as handing records over needs: a pile of them. */
const createPile = () => {
  const wires: Uint8Array[] = [];
  const listeners = new Set<(wire: Uint8Array) => void>();
  return {
    size: () => wires.length,
    add: (wire: Uint8Array): void => {
      if (wires.some((each) => each.join() === wire.join())) return;
      wires.push(wire);
      for (const listener of listeners) listener(wire);
    },
    grants: {
      allWires: () => wires,
      onRegistered: (listener: (grant: Nobody, wire: Uint8Array) => void) => {
        const told = (wire: Uint8Array): void => listener({}, wire);
        listeners.add(told);
        return () => void listeners.delete(told);
      },
    },
  };
};

/** Two devices and what is under way between them, which arrives after `delayMs` where it does. */
const createPair = (delayMs: number, arrives: () => boolean = () => true) => {
  const [here, there] = [createPile(), createPile()];
  const open = (
    own: typeof here,
    other: () => ReturnType<typeof createGrantExchange>,
    to: typeof here,
  ) =>
    createGrantExchange(
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- a test double
      { grants: own.grants as never, reads: () => READS_SHORT },
      () => undefined,
      (_cls, _what, frame) => {
        if (!arrives()) return;
        setTimeout(() => {
          const said = readRecordsFrame(frame);
          if (said !== undefined) return other().heard(said);
          for (const wire of recordsIn(frame)) {
            other().knows(wire);
            to.add(wire);
          }
        }, delayMs);
      },
    );
  const one: ReturnType<typeof createGrantExchange> = open(here, () => two, there);
  const two: ReturnType<typeof createGrantExchange> = open(there, () => one, here);
  return { here, one, there, two, close: () => [one, two].forEach((each) => each.close()) };
};

test("a record learned while the far side answers for others gets there too", async () => {
  const { here, there, one, close } = createPair(80);
  createRecords(12).forEach(here.add);
  one.open();
  // two others join, just before the far side's answer about the first ones comes in
  setTimeout(() => createRecords(2).forEach(here.add), 100);
  await until(() => there.size() === 14);
  close();
  expect(there.size()).toBe(14);
});

test("a record that was lost on its way is handed over again", async () => {
  let left = 0;
  // eight go as they are; the mention of the others and the answer arrive, what was asked for not
  const { here, there, one, close } = createPair(1, () => (left += 1) !== 11);
  createRecords(12).forEach(here.add);
  one.open();
  await until(() => there.size() === 12);
  close();
  expect(there.size()).toBe(12);
});

test("somebody whose record was lost is handed over again when their write is refused", async () => {
  const [alice, bob, carol] = [
    peer(40, "acct_a"),
    peer(80, "acct_b", 500),
    peer(120, "acct_c", 900),
  ];
  const { a, b } = loopbackPair();
  let lost = 0;
  const lossy: FrameLink = {
    ...a,
    send: (frame) => {
      const isHers = recordsIn(frame).some(
        (wire) => readGrantOrigin(wire).unwrapOr(undefined)?.device === alice.identity.peerId,
      );
      if (isHers && lost === 0) lost += 1;
      else a.send(frame);
    },
  };
  const open = ({ engine, identity, grants }: typeof bob, link: FrameLink) =>
    bridgeFramedLink(link, { engine, grants, identity, now: () => T0, reads: () => READS_SHORT });
  carol.grants.onRegistered(({ device }) => void carol.engine.retryAuthor(device));
  const { a: hers, b: his } = loopbackPair();
  const bridges = [open(alice, hers), open(bob, his), open(bob, lossy), open(carol, b)];
  (await write(alice, "n1", "from alice")).unwrap();
  await until(() => peerNoteBody(carol, "n1") !== undefined);
  for (const bridge of bridges) bridge.close();
  expect(lost).toBe(1);
  expect(peerNoteBody(carol, "n1")).toBe("from alice");
});
