import type { PeerId } from "@syncmesh/kernel";
import type { Upgrader } from "@syncmesh/transport";

import { omitUndefined } from "@syncmesh/result";

import type { createChecks, Held } from "./held.js";
import type { BleConnected } from "./radio.js";
import type { BleOptions } from "./transport.js";

import { bleLink } from "./link.js";
import { writeLimit } from "./radio.js";

/** The dialler has a connection, and the dialled side the central that wrote to it. */
export type LinkEnds = Partial<BleConnected> & { readonly central?: string | undefined };

/** What becomes of the links of one radio, each by the hint the radio knows its peer by. */
export interface LinkFates {
  readonly upgrade: Upgrader;
  readonly checks: Pick<ReturnType<typeof createChecks>, "subscribe">;
  /** What a notification carries, across everybody who listens. */
  readonly notifySize: () => number;
  readonly drop: (why: string) => void;
  readonly proven: (hint: string, peer: PeerId) => void;
  /** It broke, before or after its peer was proven. */
  readonly failed: (hint: string) => void;
  readonly refused: (hint: string) => void;
  readonly end: (hint: string, why: string) => void;
}

/**
 * A link handed to the upgrader.
 *
 * The radio fragments below this line, so what comes out of `bleLink` is already whole
 * frames — `upgrade.frames` rather than `upgrade.bytes`, and no length prefix is paid for
 * boundaries the medium already has.
 */
export const openLink = (
  hint: string,
  { connectionId, mtu, central }: LinkEnds,
  { radio, serviceUuid, characteristicUuid, keepaliveMs, maxMessageBytes }: BleOptions,
  fates: LinkFates,
): Held => {
  const end = (why: string): void => fates.end(hint, why);
  const link = bleLink({
    radio,
    serviceUuid,
    characteristicUuid,
    peer: hint,
    // its presence is the role: a link with a connection writes, one without notifies
    connectionId,
    central,
    // read per send, not captured: a notification's size is renegotiated as subscribers change
    limit: () => (connectionId === undefined ? fates.notifySize() : writeLimit(mtu)),
    onDropped: fates.drop,
    ...omitUndefined({ maxMessageBytes }),
    // a write that did not leave ends the link; the next advertisement rebuilds it, and
    // the bridge resyncs from its cursors, which is the recovery every loud failure uses
    onFailed: (cause) => {
      fates.failed(hint);
      end(`the link to ${hint} failed: ${String(cause)}`);
    },
  });
  const session = fates.upgrade.frames(link, {
    onProven: (peer) => fates.proven(hint, peer),
    says: {
      onWeak: fates.checks.subscribe,
      onGone: () => end(`${hint} went quiet and was hung up on`),
      quietMs: keepaliveMs,
    },
    /**
     * The one ending worth remembering on this medium.
     *
     * BLE cannot ask the door before it dials — a hint names no peer to one that does not know it
     * — so a refusal costs a connection, a subscription and a handshake. Remembering it by
     * hint is what stops the *next* advertisement costing the same, which on a radio that
     * sustains six links and runs on a battery is the difference that matters.
     */
    onRefused: () => fates.refused(hint),
    onClosed: end,
  });
  return { link, session, connectionId };
};
