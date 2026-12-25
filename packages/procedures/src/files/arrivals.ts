import type { FileRef } from "@syncmesh/schema";
import type { KeptFiles } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { Result, type Result as ResultType } from "@syncmesh/result";
import { bytesToHex, hexToBytes, randomBytes } from "@syncmesh/wire";

import type { FileError } from "./errors.js";
import type { ServedBytes, SignedUpload } from "./served-bytes.js";

import { storedStream, streamDigest } from "./digest.js";
import { FileFailed, FileTooLarge } from "./errors.js";

/** How many proofs may be asked for at once; the oldest is forgotten past it. */
const MOST_CHALLENGES = 1000;

/** What a server holds of a file in one partition: how much of it, and whether that is all. */
export interface FileProgress {
  readonly held: number;
  readonly whole: boolean;
  /**
   * The server has these bytes in another partition. Whoever hashes this and the bytes together
   * has them too, and need not send them.
   */
  readonly challenge?: string;
  /** Where to send the whole file, in place of sending it here a part at a time. */
  readonly door?: SignedUpload;
}

/** The name a server's file is kept under. */
export const keptName = (partition: string, hash: string): string => `${partition}/${hash}`;

/** A partition's outermost one, by its id: an organization, for a workspace inside it. */
const organization = (partition: string): string =>
  partition.slice(partition.indexOf(":") + 1).split("/")[0] ?? "";

export interface ArrivalsDeps {
  readonly kept: KeptFiles;
  readonly bytes: ServedBytes;
  readonly largest: number;
  readonly perOrganization: number | undefined;
  readonly now: () => Temporal.Instant;
  /**
   * Whether a partition's rows are sealed. Its files arrive sealed too, under a name made from a
   * key this server does not have: only the devices they are for can say whether they are whole.
   */
  readonly isSealed: (partition: string) => boolean;
}

/** One change to a file at a time: two devices may send the same one at once. */
const createTurns = () => {
  const turns = new Map<string, Promise<void>>();
  return <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const mine = (turns.get(name) ?? Promise.resolve()).then(run);
    const over = mine.then(
      () => undefined,
      () => undefined,
    );
    turns.set(name, over);
    void over.then(() => {
      if (turns.get(name) === over) turns.delete(name);
    });
    return mine;
  };
};

/** The proofs a server has asked for, each good once and for one file. */
const createChallenges = () => {
  const asked = new Map<string, string>();
  return {
    ask: (name: string): string => {
      const fresh = bytesToHex(randomBytes(32));
      const [oldest] = asked.keys();
      if (asked.size >= MOST_CHALLENGES && oldest !== undefined) asked.delete(oldest);
      asked.set(fresh, name);
      return fresh;
    },
    /** What was asked, where it was asked of this file. */
    redeem: (challenge: string, name: string): Uint8Array | undefined => {
      const good = asked.get(challenge) === name;
      asked.delete(challenge);
      return good ? hexToBytes(challenge).unwrapOr(undefined) : undefined;
    },
  };
};

/**
 * Files as they arrive at a server, a part at a time, each under the partition it was sent into.
 * A partition has a file only because somebody who holds it sent it there, or proved they hold it.
 */
export function createArrivals(deps: ArrivalsDeps) {
  const { kept, bytes, largest, perOrganization, now, isSealed } = deps;
  const inTurn = createTurns();
  const challenges = createChallenges();

  /** Makes room for a file, or says why there is none. */
  const admit = async (partition: string, ref: FileRef): Promise<FileTooLarge | undefined> => {
    if (ref.size > largest)
      return new FileTooLarge({
        message: `the file is ${ref.size} bytes, and this server takes at most ${largest}`,
      });
    if ((await kept.get(partition, ref.hash)) !== undefined) return undefined;
    const owner = organization(partition);
    if (perOrganization !== undefined && (await kept.spent(owner)) + ref.size > perOrganization)
      return new FileTooLarge({
        message: `the files of this organization would pass the ${perOrganization} bytes it may keep`,
      });
    await kept.begin(partition, owner, ref, now().epochMilliseconds);
    return undefined;
  };

  /** Whether what arrived is the file; what is not is dropped, and why is answered. */
  const judged = async (
    partition: string,
    ref: FileRef,
    arrived: ReadableStream<Uint8Array>,
  ): Promise<FileFailed | undefined> => {
    if (isSealed(partition) || (await streamDigest(arrived)) === ref.hash) return undefined;
    await bytes.remove(keptName(partition, ref.hash));
    await kept.forget(partition, ref.hash);
    return new FileFailed({ message: "the bytes that arrived are not the ones the file names" });
  };
  /** Every byte is here: they hash to the name, or none of them is kept. */
  const finish = async (partition: string, ref: FileRef): Promise<FileFailed | undefined> => {
    const name = keptName(partition, ref.hash);
    const failed = await judged(partition, ref, storedStream(bytes, name, 0, ref.size));
    if (failed !== undefined) return failed;
    await bytes.settle(name, ref.size, ref.type);
    await kept.finish(partition, ref.hash);
    return undefined;
  };

  return {
    progress: async (partition: string, hash: string): Promise<FileProgress> => {
      const file = await kept.get(partition, hash);
      if (file?.whole === true) return { held: file.ref.size, whole: true };
      const name = keptName(partition, hash);
      const held = await bytes.held(name);
      const elsewhere = (await kept.homes(hash)).some((each) => each.whole);
      return { held, whole: false, ...(elsewhere && { challenge: challenges.ask(name) }) };
    },
    /** Takes the next part of a file, which begins at `at`. */
    take: (
      partition: string,
      ref: FileRef,
      at: number,
      part: Uint8Array,
    ): Promise<ResultType<FileProgress, FileError>> =>
      inTurn(keptName(partition, ref.hash), async () => {
        const name = keptName(partition, ref.hash);
        const refused = await admit(partition, ref);
        if (refused !== undefined) return Result.err(refused);
        const file = await kept.get(partition, ref.hash);
        const size = file?.ref.size ?? ref.size;
        if (file?.whole === true) return Result.ok({ held: size, whole: true });
        const held = await bytes.held(name);
        // a part already here, or one past a gap: the sender is told where to go on from
        if (at !== held) return Result.ok({ held, whole: false });
        const end = at + part.byteLength;
        if (end > size)
          return Result.err(
            new FileTooLarge({ message: "more bytes arrived than the file says it has" }),
          );
        await bytes.append(name, at, part);
        if (end < size) return Result.ok({ held: end, whole: false });
        const failed = await finish(partition, { ...ref, size });
        return failed === undefined ? Result.ok({ held: end, whole: true }) : Result.err(failed);
      }),
    /** Where a device may send a whole file itself; no address where the store takes none so. */
    door: (partition: string, ref: FileRef): Promise<ResultType<FileProgress, FileError>> =>
      inTurn(keptName(partition, ref.hash), async () => {
        const name = keptName(partition, ref.hash);
        const refused = await admit(partition, ref);
        if (refused !== undefined) return Result.err(refused);
        const file = await kept.get(partition, ref.hash);
        if (file?.whole === true) return Result.ok({ held: file.ref.size, whole: true });
        const door = await bytes.door(name, ref);
        const held = await bytes.held(name);
        return Result.ok({ held, whole: false, ...(door !== undefined && { door }) });
      }),
    /** Takes in a file a device says it sent to the store itself. */
    arrived: (partition: string, ref: FileRef): Promise<ResultType<FileProgress, FileError>> =>
      inTurn(keptName(partition, ref.hash), async () => {
        const name = keptName(partition, ref.hash);
        const file = await kept.get(partition, ref.hash);
        if (file?.whole === true) return Result.ok({ held: file.ref.size, whole: true });
        if (file === undefined || !(await bytes.admit(name, file.ref)))
          return Result.ok({ held: await bytes.held(name), whole: false });
        const sent = await Result.tryPromise(async () =>
          judged(partition, file.ref, await bytes.stream(name, 0, file.ref.size)),
        );
        const failed = sent.unwrapOr(new FileFailed({ message: "the store lost the file" }));
        if (failed !== undefined) return Result.err(failed);
        await kept.finish(partition, ref.hash);
        return Result.ok({ held: file.ref.size, whole: true });
      }),
    /** Takes a file this server has in another partition from somebody who proves they hold it too. */
    claim: (
      partition: string,
      ref: FileRef,
      challenge: string,
      proof: string,
    ): Promise<ResultType<FileProgress, FileError>> =>
      inTurn(keptName(partition, ref.hash), async () => {
        const name = keptName(partition, ref.hash);
        const fresh = challenges.redeem(challenge, name);
        const source = (await kept.homes(ref.hash)).find((each) => each.whole);
        if (source === undefined || fresh === undefined)
          return Result.ok({ held: await bytes.held(name), whole: false });
        const { size, type } = source.ref;
        const from = keptName(source.partition, ref.hash);
        if ((await streamDigest(await bytes.stream(from, 0, size), fresh)) !== proof)
          return Result.err(new FileFailed({ message: "the proof is not of these bytes" }));
        const refused = await admit(partition, { ...ref, size });
        if (refused !== undefined) return Result.err(refused);
        await bytes.copy(from, name, size, type);
        await kept.finish(partition, ref.hash);
        return Result.ok({ held: size, whole: true });
      }),
  };
}
