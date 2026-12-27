import type { Session } from "@syncmesh/client";
import type { Result as ResultType } from "@syncmesh/result";

import { parsePeerId } from "@syncmesh/kernel";
import { NeedsAuth } from "@syncmesh/procedures";
import { Result } from "@syncmesh/result";
import * as z from "zod";

import type { Enrolment } from "./index.js";

/**
 * The device's half: what to trust before it opens, and enrolment once somebody is signed in.
 * Plain `fetch` with the session cookie, so it runs in a worker as well as a page.
 */

/** A peer id off the wire, as the brand the client's options take. */
const peerId = z.string().transform((text, ctx) => {
  const parsed = parsePeerId(text);
  if (parsed.isOk()) return parsed.value;
  ctx.addIssue({ code: "custom", message: "not a peer id" });
  return z.NEVER;
});
const config = z.object({ issuer: peerId, relay: peerId.nullable() });
const enrolment = z.object({
  grant: z.string(),
  organizationId: z.string(),
  partition: z.string(),
  room: z.string(),
  role: z.string(),
});

/** Where better-auth is mounted, under the app's own origin by default. */
export interface AuthEndpoint {
  /** The auth base path or URL. Default `/api/auth`. */
  readonly basePath?: string;
  /**
   * Headers that carry the session where there is no cookie jar: a bearer token on a phone.
   * A browser needs none; its cookie travels by itself.
   */
  readonly headers?: () => Readonly<Record<string, string>>;
}

const NEEDS_AUTH = new Set([401, 403]);

const ask = async <T>(
  endpoint: AuthEndpoint,
  path: string,
  init: { readonly method: string; readonly body?: string },
  answer: z.ZodType<T>,
): Promise<ResultType<T, NeedsAuth | Error>> => {
  const headers = new Headers(endpoint.headers?.());
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const request = { method: init.method, headers, credentials: "include" } satisfies RequestInit;
  if (init.body !== undefined) Object.assign(request, { body: init.body });
  const answered = await Result.tryPromise({
    try: async () => {
      const response = await fetch(`${endpoint.basePath ?? "/api/auth"}${path}`, request);
      return { status: response.status, text: await response.text() };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  if (answered.isErr()) return answered;
  const { status, text } = answered.value;
  if (NEEDS_AUTH.has(status))
    return Result.err(new NeedsAuth({ status, message: "sign in to sync this device" }));
  if (status !== 200) return Result.err(new Error(`the server answered ${String(status)}`));
  const body = Result.try({
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body is JSON until the schema below has read it
    try: (): unknown => JSON.parse(text),
    catch: () => new Error("the server's answer was not JSON"),
  });
  if (body.isErr()) return body;
  const read = answer.safeParse(body.value);
  return read.success
    ? Result.ok(read.data)
    : Result.err(new Error("the server's answer was not what enrolment expects"));
};

/** What a device is built with, ready for `createClient`'s `trust` and a transport's `relayKey`. */
export type DeviceTrust = z.output<typeof config>;

/**
 * What a device is built with: the issuer whose grants it believes. Public, and the same for
 * every device of one server.
 */
export const fetchSyncConfig = (
  endpoint: AuthEndpoint = {},
): Promise<ResultType<DeviceTrust, NeedsAuth | Error>> =>
  ask(endpoint, "/syncmesh/config", { method: "GET" }, config);

/** A registered grant as the session reads it: who it names, and until when. */
type Registered = Session["principal"] & { readonly expiresAt: Session["expiresAt"] };

/** The device as enrolment reads it: its key, where a grant is registered, and its session. */
export interface EnrollingDevice {
  readonly $mesh: { readonly engine: { readonly peerId: string } };
  readonly $grants: {
    readonly register: (wire: Uint8Array) => ResultType<Registered, Error>;
  };
  readonly $auth: { readonly update: (session: Session) => void };
}

/**
 * Enrols this device for the signed-in member's active organization: the server signs a grant
 * from the membership, and the device registers it and acts as the member it names, so a
 * procedure body's `principal` is that member. Call it again when the session or the active
 * organization changes, and before the grant runs out. `NeedsAuth` when nobody is signed in or
 * the member is not in the organization.
 */
export const enrolDevice = async (
  device: EnrollingDevice,
  endpoint: AuthEndpoint & {
    /** The organization to enrol for. Default: the session's active organization. */
    readonly organizationId?: string;
  } = {},
): Promise<ResultType<Enrolment, NeedsAuth | Error>> => {
  const enrolled = await ask(
    endpoint,
    "/syncmesh/enroll",
    {
      method: "POST",
      body: JSON.stringify({
        device: device.$mesh.engine.peerId,
        organizationId: endpoint.organizationId,
      }),
    },
    enrolment,
  );
  if (enrolled.isErr()) return enrolled;
  const wire = Uint8Array.from(atob(enrolled.value.grant), (char) => char.codePointAt(0) ?? 0);
  return device.$grants.register(wire).map((grant) => {
    // the grant names who this device now acts as: its account, role and claims
    device.$auth.update({ principal: grant, expiresAt: grant.expiresAt });
    return enrolled.value;
  });
};
