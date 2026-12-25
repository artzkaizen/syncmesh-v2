import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

/**
 * What the radios of one device know together. Each finds others by itself, and by itself it would
 * link to somebody who is reached already, or feel well connected among a few that are cut off.
 */
export interface Neighbourhood {
  /**
   * Whether another transport has a link on a network, on which everybody is heard and reached. A
   * radio beside it does not look for links then, and has room for who is not on that network.
   */
  readonly networked: (besides: string) => boolean;
  /** Whom this device reaches without the transport of that name: linked, or on a network with it. */
  readonly elsewhere: (besides: string) => ReadonlySet<PeerId>;
  /** What this device holds, in one byte: the same on every device that holds the same. */
  readonly mark: () => number;
  /** Whether this device held just that, now or a moment ago: whoever says it lacks nothing of note. */
  readonly sawMark: (mark: number) => boolean;
  /** Told when what is linked changed. */
  readonly onLinks: (listener: () => void) => Unsubscribe;
}

/** What a transport can say of the devices around it that it is not linked to. */
export interface Surroundings {
  /**
   * How many devices it hears that it holds no link to. Where there are some, a device gives a link
   * up now and then for one of them, so that no few of them keep to themselves for good.
   */
  readonly unlinked?: () => number;
  /**
   * Everybody heard on a network, by name, linked to or not: whoever is on it is reached through the
   * few this device is linked to. Only on a medium where that is so, which a radio is not.
   */
  readonly hears?: () => Iterable<PeerId>;
}
