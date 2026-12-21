/* oxlint-disable anti-slop/no-unknown-parameters -- the tab's end of a `postMessage`, as in wire.ts: an event's payload arrives as `unknown` and its topic is the parse */

import type { Result as ResultType } from "@syncmesh/result";
import type { TxReceipt } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";

import type { MeshLink } from "./link.js";
import type { MemberPush } from "./member-protocol.js";
import type { Ask, Topic } from "./protocol.js";
import type { MeshWire } from "./wire.js";

import { MeshHostGone } from "./protocol.js";
import { openWire } from "./wire.js";

/**
 * A tab's conversation with whichever tab holds the origin's copy, kept across a change of host.
 *
 * When the holder goes away another tab's worker is elected, and this asks for a link to it: the
 * standing interests and the handles this tab declared are said again to the new host, so what
 * was built over the wire keeps working. A call that was out when the host went fails as
 * `MeshHostGone`; a call made while there is no host waits for the next one.
 */
export interface LastingWire extends MeshWire {
  /** Called each time a host is reached: the first, and every one after a change. */
  readonly onLinked: (listener: () => void) => () => void;
  /** Called when the host is lost, when it turns out none can be reached, and when the one reached says what its copy waits on. */
  readonly onUnlinked: (listener: () => void) => () => void;
  readonly linked: () => boolean;
  /** Why no host is reached, once that is known; `undefined` while one is, or is being looked for. */
  readonly blocked: () => Error | undefined;
  /** What the host said its copy is waiting on, while it is not open. */
  readonly waitingOn: () => string | undefined;
  /** Looks for a host again, after a reason it could not be reached may have gone. */
  readonly retry: () => void;
  readonly role: () => MeshLink["role"] | undefined;
}

export interface LastingWireDeps {
  /** A fresh link to whichever tab holds the copy now. */
  readonly open: () => Promise<ResultType<MeshLink, Error>>;
  /** Whether a link that could not be made may be possible later, with nothing changed here. */
  readonly mayLift: (failure: Error) => boolean;
  /** What this tab's own listeners are told after a change of host, which sent none of it. */
  readonly afterChange?: () => readonly (readonly [Topic, unknown])[];
}

/**
 * Whether a call the host never answered may be asked of the next one: a read, something that is
 * the same said twice, or the opening of a write, which had done nothing yet. A statement inside
 * a write and its close are not, since the host that held the transaction took it with it; a
 * document says what it still owes by itself.
 */
const repeatable = (body: Ask): boolean => {
  if (body.kind === "sql") return body.span === undefined && body.method !== "run";
  if (body.kind === "recovery") return body.verb === "reading";
  return (
    body.kind === "enter" ||
    body.kind === "call" ||
    body.kind === "ledger" ||
    body.kind === "inspect" ||
    body.kind === "presence" ||
    body.kind === "file"
  );
};

/**
 * Listeners by key, each key one standing interest on whichever host is reached: said to a host
 * when the first listener arrives, said again to each new host, and ended when the last one leaves.
 */
function createInterests<K, V>(
  attach: (key: K, deliver: (value: V) => void) => (() => void) | undefined,
) {
  const held = new Map<K, Set<(value: V) => void>>();
  const ends = new Map<K, () => void>();
  const fan = (key: K, value: V): void => {
    for (const listener of Array.from(held.get(key) ?? [])) listener(value);
  };
  const say = (key: K): void => {
    const end = attach(key, (value) => fan(key, value));
    if (end !== undefined) ends.set(key, end);
  };
  return {
    fan,
    /** Says every interest held to the host reached now. */
    sayAll: (): void => {
      ends.clear();
      for (const key of held.keys()) say(key);
    },
    add: (key: K, listener: (value: V) => void): (() => void) => {
      const listeners = held.get(key) ?? new Set();
      if (!held.has(key)) {
        held.set(key, listeners);
        say(key);
      }
      listeners.add(listener);
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        if (held.get(key) !== listeners) return;
        held.delete(key);
        ends.get(key)?.();
        ends.delete(key);
      };
    },
    clear: (): void => {
      held.clear();
      ends.clear();
    },
  };
}

const tell = (listeners: ReadonlySet<() => void>): void => {
  for (const listener of Array.from(listeners)) listener();
};

const subscribing = (listeners: Set<() => void>) => (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function openLastingWire(deps: LastingWireDeps): LastingWire {
  const topics = createInterests<Topic, unknown>((topic, deliver) => inner?.listen(topic, deliver));
  const commits = createInterests<number, TxReceipt>((handle, deliver) =>
    inner?.onCommit(handle, deliver),
  );
  const members = new Set<(push: MemberPush) => void>();
  const linkedListeners = new Set<() => void>();
  const unlinkedListeners = new Set<() => void>();
  /** Every handle this tab declared: a new host has heard of none of them. */
  const declared: Ask[] = [];
  /** Calls made with no host, each sent to the next one or failed with why there is none. */
  const waiting: { readonly send: () => void; readonly fail: (why: Error) => void }[] = [];
  let inner: MeshWire | undefined;
  let role: MeshLink["role"] | undefined;
  let failure: Error | undefined;
  let waitingOn: string | undefined;
  /** The failure will not lift by itself: calls fail with it and do not wait. */
  let final = false;
  let closed = false;
  let hosts = 0;
  let connecting = false;

  const block = (why: Error, lasting: boolean): void => {
    failure = why;
    final = lasting;
    if (lasting) for (const call of waiting.splice(0)) call.fail(why);
    tell(unlinkedListeners);
  };

  const heard = (push: MemberPush): void => {
    if (push.member === "blocked") {
      // the host said its copy will not open: nothing asked of it will be answered
      const refused = inner;
      inner = undefined;
      role = undefined;
      block(
        new Error(push.payload ?? "the worker that holds this origin's copy could not open it"),
        true,
      );
      refused?.close();
      return;
    }
    if (push.member === "opening") {
      // the host is there and its copy is not open yet: what it is waiting on is the tab's to say
      const said = push.payload ?? undefined;
      if (said === waitingOn) return;
      waitingOn = said;
      return tell(unlinkedListeners);
    }
    if (push.member === "busy") return;
    for (const listener of Array.from(members)) listener(push);
  };

  /** Says to a new host what the one before it had been told. */
  const attach = (wire: MeshWire): void => {
    for (const body of declared) void wire.ask(body).catch(() => undefined);
    topics.sayAll();
    commits.sayAll();
    wire.onMember(heard);
  };

  /** The host behind `wire` is gone: another is looked for, unless one already was. */
  const lose = (wire: MeshWire): void => {
    if (inner !== wire) return;
    inner = undefined;
    role = undefined;
    tell(unlinkedListeners);
    void connect();
  };

  const connect = async (): Promise<void> => {
    if (connecting || closed || inner !== undefined) return;
    connecting = true;
    const opened = await Result.tryPromise({
      try: deps.open,
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).then((tried) => tried.andThen((made) => made));
    connecting = false;
    if (closed) return void opened.map((link) => link.close());
    if (opened.isErr()) return block(opened.error, !deps.mayLift(opened.error));
    const link = opened.value;
    const wire = openWire(link);
    inner = wire;
    role = link.role;
    link.onLost(() => lose(wire));
    // a link that was lost before it was listened to has already said so
    if (inner !== wire) return;
    failure = undefined;
    final = false;
    hosts += 1;
    attach(wire);
    for (const call of waiting.splice(0)) call.send();
    tell(linkedListeners);
    if (hosts > 1)
      for (const [topic, payload] of deps.afterChange?.() ?? []) topics.fan(topic, payload);
  };
  void connect();

  /** Asked of the host reached now; one that goes away unanswered is asked of the next, where it may be. */
  const send = <T>(wire: MeshWire, body: Ask): Promise<T> =>
    wire.ask<T>(body).catch((cause: unknown) => {
      if (closed || !(cause instanceof MeshHostGone)) throw cause;
      // a wire that says its host is gone is not asked again, whoever noticed first
      lose(wire);
      if (!repeatable(body)) throw cause;
      return ask<T>(body);
    });

  const ask = <T>(body: Ask): Promise<T> => {
    if (closed) return Promise.reject(new MeshHostGone({ message: "this client was closed" }));
    if (body.kind === "handle") declared.push(body);
    if (inner !== undefined) return send<T>(inner, body);
    if (final && failure !== undefined) return Promise.reject(failure);
    // a declaration is said to every host as it is reached, and nothing reads its answer
    if (body.kind === "handle") {
      // SAFETY: a `handle` ask answers `null`, which is what its only caller is handed here
      return Promise.resolve(null as T);
    }
    return new Promise<T>((resolve, reject) => {
      waiting.push({
        send: () => {
          if (inner === undefined) reject(new MeshHostGone({ message: "the host's tab closed" }));
          else send<T>(inner, body).then(resolve, reject);
        },
        fail: reject,
      });
    });
  };

  return {
    ask,
    listen: topics.add,
    onCommit: commits.add,
    onMember: (listener) => {
      members.add(listener);
      return () => void members.delete(listener);
    },
    onLinked: subscribing(linkedListeners),
    onUnlinked: subscribing(unlinkedListeners),
    linked: () => inner !== undefined,
    blocked: () => failure,
    waitingOn: () => waitingOn,
    retry: () => {
      if (inner !== undefined) return;
      failure = undefined;
      final = false;
      void connect();
    },
    role: () => role,
    close: () => {
      closed = true;
      const gone = new MeshHostGone({ message: "this client was closed" });
      for (const call of waiting.splice(0)) call.fail(gone);
      inner?.close();
      inner = undefined;
      topics.clear();
      commits.clear();
      members.clear();
    },
  };
}
