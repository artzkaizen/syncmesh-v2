import type { Principal } from "@syncmesh/engine";

import { principalWithin } from "@syncmesh/engine";
import { withoutAbilities } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ActingUser, ActivePartitions } from "../acting.js";
import type { AccessDesk } from "./access.js";

import { workingKeys } from "../access/choice.js";

/** Where one tab's choice of partitions is kept, so a reload finds it again. */
export interface ActiveKeep {
  readonly read: () => KeptActive | undefined;
  readonly write: (kept: KeptActive | undefined) => void;
}

/** What is kept: the choice, and whose it was, so the next person does not inherit it. */
export interface KeptActive {
  readonly user?: string | undefined;
  readonly active: ActivePartitions;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- what a tab kept is text it wrote itself, read back as untyped JSON and narrowed here */
/** What was kept, read back from the text it was kept as; `undefined` for anything else. */
export const parseKept = (text: string | null | undefined): KeptActive | undefined => {
  if (text === null || text === undefined) return undefined;
  return Result.try({
    try: () => {
      const read = JSON.parse(text) as { user?: unknown; active?: unknown };
      const active = Object.fromEntries(
        Object.entries((read.active ?? {}) as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      return { user: typeof read.user === "string" ? read.user : undefined, active };
    },
    catch: () => undefined,
  }).unwrapOr(undefined);
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/** A choice kept for as long as this client lives: a device with no tab to reload. */
export const memoryKeep = (first?: KeptActive): ActiveKeep => {
  let kept = first;
  return { read: () => kept, write: (next) => void (kept = next) };
};

/**
 * A choice kept in the tab's own session storage: each tab has its own, a reload keeps it, and
 * closing the tab ends it. `undefined` where there is no such storage.
 *
 * @param name Tells two clients in one origin apart.
 */
export function tabKeep(name: string): ActiveKeep | undefined {
  const key = `syncmesh:active:${name}`;
  // SAFETY: `sessionStorage` where the runtime has one; a browser may also refuse it outright
  const storage = Result.try({
    try: () => (globalThis as { readonly sessionStorage?: Storage }).sessionStorage,
    catch: () => undefined,
  }).unwrapOr(undefined);
  if (storage === undefined) return undefined;
  const fallback = memoryKeep();
  return {
    read: () =>
      Result.try({ try: () => parseKept(storage.getItem(key)), catch: () => undefined }).unwrapOr(
        undefined,
      ) ?? fallback.read(),
    write: (kept) => {
      fallback.write(kept);
      // a storage that refuses (a private window, a full quota) leaves the choice in memory
      return Result.try({
        try: () =>
          kept === undefined ? storage.removeItem(key) : storage.setItem(key, JSON.stringify(kept)),
        catch: () => undefined,
      }).unwrapOr(undefined);
    },
  };
}

/** `client.active`: which partition of each kind this tab's person is working in. */
export interface Active {
  readonly get: () => ActivePartitions;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Switches what a call that names no id is about. Works with no connection; the device asks
   * the server for access to it when it can, and an auth library's plugin is told through
   * {@link Active.subscribe}.
   */
  readonly set: (next: ActivePartitions) => void;
}

/**
 * Whoever is acting on a device, with the role they hold where this tab is working, or the one
 * they hold everywhere when it works in no partition with roles.
 */
export const workingUser = (
  principal: Principal,
  active: ActivePartitions,
  schema: Parameters<typeof workingKeys>[1],
): ActingUser => {
  const working = workingKeys(active, schema).at(-1);
  const { account, claims } = principal;
  return {
    ...withoutAbilities(claims),
    id: account,
    role: principalWithin(principal, working).role,
  };
};

const NONE: ActivePartitions = {};
const chosen = (active: ActivePartitions): boolean =>
  Object.values(active).some((id) => id !== undefined);

/**
 * One tab's active partitions: kept per tab, started from what sign-in says is active, and
 * changed only by {@link Active.set} after that.
 */
export function createActive(
  keep: ActiveKeep,
  access?: AccessDesk,
  restored?: Promise<KeptActive | undefined>,
): Active {
  const listeners = new Set<() => void>();
  let held = keep.read();
  /** Tells the device where this tab works, so the access it asks for covers it. */
  const work = (kept: KeptActive | undefined): void => {
    if (kept !== undefined && chosen(kept.active)) access?.work(kept.active).catch(() => undefined);
  };
  // a choice kept across a reload is what the device asks its server for, from its first question
  work(held);
  // what a device with no tab kept before it restarted, unless somebody has chosen since
  void restored?.then((kept) => {
    if (kept === undefined || held !== undefined) return;
    put(kept);
    work(kept);
  });
  const tell = (): void => {
    for (const listener of listeners) listener();
  };
  const put = (next: KeptActive | undefined): void => {
    if (JSON.stringify(next) === JSON.stringify(held)) return;
    held = next;
    keep.write(next);
    tell();
  };
  access?.subscribe(() => {
    const said = access.get();
    if (said.state === "signed-out") {
      // a choice made before anybody was known to be signed in is whoever turns out to be's:
      // their own copy is about to open, and starts there
      const { user } = said;
      // the next person on this tab does not start where the last one worked
      if (held === undefined || held.user === user) return;
      if (user !== undefined && held.user === undefined) put({ active: held.active, user });
      else put(undefined);
      return;
    }
    if (said.user === undefined) return;
    const another = held?.user !== undefined && held.user !== said.user;
    if (another || held === undefined || !chosen(held.active))
      put({ user: said.user, active: said.active ?? NONE });
    else if (held.user === undefined) put({ ...held, user: said.user });
  });
  return {
    get: () => held?.active ?? NONE,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set: (next) => {
      put({ user: held?.user ?? access?.get().user, active: next });
      access?.work(next).catch(() => undefined);
    },
  };
}
