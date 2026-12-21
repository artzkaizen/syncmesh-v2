import type { Mesh } from "@syncmesh/client";
import type { AnyAdapter, OpenDoc } from "@syncmesh/docs";
import type { PeerId } from "@syncmesh/kernel";
import type { DocumentAddress } from "@syncmesh/procedures/device";

import { replicaId } from "@syncmesh/docs";
import { Result } from "@syncmesh/result";
import { bytesEqual } from "@syncmesh/wire";

import type { DocBody, DocMoved, DocOpened, MemberPush } from "./member-protocol.js";
import type { MemberAnswer } from "./protocol.js";

import { resultWire } from "./member-protocol.js";
import { NoSuchMeshHandle } from "./protocol.js";

export interface HostDocsDeps {
  readonly docs: Mesh["docs"];
  /** The adapter a document column was declared with, as this device holds it. */
  readonly adapterAt: (address: DocumentAddress) => AnyAdapter | undefined;
  readonly peerId: PeerId;
}

const NO_DOCUMENTS =
  "this device opens no document: its schema declares no document column, or it was given no `documents` adapters";

/** One document a tab holds open: the device's own handle, and how much of it the tab has. */
interface Held<Owner> {
  readonly owner: Owner;
  readonly number: number;
  readonly slot: string;
  readonly handle: OpenDoc<unknown>;
  readonly adapter: AnyAdapter;
  /** The version the tab was last sent. */
  sent: Uint8Array;
  off: () => void;
}

/**
 * The device's documents as its tabs edit them. A tab keeps a replica of its own, since an editor
 * needs the document on its thread; the device keeps the one that is written to the log. What a
 * tab commits is applied to the device's replica and flushed as that device's write, and what
 * anybody else wrote, another tab included, is sent to every tab that has the document open.
 */
export function hostDocs<Owner>(
  deps: HostDocsDeps,
  send: (owner: Owner, push: MemberPush) => void,
) {
  const open = new Map<Owner, Map<number, Held<Owner>>>();
  const bySlot = new Map<string, Set<Held<Owner>>>();

  /** Sends one tab what the device's replica has past what that tab was last sent. */
  const tell = (held: Held<Owner>): void => {
    const doc = held.handle.value;
    const version = held.adapter.version(doc);
    const moved: DocMoved = { status: held.handle.status() };
    if (!bytesEqual(version, held.sent)) {
      const update = held.adapter.since(doc, held.sent).unwrapOr(undefined);
      if (update !== undefined) Object.assign(moved, { update });
      held.sent = version;
    }
    send(held.owner, { kind: "member", member: "doc", key: `${held.number}`, payload: moved });
  };

  const find = (owner: Owner, number: number): Held<Owner> => {
    const held = open.get(owner)?.get(number);
    if (held === undefined)
      throw new NoSuchMeshHandle({
        handle: number,
        message: "this document was never opened here",
      });
    return held;
  };

  const drop = (held: Held<Owner>): void => {
    held.off();
    open.get(held.owner)?.delete(held.number);
    bySlot.get(held.slot)?.delete(held);
  };

  const opening = async (owner: Owner, number: number, address: DocumentAddress) => {
    const { docs } = deps;
    if (docs === undefined) return Result.err(new Error(NO_DOCUMENTS));
    // SAFETY: a table, a key and a column as the tab named them; the runtime refuses what the schema does not declare
    const opened = await docs.open<unknown>(address as Parameters<typeof docs.open>[0]);
    if (opened.isErr()) return Result.err(opened.error);
    const handle = opened.value;
    const adapter = deps.adapterAt(address);
    if (adapter === undefined) {
      await handle.close();
      return Result.err(new Error(NO_DOCUMENTS));
    }
    const slot = JSON.stringify([address.table, address.key, address.column]);
    const held: Held<Owner> = {
      owner,
      number,
      slot,
      handle,
      adapter,
      sent: adapter.version(handle.value),
      off: () => undefined,
    };
    held.off = handle.subscribe(() => tell(held));
    open.set(owner, (open.get(owner) ?? new Map<number, Held<Owner>>()).set(number, held));
    bySlot.set(slot, (bySlot.get(slot) ?? new Set<Held<Owner>>()).add(held));
    return Result.ok({
      snapshot: adapter.snapshot(handle.value),
      replica: replicaId(deps.peerId, crypto.getRandomValues(new Uint8Array(16))),
      status: handle.status(),
    } satisfies DocOpened);
  };

  /** What a tab committed: applied to the device's replica, shown to the other tabs, and written. */
  const push = async (held: Held<Owner>, update: Uint8Array) => {
    const applied = held.adapter.apply(held.handle.value, [update]);
    if (applied.isErr()) return Result.err(applied.error);
    // the tab that sent these already has them
    held.sent = held.adapter.version(held.handle.value);
    for (const other of bySlot.get(held.slot) ?? []) if (other !== held) tell(other);
    return (await held.handle.flush()).map(() => null);
  };

  return {
    answer: async (owner: Owner, body: DocBody): Promise<MemberAnswer> => {
      if (body.verb === "open") {
        if (body.address === undefined) return null;
        return resultWire(await opening(owner, body.doc, body.address));
      }
      const held = find(owner, body.doc);
      if (body.verb === "push")
        return resultWire(await push(held, body.update ?? new Uint8Array()));
      drop(held);
      return resultWire((await held.handle.close()).map(() => null));
    },
    leave: (owner: Owner): void => {
      for (const held of Array.from(open.get(owner)?.values() ?? [])) {
        drop(held);
        void held.handle.close();
      }
      open.delete(owner);
    },
  };
}
