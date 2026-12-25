/* oxlint-disable anti-slop/no-unknown-parameters -- the far side of a `postMessage`: every argument arrives as `unknown` and the path is the parse, exactly as in protocol.ts */

import type { WriteNaming } from "@syncmesh/drizzle";
import type { Row as WireCells } from "@syncmesh/kernel";
import type { EventId } from "@syncmesh/kernel";
import type { ActivePartitions } from "@syncmesh/procedures";
import type { AccessDesk } from "@syncmesh/procedures/device";
import type { SqlValue } from "@syncmesh/storage";

import { watchCaughtUp } from "@syncmesh/procedures/device";
import { serializeTagged } from "@syncmesh/result";

import type { ServedHandle } from "./host-handle.js";
import type { HostMesh } from "./host.js";
import type { Answered, CallAnswer, CallPath, EnterBody, LeaveBody, SqlBody } from "./protocol.js";

import { deviceReading } from "./device.js";

/**
 * The nine mesh methods a window may ask for by name, answered on the thread that has them.
 *
 * Beside `host.ts` rather than inside it because this is the *vocabulary* and that is the
 * *machinery*: a method added here is a line, and `serveMesh` does not grow.
 */

/** Which partitions each served device's server has finished sending. */
const watched = new WeakMap<object, ReturnType<typeof watchCaughtUp>>();

const watching = (mesh: HostMesh) => {
  const held = watched.get(mesh) ?? watchCaughtUp(mesh);
  watched.set(mesh, held);
  return held;
};

/**
 * The server's last page for one partition, or for what belongs to none, on a device that keeps
 * its own access: it resolves only once that page has arrived, for a partition the access names.
 * On a device that keeps none, the first pass of every source.
 */
const caught = (mesh: HostMesh, scope: string | undefined, enrols: boolean): Promise<void> =>
  enrols ? watching(mesh).until(scope) : mesh.settled();

/** Which partitions stopped being caught up, pushed to every tab that watches; silent on a host that keeps no access. */
export const uncaughtFeed = (
  mesh: HostMesh,
  access: AccessDesk | undefined,
  emit: (payload: unknown) => void,
): (() => void) =>
  access === undefined ? () => undefined : watching(mesh).onLost((scope) => emit(scope ?? null));

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

/** An argument the caller did not pass: `null` on the wire, `undefined` to the method. */
const absent = <T>(value: unknown): T | undefined =>
  // SAFETY: the client posts each argument as its own typed method received it, or `null` for none
  value === null || value === undefined ? undefined : (value as T);

/** One ask of the device's keeper of access, by the verb a tab sent. */
const answerAccess = async (
  access: AccessDesk | undefined,
  verb: string,
  given: unknown,
): Promise<CallAnswer> => {
  if (access === undefined) return null;
  if (verb === "refresh") await access.refresh();
  // SAFETY: a tab sends what its own typed `client.active.set` took
  if (verb === "work") await access.work(absent<ActivePartitions>(given) ?? {});
  if (verb === "hold" || verb === "release") await access.hold(String(given), verb === "hold");
  if (verb === "signOut") await access.signOut();
  if (verb === "acceptKeys") await access.acceptKeys();
  return access.get();
};

export const answer = async (
  mesh: HostMesh,
  path: CallPath,
  args: readonly unknown[],
  access?: AccessDesk,
): Promise<CallAnswer> => {
  // SAFETY: each argument is what the client's own typed method took before it was posted — `Api`
  // types every call site — and a message from anywhere else is a page shouting into a worker it
  // does not own. An absent argument travels as `null`, because a hole in a posted array is one.
  const [first, second, third] = args as [string, string, string];
  if (path === "can")
    return mesh.can(
      // SAFETY: `can` takes `"table.op"`, which is the only thing the client's own `can` accepts
      first as `${string}.${string}`,
      absent<WireCells>(second),
      absent<string>(third),
    );
  if (path === "query") return (await mesh.query?.(first, absent<SqlValue[]>(second))) ?? [];
  if (path === "principal") return mesh.auth.principal();
  if (path === "device") return deviceReading(mesh);
  if (path === "self") return mesh.engine.peerId;
  // the boolean rather than the stamp: a `Temporal.Instant` does not cross as itself, and neither
  // half of the stamp is a window's to draw — see the `"deleted"` path in protocol.ts
  if (path === "deleted") return mesh.deletedAt(first, second) !== undefined;
  if (path === "access") return answerAccess(access, first, second);
  if (path === "running") return mesh.running();
  if (path === "revert") {
    // SAFETY: a tab sends the id its own ledger gave it for one of this device's writes
    const reverted = await mesh.revert(first as EventId);
    return reverted.isOk() ? null : asError(reverted.error).message;
  }
  await waited(mesh, path, first, access);
  return null;
};

/** The calls that wait on the device and answer nothing. */
const waited = async (
  mesh: HostMesh,
  path: CallPath,
  first: string,
  access: AccessDesk | undefined,
): Promise<void> => {
  if (path === "flush") await mesh.flush();
  if (path === "ready") await mesh.ready();
  if (path === "settled") await mesh.settled();
  if (path === "caught") await caught(mesh, absent<string>(first), access !== undefined);
};

/** What the device's keeper of access says, pushed to every tab that watches; silent on a host that keeps none. */
export const accessFeed = (
  access: AccessDesk | undefined,
  emit: (payload: unknown) => void,
): (() => void) => access?.subscribe(() => emit(access.get())) ?? (() => undefined);

/** What the tab already knew about the write it is opening: its id, and the procedure it is in. */
const writeNaming = (message: EnterBody): WriteNaming => ({
  id: message.operationId,
  label: message.label,
  input: message.input,
});

/**
 * The three messages that speak to one handle: a statement, and the two ends of a span.
 *
 * Out here rather than inside `serveMesh` because it needs nothing of the mesh — only the handle
 * the caller already resolved and the tab that sent it. `span` travels on all three: it is what
 * lets the handle place a statement by the sink it came through rather than by who sent it
 * (`host-handle.ts`).
 */
export const onHandle = async <Owner>(
  served: ServedHandle<Owner>,
  owner: Owner,
  message: SqlBody | EnterBody | LeaveBody,
): Promise<Answered> => {
  if (message.kind === "sql")
    return served.sql(owner, message.statement, message.params, message.method, message.span);
  if (message.kind === "enter")
    return served.enter(owner, message.mode, message.span, writeNaming(message));
  const verdict = await served.leave(owner);
  if (verdict === undefined || verdict.isOk()) return null;
  return { refused: serializeTagged(verdict.error) };
};
