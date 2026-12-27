import type { PeerId } from "@syncmesh/kernel";

import type { AnsweredKeys } from "../access/http.js";
import type { WrittenBelieved } from "./believed.js";
import type { Answered } from "./carrier.js";

import { readKeys } from "./access-answer.js";

/** What a device's keeper of access does about the server's keys. */
export interface KeptKeys {
  readonly held: () => WrittenBelieved | undefined;
  /** Takes in what an answer says of them; whether this device follows a change by it. */
  readonly hear: (told: AnsweredKeys | undefined) => Promise<boolean>;
  /** Believes what an answer says of itself, whatever this device believed. */
  readonly accept: (server: PeerId, told: AnsweredKeys | undefined) => Promise<void>;
  /** Calls `listener` when this device begins to believe other keys than its copy opened with. */
  readonly onMoved: (listener: () => void) => void;
}

/**
 * Follows the server's keys for one open copy: a change somebody it trusts signed at once, and
 * any other only once the app says so.
 */
export function followServerKeys(
  keys: KeptKeys | undefined,
  /** Has the copy opened again, under what this device believes now. */
  opened: (keys: WrittenBelieved | undefined) => void,
) {
  let offered: { readonly server: PeerId; readonly told: AnsweredKeys | undefined } | undefined;
  const reopen = (): void => opened(keys?.held());
  keys?.onMoved(reopen);
  return {
    hear: async (answered: Answered): Promise<boolean> =>
      (await keys?.hear(readKeys(answered))) === true,
    /** Keeps what an answer said of keys nobody vouched for, until the app accepts them. */
    offer: (server: PeerId, answered: Answered): void => {
      offered = { server, told: readKeys(answered) };
    },
    accept: async (): Promise<void> => {
      if (offered === undefined || keys === undefined) return;
      await keys.accept(offered.server, offered.told);
      reopen();
    },
  };
}
