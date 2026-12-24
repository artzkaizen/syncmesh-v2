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
   * 24 words that say who owns the group, and are on no phone. Shown once: written down, they put
   * the group on another phone when this one is lost, add an owner, and replace a stolen key.
   */
  readonly words: string;
}

/** Somebody in a group. */
export interface GroupMember {
  readonly user: string;
  readonly role: string | undefined;
  readonly devices: readonly PeerId[];
  /** One of their phones signs access for the others. */
  readonly owner: boolean;
  /** This device is theirs. */
  readonly you: boolean;
}

/** A device in reach that asks to be let in. What it says of itself is vouched for by nobody. */
export interface GroupRequest {
  readonly device: PeerId;
  /** What whoever holds it calls themselves; empty where they said nothing. */
  readonly name: string;
  /** Who the group knew the device as, where it was in it before. */
  readonly user: string | undefined;
  readonly at: Temporal.Instant;
}

/** What an owner vouches for about somebody, as `schema.user` says it. */
export type VouchedFields = Readonly<Record<string, string | number | boolean | readonly string[]>>;

export interface InviteOptions<R extends string> {
  readonly role: R;
  /** How long the invite may be taken up; a day unless said. */
  readonly expiresIn?: Temporal.DurationLike;
  /** What the owner vouches for about them, as `schema.user` says it. */
  readonly user?: VouchedFields;
}

/** The 24 words a group's owner wrote down. */
export interface GroupWords {
  readonly words: string;
}

export interface RestoreOptions {
  /** Which kind of partition the group is of, where the schema has more than one. */
  readonly partition?: Partition;
  /** What to call the group until a device in it says; its kind unless given. */
  readonly name?: string;
  readonly user?: VouchedFields;
}

export interface ReplaceKeyOptions extends GroupWords {
  /** Whose key it is, where the group has more than one other owner. */
  readonly user?: string;
  /**
   * Somebody else has the key: nothing it signed is believed any more. Unless it was, whoever it
   * let in stays in until their access runs out or is signed again.
   */
  readonly stolen?: boolean;
  /** When it was stolen; now unless said. What its phone wrote as an owner after that is not taken. */
  readonly since?: Temporal.Instant;
}

type Done = Promise<ResultType<void, GroupRefused>>;

/** `client.access`: a group with no server, whose signing keys are on its owners' phones. */
export interface GroupAccess {
  /** The group this device is in; `undefined` while it is in none. */
  readonly group: Group | undefined;
  /** Told when the group, who is in it, or who asks to be, has changed. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Starts a group this device owns: it signs access for everybody else in it. */
  readonly create: (
    partition: Partition,
    options: { readonly name: string; readonly user?: VouchedFields },
  ) => Promise<ResultType<StartedGroup, GroupRefused>>;
  /**
   * Bytes that let one device in, to show as a QR code, send as a link or hand over nearby.
   * Whoever takes them is in, once, with the role named, and needs nobody in reach to be.
   */
  readonly invite: <P extends Partition = Partition>(
    owned: Group,
    options: InviteOptions<RolesOf<P>>,
  ) => Promise<ResultType<Uint8Array, GroupRefused>>;
  /**
   * Joins the group an invite is of. A device is in one group: one that shares a key with others
   * takes an invite to the group its own became, and goes on as itself.
   */
  readonly accept: (invite: Uint8Array) => Promise<ResultType<Group, GroupRefused>>;
  /**
   * Asks whichever group of that kind is in reach to let this device in, and resolves once an
   * owner has. The owner reads it in `requests`.
   */
  readonly ask: (
    partition: Partition,
    options: { readonly name: string },
  ) => Promise<ResultType<Group, GroupRefused>>;
  /** The devices in reach that ask to be let in, on an owner's phone. */
  readonly requests: (owned: Group) => readonly GroupRequest[];
  /** Lets in a device that asked. It is in once it is next in reach. */
  readonly approve: (
    request: Pick<GroupRequest, "device">,
    options: { readonly role: string; readonly user?: VouchedFields },
  ) => Done;
  /** An invite for another device of whoever owns this one: the same person on both. */
  readonly linkDevice: () => Promise<ResultType<Uint8Array, GroupRefused>>;
  readonly members: (owned: Group) => readonly GroupMember[];
  /** Gives somebody another role. It reaches each device when it next meets one that has heard. */
  readonly setRole: (owned: Group, user: string, role: string) => Done;
  /** Takes somebody out, on every device they have. What they wrote before stays. */
  readonly remove: (owned: Group, user: string) => Done;
  /**
   * Makes somebody in the group an owner beside this one, on every device they have, so one lost
   * phone does not end the group.
   */
  readonly addOwner: (owned: Group, user: string, options: GroupWords) => Done;
  /**
   * Has another key sign for the group in place of an owner's: of the other owner, or this
   * phone's own where there is no other.
   *
   * With `stolen`, whoever only that key let in is asked for again in `requests`, and confirmed
   * one by one.
   */
  readonly replaceKey: (owned: Group, options: ReplaceKeyOptions) => Done;
  /** Puts an owned group on a phone that is in none, from its words, under a key of its own. */
  readonly restore: (
    words: string,
    options?: RestoreOptions,
  ) => Promise<ResultType<Group, GroupRefused>>;
  /**
   * The group's rows and documents as bytes this owner signs, for a server that is to take them:
   * `server.importGroup`. The group goes on as it was, and a later copy brings what changed since.
   * Files are not in it: the rows name them, and their bytes are put again from a phone that has
   * them.
   */
  readonly export: (owned: Group) => Promise<ResultType<Uint8Array, GroupRefused>>;
  /**
   * Makes this device the owner of the group it shares a key with. The others go on as they are
   * until each accepts an invite, and their status reads `group-moved` meanwhile.
   */
  readonly own: (shared: Group) => Promise<ResultType<StartedGroup, GroupRefused>>;
}

export const refused = (message: string) => Result.err(new GroupRefused({ message }));

const elsewhere = () =>
  Promise.resolve(
    refused(
      "this client has a server, or was given no way to meet others: `nearby`, `relay` or `access` with no `url` make a group",
    ),
  );

/** `client.access` on a device whose access a server signs, or that meets nobody. */
export const NO_GROUP: GroupAccess = {
  group: undefined,
  subscribe: () => () => undefined,
  create: elsewhere,
  restore: elsewhere,
  own: elsewhere,
  export: elsewhere,
  invite: elsewhere,
  linkDevice: elsewhere,
  accept: elsewhere,
  ask: elsewhere,
  requests: () => [],
  approve: elsewhere,
  members: () => [],
  setRole: elsewhere,
  remove: elsewhere,
  addOwner: elsewhere,
  replaceKey: elsewhere,
};
