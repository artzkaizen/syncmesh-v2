import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";
import type { Transport, TransportContext } from "@syncmesh/transport";
import type { Identity } from "@syncmesh/wire";

import { createEngine, createMemoryEventStore } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { createGrantRegistry, keyRecords, parseGrant } from "@syncmesh/wire";

import type { GroupRecord } from "./group-record.js";
import type { GroupRequest } from "./group-types.js";
import type { NearbyChoice, OpenRadios } from "./nearby.js";

import { GroupRefused } from "./group-types.js";
import { namedGroup } from "./invite.js";

/** The longest name a stranger's request is shown with. */
const NAME_LENGTH = 80;
/** How many requests an owner's phone keeps: a crowd in range fills no memory. */
const MOST_REQUESTS = 32;

/** What a device asks to be let in with: a kind of group, and what to call whoever holds it. */
export const writeRequest = (partition: string, name: string): string =>
  JSON.stringify([partition, name.slice(0, NAME_LENGTH)]);

/* oxlint-disable anti-slop/no-runtime-typeof -- a stranger's words, narrowed here before anybody is shown them */
const readRequest = (
  text: string,
): { readonly partition: string; readonly name: string } | undefined => {
  // SAFETY: narrowed by the checks below
  const read = Result.try(() => JSON.parse(text) as unknown).unwrapOr(undefined);
  if (!Array.isArray(read)) return undefined;
  // SAFETY: a list, whose two items are narrowed next
  const [partition, name] = read as readonly unknown[];
  return typeof partition === "string" && typeof name === "string"
    ? { partition, name: name.slice(0, NAME_LENGTH) }
    : undefined;
};
/* oxlint-enable anti-slop/no-runtime-typeof */

/** The devices that asked to be let in, on a device that owns a group: the last to ask, last. */
export const createRequests = (deps: {
  readonly clock: () => Temporal.Instant;
  readonly told: () => void;
}) => {
  const waiting = new Map<PeerId, GroupRequest>();
  return {
    all: (): ReadonlyMap<PeerId, GroupRequest> => waiting,
    /** Takes a request in; `known` is who the group knew that device as. */
    hear: (
      { peerId, invite = "" }: { readonly peerId: PeerId; readonly invite?: string },
      partition: string,
      known: string | undefined,
    ): void => {
      const said = readRequest(invite);
      if (said === undefined || said.partition !== partition) return;
      const first = !waiting.delete(peerId);
      waiting.set(peerId, { device: peerId, name: said.name, user: known, at: deps.clock() });
      const [oldest] = waiting.keys();
      if (waiting.size > MOST_REQUESTS && oldest !== undefined) waiting.delete(oldest);
      if (first) deps.told();
    },
    /** A device that was let in asks no more. */
    settle: (device: PeerId): void => {
      if (waiting.delete(device)) deps.told();
    },
  };
};

export interface AskingDeps {
  readonly radios: OpenRadios | undefined;
  readonly choice: NearbyChoice | undefined;
  /** The app's own ways to reach a device. */
  readonly transports: readonly Transport[];
  readonly self: () => Promise<Identity>;
  readonly clock: () => Temporal.Instant;
}

/**
 * Asks every group in reach to let this device in. It has no copy yet, because it knows no key
 * to believe: it stands at each door it meets, says who it is, and takes the first access an
 * owner of a group of that kind signs for it.
 */
export function createAsking({ radios, choice, transports, self, clock }: AskingDeps) {
  let end = (_why: string): void => undefined;
  const ask = async (partition: string, name: string): Promise<ResultType<GroupRecord, Error>> => {
    end("it asked again since");
    const has = radios !== undefined && choice !== undefined;
    if (!has && transports.length === 0)
      return Result.err(
        new GroupRefused({
          message:
            "asking to be let in takes a radio: make the client with `nearby` on a phone or with `transports`, or take an invite with client.access.accept",
        }),
      );
    const identity = await self();
    let settle = (_place: ResultType<GroupRecord, Error>): void => undefined;
    const answered = new Promise<ResultType<GroupRecord, Error>>((resolve) => (settle = resolve));
    end = (why) =>
      settle(Result.err(new GroupRefused({ message: `nobody let this device in: ${why}` })));
    const registry = createGrantRegistry({ issuer: identity.peerId, now: clock });
    /** Reads each access handed over for this device's own, signed by an owner of such a group. */
    const register: typeof registry.register = (wire) => {
      const records = keyRecords(wire);
      const group = namedGroup(records);
      const signed = group?.owners.map(({ signing }) => parseGrant(wire, signing)) ?? [];
      const access = signed.find((each) => each.isOk() && each.value.device === identity.peerId);
      if (group?.partition === partition && access?.isOk() === true) {
        const { owners: _owners, ...named } = group;
        const { account } = access.value;
        settle(Result.ok({ ...named, records, account, access: wire }));
      }
      return registry.register(wire);
    };
    const context = {
      engine: createEngine({
        peerId: identity.peerId,
        clock: createHlcClock({ now: clock }),
        store: createMemoryEventStore(),
      }),
      identity,
      grants: { ...registry, register },
      now: clock,
      admits: () => Promise.resolve(true),
      asks: () => writeRequest(partition, name),
    } satisfies TransportContext;
    const started: Transport[] = [];
    const use = (transport: Transport): void => {
      started.push(transport);
      // a radio that will not start is said by `client.nearby`, and the others go on
      void Result.tryPromise(() => transport.start(context)).then(() => undefined);
    };
    const opened = has ? await radios(choice, undefined, use) : undefined;
    transports.forEach(use);
    const place = await answered;
    // the radio is one, and the copy that opens next joins the group over it
    for (const transport of started) await transport.stop();
    opened?.close();
    return place;
  };
  return { ask, stop: (): void => end("the client was closed") };
}
