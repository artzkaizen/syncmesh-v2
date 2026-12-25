import type { Handle } from "@syncmesh/client";
import type { Principal } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Action, Partition, StandardSchemaV1 } from "@syncmesh/schema";

import { panic } from "@syncmesh/result";
import { isReserved } from "@syncmesh/schema";

import type { ProcedureHeads } from "./lines.js";
import type { Move } from "./moves/ask.js";
import type { DeclaredErrors, HttpRoute } from "./procedures.js";

import { resolveUser, type ActingFacts } from "./acting.js";
import { createThrowers } from "./errors.js";
import { partitionInput } from "./input.js";
import { validate } from "./validate.js";

/** What the lines written so far have said. */
interface Draft {
  readonly kind: "query" | "mutation";
  /** `schema.user`: what is known about a user beside id and role. */
  readonly user?: StandardSchemaV1 | undefined;
  readonly partition?: Partition;
  readonly input?: StandardSchemaV1;
  readonly output?: StandardSchemaV1;
  readonly errors?: DeclaredErrors;
  readonly http?: HttpRoute;
  readonly public?: true;
  readonly duringRecovery?: "serve";
  readonly performs?: Action;
}

/** What a procedure's `run` is handed by the mesh it is bound to, whichever body it wraps. */
interface Running {
  readonly input: never;
  readonly db: object;
  readonly move: Move;
  readonly principal: Principal | undefined;
  readonly self: PeerId;
  readonly callId: string;
}

/** Everything a draft declares beside its body, as the procedure carries it. */
const declared = (draft: Draft) => {
  const said = {};
  const schema =
    draft.partition === undefined
      ? draft.input
      : partitionInput([...draft.partition.outer, draft.partition.name], draft.input);
  if (schema !== undefined) Object.assign(said, { schema });
  if (draft.partition !== undefined) {
    const { name, outer } = draft.partition;
    Object.assign(said, { partition: name });
    if (outer.length > 0) Object.assign(said, { partitionPath: [...outer, name] });
  }
  if (draft.output !== undefined) Object.assign(said, { output: draft.output });
  if (draft.errors !== undefined) Object.assign(said, { errors: draft.errors });
  if (draft.http !== undefined) Object.assign(said, { http: draft.http });
  if (draft.performs !== undefined) Object.assign(said, { performs: draft.performs });
  if (draft.duringRecovery !== undefined)
    Object.assign(said, { duringRecovery: draft.duringRecovery });
  return said;
};

/** Who a body's `user` is settled from: its partition's roles and what the schema knows of a user. */
const acting = (draft: Draft): ActingFacts => ({ roles: draft.partition?.roles, user: draft.user });

/**
 * The fields a body is handed. Nobody acting, in a partition with roles, is `SignedOut` before the
 * body runs. A server has already refused whoever does not belong to the partition
 * (`outsiderRefusal`); on a device, whose own access may name no role there, a body that reads
 * `user` fails with `NotAllowed` and one that reads none sees what the rules let it see.
 */
const fields = (draft: Draft, running: Running) => {
  const user = resolveUser(acting(draft), running.principal);
  const nobody = running.principal === undefined || running.principal.account === "";
  // thrown inside the body's own run, which every caller of it turns back into a value
  if (nobody && user.isErr()) throw user.error;
  return {
    input: running.input,
    db: running.db,
    move: running.move,
    device: running.self,
    callId: running.callId,
    errors: createThrowers(draft.errors),
    get user() {
      // thrown inside the body's own run, which every caller of it turns back into a value
      if (user.isErr()) throw user.error;
      return user.value;
    },
  };
};

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- a body's parameter and answer are typed by `ProcedureLines`, per procedure; here they are whatever that chain accepted */
type Body = (handed: ReturnType<typeof fields>) => unknown;

/** A write's answer through its declared output, so what comes back is what was declared. */
const answered = async (draft: Draft, body: Body, running: Running): Promise<unknown> => {
  const returned = await body(fields(draft, running));
  if (draft.output === undefined) return returned;
  const parsed = validate<unknown>(draft.output, returned);
  if (parsed.isErr())
    throw new Error(`the body returned what its output does not accept: ${parsed.error.message}`, {
      cause: parsed.error,
    });
  return parsed.value;
};

const handled = (draft: Draft, body: Body) =>
  draft.kind === "query"
    ? { kind: "query", ...declared(draft), run: (running: Running) => body(fields(draft, running)) }
    : {
        kind: "mutation",
        ...declared(draft),
        run: (running: Running) => answered(draft, body, running),
      };
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns */

const served = (draft: Draft) => {
  const def = { kind: "authority", via: draft.kind, ...declared(draft), acting: acting(draft) };
  return draft.public === true ? { ...def, public: true } : def;
};

const lines = (draft: Draft) => ({
  partition: (partition: Partition) => {
    if (isReserved(partition))
      panic(
        `.partition(…) takes a partition the schema declared, which has an id for a call to be about. A procedure that touches a table in \`everyone\`, \`personal\` or \`deviceOnly\` needs no .partition line: a table in \`personal\` is its caller's own, so the call is about whoever makes it`,
      );
    return lines({ ...draft, partition });
  },
  input: (input: StandardSchemaV1) => lines({ ...draft, input }),
  output: (output: StandardSchemaV1) => lines({ ...draft, output }),
  errors: (errors: DeclaredErrors) => lines({ ...draft, errors }),
  http: (http: HttpRoute) => lines({ ...draft, http }),
  public: () => lines({ ...draft, public: true }),
  duringRecovery: (duringRecovery: "serve") => lines({ ...draft, duringRecovery }),
  performs: (performs: Action) => {
    const about = draft.partition ?? performs.partition;
    if (about !== performs.partition)
      panic(
        `.performs(${performs.name}) is about one ${performs.partition.name}, and the procedure says .partition(${about.name})`,
      );
    return lines({ ...draft, partition: about, performs });
  },
  handler: (body: Body) =>
    draft.performs === undefined
      ? handled(draft, body)
      : panic(
          `.performs(${draft.performs.name}) ends in .server(): only the server can enforce it`,
        ),
  server: () => served(draft),
});

/**
 * `query` and `mutation` for one schema: `const { query, mutation } = schema`.
 *
 * @param user `schema.user`, which types a handler's `user` and parses it out of the access.
 */
export function procedureHeads<U, Db = Handle["db"]>(
  user: StandardSchemaV1 | undefined,
): ProcedureHeads<U, Db> {
  // SAFETY: `lines` accepts each line `ProcedureLines` names and builds the procedure its ending
  // promises; the chain's type parameters are what tie a body to its input, user and output
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- the runtime chain is one untyped builder for every procedure, and the typestate it stands behind has no runtime shape to narrow to
  return {
    query: lines({ kind: "query", user }),
    mutation: lines({ kind: "mutation", user }),
  } as unknown as ProcedureHeads<U, Db>;
}
