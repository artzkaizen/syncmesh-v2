import type { Result as ResultType } from "@syncmesh/result";
import type { Act } from "@syncmesh/storage";

import { recordRow } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { loadRows, openActs } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

import type { ActAsked, ActReading, ReadRows } from "./act-types.js";
import type { What } from "./collect.js";
import type { DutyServer } from "./duty-server.js";

import { asError } from "../errors.js";
import { ActRefused } from "./act-types.js";
import { collect, writeKeys } from "./collect.js";
import { destroy, findDoomed } from "./destroy.js";
import { openOutside } from "./outside.js";
import { kept, putBack, writeClears } from "./put-back.js";
import { count, plainRows, readAct } from "./reading.js";
import { collectSealed, isSealed, sayUnopened } from "./sealed.js";
import { announce } from "./withhold.js";

const about = (what: What, rows: number): Act["about"] =>
  "keys" in what
    ? { rows: { table: Object.keys(what.keys).join(), count: rows } }
    : "rows" in what
      ? { rows: { table: what.rows.table, count: rows } }
      : what;

const refused = (message: string): ResultType<never, ActRefused> =>
  Result.err(new ActRefused({ message }));

/** How often acts that are due are looked for. */
const LOOK_EVERY = Temporal.Duration.from({ minutes: 1 });

/** The server's erasures and restrictions: made, told, carried out when they are due, and taken back. */
export async function openDuties(server: DutyServer) {
  const store = await openActs(server.driver);
  const { mesh, now, log } = server;
  const { peerId } = mesh.engine;
  const outside = await openOutside(server.fileStore, server);
  const position = (): number => mesh.engine.coverage().synced.get(peerId) ?? 0;

  /** Carries an act out: its rows are destroyed, or set aside, everywhere. */
  const finish = async (act: Act): Promise<Act> => {
    if (act.kind === "restricted") await store.setAside(act.id, await kept(server, act));
    const went = await destroy(server, act, { files: act.kind === "erased" });
    if (act.kind === "erased") await store.drop(act.id);
    const done = { ...act, ...went, state: "done", said: position() } satisfies Act;
    await store.put(done);
    return done;
  };

  /** Tells of an act that was planned, and carries it out where nothing is to be waited for. */
  const begin = async (planned: Act): Promise<Act> => {
    let events = 0;
    const places = [...planned.rows, ...planned.clears].map((each) => each.partition);
    for (const partition of new Set(places))
      events += (await findDoomed(server, planned, partition)).events.length;
    await store.put(planned);
    // what a column held is kept until the act can no longer be taken back
    const cleared = new Map<string, string[]>();
    for (const { table, key } of planned.clears)
      cleared.set(table, [...(cleared.get(table) ?? []), key]);
    await store.setAside(planned.id, (await loadRows(server.driver, writeKeys(cleared))).unwrap());
    await announce(server, planned);
    await writeClears(server, planned, (_row, _column, _name, emptied) => emptied);
    const made = { ...planned, events, said: position() };
    await store.put(made);
    const due = made.takesEffect <= now().epochMilliseconds;
    const stands = due ? await finish(made) : made;
    if (stands.kind === "erased")
      log.info("storage.notice", "rows were erased", {
        fields: { erasure: stands.id, rows: count(stands) },
      });
    await outside.say(await store.all());
    return stands;
  };

  const make = async (asked: ActAsked): Promise<ResultType<ActReading, Error>> => {
    const { kind, what, after, reason, until, then } = asked;
    if (kind === "restricted" && "partition" in what && isSealed(server, what.partition))
      return refused(
        "a restriction sets rows aside, and the server holds none of a sealed partition's: it can only erase it",
      );
    const open = await collect(server, what);
    const sealed = asked.openSealed === true ? await collectSealed(server, what) : [];
    if (sealed.length > 0 && kind === "restricted")
      return refused("rows in a sealed partition can be erased, and not set aside");
    if (asked.openSealed !== true) sayUnopened(server, what);
    const found = { ...open, rows: [...open.rows, ...sealed] };
    if (("rows" in what || "keys" in what) && count(found) === 0)
      return refused("no row is that one");
    const madeAt = now().epochMilliseconds;
    const planned: Act = {
      id: crypto.randomUUID(),
      kind,
      state: "hidden",
      about: about(what, count(found)),
      reason,
      madeAt,
      takesEffect: madeAt + after,
      until,
      then,
      ...found,
      events: 0,
      files: 0,
      said: 0,
    };
    return Result.ok(readAct(server, await begin(planned)));
  };

  const end = async (id: string): Promise<ResultType<ActReading, Error>> => {
    const act = await store.get(id);
    if (act === undefined) return refused("there is no such act");
    if (act.state === "ended") return Result.ok(readAct(server, act));
    if (act.kind === "erased" && act.state === "done")
      return refused("this erasure has taken effect, and nothing brings the rows back");
    await announce(server, act, { ended: true });
    if (act.state === "done") await putBack(server, store, act);
    else {
      const values = new Map(
        (await store.aside(id)).map((row) => [`${row.table} ${row.key}`, recordRow(row.record)]),
      );
      await writeClears(server, act, (row, column) => values.get(row)?.get(column) ?? null);
    }
    await store.drop(id);
    const ended = { ...act, state: "ended", said: position() } satisfies Act;
    await store.put(ended);
    await outside.say(await store.all());
    return Result.ok(readAct(server, ended));
  };

  /** Carries out what has come due: an erasure after its days, and the end of a restriction. */
  const work = async (): Promise<void> => {
    const at = now().epochMilliseconds;
    for (const act of await store.all()) {
      if (act.state === "hidden" && act.takesEffect <= at) await finish(act);
      if (act.state !== "done" || act.until === undefined || act.until > at) continue;
      if (act.kind !== "restricted") continue;
      if (act.then !== "erase") {
        (await end(act.id)).unwrap();
        continue;
      }
      // what was set aside goes, and every device is told the rows are gone for good
      const erased = { ...act, kind: "erased", until: undefined } satisfies Act;
      await announce(server, erased, { blanks: new Map() });
      await store.drop(act.id);
      await store.put({ ...erased, said: position() });
    }
    await outside.say(await store.all());
  };
  const attempt = async (): Promise<void> => {
    const worked = await Result.tryPromise({ try: work, catch: asError });
    if (worked.isErr())
      log.warn(
        "storage.notice",
        "an erasure or a restriction that is due could not be carried out",
        {
          cause: worked.error,
        },
      );
  };
  if (server.restored)
    for (const erasure of await outside.unknown(await store.all())) await begin(erasure);
  await attempt();
  const timer = setInterval(() => void attempt(), LOOK_EVERY.total("milliseconds"));

  const attempted = async <T>(
    run: () => Promise<ResultType<T, Error>>,
  ): Promise<ResultType<T, Error>> =>
    (await Result.tryPromise({ try: run, catch: asError })).andThen((inner) => inner);
  return {
    make: (asked: ActAsked) => attempted(() => make(asked)),
    end: (id: string) => attempted(() => end(id)),
    get: async (id: string): Promise<ActReading | undefined> => {
      const act = await store.get(id);
      return act === undefined ? undefined : readAct(server, act);
    },
    list: async (kind: Act["kind"]): Promise<readonly ActReading[]> =>
      (await store.all()).filter((act) => act.kind === kind).map((act) => readAct(server, act)),
    /** The rows a restriction set aside, by table: read for a stated reason, which is logged. */
    read: async (id: string, reason: string): Promise<ResultType<ReadRows, Error>> =>
      attempted(async () => {
        const act = await store.get(id);
        if (act === undefined || act.kind !== "restricted" || act.state === "ended")
          return refused("there is no such restriction");
        log.info("access.changed", `the rows of a restriction were read: ${reason}`, {
          fields: { restriction: id },
        });
        const rows = act.state === "done" ? await store.aside(id) : await kept(server, act);
        return Result.ok(plainRows(rows));
      }),
    /** Carries out what is due now, without waiting for the next look. */
    work,
    close: (): void => clearInterval(timer),
  };
}

export type Duties = Awaited<ReturnType<typeof openDuties>>;
