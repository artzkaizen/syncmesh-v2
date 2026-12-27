import type { FrameLink } from "./link.js";
import type { PacketLinkOptions } from "./packet-sender.js";

import { createPacketReceiver } from "./packet-receiver.js";
import { createPacketSender } from "./packet-sender.js";
import { HEAD, LARGE, OVER, SEEN, SEEN_HEAD, SMALL } from "./packet.js";

/**
 * Whole frames over a radio that loses packets, repeats them and carries few bytes in each.
 *
 * A frame is cut to what one packet holds, the far side says which packets came, and only what is
 * missing goes again. What waits behind a big frame does not wait for it: small frames go first, and in their order.
 */
export function createPacketLink(options: PacketLinkOptions) {
  const listeners = new Set<(frame: Uint8Array) => void>();
  let closed = false;
  const sender = createPacketSender(options);
  const receiver = createPacketReceiver(options, (frame) => {
    for (const listener of listeners) listener(frame);
  });
  const link: FrameLink = {
    send: (frame) => {
      if (closed) throw new Error("the link is closed");
      sender.send(frame);
    },
    sendLatest: (slot, frame) => {
      if (closed) throw new Error("the link is closed");
      sender.sendLatest(slot, frame);
    },
    onFrame: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => {
      closed = true;
      sender.close();
      receiver.close();
    },
  };
  return {
    link,
    /** One packet that came in, whole; one that is damaged is the radio's to drop. */
    received: (packet: Uint8Array): void => {
      if (closed) return;
      if (packet[0] === SEEN && packet.length > SEEN_HEAD) sender.heard(packet);
      else if (packet[0] === OVER && receiver.isOver(packet)) options.onOver?.();
      else if ((packet[0] === SMALL || packet[0] === LARGE) && packet.length > HEAD)
        receiver.heard(packet);
    },
    measured: sender.measured,
    farRun: receiver.run,
  };
}
