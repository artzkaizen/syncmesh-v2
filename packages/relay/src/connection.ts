import type { Cursors } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { timed } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { SEAL_OVERHEAD, cursorsFrame, presenceFrame, presenceSlot } from "@syncmesh/transport";
import { decodeAndVerifyPresence } from "@syncmesh/wire";

import type { RelayFrame } from "./frames.js";
import type { TrafficClass } from "./limits.js";
import type { LinkOffer, LinkSession, SecureLink } from "./secure.js";
import type { RelaySocket } from "./sender.js";
import type { Client, Conversation, RoomState } from "./state.js";

import { sendCatchUp } from "./catchup.js";
import { forwardCustody } from "./custody-route.js";
import { decodeRelayFrame } from "./frame-decode.js";
import {
  challengeFrame,
  errorFrame,
  helloFrame,
  seatedFrame,
  seatedSlot,
  selectVersion,
  speaksHandshake,
} from "./frames.js";
import { eventIntake, isBlobFrame, serveBlob } from "./ingest.js";
import { createBudget } from "./limits.js";
import { createViewer } from "./passover.js";
import { proofFailure } from "./proof-failure.js";
import { newChallenge } from "./proof.js";
import { belowFloor, handsOver } from "./retention.js";
import { createSeat, type Seat } from "./seat.js";
import { secureLink } from "./secure.js";
import { createSender } from "./sender.js";
import { admitGrant } from "./trust.js";

/** What the host wires each accepted socket to. */
export interface RelayConnection {
  /**
   * The challenge this socket was sent, for a host that must hand it back after a sleep (D33).
   * Absent on a room that speaks the link handshake instead (D36).
   */
  readonly challenge: Uint8Array | undefined;
  /**
   * The link hello this socket was sent and the secret behind it (D36), for a host that must
   * finish the handshake after a sleep; `undefined` once the peer's hello has arrived, and on a
   * room that challenges instead.
   */
  readonly offer: () => LinkOffer | undefined;
  /** Whole socket bytes in: `open` then `replay`. */
  readonly receive: (bytes: Uint8Array) => void;
  /**
   * The plaintext frame these socket bytes carry, or `undefined` when they carried none to act
   * on: a handshake frame, or bytes the link refused (and said so). On a challenging room the
   * bytes are the frame. A host that keeps a resume script reads this before {@link replay}.
   */
  readonly open: (bytes: Uint8Array) => Uint8Array | undefined;
  /** One plaintext frame acted on — what a host replays from its resume script after a sleep. */
  readonly replay: (frame: Uint8Array) => void;
  /** The host's socket buffer drained: flush this connection's backlog in order. */
  readonly drain: () => void;
  /** The socket is gone; the host must call this exactly once. */
  readonly closed: (code?: number) => void;
}

/** How a host opens a connection it is picking back up rather than starting. */
export interface ConnectionOptions {
  readonly authorized?: () => boolean;
  /**
   * The challenge this socket already holds — a hibernating host waking a socket it challenged
   * before it slept. Given, no new one is sent, because the client is about to answer the old one.
   */
  readonly challenge?: Uint8Array;
  /** The hello this socket was already sent, and the secret behind it (D36); no new one is sent. */
  readonly offer?: LinkOffer;
  /** The link session this socket already agreed (D36); no hello is sent and none is expected. */
  readonly session?: LinkSession;
  /** The handshake completed on this socket: what a host must keep to open it again after a sleep. */
  readonly onSecured?: (session: LinkSession) => void;
  /** This socket's label in the room's log, given by whoever watches it (D51). */
  readonly label?: string;
}

/** A socket that seals what the room sends once the link has a key, and passes the hello before. */
const sealing = (socket: RelaySocket, link: SecureLink): RelaySocket => ({
  // before the key exists the only things the room says are its hello and a handshake refusal,
  // both of which have to be readable by an end that cannot open anything yet
  send: (frame) => socket.send(link.seal(frame) ?? frame),
  close: socket.close,
});

/** Which bucket a frame spends from: bulk is priced apart from everything else. */
const trafficClass = (kind: RelayFrame["kind"]): TrafficClass =>
  kind === "blob-put" || kind === "blob-get" ? "blob" : "event";

/**
 * A proven, admitted joiner takes its seat: the old socket for the same key goes, the hello and
 * who is here go out, and the catch-up is queued under the grant it sat down with (D40). One
 * below the room's floor only hands over (`handsOver`).
 */
function sitDown(
  conversation: Conversation,
  join: Extract<RelayFrame, { kind: "join" }> & { readonly selected: number },
  held: Pick<Client, "socket" | "refuse"> & {
    readonly seat: Seat;
    readonly closed: () => boolean;
  },
  grant: Grant | undefined,
): void {
  const { room, sender } = conversation;
  const { peerId: peer, cursors: theirs, interest: wanted, selected } = join;
  const { seat, socket, refuse, closed } = held;
  seat.take(wanted, grant);
  if (belowFloor(theirs, room.floor())) return handsOver(conversation, join);
  // what this socket is sent, withheld and told it was passed over: its interest, its grant and
  // the authority's gate, one view for the catch-up and the live fan-out alike (D23, D24, D40)
  const view = createViewer(room, sender, {
    peer,
    interest: wanted,
    closed,
    refuse: conversation.refuse,
    ...omitUndefined({
      seat: grant === undefined ? undefined : { wants: seat.wants, partitions: grant.partitions },
    }),
  });
  const client = { peer, sender, socket, offer: view.offer, refuse };
  const [greeted, duration] = timed(() => {
    // one socket per peer, never a silent room switch: the old socket goes first
    room.clients.get(peer)?.socket.close("superseded by a newer join");
    room.clients.delete(peer);
    room.clients.set(peer, grant === undefined ? client : { ...client, granted: grant });
    const { keepaliveMs, epoch, durable } = room;
    sender.send(helloFrame(selected, keepaliveMs, epoch, room.cursors(), room.floor(), durable));
    // who is here now — never how they got here: presence has no history to page through
    const here = room.presence.all();
    for (const entry of here)
      sender.sendLatest(presenceSlot(entry.wire), presenceFrame(entry.wire));
    sendCatchUp(conversation, theirs, view.catchUp);
    // what the room holds of the joiner's writes, signed to it (U38)
    room.receipts?.seated(peer);
    // a new seating, here and on every other instance: each holder says again, once, what of the
    // joiner's writes it refused while it was away (D32, U38)
    const seated = seatedFrame(peer);
    room.toClientsLatest(seatedSlot(peer), seated, peer);
    room.publish(seated);
    // what the joiner holds, in its own words, for everyone else's `delivered`
    room.toClients(cursorsFrame(peer, theirs), peer);
    return here.length;
  });
  room.report(
    { type: "relay.join", sizes: { cursors: theirs.size, presence: greeted }, duration },
    omitUndefined({ socket: conversation.socket, peer }),
  );
}

/**
 * One connection's whole protocol: the versioned handshake, its paged catch-up, and everything
 * it may send afterwards. Held apart from the room's own state so each reads as what it is — a
 * room is a log, its clients and the current presence; a connection is a conversation with one.
 *
 * Every ceiling here closes rather than buffers. A relay that queues for a client it cannot keep
 * up with is a relay any one client can exhaust for everybody, and hanging up costs that client
 * nothing it cannot recover: its reconnect re-joins from its own cursors, and the room's dedup
 * makes the re-push a no-op.
 */
export function createConnection(
  raw: RelaySocket,
  room: RoomState,
  options: ConnectionOptions = {},
): RelayConnection {
  /**
   * The room speaks first, either way. On a v3 room its first frame is a signed hello and every
   * frame after the peer's is sealed (D36); on an older room it is a challenge the join has to
   * sign (D33). Both are sent before anything is known about the far end, because they are what
   * make the first thing the far end says about itself checkable.
   */
  const link = speaksHandshake(room.versions)
    ? secureLink(room.identity, omitUndefined({ offer: options.offer, session: options.session }))
    : undefined;
  const socket = link === undefined ? raw : sealing(raw, link);
  const sender = createSender(socket, room.maxBacklog, room.limits.maxBacklogBytes);
  if (link?.hello !== undefined) sender.send(link.hello);
  const challenge = link === undefined ? (options.challenge ?? newChallenge()) : undefined;
  if (challenge !== undefined && options.challenge === undefined)
    sender.send(challengeFrame(challenge));
  let me: PeerId | undefined;
  /**
   * A fatal refusal ends the conversation here and not only on the socket. `close()` starts a
   * handshake; frames the runtime had already buffered still arrive after it, and a token bucket
   * refills while they do. One of those appended after a refusal leaves the room's log holding
   * N+1 without N — a hole every later joiner is paged and no author ever re-sends.
   */
  let closed = false;
  const refuse = (code: string, message: string, fatal = false, floor?: Cursors): void => {
    sender.send(errorFrame(code, message, floor));
    if (fatal) {
      closed = true;
      socket.close(code);
    }
  };

  const conversation: Conversation = {
    room,
    sender,
    ...omitUndefined({ authorized: options.authorized, socket: options.label }),
    budget: createBudget(room.limits, room.now),
    refuse,
  };
  const ingest = eventIntake(conversation, () => closed);
  const hangUp = (code: string, message: string): void => refuse(code, message, true);
  /** What this socket may be served: its interest, cut to its grant in a gated room (D40). */
  const seat = createSeat(room, hangUp);

  const onJoin = (frame: Extract<RelayFrame, { kind: "join" }>): void => {
    const { versions, peerId: peer } = frame;
    const selected = selectVersion(versions, room.versions);
    if (selected === undefined) {
      refuse("version", `this relay speaks ${room.versions.join(", ")}`, true);
      return;
    }
    /**
     * The join names a key. On a sealed link the hello already proved one, and the join must name
     * that one (D36): a device cannot open a link as itself and sit down as somebody else. At v2 it
     * proves the key by signing the challenge (D33). Both are checked before the seat is taken — a
     * name nobody proved must not be able to close the socket of the device that owns it — and a
     * proof that fails is a refusal on any version: an operator who lists 1 has chosen to take a
     * bare join on trust, not to take a wrong signature for one.
     */
    const opened = link?.session()?.peer;
    if (link !== undefined && opened !== peer) {
      refuse("impostor", "the join names a key other than the one that opened this link", true);
      return;
    }
    const unproven = proofFailure(frame, selected, challenge, link, room);
    if (unproven !== undefined) {
      refuse("unproven", unproven, true);
      return;
    }
    /**
     * Told, rather than paged a run with its bottom missing. A hole would not corrupt this
     * client — its own coverage stops below a gap — but every event above the gap would sit in
     * its holdback until that overflowed into a re-join, which re-requests the same missing run
     * from the same room, forever.
     *
     * Not permanent the way a version refusal is: the refusal names the floor, so the client
     * raises `BelowRelayFloor`, hands over what the room lacks, closes, and holds off its redial
     * until its next join would be at or above that floor, or it is woken (gaps U30). The join
     * after that succeeds. This room simply is not where that history lives any more.
     *
     * This is the cheap half — before hello, before registration, before any page — and it reads
     * the floor as it stands right now. A sweep already on the room's queue has not moved it yet,
     * so `sendCatchUp` asks the same question again from inside that queue, where the answer is
     * final.
     *
     * It runs inside the seat, never before it: the refusal names the floor, which lists every
     * author in the room, and a gated room tells that only to a key its grant seats — the same
     * thing the hello would have told it (D40). An open room seats at once, so there it is still
     * the first thing the join is answered with.
     */
    // a gated room seats a proven key only under a grant for it (D40): the one already cached
    // from an earlier visit, or the one the device is about to send
    seat.admit(peer, (grant) => {
      me = peer;
      const held = { socket, seat, refuse: hangUp, closed: () => closed };
      sitDown(conversation, { ...frame, selected }, held, grant);
    });
  };

  /** A cursor moved: admit it, forward it byte-identical, and drop it if it is not news. */
  const onPresence = (bytes: Uint8Array, wire: Uint8Array): void => {
    const verified = decodeAndVerifyPresence(wire);
    if (verified.isErr()) return; // junk from a client is dropped, never relayed
    if (!room.presence.admit(verified.value)) return; // a stale value or a loop's echo stops here
    // the newest per slot, never a queue of them: a stalled reader is handed the current cursor
    room.toClientsLatest(presenceSlot(wire), bytes, me);
    room.publish(bytes);
  };

  const onGrant = (bytes: Uint8Array, wire: Uint8Array): void => {
    const admitted = admitGrant(room, wire);
    // the received frame bytes, untouched: grants forward byte-identical, never re-encoded
    if (admitted) room.toClients(bytes, me);
    if (admitted) room.publish(bytes);
  };

  const onSession = (bytes: Uint8Array, frame: Extract<RelayFrame, { kind: "session" }>): void => {
    if (frame.frame.kind === "event") ingest(frame.frame.wire);
    else if (frame.frame.kind === "grant") onGrant(bytes, frame.frame.wire);
    else if (frame.frame.kind === "presence") onPresence(bytes, frame.frame.wire);
    // across the fleet too: the peer that can answer is wherever its socket landed (gaps U15)
    else if (frame.frame.kind === "grant-request") {
      room.toClients(bytes, me);
      room.publish(bytes);
    }
    // peer-to-peer facts pass through byte-identical, cursors only from the key that joined: a
    // peer's cursors make every holder say again what of theirs it parked (D32), so one naming
    // somebody else is dropped
    else if (frame.frame.kind === "cursors") {
      if (frame.frame.from === me) room.toClients(bytes, me);
    }
    // a signed receipt goes to the author it is about, here and across the fleet (D32)
    else if (frame.frame.kind === "receipt") forwardCustody(room, bytes, frame.frame, me);
  };

  /**
   * Socket bytes to the frame they carry. On a sealed link the peer's hello completes the
   * handshake and carries nothing; anything the link refuses is a fatal `handshake`, because a
   * frame in the clear after the hellos is a downgrade, and one that does not open is not ours.
   */
  const open = (bytes: Uint8Array): Uint8Array | undefined => {
    if (closed) return undefined;
    // the cheapest refusal there is: a frame over the cap is never decoded, only measured
    if (bytes.byteLength > room.limits.maxFrameBytes + (link === undefined ? 0 : SEAL_OVERHEAD)) {
      refuse("frame-too-large", `frames are capped at ${room.limits.maxFrameBytes} bytes`, true);
      return undefined;
    }
    if (link === undefined) return bytes;
    const before = link.session();
    const opened = link.receive(bytes);
    if (opened.isErr()) {
      refuse("handshake", opened.error.message, true);
      return undefined;
    }
    const session = link.session();
    if (before === undefined && session !== undefined) options.onSecured?.(session);
    return opened.value;
  };

  const replay = (bytes: Uint8Array): void => {
    if (closed) return;
    const decoded = decodeRelayFrame(bytes);
    if (decoded.isErr()) {
      refuse("malformed", decoded.error.message);
      return;
    }
    const frame = decoded.value;
    // an unknown tag spends a token too: it cost a decode, whatever this build made of it
    const traffic = trafficClass(frame.kind);
    if (!conversation.budget.take(traffic)) {
      refuse("rate", `this socket is over its ${traffic} rate`, true);
      return;
    }
    // what its last frames cost the room, not what they cost to receive: a socket that owes
    // fan-out is one whose writes are being multiplied across a crowd (gap audit №7). Asked
    // rather than spent, so an event in a room of one — which amplifies nothing — costs nothing
    if (traffic === "event" && conversation.budget.owes("fanout")) {
      refuse("rate", "this socket is over its fanout rate", true);
      return;
    }
    if (frame.kind === "join") {
      onJoin(frame);
      return;
    }
    if (me === undefined) {
      // a join waiting on its ticket takes grants meanwhile, and nothing else (D40)
      if (!seat.waiting()) refuse("join-first", "the first frame on a relay socket is join", true);
      else if (frame.kind === "session" && frame.frame.kind === "grant")
        onGrant(bytes, frame.frame.wire);
      return;
    }
    if (isBlobFrame(frame)) serveBlob(conversation, frame, seat);
    else if (frame.kind === "refusal") forwardCustody(room, bytes, frame, me);
    // anything else control-shaped is one the relay did not ask for, and ignores
    else if (frame.kind === "session") onSession(bytes, frame);
  };

  return {
    challenge,
    offer: () => link?.offer(),
    open,
    replay,
    receive: (bytes) => {
      const frame = open(bytes);
      if (frame !== undefined) replay(frame);
    },
    drain: () => sender.drain(),
    closed: () => {
      closed = true;
      seat.close();
      if (me !== undefined && room.clients.get(me)?.sender === sender) room.clients.delete(me);
    },
  };
}
