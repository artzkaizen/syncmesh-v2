import type { LinkRanking } from "@syncmesh/transport";

import { join } from "node:path";

import type { Medium } from "./links.js";
import type { Situation } from "./situation.js";
import type { Member } from "./venue.js";

import { openDevice } from "./device.js";
import {
  FROM_MS,
  HEAVY_ROWS,
  SHARED,
  TO_MS,
  aheadMs,
  change,
  hasMedium,
  isAbout,
  joinsLate,
  writeTimes,
} from "./situation.js";

/** How long an app that starts again is closed. */
const CLOSED_MS = 1000;

export interface MembersOptions {
  readonly staff: readonly Member[];
  readonly situation: Situation;
  readonly media: readonly Medium[];
  /** Whether somebody is on a medium at all; everybody on each, where nothing is said. */
  readonly has?: ((member: number, medium: Medium) => boolean) | undefined;
  readonly ranking: LinkRanking;
  readonly about: string;
  /** Where those keep their copy whose app starts again. */
  readonly directory: string;
  readonly write: (line: string) => void;
}

/** The devices of a run, and what happens to each beside what is done to the links. */
export const openMembers = (options: MembersOptions) => {
  const { staff, situation, media, ranking, about, directory, write } = options;
  const has = options.has ?? (() => true);
  type Device = ReturnType<typeof openDevice>;
  const devices = new Map<string, Device>();
  const open = (name: string, member: number): Device => {
    const device = openDevice({
      about,
      aheadMs: aheadMs(situation, member),
      file: situation === "restart" ? join(directory, `${name}.db`) : undefined,
      name,
      ranking,
      transports: (record) =>
        media
          .filter((each) => has(member, each) && hasMedium(situation, member, each.name))
          .map((each) => each.transport(name, record)),
      write,
    });
    devices.set(name, device);
    return device;
  };
  const later = (ms: number, act: () => void) => setTimeout(act, ms);
  /** Out of reach of everybody, or back; the phone itself is told by its system. */
  const away = (name: string, isAway: boolean): void => {
    for (const each of media) each.away(name, isAway);
    devices.get(name)?.record.act(isAway ? "away" : "back");
    devices.get(name)?.knock();
  };
  const restart = async (name: string, member: number): Promise<void> => {
    devices.get(name)?.record.act("away");
    await devices.get(name)?.close();
    devices.delete(name);
    later(CLOSED_MS, () => open(name, member).record.act("back"));
  };
  const happens = (name: string, member: number): void => {
    if (joinsLate(situation)) later(TO_MS, () => open(name, member).record.act("back"));
    if (situation === "restart") later(FROM_MS, () => restart(name, member));
    if (situation !== "away") return;
    later(FROM_MS, () => away(name, true));
    later(TO_MS, () => away(name, false));
  };
  for (const [member, { name }] of staff.entries())
    if (!joinsLate(situation) || !isAbout(member)) open(name, member);
  const first = (): Device | undefined => devices.values().next().value;

  return {
    haveMet: (): boolean =>
      devices.size < 2 || [...devices.values()].every((device) => device.reaches() > 0),
    /** Writes the rows that all are to change. */
    prepare: async (): Promise<void> => {
      if (situation === "edits") for (const id of SHARED) await first()?.add(id);
      if (situation !== "heavy") return;
      for (let row = 0; row < HEAVY_ROWS; row += 1) await first()?.add(`before-${String(row)}`);
    },
    /** From now on they write, and what is to happen to them does. */
    begin: (): void => {
      first()?.record.act("begin");
      for (const [member, each] of staff.entries()) {
        const { name } = each;
        if (isAbout(member)) happens(name, member);
        for (const [count, at] of writeTimes(each, situation, member).entries())
          later(at, () => {
            const { id, more, renames } = change(situation, name, count + 1);
            const device = devices.get(name);
            return renames ? device?.rename(id, more ?? "") : device?.add(id, more);
          });
      }
    },
    act: (what: string): void => first()?.record.act(what),
    /** Every other one, for what is done to half of them. */
    isHalf: (device: string): boolean => staff.findIndex(({ name }) => name === device) % 2 === 0,
    /** Has each say what its app shows. */
    show: async (): Promise<void> => {
      for (const device of devices.values())
        device.record.shows(Bun.hash(await device.rows()).toString(36));
    },
  };
};
