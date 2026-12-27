import type { Temporal as TemporalType } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { createMemoryEventStore } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createGrantRegistry } from "@syncmesh/wire";
import { z } from "zod";

import type { AccessQuestion } from "../access/http.js";
import type { ActivePartitions, LogEntry } from "../index.js";

import { PROOF_REQUIRED, accessPath } from "../access/http.js";
import { parseChallenge, proveDevice } from "../access/proof.js";
import { createServer, sqlite } from "../index.js";
import { handlers, organization, procedures, schema } from "./fixtures.js";

export const SYNC = "http://localhost/sync";
export const SECRET = bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => 7 + i));

/** Rooms kept in memory: what a server given `auth` serves its devices from in a test. */
export const rooms = {
  openRoomStore: () =>
    Promise.resolve({
      store: createMemoryEventStore(),
      epoch: crypto.randomUUID(),
      release: () => undefined,
    }),
};

/** One question of a device, as `POST <path>/access` carries it. */
export const ask = (
  question: AccessQuestion,
  headers: Readonly<Record<string, string>> = {},
  url = SYNC,
) =>
  new Request(accessPath(url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(question),
  });

const answerOf = z.object({
  user: z.object({ id: z.string() }).loose(),
  server: z.string(),
  active: z.record(z.string(), z.string()),
  access: z.string().optional(),
  withdrawn: z.boolean(),
});

/** The access a server answered with, as a device that believes that server reads it. */
export const read = async (answered: Response) => {
  const body = answerOf.parse(await answered.json());
  const registry = createGrantRegistry({
    // SAFETY: the server's own answer names its device, which is a peer id
    issuer: body.server as Identity["peerId"],
    now: () => Temporal.Now.instant(),
  });
  const wire = Uint8Array.from(atob(body.access ?? ""), (char) => char.codePointAt(0) ?? 0);
  return { body, grant: registry.register(wire).unwrap() };
};

/** What a test's server is asked through: its own handler, or that behind a mount's wrapping. */
export interface Asked {
  readonly handler: (request: Request) => Promise<Response>;
}

/** One device's question as the device puts it: asked, challenged, signed and asked again. */
export const prove = async (
  server: Asked,
  device: Identity,
  question: Omit<AccessQuestion, "device" | "proof"> = {},
  request: (question: AccessQuestion) => Request = (asked) => ask(asked),
): Promise<Response> => {
  const named = { ...question, device: device.peerId };
  const first = await server.handler(request(named));
  if (first.status !== PROOF_REQUIRED) return first;
  // SAFETY: a JSON body, of which only the challenge is read, by the library's own parse
  const challenge = parseChallenge(((await first.json()) as { challenge?: object }).challenge);
  if (challenge === undefined)
    throw new Error("the server asked for a proof and gave no challenge");
  return server.handler(
    request({ ...named, proof: proveDevice(device, device.peerId, challenge) }),
  );
};

/** A device enrolled as whoever `headers` signs in: the answer, and the access it carries. */
export const enrol = async (
  server: Asked,
  device: Identity,
  headers: Readonly<Record<string, string>> = {},
  working?: ActivePartitions,
) =>
  read(
    await prove(server, device, working === undefined ? {} : { working }, (question) =>
      ask(question, headers),
    ),
  );

export interface SigningOptions {
  readonly now?: () => TemporalType.Instant;
  readonly log?: (entry: LogEntry) => void;
}

/**
 * A server given `auth`: `Bearer ada`, `Bearer mal` and `Bearer ben` are three members of acme,
 * and anybody else is nobody.
 */
export const startSigning = async (options: SigningOptions = {}) => {
  const people = new Set(["ada", "mal", "ben"]);
  const built = {
    schema,
    procedures,
    handlers,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    secret: SECRET,
    custody: rooms,
    auth: {
      user: (request: Request) => {
        const id = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
        return people.has(id) ? { id, name: id } : undefined;
      },
      memberships: () => [organization.membership("acme", "member")],
    },
  };
  if (options.now !== undefined) Object.assign(built, { now: options.now });
  if (options.log !== undefined) Object.assign(built, { log: options.log });
  return { server: await createServer(built), people };
};
