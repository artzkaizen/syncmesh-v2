import type { PeerId } from "@syncmesh/kernel";
import type { Upgraded, Upgrader } from "@syncmesh/transport";

import { omitUndefined } from "@syncmesh/result";
import { createLiveness } from "@syncmesh/transport";

import type { LanStream } from "./network.js";

/** One peer's link, and what is known about who is on the far end of it. */
interface Held {
  readonly link: Upgraded;
  /**
   * Who the announcement said would be there, on a link this device dialled. A claim, not a
   * fact: it stops a second dial to the same peer, and never says a frame may be routed here.
   */
  readonly claimed?: PeerId | undefined;
}

/** What one run of the transport does with its links. */
export interface LinkRun {
  readonly upgrade: Upgrader;
  readonly drop: (why: string) => void;
  /** Has every link say something, so that a dead one shows. */
  readonly probe: () => void;
  /** A link was made or ended. */
  readonly counted: () => void;
  /** It ended; `proven`, somebody had signed for it. */
  readonly ended: (peer: PeerId, proven: boolean) => void;
  readonly refused: (peer: PeerId) => void;
  /** The mesh keeps a session per peer, which asks a proven link by itself. */
  readonly sessions: boolean;
  readonly keepaliveMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
}

/** The connections of one device on a local network, and who is on each. */
export const createLinks = () => {
  const held = new Map<number, Held>();
  /**
   * The peer on each link, and only once the handshake has proved it. Anyone on the access point
   * can announce any peer id, so claiming to reach a peer on the strength of one would be
   * routing a frame at a signature nobody checked (E28).
   */
  const proven = new Map<number, PeerId>();
  let next = 0;
  let run: LinkRun | undefined;
  let alive: ReturnType<typeof createLiveness<number>> | undefined;
  const whose = (link: number): PeerId | undefined => proven.get(link) ?? held.get(link)?.claimed;

  const close = (link: number): void => {
    const entry = held.get(link);
    if (entry === undefined) return;
    const [peer, signed] = [whose(link), proven.has(link)];
    held.delete(link);
    proven.delete(link);
    alive?.forget(link);
    if (peer !== undefined) run?.ended(peer, signed);
    entry.link.close();
    run?.counted();
  };
  /**
   * The deadline that ends a connection nobody closed.
   *
   * A switched-off access point, or this device's own interface going down, leaves every TCP
   * connection open as far as this process can tell: the kernel accepts what it is handed and
   * carries none of it, and no `close` arrives on either end. Silence is therefore the only
   * evidence there is, and a link this device prodded and heard nothing back from is one to
   * hang up on and re-dial rather than hold.
   */
  const quiet = (link: number): void => {
    const name = whose(link)?.slice(0, 8) ?? "an unnamed peer";
    run?.drop(`the connection to ${name} went quiet and was hung up on`);
    close(link);
  };
  return {
    count: (): number => held.size,
    /** The peers somebody signed for. */
    reached: (): ReadonlySet<PeerId> => new Set(proven.values()),
    /** Whether a link to this peer already exists, proved or merely dialled. */
    includes: (peer: string): boolean => [...held.keys()].some((link) => whose(link) === peer),
    begin: (began: LinkRun): void => {
      run = began;
      alive = createLiveness<number>({
        ...omitUndefined({ everyMs: began.keepaliveMs }),
        // the far side answers cursors with a digest, always: a re-request is this protocol's
        // keepalive, and the one frame both ends already know how to handle
        probe: began.probe,
        dead: quiet,
      });
    },
    /**
     * A stream handed to the upgrader, and remembered by a number of our own.
     *
     * Everything between the bytes and the bridge — boundaries, the handshake, the door — is
     * the upgrader's. What is left here is what is actually LAN's: which streams exist, and
     * who the announcement claimed is on them.
     */
    hold: (stream: LanStream, claimed?: PeerId): void => {
      if (run === undefined || alive === undefined) return stream.close();
      const { upgrade, sessions, refused, drop, keepaliveMs, maxFrameBytes } = run;
      const id = (next += 1);
      const watching = alive;
      // watched before it is upgraded, so the deadline is re-armed by anything that arrives —
      // including the peer's hello, which is the first evidence this connection carries at all
      const link = upgrade.bytes(watching.watch(id, stream), {
        ...omitUndefined({ claimed, maxFrameBytes }),
        onProven: (peer) => {
          proven.set(id, peer);
          // the session asks a proven link by itself, and a quiet one hardly ever
          if (sessions) watching.release(id);
        },
        says: { onGone: () => quiet(id), quietMs: keepaliveMs },
        // a refused peer keeps announcing; without this its next beat buys another handshake
        onRefused: refused,
        onClosed: (why) => {
          drop(why);
          close(id);
        },
      });
      held.set(id, { link, ...omitUndefined({ claimed }) });
      run.counted();
    },
    /** Ends every link to one peer, or every link there is. */
    drop: (peer?: PeerId): readonly PeerId[] => {
      const links = [...held.keys()].filter((link) => peer === undefined || whose(link) === peer);
      const peers = links.flatMap((link) => whose(link) ?? []);
      for (const link of links) close(link);
      return peers;
    },
    end: (): void => {
      alive?.stop();
      run = undefined;
      for (const { link } of held.values()) link.close();
      held.clear();
      proven.clear(); // a closed network reaches nobody, whatever it proved while it was open
    },
  };
};
