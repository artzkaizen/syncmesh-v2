import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Partition, RolesOf } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";

import { Result, TaggedError } from "@syncmesh/result";

/** A call about a group that cannot be made: this device is in none, or does not own the one it is in. */
export class GroupRefused extends TaggedError("GroupRefused")<{ message: string }> {}

/** A group a device owns or is in. */
export interface Group {
  readonly partition: string;
  readonly id: string;
  readonly name: string;
}

/** A group just started: the words are here and nowhere else. */
export interface StartedGroup extends Group {
  /**
   * 24 words that are the group's signing key. Shown once: written down, they start the group
   * again on another phone when this one is lost.
   */
  readonly words: string;
}

/** Somebody in a group. */
export interface GroupMember {
  readonly user: string;
  readonly role: string | undefined;
  readonly devices: readonly PeerId[];
  /** This device is theirs. */
  readonly you: boolean;
}

export interface InviteOptions<R extends string> {
  readonly role: R;
  /** How long the invite may be taken up; a day unless said. */
  readonly expiresIn?: Temporal.DurationLike;
  /** What the owner vouches for about them, as `schema.user` says it. */
  readonly user?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
}

/** `client.access`: a group with no server, whose signing key is on an owner's phone. */
export interface GroupAccess {
  /** The group this device is in; `undefined` while it is in none. */
  readonly group: Group | undefined;
  /** Starts a group this device owns: it signs access for everybody else in it. */
  readonly create: (
    partition: Partition,
    options: { readonly name: string } & Pick<InviteOptions<string>, "user">,
  ) => Promise<ResultType<StartedGroup, GroupRefused>>;
  /**
   * Bytes that let one device in, to show as a QR code, send as a link or hand over nearby.
   * Whoever takes them is in, once, with the role named, and needs nobody in reach to be.
   */
  readonly invite: <P extends Partition = Partition>(
    owned: Group,
    options: InviteOptions<RolesOf<P>>,
  ) => Promise<ResultType<Uint8Array, GroupRefused>>;
  /** Joins the group an invite is of. A device is in one group. */
  readonly accept: (invite: Uint8Array) => Promise<ResultType<Group, GroupRefused>>;
  /** An invite for another device of whoever owns this one: the same person on both. */
  readonly linkDevice: () => Promise<ResultType<Uint8Array, GroupRefused>>;
  readonly members: (owned: Group) => readonly GroupMember[];
  /** Gives somebody another role. It reaches each device when it next meets one that has heard. */
  readonly setRole: (
    owned: Group,
    user: string,
    role: string,
  ) => Promise<ResultType<void, GroupRefused>>;
  /** Takes somebody out, on every device they have. What they wrote before stays. */
  readonly remove: (owned: Group, user: string) => Promise<ResultType<void, GroupRefused>>;
  /** Starts an owned group again from its words, on a phone that is in none. */
  readonly restore: (
    partition: Partition,
    words: string,
    options: { readonly name: string } & Pick<InviteOptions<string>, "user">,
  ) => Promise<ResultType<Group, GroupRefused>>;
}

export const refused = (message: string) => Result.err(new GroupRefused({ message }));

/** `client.access` on a device whose access a server signs, or that meets nobody. */
export const NO_GROUP: GroupAccess = (() => {
  const elsewhere = () =>
    Promise.resolve(
      refused(
        "this client has a server, or was given no way to meet others: `nearby`, `relay` or `access` with no `url` make a group",
      ),
    );
  return {
    group: undefined,
    create: elsewhere,
    restore: elsewhere,
    invite: elsewhere,
    linkDevice: elsewhere,
    accept: elsewhere,
    members: () => [],
    setRole: elsewhere,
    remove: elsewhere,
  };
})();
