import type { Log, LogEntry } from "@syncmesh/engine";
import type { LinkRanking } from "@syncmesh/transport";

/**
 * What one device records of a run: each change from when it was written until it was applied here,
 * over which link its neighbours' changes go, and how much went over each. One line of JSON for each,
 * so a run that ends badly still says what it knew.
 */
export type Line = { readonly at: number; readonly device: string } & (
  | { readonly kind: "begun"; readonly ranking: LinkRanking; readonly about: string }
  /** `change` is the same on every device: who wrote it, and which of theirs it is. */
  | { readonly kind: "written" | "applied"; readonly change: string }
  | {
      readonly kind: "route";
      readonly peer: string;
      readonly over: string;
      readonly before?: string;
    }
  | {
      readonly kind: "sent";
      readonly peer: string;
      readonly over: string;
      readonly frames: number;
      readonly bytes: number;
      /** Of those bytes, what only asked whether the link works. */
      readonly measuring: number;
      /** What came in over it. Said of a relay only: a neighbour says itself what it sent. */
      readonly received?: number;
    }
  | {
      readonly kind: "link";
      readonly over: string;
      readonly what: string;
      readonly peer?: string;
      readonly why?: string;
    }
  /** What the experiment did to the links, on the clock of whoever did it. */
  | { readonly kind: "act"; readonly what: string }
  /** All that an app shows on this device, as a short sum of it. */
  | { readonly kind: "shows"; readonly sum: string }
);
/** A line without when and where, which are the log's own. */
type Said<L = Line> = L extends Line ? Omit<L, "at" | "device"> : never;

export interface ChangeLogOptions {
  readonly device: string;
  readonly ranking: LinkRanking;
  /** Which run it is: the case, the repetition, the version. */
  readonly about: string;
  readonly write: (line: string) => void;
  /** The device's clock, in milliseconds since 1970. Phones have to be set to one time first. */
  readonly now?: () => number;
}

const text = (fields: LogEntry["fields"], name: string): string => String(fields[name] ?? "");
const optional = (fields: LogEntry["fields"], name: string): Readonly<Record<string, string>> =>
  fields[name] === undefined ? {} : { [name]: String(fields[name]) };

/** What a log entry says that belongs in the record; nothing for all the others. */
const read = ({ event, fields }: LogEntry): Said | undefined => {
  const over = text(fields, "transport");
  const peer = text(fields, "peer");
  switch (event) {
    case "mesh.event.written":
      return { change: text(fields, "eventId"), kind: "written" };
    case "mesh.event.folded":
      return { change: text(fields, "eventId"), kind: "applied" };
    case "mesh.route":
      return { kind: "route", over, peer, ...optional(fields, "before") };
    case "mesh.sent":
      return {
        bytes: Number(fields["bytes"]),
        frames: Number(fields["frames"]),
        kind: "sent",
        measuring: Number(fields["measuring"]),
        over,
        peer,
      };
    case "mesh.link":
      return {
        kind: "link",
        over,
        what: text(fields, "kind"),
        ...optional(fields, "peer"),
        ...optional(fields, "why"),
      };
    default:
      return undefined;
  }
};

/**
 * Records a device's run from the log its client keeps anyway, so that the app under test is the one
 * people use.
 *
 * @example
 * const record = createChangeLog({ device: "a", ranking: "measured", about: "cut 1", write });
 * const client = createClient({ schema, procedures, log: record.log, "~ranking": "measured" });
 */
export const createChangeLog = (options: ChangeLogOptions) => {
  const { device, write, now = Date.now } = options;
  const say = (said: Said): void => write(JSON.stringify({ at: now(), device, ...said }));
  say({ about: options.about, kind: "begun", ranking: options.ranking });
  const log: Log = (entry) => {
    const said = read(entry);
    if (said !== undefined) say(said);
  };
  return {
    log,
    act: (what: string): void => say({ kind: "act", what }),
    shows: (sum: string): void => say({ kind: "shows", sum }),
    /** What went to a relay and came from it, which is nobody's neighbour and in no session. */
    relayed: (sent: Pick<Said & { kind: "sent" }, "bytes" | "frames" | "received">): void =>
      say({ kind: "sent", measuring: 0, over: "relay", peer: "relay", ...sent }),
  };
};
