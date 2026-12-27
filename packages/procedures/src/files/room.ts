import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { HeldFile, HeldFiles } from "@syncmesh/storage";

import { Temporal } from "@syncmesh/temporal";

import type { Naming } from "./naming.js";
import type { Standings } from "./standing.js";

/** How long a file no row names stays on a device, so an undo finds it. */
const KEEP_LOOSE = Temporal.Duration.from({ hours: 24 * 7 });

export interface RoomDeps {
  readonly bytes: FileStore;
  readonly held: HeldFiles;
  readonly naming: Naming;
  readonly standings: Standings;
  /** How many bytes of files this device keeps. */
  readonly budget: number;
  readonly now: () => Temporal.Instant;
}

/** What stays on a device: the files its rows named last, inside a budget, and what only it has. */
export function createRoom({ bytes, held, naming, standings, budget, now }: RoomDeps) {
  const loose = new Map<string, number>();
  const size = (): number =>
    held.all().reduce((sum, file) => sum + (file.whole ? file.ref.size : 0), 0);
  const drop = async (file: HeldFile): Promise<void> => {
    await bytes.remove(file.ref.hash);
    await held.forget(file.ref.hash);
    standings.clear(file.ref.hash);
  };
  /** Somebody else has it, and nobody asked for it to stay. */
  const spare = (file: HeldFile): boolean =>
    file.whole &&
    !file.kept &&
    !standings.asked(file.ref.hash) &&
    (!file.mine || [...file.homes.values()].some(Boolean));
  return {
    /** Makes room for a file by dropping older ones that can be fetched again; whether it fits. */
    make: async (ref: FileRef): Promise<boolean> => {
      if (size() + ref.size <= budget) return true;
      const order = new Map(naming.newest().map((each, at) => [each.ref.hash, at]));
      const age = (hash: string): number => order.get(hash) ?? Infinity;
      const older = held
        .all()
        .filter((file) => spare(file) && age(file.ref.hash) > age(ref.hash))
        .sort((a, b) => (age(b.ref.hash) > age(a.ref.hash) ? 1 : -1));
      const freed = older.reduce((sum, file) => sum + file.ref.size, 0);
      if (size() - freed + ref.size > budget) return false;
      for (const file of older) {
        if (size() + ref.size <= budget) break;
        await drop(file);
      }
      return true;
    },
    /** Drops what no row has named for a week. */
    dropLoose: async (): Promise<void> => {
      const at = now().epochMilliseconds;
      for (const file of held.all()) {
        const { hash } = file.ref;
        if (naming.of(hash).length > 0 || file.kept || standings.asked(hash)) {
          loose.delete(hash);
          continue;
        }
        const since = Math.max(loose.get(hash) ?? at, file.since);
        loose.set(hash, since);
        if (at - since >= KEEP_LOOSE.total("milliseconds")) await drop(file);
      }
    },
  };
}

export type Room = ReturnType<typeof createRoom>;
