import type { Logger } from "@syncmesh/engine";
import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { HeldFile, HeldFiles } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Forms } from "./forms.js";
import type { Naming } from "./naming.js";
import type { Room } from "./room.js";
import type { ServerLine } from "./server-line.js";
import type { Standings } from "./standing.js";
import type { Fetched } from "./transfers.js";

import { asError } from "../errors.js";
import { FileUnavailable } from "./errors.js";
import { NOT_FETCHED } from "./standing.js";

const FIRST_RETRY = Temporal.Duration.from({ milliseconds: 500 });
const LAST_RETRY = Temporal.Duration.from({ minutes: 5 });

export interface MovingDeps {
  readonly bytes: FileStore;
  readonly held: HeldFiles;
  readonly naming: Naming;
  readonly standings: Standings;
  readonly room: Room;
  readonly server: ServerLine;
  readonly fetch: (ref: FileRef, partitions: readonly string[]) => Promise<Fetched>;
  /** How files travel in each partition. */
  readonly forms: Forms;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}

const MISSED = {
  slow: {
    status: "slow-link",
    message: "a device in reach has this file, over a link too slow for one this large",
  },
  nobody: { status: "unavailable", message: "nobody in reach has this file" },
  stopped: { status: "not-fetched", message: "this client was closed before the file arrived" },
} as const;

/** Moves a device's files: what the server lacks to it, and what the rows name to this device. */
export function createMoving(deps: MovingDeps) {
  const { bytes, held, naming, standings, room, server, forms, now, log } = deps;
  /** Files the server turned away for good, by partition and hash. */
  const turnedAway = new Set<string>();
  let stopped = false;

  /** Every partition the live rows name a file in. */
  const partitionsOf = (hash: string): readonly string[] => [
    ...new Set(naming.of(hash).flatMap(({ partition }) => partition ?? [])),
  ];

  /** Hands one file to the server in one partition; whether there is nothing left to do about it. */
  const give = async (file: HeldFile, partition: string, line: ServerLine): Promise<boolean> => {
    // sealed under the newest key there is; with none yet it stays here until one comes
    const [form] = forms.of(file.ref, partition);
    if (form === undefined) return false;
    const given = await Result.tryPromise({
      try: () => line.give(partition, form.ref, form),
      catch: asError,
    });
    if (given.isErr()) return false;
    if (given.value === "whole") {
      await held.home(file.ref.hash, partition, true);
      standings.tell();
      return true;
    }
    turnedAway.add(`${partition} ${file.ref.hash}`);
    log.warn("storage.notice", `the server did not take a file: ${given.value.refused}`);
    return true;
  };

  /** Hands over every file the server lacks, where a row this device may speak for names it. */
  const sendAll = async (): Promise<boolean> => {
    let done = true;
    for (const file of held.all().filter(({ whole }) => whole)) {
      const named = partitionsOf(file.ref.hash);
      const owed = [...file.homes].filter(
        ([partition, onServer]) =>
          !onServer &&
          named.includes(partition) &&
          !turnedAway.has(`${partition} ${file.ref.hash}`),
      );
      for (const [partition] of owed) if (!(await give(file, partition, server))) done = false;
    }
    return done;
  };

  /** Brings one file here, and says how it stands; whether there is nothing left to do about it. */
  const bring = async (ref: FileRef): Promise<boolean> => {
    const { hash } = ref;
    const partitions = partitionsOf(hash);
    const known = held.get(hash);
    if (partitions.length === 0 || known?.whole === true) return true;
    const asked = standings.asked(hash) || known?.kept === true;
    if (!asked && !(await room.make(ref))) {
      standings.stand(hash, NOT_FETCHED);
      return true;
    }
    await held.learn(ref, now().epochMilliseconds);
    const progress = ref.size === 0 ? 0 : (await bytes.held(hash)) / ref.size;
    standings.stand(hash, { status: "fetching", progress, error: undefined });
    const got = await Result.tryPromise({ try: () => deps.fetch(ref, partitions), catch: asError });
    if (got.isErr()) {
      // not reached is not a no: it is asked for again, and reads as not fetched until then
      standings.stand(hash, { status: "not-fetched", progress, error: got.error });
      return false;
    }
    if (got.value === "here") {
      standings.clear(hash);
      return true;
    }
    const { status, message } = MISSED[got.value];
    standings.stand(hash, { status, progress, error: new FileUnavailable({ message }) });
    return false;
  };

  /**
   * Brings what somebody asked for, the smallest first, and then what the rows name, the one named
   * last first.
   */
  const bringAll = async (): Promise<boolean> => {
    const named = naming.newest();
    const queue = new Map(
      [
        ...named
          .filter(({ ref }) => standings.asked(ref.hash) || held.get(ref.hash)?.kept === true)
          .sort((a, b) => a.ref.size - b.ref.size),
        ...named.filter(({ rules }) => rules.fetch !== "on-demand"),
      ].map(({ ref }) => [ref.hash, ref]),
    );
    let done = true;
    for (const ref of queue.values()) if (!stopped && !(await bring(ref))) done = false;
    return done;
  };

  let running: Promise<void> | undefined;
  let again = false;
  let retry = FIRST_RETRY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = async (): Promise<void> => {
    do {
      again = false;
      const sent = await sendAll();
      const brought = await bringAll();
      await room.dropLoose();
      if (stopped) return;
      if (sent && brought) retry = FIRST_RETRY;
      else {
        clearTimeout(timer);
        timer = setTimeout(work, retry.total("milliseconds"));
        const next = Temporal.Duration.from({ milliseconds: retry.total("milliseconds") * 2 });
        retry = Temporal.Duration.compare(next, LAST_RETRY) > 0 ? LAST_RETRY : next;
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- `work` sets it while a pass waits
    } while (again);
  };
  /** One pass at a time, and one more after it where something changed meanwhile. */
  function work(): void {
    if (stopped) return;
    if (running !== undefined) return void (again = true);
    running = pass()
      .catch((cause: unknown) => log.warn("storage.notice", "files stopped moving", { cause }))
      .finally(() => (running = undefined));
  }

  return {
    work,
    bring,
    /** Somebody came into reach, or the server did: what was given up on is worth asking again. */
    reached: (): void => {
      retry = FIRST_RETRY;
      work();
    },
    stop: async (): Promise<void> => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
