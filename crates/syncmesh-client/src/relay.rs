//! One device's link to one relay room (`relay/src/transport.ts`, `session.ts`, `secure.ts`,
//! `redial.ts`), sans-IO.
//!
//! The TypeScript holds a socket, a timer and a promise chain. This holds none of them: the host
//! opens the socket and reports it with [`RelayLink::on_dialed`], hands every binary message to
//! [`RelayLink::on_bytes`], asks [`RelayLink::next_deadline_ms`] when to call
//! [`RelayLink::on_tick`], and does what each returned [`Action`] says — send these bytes, close
//! the socket, dial again after so long. What the link decides is exactly what the TypeScript
//! decides, frame for frame, so a Rust device and a TypeScript one are the same peer to a room.
//!
//! D36 on the wire: the room speaks first. A 161-byte hello opens a sealed link — our hello goes
//! back in the clear, and from then on every byte either way is sealed under the session keys —
//! while a CBOR challenge is a v2 room, answered only if this build was told to offer 2. The join
//! then names the key the hello proved (or signs the challenge), carries our contiguous cursors,
//! and the room pages back what we lack.
//!
//! A sealed room requires a completed handshake before application frames travel.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use syncmesh_core::answer::{Answer, AnswerVerdict};
use syncmesh_core::checkpoint::{CheckpointRow, verify_standing};
use syncmesh_core::envelope::decode_and_verify;
use syncmesh_core::event::{PartitionKey, PeerId, SeqNum};
use syncmesh_core::frames::{
    Frame, cursors_frame, event_frame, grant_frame, grant_request_frame, presence_frame,
};
use syncmesh_core::handshake::{
    HELLO, HELLO_BYTES, HandshakeFailed, Hello, KEY_BYTES, SEALED, SessionKeys, read_hello, seal,
    session_keys, unseal, write_hello,
};
use syncmesh_core::identity::Identity;
use syncmesh_core::join_proof::prove_join;
use syncmesh_core::record_codec::encode_record;
use syncmesh_core::rejoin::below_relay_floor;
use syncmesh_core::relay_frames::{
    PageScope, RELAY_PROTOCOL_VERSIONS, RelayFrame, RowsRole, SEALED_EVENT_VERSION,
    decode_relay_frame, heard_frame, join_core, join_frame, speaks_handshake,
};
use syncmesh_core::sealing::EventKeys;
use syncmesh_core::snapshot_codec::{PageCheckpoint, SnapshotRow, decode_snapshot_page};

use crate::answers::{Answers, WriteStatus};
use crate::blobs::{BLOB_ANSWER_WAIT, PutRefusal, put_answer};
use crate::engine::{Engine, FoldBatch, FoldSource};
use crate::grants::{GrantRegistry, follow_trust, unread_records};
use crate::holdback::Holdback;
use crate::interest::{
    Interest, interest_text, matches_interest, narrows, same_interest, scope_from,
};
use crate::rejoin::below_floor;
use crate::snapshot::Snapshot;
use crate::store::{Coverage, Cursors, StoredEvent};

/// How long a peer stays claimed after it was last heard through this relay. Long against the
/// cursor traffic that re-arms it, short against somebody leaving a building; erring long is the
/// worse mistake, because a claim outranks a medium that says nothing.
pub const HEARD_TTL_MS: i64 = 60_000;

pub const MUTE: &str = "the relay stopped answering: no frame within 2.5 times its keepalive";
pub const REFUSED: &str = "the relay speaks none of the protocol versions this build offers";
/// The relay admits this device under an entitlement its cursors were not earned under (D24).
pub const UNSOUND_ROWS: &str =
    "rows as they stand did not match their statement: this device asks again from nothing";
pub const REENTITLED: &str =
    "the relay admits this device under a different entitlement, so it re-pages from nothing";
pub const UNSECURED: &str =
    "the link is not sealed yet, and nothing but a hello travels before it is";
pub const UNPINNED: &str =
    "the relay's hello is signed by a key other than the one this device was told to expect";
pub const STOPPED: &str = "the link was stopped";
/// The room refused the join with `retention`, and the link waits instead of redialling (gaps U37).
pub const RETAINED: &str = "the relay has trimmed its history below this device's cursors, so it waits for state from a peer before dialling that room again";
pub const WOKEN: &str = "the network changed, so this link is being re-established";

/// What the host is asked to do, or told. `Send`, `Close` and `Redial` are requests; the rest are
/// facts about the room and the fold, in the order they became true.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Raw socket bytes, already sealed where the link is.
    Send(Vec<u8>),
    /// Hang up. The host closes the socket and calls `on_closed` once it has.
    Close {
        reason: String,
    },
    /// Dial again after this long, then call `on_dialed` or `on_dial_failed`.
    Redial {
        after_ms: u64,
    },
    /// Permanent: a version the relay will not speak, a hello from a key other than the pinned
    /// one, a challenge this build was told not to answer. No redial follows.
    Refused {
        reason: String,
    },
    Online(bool),
    /// The last catch-up page has landed and what the relay lacked has been pushed.
    CaughtUp,
    Folded(FoldBatch),
    /// An inbound presence wire for the ephemeral tier.
    Presence(Vec<u8>),
    /// An inbound grant wire, for the registry.
    Grant(Vec<u8>),
    GrantRequest {
        peer_id: PeerId,
        invite: Option<String>,
    },
    /// The relay answered a fetch: the bytes, or `None` when it holds none under that hash.
    BlobAnswer {
        hash: String,
        bytes: Option<Vec<u8>>,
    },
    /// The relay answered a put: kept (`None`), or refused for the partition's budget or grant.
    BlobPutAnswer {
        hash: String,
        refusal: Option<PutRefusal>,
    },
    /// A put that could not leave — no live, keyed link — so no answer to it will come.
    BlobPutUnsent {
        hash: String,
    },
    /// The room refused the join with `retention` (gaps U30, U37): per author, the floor its next
    /// join is still below. The link does not redial on the close that follows; it dials again
    /// once [`RelayLink::on_remote_fold`] finds the floor held, or on [`RelayLink::wake`], and once
    /// more after its backoff for each new write or carried-in event, to hand it over. Raise
    /// D46's issue for it: [`crate::Rejoins::relay_refused`] under [`RelayLink::name`].
    BelowFloor {
        floor: Cursors,
    },
    /// The relay's issue is over — the floor is held (a dial follows), a join was served, or the
    /// link stopped: [`crate::Rejoins::relay_cleared`].
    FloorCleared,
    /// A peer's cursors frame came through the room naming a floor this device is below: per
    /// author, that floor (D46, gaps U52). The room carries no state to answer it; raise the
    /// issue with [`crate::Rejoins::relayed_floor`].
    BelowPeerFloor {
        peer: PeerId,
        floor: Cursors,
    },
    /// The key holder's verified answer to one of this device's own writes
    /// (plan/api-redesign.md, 15.1 part 4): what [`RelayLink::write_status`] now reads for it.
    Answered(Answer),
    /// The room refused the join with `version` and names only versions above this build's: the
    /// device has to be updated before it syncs again (`client.status`'s `update-needed`).
    UpdateNeeded {
        versions: Vec<u64>,
    },
    /// Another device spoke through this relay, so the relay demonstrably carries it.
    PeerHeard(PeerId),
    /// Bytes that became nothing, said: a frame this build cannot decode, an event whose
    /// signature does not verify, a send asked for before there was a key to seal under.
    Dropped(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayOptions {
    /// What `join` offers; the room picks the highest in common. Default `RELAY_PROTOCOL_VERSIONS`.
    pub versions: Vec<u64>,
    /// What this device wants from the room. It narrows: a relay applies it after the read
    /// policy, so an interest can make a device see less and never more.
    pub interest: Option<Interest>,
    /// The room's own key (D36): the one peer id this device accepts a link hello from. A hello
    /// signed by any other key is a permanent refusal. Absent, any well-signed hello opens the
    /// link and `wss://` is what stands between this device and a machine in the middle.
    pub relay_key: Option<PeerId>,
    /// First reconnect delay; doubles per failure up to `max_reconnect_ms`. Default 500.
    pub reconnect_ms: u64,
    pub max_reconnect_ms: u64,
    /// Events held per author above a hole before the link gives up on the run and re-joins.
    pub gap_limit: usize,
    pub name: String,
    /// The tables whose visibility the server decides row by row: the only tables rows the
    /// server's gate admitted are joined for. Empty, such rows are dropped and said.
    pub gated_tables: BTreeSet<String>,
}

impl Default for RelayOptions {
    fn default() -> Self {
        RelayOptions {
            versions: RELAY_PROTOCOL_VERSIONS.to_vec(),
            interest: None,
            relay_key: None,
            reconnect_ms: 500,
            max_reconnect_ms: 30_000,
            gap_limit: 512,
            name: "relay".to_owned(),
            gated_tables: BTreeSet::new(),
        }
    }
}

/// Whether these bytes are shaped like a hello: the one frame that is never CBOR on this wire.
pub fn is_hello(raw: &[u8]) -> bool {
    raw.len() == HELLO_BYTES && raw[0] == HELLO
}

/// Cursors as a frame carries them. A `BTreeMap` iterates by peer id, so a Rust device writes its
/// cursors sorted where a TypeScript one writes them in insertion order; both are the same claim,
/// and nothing on the wire hashes or signs a cursor list — a join proof covers the join's own
/// body, which the room re-encodes from what it read.
pub fn cursors_to_pairs(cursors: &Cursors) -> Vec<(PeerId, SeqNum)> {
    cursors.iter().map(|(p, s)| (p.clone(), *s)).collect()
}

pub fn cursors_to_map(pairs: &[(PeerId, SeqNum)]) -> Cursors {
    pairs.iter().cloned().collect()
}

/// Why a sealed link refused a frame (`secure.ts`'s `LinkRefused`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LinkRefused {
    /// The first frame was not a well-signed hello, or the two hellos agree on no key.
    Handshake(HandshakeFailed),
    /// A plaintext frame after the handshake: a downgrade, not a mistake.
    Unsealed,
    /// A sealed frame this link's key does not open — another link's traffic, or tampering.
    Unopenable(HandshakeFailed),
}

impl LinkRefused {
    pub(crate) fn message(&self) -> String {
        match self {
            LinkRefused::Handshake(e) | LinkRefused::Unopenable(e) => e.to_string(),
            LinkRefused::Unsealed => "a frame in the clear on a sealed link".to_owned(),
        }
    }
}

/// The sealed link state machine both ends run (`secure.ts`): the hello we offered and the
/// secret behind it until the peer's arrives, then the session. Randomness comes from
/// `crate::random`; nothing here holds a socket or a timer.
#[derive(Debug)]
pub(crate) struct SealedLink {
    secret: [u8; KEY_BYTES],
    ours: Hello,
    session: Option<(PeerId, SessionKeys)>,
}

impl SealedLink {
    /// A fresh offer: a new ephemeral key signed by `identity`.
    pub(crate) fn offer(identity: &Identity) -> SealedLink {
        let secret: [u8; KEY_BYTES] = crate::random::bytes();
        SealedLink {
            secret,
            ours: write_hello(identity, &secret),
            session: None,
        }
    }

    /// Our hello, to go out first and in the clear.
    pub(crate) fn hello_frame(&self) -> &[u8] {
        &self.ours.frame
    }

    pub(crate) fn session_peer(&self) -> Option<&PeerId> {
        self.session.as_ref().map(|(p, _)| p)
    }

    /// The peer's hello completes the exchange and yields nothing to deliver.
    pub(crate) fn complete(&mut self, raw: &[u8]) -> Result<PeerId, LinkRefused> {
        let theirs = read_hello(raw).map_err(LinkRefused::Handshake)?;
        let keys =
            session_keys(&self.secret, &self.ours, &theirs).map_err(LinkRefused::Handshake)?;
        self.session = Some((theirs.peer_id.clone(), keys));
        Ok(theirs.peer_id)
    }

    /// A raw frame in: before the handshake it must be the peer's hello (and yields `None`);
    /// after it, a sealed frame, which yields its plaintext.
    pub(crate) fn receive(&mut self, raw: &[u8]) -> Result<Option<Vec<u8>>, LinkRefused> {
        let Some((_, keys)) = &self.session else {
            self.complete(raw)?;
            return Ok(None);
        };
        if !is_hello(raw) && raw.first() != Some(&SEALED) {
            return Err(LinkRefused::Unsealed);
        }
        unseal(&keys.open, raw)
            .map(Some)
            .map_err(LinkRefused::Unopenable)
    }

    /// Plaintext out as a sealed frame, or `None` before there is a key to seal under.
    pub(crate) fn seal(&self, plain: &[u8]) -> Option<Vec<u8>> {
        let (_, keys) = self.session.as_ref()?;
        seal(&keys.seal, plain, &crate::random::nonce()).ok()
    }
}

/// A blob put kept until a relay answers it (`relay/src/blob-channel.ts`): the frame, the
/// partition its bytes are billed to, the session it last left on, and when that session's
/// silence lets it go.
#[derive(Debug)]
struct KeptPut {
    hash: String,
    partition: Option<PartitionKey>,
    frame: Vec<u8>,
    sent_in: Option<u64>,
    silent_at_ms: i64,
}

/// One dialed socket's worth of state; gone when the socket is.
#[derive(Debug)]
struct Live {
    /// This session's sealed link (D36), present from the room's hello on. Absent on a room that
    /// challenges instead.
    link: Option<SealedLink>,
    /// This session's challenge from a v2 room; a v2 join is sent once it has arrived (D33).
    nonce: Option<[u8; 32]>,
    keepalive_ms: Option<u64>,
    deadline_ms: Option<i64>,
    caught_up: bool,
    /// A join is out and its last page has not landed: an empty last page now ends a catch-up,
    /// not a pass-over.
    paging: bool,
    /// What we know the relay holds: its hello, moved forward by what we have pushed since.
    relay_cursors: Cursors,
    holdback: Holdback,
    /// A `Close` has been asked for; bytes that still arrive belong to a socket on its way out.
    closing: bool,
    /// Peers' cursors and floors the room passed on while this session was still paging, the
    /// latest per peer: judged once its catch-up has folded, against what it then holds.
    heard_floors: BTreeMap<PeerId, (Cursors, Cursors)>,
    /// The room's hello said its log's holder answers every write.
    answering: bool,
    /// The pages of a set of rows as they stand, gathered until its last one.
    standing: Vec<SnapshotRow>,
    /// The checkpoints of those rows' documents, as the pages carried them.
    standing_docs: Vec<PageCheckpoint>,
    /// A page of the set being gathered would not decode: the set is dropped whole.
    standing_broken: bool,
    /// The signed sets gathered since the last closing one: every room of this device's slice.
    sets: Vec<StandingSet>,
    /// A set gathered since the last closing one failed its check: none of them is installed.
    sets_unsound: bool,
}

/// One room's rows as they stand, checked against the key holder's statement over them.
#[derive(Debug)]
struct StandingSet {
    /// The room the statement signs for; empty for the rows in no partition.
    room: String,
    rows: Vec<SnapshotRow>,
    /// The checkpoint of each document the rows came with: the statement names them too.
    documents: Vec<PageCheckpoint>,
    coverage: Cursors,
}

/// The most rows named by blanks a link remembers; the oldest goes first.
const MOST_NAMED: usize = 4096;

/// A write of this device's the key holder answered "later": offered again once `due_ms` comes.
#[derive(Debug)]
struct LaterOffer {
    wire: Vec<u8>,
    /// When to offer it again; `None` once it has been, until the next answer to it.
    due_ms: Option<i64>,
    wait_ms: u64,
}

/// One device's link to one room. See the module notes for how a host drives it.
pub struct RelayLink {
    identity: Identity,
    options: RelayOptions,
    event_keys: EventKeys,
    live: Option<Live>,
    /// The key holder's answers this link has taken. Kept across sessions: an answer is about a
    /// write, not about the socket it arrived on. Shared with a device's peer links by
    /// [`RelayLink::with_answers`], so what one link carries another can hand over.
    answers: Arc<Mutex<Answers>>,
    stopped: bool,
    fatal: bool,
    /// This join asked from nothing because the interest outgrew what our cursors describe (D23).
    repaging: bool,
    /// The cursors were earned under another entitlement (D24): the next join asks from nothing.
    reentitled: bool,
    online: bool,
    backoff_ms: u64,
    /// The delay before the last hello reset it, which a `retention` refusal puts back.
    unsettled_ms: u64,
    /// After a `retention` refusal, the floor the next join must hold before the link dials again.
    held: Option<Cursors>,
    /// Whether a `BelowFloor` was said and no `FloorCleared` since.
    below: bool,
    heard: BTreeMap<PeerId, i64>,
    /// Every grant wire the host registered, re-sent straight after every join.
    grant_wires: Vec<Vec<u8>>,
    /// Where a grant that arrives is registered before anything beside it folds.
    grants: Option<Arc<Mutex<GrantRegistry>>>,
    /// Blob puts no relay has answered yet, sent again on every join they have not left on.
    puts: Vec<KeptPut>,
    /// Counts the sockets this link has closed; a kept put names the one it left on.
    session: u64,
    /// The rows the blanks this link verified name, each with the partitions of those blanks,
    /// oldest first: what an unsigned set of rows is checked against.
    named: VecDeque<((String, String), String)>,
    /// This device's own writes answered "later", by sequence.
    later: BTreeMap<u64, LaterOffer>,
    /// The lineage and position of the room's log this link was last told, kept across sockets:
    /// said behind every join, so the room hands over the blanks stored since.
    heard_log: Option<(String, u64)>,
}

impl std::fmt::Debug for RelayLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayLink")
            .field("name", &self.options.name)
            .field("peer", self.identity.peer_id())
            .field("online", &self.online)
            .field("caught_up", &self.caught_up())
            .finish_non_exhaustive()
    }
}

impl RelayLink {
    pub fn new(identity: Identity, mut options: RelayOptions) -> RelayLink {
        // A v4 offer must never fall back to a room that cannot preserve sealed content.
        if options.versions.contains(&SEALED_EVENT_VERSION) {
            options.versions = vec![SEALED_EVENT_VERSION];
        }
        RelayLink {
            backoff_ms: options.reconnect_ms,
            unsettled_ms: options.reconnect_ms,
            identity,
            options,
            event_keys: EventKeys::default(),
            live: None,
            answers: Arc::new(Mutex::new(Answers::new())),
            stopped: false,
            fatal: false,
            repaging: false,
            reentitled: false,
            online: false,
            held: None,
            below: false,
            heard: BTreeMap::new(),
            grant_wires: Vec::new(),
            named: VecDeque::new(),
            later: BTreeMap::new(),
            heard_log: None,
            grants: None,
            puts: Vec::new(),
            session: 0,
        }
    }

    /// Use a dedicated v4 room. Load the recipient's verified epoch history before connecting.
    pub fn with_event_keys(mut self, keys: EventKeys) -> Self {
        self.options.versions = vec![SEALED_EVENT_VERSION];
        self.event_keys = keys;
        self
    }

    fn outgoing(&self, entry: &StoredEvent) -> Option<Vec<u8>> {
        if entry.local {
            return None;
        }
        // a blank is the key holder's, whoever's write it stands for: relayed as it was signed
        if entry.event.blank.is_some() {
            return entry.envelope();
        }
        if !self.options.versions.contains(&SEALED_EVENT_VERSION) {
            return entry.envelope();
        }
        if entry.event.peer_id == *self.identity.peer_id() {
            return self
                .event_keys
                .seal(&entry.event, &self.identity, &crate::random::nonce());
        }
        let wire = entry.envelope()?;
        decode_and_verify(&wire).ok()?.event.sealed.then_some(wire)
    }

    /// Registers every grant that arrives into `registry` before the events beside it fold, as
    /// the TypeScript session does — so a validator reading the same registry admits an event
    /// whose author's grant came on the same page. Without it a grant is only reported, as
    /// [`Action::Grant`], and a host that registers it then has already seen the event refused.
    ///
    /// ```ignore
    /// let registry = Arc::new(Mutex::new(GrantRegistry::new(issuer)));
    /// let link = RelayLink::new(identity, options).with_grants(registry.clone());
    /// ```
    pub fn with_grants(mut self, registry: Arc<Mutex<GrantRegistry>>) -> RelayLink {
        self.grants = Some(registry);
        self
    }

    /// Keeps the key holder's answers in `answers`, which a device's peer links share: an answer
    /// this link carries for another device is then handed over when a peer link meets it.
    pub fn with_answers(mut self, answers: Arc<Mutex<Answers>>) -> RelayLink {
        self.answers = answers;
        self
    }

    /// The grant into the registry, when the link has one, and then reported either way.
    ///
    /// A grant that becomes the one the registry holds is followed by [`Engine::retry_author`]
    /// for the device it names (gaps U42): an event of that device's that arrived first — over
    /// another relay instance, or another transport — sits parked `NoGrant`, and the grant landing
    /// is new state no fold announces. A grant the registry already held, or held a newer mint
    /// than, retries nothing. A link with no registry leaves both to the host that registers the
    /// [`Action::Grant`].
    fn grant_arrived(
        &self,
        engine: &mut Engine,
        wire: Vec<u8>,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) {
        if let Some(registry) = &self.grants {
            // released before the retry: the validator reads the same registry
            let registered = registry
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .register_newer(&wire, now_ms);
            out.extend(unread_records(registry).map(Action::Dropped));
            follow_trust(registry, engine);
            match registered {
                Ok(None) => {}
                Ok(Some(device)) => match engine.retry_author(&device) {
                    Ok(received) if received.batch.event_count > 0 => {
                        out.push(Action::Folded(received.batch));
                    }
                    Ok(_) => {}
                    Err(e) => out.push(Action::Dropped(format!(
                        "events parked for a granted device could not be retried: {e}"
                    ))),
                },
                Err(e) => out.push(Action::Dropped(format!(
                    "a grant from the room was refused: {e}"
                ))),
            }
        }
        out.push(Action::Grant(wire));
    }

    pub fn name(&self) -> &str {
        &self.options.name
    }

    pub fn peer_id(&self) -> &PeerId {
        self.identity.peer_id()
    }

    pub fn options(&self) -> &RelayOptions {
        &self.options
    }

    pub fn is_online(&self) -> bool {
        self.online
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped
    }

    /// Permanently refused: nothing will be dialled again.
    pub fn is_refused(&self) -> bool {
        self.fatal
    }

    /// Holding off after a `retention` refusal: a close is not redialled until the floor is held
    /// or the link is woken.
    pub fn is_holding(&self) -> bool {
        self.held.is_some()
    }

    pub fn caught_up(&self) -> bool {
        self.live.as_ref().is_some_and(|l| l.caught_up)
    }

    /// The room's key, once its hello has been read on a sealed link.
    pub fn session_peer(&self) -> Option<&PeerId> {
        self.live
            .as_ref()
            .and_then(|l| l.link.as_ref())
            .and_then(SealedLink::session_peer)
    }

    /// When `on_tick` next has something to do, in the host's clock: the liveness deadline, or a
    /// put on this socket running out of [`BLOB_ANSWER_WAIT`].
    pub fn next_deadline_ms(&self) -> Option<i64> {
        let live = self.live.as_ref().filter(|l| !l.closing)?;
        let silent = self.puts_on_this_socket().map(|put| put.silent_at_ms).min();
        let again = self.later.values().filter_map(|offer| offer.due_ms).min();
        [live.deadline_ms, silent, again]
            .into_iter()
            .flatten()
            .min()
    }

    /// The kept puts that left on the socket now up, the only ones whose silence means anything.
    fn puts_on_this_socket(&self) -> impl Iterator<Item = &KeptPut> {
        let session = self.live.as_ref().map(|_| self.session);
        self.puts
            .iter()
            .filter(move |put| session.is_some() && put.sent_in == session)
    }

    /// Peers still claimed, with the ones that have gone quiet dropped on the way past. Nothing
    /// is claimed while this source is down or stopped: a claim ranks above a medium that merely
    /// says nothing, and a relay that went on claiming a room it could no longer reach would
    /// take frames from the radio sitting next to the device.
    pub fn heard(&mut self, now_ms: i64) -> BTreeSet<PeerId> {
        let cutoff = now_ms - HEARD_TTL_MS;
        self.heard.retain(|_, at| *at >= cutoff);
        if self.online && !self.stopped {
            self.heard.keys().cloned().collect()
        } else {
            BTreeSet::new()
        }
    }

    // --- the socket's lifecycle -------------------------------------------------------------

    /// The socket opened. Nothing is sent: the room speaks first, and its hello or its challenge
    /// is what gets answered. A socket that opened after `stop` or a refusal is closed again.
    pub fn on_dialed(&mut self, _now_ms: i64) -> Vec<Action> {
        if self.stopped || self.fatal {
            return vec![Action::Close {
                reason: if self.stopped { STOPPED } else { REFUSED }.to_owned(),
            }];
        }
        self.live = Some(Live {
            link: None,
            nonce: None,
            keepalive_ms: None,
            deadline_ms: None,
            caught_up: false,
            paging: false,
            relay_cursors: Cursors::new(),
            holdback: Holdback::new(self.options.gap_limit),
            closing: false,
            heard_floors: BTreeMap::new(),
            answering: false,
            standing: Vec::new(),
            standing_docs: Vec::new(),
            standing_broken: false,
            sets: Vec::new(),
            sets_unsound: false,
        });
        Vec::new()
    }

    /// A signed-in peer may receive a terminal room denial. Authority outages still redial.
    pub fn on_closed_with_reason(&mut self, now_ms: i64, reason: &str) -> Vec<Action> {
        if reason != "Workspace access ended" {
            return self.on_closed(now_ms);
        }
        self.fatal = true;
        let mut actions = self.on_closed(now_ms);
        actions.push(Action::Refused {
            reason: reason.to_owned(),
        });
        actions
    }

    /// The socket closed, for whatever reason. Unless stopped, refused or holding off below a
    /// relay's floor, a redial follows on the current backoff, which doubles; a hello resets it.
    pub fn on_closed(&mut self, _now_ms: i64) -> Vec<Action> {
        let mut out = Vec::new();
        self.live = None;
        self.session += 1;
        if self.online {
            self.online = false;
            out.push(Action::Online(false));
        }
        if self.stopped || self.fatal || self.held.is_some() {
            return out;
        }
        out.push(self.redial_later());
        out
    }

    /// A dial that never opened is not a link that closed: nothing was ever there to end. The
    /// next attempt waits out the backoff like a close does.
    pub fn on_dial_failed(&mut self, _now_ms: i64) -> Vec<Action> {
        if self.stopped || self.fatal {
            return Vec::new();
        }
        vec![self.redial_later()]
    }

    fn redial_later(&mut self) -> Action {
        let after_ms = self.backoff_ms;
        self.backoff_ms = (self.backoff_ms.saturating_mul(2)).min(self.options.max_reconnect_ms);
        Action::Redial { after_ms }
    }

    /// The liveness deadline: a relay that announced a keepalive and then said nothing for 2.5×
    /// it is hung up on, and the reconnect that follows re-joins. A hello-less relay arms nothing.
    ///
    /// And a put's silence: one that left on this socket and heard nothing for
    /// [`BLOB_ANSWER_WAIT`] is a relay that predates `blob-stored`, and is let go — counted from
    /// when it left on this socket, as `blob-channel.ts` `offerUpload` counts it. One kept while
    /// the link was down and sent by a later join gets its own wait there; without it such a put
    /// went out again on every socket for as long as the process lived.
    pub fn on_tick(&mut self, now_ms: i64) -> Vec<Action> {
        let mut out = Vec::new();
        if self.live.as_ref().is_some_and(|l| !l.closing) {
            let session = self.session;
            self.puts
                .retain(|put| put.sent_in != Some(session) || put.silent_at_ms > now_ms);
        }
        let due = self
            .live
            .as_ref()
            .filter(|l| !l.closing)
            .and_then(|l| l.deadline_ms)
            .is_some_and(|deadline| deadline <= now_ms);
        if due {
            if let Some(live) = self.live.as_mut() {
                live.deadline_ms = None;
            }
            self.hang_up(MUTE, &mut out);
            return out;
        }
        // a write told "later" whose wait is up is offered again: the key holder kept nothing
        // of it, and nothing else sends it while the link stays up
        if self.live.as_ref().is_some_and(|l| !l.closing) {
            let ready: Vec<Vec<u8>> = self
                .later
                .values_mut()
                .filter(|offer| offer.due_ms.is_some_and(|at| at <= now_ms))
                .map(|offer| {
                    offer.due_ms = None;
                    offer.wire.clone()
                })
                .collect();
            for wire in ready {
                self.send_safe(event_frame(&wire), &mut out);
            }
        }
        out
    }

    /// Something outside knows the network moved: drop whatever we are holding and dial again
    /// at once. Hanging up first matters — after a Wi-Fi drop the old socket is usually not
    /// closed, merely orphaned — and the backoff is reset, because a network that just came back
    /// should not wait out a delay earned while it was gone.
    ///
    /// A link holding off below a relay's floor makes one dial: a room still above this device
    /// refuses it again, and it holds off again.
    pub fn wake(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        if self.stopped || self.fatal {
            return out;
        }
        self.held = None;
        self.backoff_ms = self.options.reconnect_ms;
        if self.live.is_none() {
            out.push(Action::Redial { after_ms: 0 });
        } else {
            self.hang_up(WOKEN, &mut out);
        }
        out
    }

    /// Ends the link for good: the socket is closed and nothing is dialled again. A relay's issue
    /// goes with it.
    pub fn stop(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        self.stopped = true;
        self.held = None;
        self.clear_below(&mut out);
        if self.live.take().is_some() {
            out.push(Action::Close {
                reason: STOPPED.to_owned(),
            });
        }
        if self.online {
            self.online = false;
            out.push(Action::Online(false));
        }
        out
    }

    // --- inbound ------------------------------------------------------------------------------

    /// Raw socket bytes in. The room's first frame says which protocol it speaks: a hello opens a
    /// sealed link, and our hello answers it in the clear before anything else; a CBOR frame is a
    /// challenging room, whose frames arrive as they are. After the handshake every frame must
    /// open under the session key, and one in the clear is a downgrade this link hangs up on.
    pub fn on_bytes(&mut self, engine: &mut Engine, raw: &[u8], now_ms: i64) -> Vec<Action> {
        let mut out = Vec::new();
        let Some(live) = self.live.as_mut() else {
            return out;
        };
        if live.closing {
            return out;
        }
        let plain: Vec<u8> = match live.link.as_mut() {
            None if is_hello(raw) => {
                if !speaks_handshake(&self.options.versions) {
                    self.refused(REFUSED, &mut out);
                    return out;
                }
                let mut link = SealedLink::offer(&self.identity);
                let peer = match link.complete(raw) {
                    Ok(peer) => peer,
                    Err(e) => {
                        self.hang_up(&e.message(), &mut out);
                        return out;
                    }
                };
                // pinned: the hello proved *a* key; it has to be *the* key, or this is not our relay
                if self
                    .options
                    .relay_key
                    .as_ref()
                    .is_some_and(|pin| pin != &peer)
                {
                    self.refused(UNPINNED, &mut out);
                    return out;
                }
                let hello = link.hello_frame().to_vec();
                live.link = Some(link);
                // our hello answers the room's, in the clear; it is the last thing that travels so
                out.push(Action::Send(hello));
                self.join(engine, now_ms, &mut out);
                return out;
            }
            None if self.options.versions.contains(&SEALED_EVENT_VERSION) => {
                self.refused(REFUSED, &mut out);
                return out;
            }
            None => raw.to_vec(),
            Some(link) => match link.receive(raw) {
                Ok(Some(plain)) => plain,
                // the client's link is completed in one step, so a hello here is a re-run
                // handshake, which the room never does; `receive` refuses it as unopenable
                Ok(None) => return out,
                Err(e) => {
                    self.hang_up(&e.message(), &mut out);
                    return out;
                }
            },
        };
        self.rearm(now_ms);
        match decode_relay_frame(&plain) {
            Err(e) => out.push(Action::Dropped(e.to_string())),
            Ok(frame) => self.dispatch(engine, frame, now_ms, &mut out),
        }
        out
    }

    fn rearm(&mut self, now_ms: i64) {
        if let Some(live) = self.live.as_mut()
            && let Some(keepalive) = live.keepalive_ms
        {
            live.deadline_ms = Some(now_ms.saturating_add((keepalive as f64 * 2.5) as i64));
        }
    }

    fn dispatch(
        &mut self,
        engine: &mut Engine,
        frame: RelayFrame,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) {
        match frame {
            RelayFrame::Challenge { nonce } => {
                // a challenge is a v2 room; a build offering only the sealed link has nothing to sign it with
                if !self.options.versions.contains(&2) {
                    self.refused(REFUSED, out);
                    return;
                }
                if let Some(live) = self.live.as_mut() {
                    live.nonce = Some(nonce);
                }
                self.join(engine, now_ms, out);
            }
            RelayFrame::Hello {
                keepalive_ms,
                epoch,
                cursors,
                answers,
                ..
            } => {
                if let Some(live) = self.live.as_mut() {
                    live.answering = answers;
                }
                // another lineage is another log: nothing this link was told of the old one counts
                if self.heard_log.as_ref().is_none_or(|(held, _)| held != &epoch) {
                    self.heard_log = Some((epoch, 0));
                }
                let relay_cursors = cursors_to_map(&cursors);
                // the room's run of our own author: never number at or below it (G7)
                if let Some(&own) = relay_cursors.get(self.identity.peer_id()) {
                    match engine.adopt_own_position(own) {
                        Ok(position) => {
                            if let Some(warning) = position.warning() {
                                out.push(Action::Dropped(warning));
                            }
                        }
                        Err(e) => out.push(Action::Dropped(format!(
                            "the store could not say what this device last wrote: {e}"
                        ))),
                    }
                }
                if let Some(live) = self.live.as_mut() {
                    live.relay_cursors = relay_cursors;
                    live.keepalive_ms = Some(keepalive_ms);
                }
                self.rearm(now_ms);
                self.unsettled_ms = self.backoff_ms;
                self.backoff_ms = self.options.reconnect_ms;
                self.online = true;
                out.push(Action::Online(true));
                // A missed blank can replace the original write before the last page.
                // Ask for its signed answer while the device still holds those bytes.
                self.offer_unanswered(engine, out);
            }
            RelayFrame::Page {
                grants,
                events,
                more,
                offset,
                scoped,
            } => {
                let grants_empty = grants.is_empty();
                // registered before the page folds: an event whose author's grant rides the same
                // page is judged with that grant held (`session.ts` onPage)
                for wire in grants {
                    self.grant_arrived(engine, wire, now_ms, out);
                }
                let repaging = self.repaging;
                // an overflow re-joins and abandons the rest of this page's events; the last-page
                // handling still runs, exactly as the TypeScript's synchronous half of it does
                self.fold(engine, &events, repaging, now_ms, out);
                // Never acknowledge scoped coverage for a page we could not open.
                if self.fatal {
                    return;
                }
                if !more {
                    // only here: every page carries the room's tail, and the last has delivered up to it
                    self.told(offset);
                    let passed_over = events.is_empty() && grants_empty;
                    if let Some(scoped) = scoped {
                        self.adopt_scoped(engine, scoped, repaging, out);
                    } else if repaging {
                        self.rescope(engine);
                    } else if !Self::earned_under(engine, None) {
                        // an unfiltered run under cursors earned behind a gate: they skip what
                        // the gate withheld, and nothing in this run will offer it again
                        self.reentitle(out);
                    }
                    let Some(live) = self.live.as_mut() else {
                        return;
                    };
                    if live.closing {
                        return;
                    }
                    // a pass-over (an empty last page no join asked for) moves a cursor and nothing else
                    if !live.paging && passed_over {
                        return;
                    }
                    live.paging = false;
                    live.caught_up = true;
                    self.push_outstanding(engine, out);
                    // our position and build (D31), once per catch-up: the room's join frame for
                    // us carries no version, and a device that only writes folds nothing remote
                    self.send_cursors(engine, out);
                    self.repaging = false;
                    self.reentitled = false;
                    // the room served a join: whatever floor it named before, it is past
                    self.clear_below(out);
                    // the floors heard while paging, against what the catch-up handed over
                    let heard = self
                        .live
                        .as_mut()
                        .map(|live| std::mem::take(&mut live.heard_floors))
                        .unwrap_or_default();
                    for (peer, (theirs, floor)) in heard {
                        self.judge_floor(engine, &peer, &theirs, &floor, out);
                    }
                    out.push(Action::CaughtUp);
                }
            }
            RelayFrame::PartitionReady { partition, through } => {
                let Some(live) = self.live.as_mut().filter(|live| live.answering) else {
                    return;
                };
                for (author, seq) in through {
                    if &author == engine.peer_id() { continue; }
                    let ready = live.holdback.take_through(&author, seq.get(), Some(&partition));
                    if !ready.is_empty() {
                        Self::receive(engine, ready, out);
                    }
                }
            }
            RelayFrame::Relayed { wire, offset } => {
                self.told(offset);
                self.fold(engine, std::slice::from_ref(&wire), false, now_ms, out);
            }
            RelayFrame::Blob { hash, bytes } => out.push(Action::BlobAnswer {
                hash,
                bytes: Some(bytes),
            }),
            RelayFrame::BlobMissing { hash } => out.push(Action::BlobAnswer { hash, bytes: None }),
            RelayFrame::BlobStored { .. } | RelayFrame::BlobRefused { .. } => {
                if let Some((hash, refusal)) = put_answer(&frame) {
                    self.puts.retain(|put| {
                        put.hash != hash
                            || refusal
                                .as_ref()
                                .is_some_and(|r| r.partition() != put.partition.as_ref())
                    });
                    out.push(Action::BlobPutAnswer { hash, refusal });
                }
            }
            RelayFrame::Answer { wire } => {
                let taken = self
                    .answers
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .take(&wire, self.identity.peer_id(), engine.key_holder());
                match taken {
                    Ok(Some(answer)) => {
                        self.note_later(engine, &answer, now_ms);
                        out.push(Action::Answered(answer));
                    }
                    Ok(None) => {}
                    Err(dropped) => out.push(Action::Dropped(dropped.to_string())),
                }
            }
            RelayFrame::Rows {
                page,
                more,
                statement,
                scope,
                role,
            } => self.on_rows(engine, &page, more, statement, scope, role, now_ms, out),
            // a device's own frame: a room never sends one
            RelayFrame::Heard { .. } => {}
            RelayFrame::Error {
                code,
                message,
                floor,
                versions,
            } => {
                if code == "version" {
                    self.fatal = true;
                    out.push(Action::Refused {
                        reason: REFUSED.to_owned(),
                    });
                    // every version the room speaks is past this build's: only an update helps
                    let ours = self.options.versions.iter().max().copied().unwrap_or(0);
                    if let Some(versions) = versions.filter(|v| v.iter().all(|&v| v > ours)) {
                        out.push(Action::UpdateNeeded { versions });
                    }
                }
                if code == "retention" {
                    // below the room's floor and served nothing, but still heard: what this
                    // device holds above the cursors the room's hello named goes over before it
                    // hangs up (`relay/src/retention.ts` `refusedBelowFloor`) — and then its
                    // position, whose floor tells a device below it that only state will do (U52)
                    self.push_outstanding(engine, out);
                    self.send_cursors(engine, out);
                    // the room said hello before it refused, and that hello is not a session:
                    // the delay it reset is back, so a room that keeps refusing is dialled on a
                    // delay that doubles (`redial.ts` `refused`)
                    self.backoff_ms = self.backoff_ms.max(self.unsettled_ms);
                }
                // the room serves no state and every redial meets the same refusal: hold off
                // until this device holds the floor some other way (gaps U37), or has something
                // new to hand over. A floor the next join already holds, or a relay that names
                // none, redials as any close does
                if code == "retention"
                    && let Some(floor) = floor
                {
                    let below = cursors_to_map(&below_relay_floor(
                        &self.next_join(engine).1,
                        &floor,
                    ));
                    if !below.is_empty() {
                        self.held = Some(below.clone());
                        self.below = true;
                        out.push(Action::BelowFloor { floor: below });
                        self.hang_up(RETAINED, out);
                        return;
                    }
                }
                self.hang_up(&format!("{code}: {message}"), out);
            }
            RelayFrame::Session(frame) => self.on_session(engine, frame, now_ms, out),
            // ka and unknown: the rearm was the whole point; ack is durability the log already
            // has; the rest are frames a room never sends a device
            RelayFrame::Ka
            | RelayFrame::Ack { .. }
            | RelayFrame::Unknown
            | RelayFrame::Join(_)
            | RelayFrame::BlobPut { .. }
            | RelayFrame::BlobGet { .. }
            // a receipt-style refusal is another device's word; the key holder's is its answer
            | RelayFrame::Refusal { .. }
            // and signs no refusals, so a new seating has nothing for it to say again
            | RelayFrame::Seated { .. } => {}
        }
    }

    /// What the key holder has said of this device's write `seq`, as the TypeScript's
    /// `write.status().server` reads it.
    pub fn write_status(&self, seq: SeqNum) -> WriteStatus {
        self.answers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .status(seq)
    }

    /// The key holder's answers this link has taken: this device's own, and the ones it carries.
    pub fn answers(&self) -> Arc<Mutex<Answers>> {
        self.answers.clone()
    }

    /// Offers again this device's own writes the room holds and the key holder has not answered
    /// for good, so the room answers each one: how an answer lost on its way is learned
    /// (plan/api-redesign.md, 15.1 T6). Only where the room's hello said its holder answers.
    fn offer_unanswered(&mut self, engine: &Engine, out: &mut Vec<Action>) {
        let Some(live) = self.live.as_ref().filter(|live| live.answering) else {
            return;
        };
        let me = self.identity.peer_id().clone();
        let held = live.relay_cursors.get(&me).map_or(0, |seq| seq.get());
        let Ok(entries) = engine.events_since(&Cursors::new(), None) else {
            return;
        };
        let open: Vec<Vec<u8>> = entries
            .iter()
            .filter(|entry| entry.event.peer_id == me && entry.event.blank.is_none())
            .filter(|entry| entry.event.seq_num.get() <= held)
            .filter(|entry| !self.write_status(entry.event.seq_num).is_final())
            .filter_map(|entry| self.outgoing(entry))
            .collect();
        for wire in open {
            self.send_safe(event_frame(&wire), out);
        }
    }

    /// One page of rows as they stand (plan/api-redesign.md, 15.0 part 3 and 15.1 part 7). Pages
    /// are gathered until a set's last one. A set with no statement is what comes with a blank:
    /// every record must be named by a blank this link verified as the key holder's, in that
    /// blank's partition, or the set is dropped whole; it is joined as the key holder's records
    /// and adopts no position. A set with the key holder's signed statement is kept until the
    /// closing one, and all of them are installed together. A `Gated` set is joined only for
    /// tables this device was told the server decides. No set may hold a record outside the
    /// partitions this device's access names.
    #[allow(clippy::too_many_arguments)]
    fn on_rows(
        &mut self,
        engine: &mut Engine,
        page: &[u8],
        more: bool,
        statement: Option<Vec<u8>>,
        scope: Option<String>,
        role: Option<RowsRole>,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) {
        let Some(live) = self.live.as_mut() else {
            return;
        };
        match decode_snapshot_page(page) {
            Ok(page) if !live.standing_broken => {
                live.standing.extend(page.rows);
                live.standing_docs
                    .extend(page.docs.into_iter().flat_map(|docs| docs.checkpoints));
            }
            Ok(_) => {}
            Err(e) => {
                live.standing_broken = true;
                out.push(Action::Dropped(format!(
                    "a page of rows as they stand does not decode: {e}"
                )));
            }
        }
        if more {
            return;
        }
        let rows = std::mem::take(&mut live.standing);
        let documents = std::mem::take(&mut live.standing_docs);
        // a set with a page missing is not the rows the statement signed, and is not merged
        if std::mem::take(&mut live.standing_broken) {
            if statement.is_some() {
                self.abandon_rows(out);
            }
            return;
        }
        let own = self.own_partitions();
        let outside = rows.iter().find(|row| {
            let held = |partition: &String| own.as_ref().is_none_or(|own| own.contains(partition));
            row.record.partition.as_ref().is_some_and(|p| !held(p))
        });
        if let Some(stray) = outside {
            out.push(Action::Dropped(format!(
                "rows as they stand hold {}/{} of a partition this device's access does not name: the set is dropped",
                stray.table, stray.key
            )));
            if statement.is_some() {
                self.abandon_rows(out);
            }
            return;
        }
        let signed = statement.is_some();
        let installed = match (statement, role) {
            (None, Some(RowsRole::Gated)) => self.join_gated(engine, rows),
            (None, _) => self.join_blank_rows(engine, rows),
            (Some(statement), role) => {
                self.gather(engine, rows, documents, &statement, out);
                if role != Some(RowsRole::Closing) {
                    return;
                }
                self.close_standing(engine, scope, &own, now_ms, out)
            }
        };
        match installed {
            Ok(batch) if batch.event_count > 0 => out.push(Action::Folded(batch)),
            Ok(_) => {}
            Err(why) => {
                out.push(Action::Dropped(format!(
                    "rows as they stand were refused: {why}"
                )));
                if signed {
                    self.abandon_rows(out);
                }
            }
        }
    }

    /// Later pages start above the missing rows. Ask from the beginning next time.
    fn abandon_rows(&mut self, out: &mut Vec<Action>) {
        self.reentitled = true;
        self.hang_up(UNSOUND_ROWS, out);
    }

    /// The partitions this device's own access names; `None` where it holds no access record.
    fn own_partitions(&self) -> Option<BTreeSet<String>> {
        let me = self.identity.peer_id();
        self.grant_wires.iter().rev().find_map(|wire| {
            let records: Vec<_> = syncmesh_core::grant::split_grant(wire)
                .ok()?
                .iter()
                .filter_map(|signed| syncmesh_core::grant::decode_grant_record(&signed.core).ok())
                .collect();
            let grant =
                syncmesh_core::grant::Grant::from_records(&records.iter().collect::<Vec<_>>(), [])?;
            (&grant.device == me).then(|| {
                grant
                    .partitions
                    .iter()
                    .map(|p| p.as_str().to_owned())
                    .collect()
            })
        })
    }

    /// Notes a blank whose signature verified, when its signer is this device's key holder: the
    /// rows it names may come unsigned behind it.
    fn saw_blank(&mut self, engine: &Engine, event: &syncmesh_core::SyncEvent) {
        let Some(blank) = event.blank.as_ref() else {
            return;
        };
        if engine.key_holder() != Some(&blank.signer) {
            return;
        }
        let partition = event
            .partition
            .as_ref()
            .map(|p| p.as_str().to_owned())
            .unwrap_or_default();
        for row in &blank.touched {
            self.named.push_back((row.clone(), partition.clone()));
            if self.named.len() > MOST_NAMED {
                self.named.pop_front();
            }
        }
    }

    /// Joins the rows that came with a blank: each named by a blank this link verified, in that
    /// blank's partition. A row no verified blank names is nobody's to send.
    fn join_blank_rows(
        &mut self,
        engine: &mut Engine,
        rows: Vec<SnapshotRow>,
    ) -> Result<FoldBatch, String> {
        let stray = rows.iter().find(|row| {
            let partition = row.record.partition.clone().unwrap_or_default();
            !self.named.iter().any(|((table, key), at)| {
                table == &row.table && key == &row.key && at == &partition
            })
        });
        if let Some(stray) = stray {
            return Err(format!(
                "they came with no statement and {}/{} is named by no blank of the key holder's",
                stray.table, stray.key
            ));
        }
        engine.take_blank_rows(rows).map_err(|e| e.to_string())
    }

    /// Joins rows the server's gate admitted: only of tables this device was told the server decides.
    fn join_gated(
        &mut self,
        engine: &mut Engine,
        rows: Vec<SnapshotRow>,
    ) -> Result<FoldBatch, String> {
        if let Some(stray) = rows
            .iter()
            .find(|row| !self.options.gated_tables.contains(&row.table))
        {
            return Err(format!(
                "they came through the server's gate for {}, whose visibility it does not decide",
                stray.table
            ));
        }
        engine.merge_rows(rows).map_err(|e| e.to_string())
    }

    /// Checks one set against the key holder's statement over it and keeps it for the closing one.
    fn gather(
        &mut self,
        engine: &Engine,
        rows: Vec<SnapshotRow>,
        documents: Vec<PageCheckpoint>,
        statement: &[u8],
        out: &mut Vec<Action>,
    ) {
        let checked = (|| {
            let signer = engine
                .key_holder()
                .cloned()
                .ok_or_else(|| "this device believes no key holder".to_owned())?;
            let hashed: Vec<CheckpointRow> = rows
                .iter()
                .map(|row| CheckpointRow {
                    table: row.table.clone(),
                    key: row.key.clone(),
                    record: encode_record(&row.record),
                })
                .collect();
            // a document is the key holder's own word, as the statement over it is
            if documents.iter().any(|carried| carried.producer != signer) {
                return Err("a document came signed by somebody other than the key holder".into());
            }
            let envelopes: Vec<&[u8]> = documents
                .iter()
                .map(|carried| carried.checkpoint.as_slice())
                .collect();
            let certificate = verify_standing(statement, &signer, Some(&hashed), &envelopes)
                .map_err(|e| format!("they do not match their statement: {e}"))?
                .value;
            let room = certificate
                .partition
                .as_ref()
                .map(|p| p.as_str().to_owned())
                .unwrap_or_default();
            // a statement signs for one room's rows: a record of another room is not what it stands for
            if rows
                .iter()
                .any(|row| row.record.partition.clone().unwrap_or_default() != room)
            {
                return Err(format!(
                    "the set for {room} holds a row of another partition"
                ));
            }
            let coverage: Cursors = certificate
                .coverage
                .iter()
                .filter_map(|(peer, seq)| Some((peer.clone(), SeqNum::parse(*seq)?)))
                .collect();
            Ok(StandingSet {
                room,
                rows: Vec::new(),
                documents: Vec::new(),
                coverage,
            })
        })();
        let Some(live) = self.live.as_mut() else {
            return;
        };
        match checked {
            Ok(set) => live.sets.push(StandingSet {
                rows,
                documents,
                ..set
            }),
            Err(why) => {
                live.sets_unsound = true;
                out.push(Action::Dropped(format!(
                    "rows as they stand were refused: {why}"
                )));
            }
        }
    }

    /// Installs the sets gathered, with the positions they stand for together: per author the
    /// lowest any set names, and none unless there is a set for the rows in no partition and for
    /// every partition this device's access names. A position is claimed only for rows carried.
    ///
    /// With documents the rows go in first under this device's own positions, since a checkpoint
    /// is checked against the lineage its row names; then every document is kept as the key
    /// holder signed it; and the positions are adopted last, and only with every document held.
    /// One refused abandons the session, as a set that failed its statement does.
    fn close_standing(
        &mut self,
        engine: &mut Engine,
        scope: Option<String>,
        own: &Option<BTreeSet<String>>,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) -> Result<FoldBatch, String> {
        let Some(live) = self.live.as_mut() else {
            return Err("the link is down".to_owned());
        };
        let sets = std::mem::take(&mut live.sets);
        // one set that failed its check fails them all: its rows are missing from what the rest
        // claim, and the pages behind them start from positions this device holds no rows for.
        // The session is abandoned, and the next join asks from nothing
        if std::mem::take(&mut live.sets_unsound) {
            self.abandon_rows(out);
            return Ok(FoldBatch {
                source: FoldSource::Repair,
                event_count: 0,
                write_keys: BTreeMap::new(),
                docs: Vec::new(),
            });
        }
        let rooms: BTreeSet<&str> = sets.iter().map(|set| set.room.as_str()).collect();
        let missing = std::iter::once("")
            .chain(own.iter().flatten().map(String::as_str))
            .find(|room| !rooms.contains(room))
            .map(str::to_owned);
        let mut synced = Cursors::new();
        for set in &sets {
            for (author, seq) in &set.coverage {
                match synced.get(author) {
                    Some(held) if held <= seq => {}
                    _ => {
                        synced.insert(author.clone(), *seq);
                    }
                }
            }
        }
        if let Some(room) = &missing {
            let what = if room.is_empty() {
                "the rows in no partition"
            } else {
                room.as_str()
            };
            out.push(Action::Dropped(format!(
                "rows as they stand came with no set for {what}: no position is adopted"
            )));
            self.abandon_rows(out);
        }
        // A partial set may contribute its rows, but it earns no new scope or position.
        let coverage = if missing.is_some() {
            engine.coverage()
        } else {
            Coverage {
                synced,
                scope,
                ..Coverage::default()
            }
        };
        let mut rows = Vec::new();
        let mut documents = Vec::new();
        for set in sets {
            rows.extend(set.rows);
            documents.extend(set.documents);
        }
        if documents.is_empty() {
            return engine
                .install_snapshot(Snapshot {
                    rows,
                    coverage,
                    scope: None,
                })
                .map(|installed| installed.batch)
                .map_err(|e| e.to_string());
        }
        let batch = engine
            .install_snapshot(Snapshot {
                rows,
                coverage: Coverage::default(),
                scope: None,
            })
            .map(|installed| installed.batch)
            .map_err(|e| e.to_string())?;
        let refused = documents.iter().find_map(|carried| {
            engine
                .keep_doc_checkpoint(
                    &carried.producer,
                    &carried.checkpoint,
                    &carried.snapshot,
                    now_ms,
                )
                .err()
        });
        if let Some(why) = refused {
            out.push(Action::Dropped(format!(
                "a document that came with rows as they stand was refused ({why}): no position is adopted"
            )));
            self.abandon_rows(out);
            return Ok(batch);
        }
        engine
            .install_snapshot(Snapshot {
                rows: Vec::new(),
                coverage,
                scope: None,
            })
            .map_err(|e| e.to_string())?;
        Ok(batch)
    }

    /// The room's log runs at least to `offset`, and everything sent below it has been folded.
    fn told(&mut self, offset: u64) {
        if let Some((_, held)) = self.heard_log.as_mut() {
            *held = (*held).max(offset);
        }
    }

    /// A write of this device's own the key holder answered "later" is offered again after a
    /// wait that doubles with each such answer; any other answer to it ends the waiting.
    fn note_later(&mut self, engine: &Engine, answer: &Answer, now_ms: i64) {
        for seq in answer.seq.get()..=answer.through.get() {
            if answer.verdict != AnswerVerdict::Later {
                self.later.remove(&seq);
                continue;
            }
            let wait_ms = self
                .later
                .get(&seq)
                .map_or(self.options.reconnect_ms, |held| {
                    held.wait_ms
                        .saturating_mul(2)
                        .min(self.options.max_reconnect_ms)
                });
            let me = self.identity.peer_id().clone();
            let below: Cursors = SeqNum::parse(seq.saturating_sub(1))
                .map(|at| Cursors::from([(me.clone(), at)]))
                .unwrap_or_default();
            let wire = engine
                .events_since(&below, None)
                .ok()
                .into_iter()
                .flatten()
                .find(|entry| entry.event.peer_id == me && entry.event.seq_num.get() == seq)
                .filter(|entry| entry.event.blank.is_none())
                .and_then(|entry| self.outgoing(&entry));
            match wire {
                Some(wire) => {
                    let due_ms = Some(now_ms.saturating_add(wait_ms as i64));
                    self.later.insert(
                        seq,
                        LaterOffer {
                            wire,
                            due_ms,
                            wait_ms,
                        },
                    );
                }
                None => {
                    self.later.remove(&seq);
                }
            }
        }
    }

    /// Says a peer's floor this device is below (gaps U52); nothing when it is not.
    fn judge_floor(
        &self,
        engine: &Engine,
        peer: &PeerId,
        theirs: &Cursors,
        floor: &Cursors,
        out: &mut Vec<Action>,
    ) {
        let ours = engine.coverage().synced;
        let below = below_floor(self.identity.peer_id(), &ours, theirs, floor);
        if !below.is_empty() {
            out.push(Action::BelowPeerFloor {
                peer: peer.clone(),
                floor: below,
            });
        }
    }

    fn on_session(
        &mut self,
        engine: &mut Engine,
        frame: Frame,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) {
        match frame {
            Frame::Presence { wire } => out.push(Action::Presence(wire)),
            Frame::Grant { wire } => self.grant_arrived(engine, wire, now_ms, out),
            Frame::Cursors {
                from,
                cursors,
                floor,
                ..
            } => {
                // cursors rather than events, deliberately: a relayed event may be history from a
                // device that left hours ago, while cursors are a live peer reporting now
                self.heard.insert(from.clone(), now_ms);
                out.push(Action::PeerHeard(from.clone()));
                let theirs = cursors_to_map(&cursors);
                // below the floor of a peer the room passed on: the room carries no state to
                // answer it, so the host is told (gaps U52). A session still paging may be about
                // to be handed that very run, so it is judged once the catch-up has folded
                if let Some(floor) = floor.filter(|f| !f.is_empty()) {
                    let floor = cursors_to_map(&floor);
                    match self.live.as_mut() {
                        Some(live) if !live.caught_up || live.paging => {
                            live.heard_floors
                                .insert(from.clone(), (theirs.clone(), floor));
                        }
                        _ => self.judge_floor(engine, &from, &theirs, &floor, out),
                    }
                }
                engine.acknowledge(from, theirs, now_ms);
            }
            Frame::GrantRequest { peer_id, invite } => {
                out.push(Action::GrantRequest { peer_id, invite });
            }
            Frame::Event { wire } => {
                self.fold(engine, std::slice::from_ref(&wire), false, now_ms, out);
            }
            // withheld is a peer link's (D40): a relay narrows by its own scoped page instead
            // an answer crosses a relay under the room's own tag: 11 is `ka` here
            Frame::Digest { .. }
            | Frame::Receipt { .. }
            | Frame::Refusal { .. }
            | Frame::Answer { .. }
            | Frame::Routes { .. }
            | Frame::Withheld { .. }
            // said only to a build that says it reads them
            | Frame::Moved { .. }
            | Frame::Snapshot(_)
            | Frame::Version { .. }
            | Frame::Unknown => {}
        }
    }

    /// Verifies, holds back, folds. `direct` skips the holdback, and only a widening re-page sets
    /// it: that re-page is being handed a run this device's cursor already claims, so the gap
    /// rule would read every event in it as one already held and drop the very events the
    /// re-page exists to deliver. The engine dedups on what is stored, which is the question
    /// that matters there. Answers whether the holdback overflowed (and a re-join went out).
    fn fold(
        &mut self,
        engine: &mut Engine,
        wires: &[Vec<u8>],
        direct: bool,
        now_ms: i64,
        out: &mut Vec<Action>,
    ) -> bool {
        let mut authors: BTreeSet<PeerId> = BTreeSet::new();
        let mut straight: Vec<StoredEvent> = Vec::new();
        for wire in wires {
            let verified = match decode_and_verify(wire) {
                Ok(v) => v,
                Err(e) => {
                    // junk from a relay is dropped, never folded — and said, because a relay handing
                    // this device unverifiable bytes is a fact about the room, not about this event
                    out.push(Action::Dropped(e.to_string()));
                    continue;
                }
            };
            let mut verified = verified;
            if self.options.versions.contains(&SEALED_EVENT_VERSION) {
                if !verified.event.sealed {
                    self.refused("clear event in a sealed room", out);
                    return false;
                }
                match self.event_keys.open(&verified.event, &verified.core) {
                    Ok(event) => verified.event = event,
                    Err(e) => {
                        self.refused(&e.to_string(), out);
                        return false;
                    }
                }
            }
            let entry = StoredEvent::from_verified(verified);
            // a blank stands at an id this device may have passed: the holdback would drop it as
            // held, so it goes straight to the engine, and its author's run is drained after it
            if entry.event.blank.is_some() {
                authors.insert(entry.event.peer_id.clone());
                self.saw_blank(engine, &entry.event);
            }
            if direct || entry.event.blank.is_some() {
                straight.push(entry);
                continue;
            }
            let author = entry.event.peer_id.clone();
            let Some(live) = self.live.as_mut() else {
                return false;
            };
            if live.holdback.put(entry, engine) {
                self.join(engine, now_ms, out);
                return true;
            }
            authors.insert(author);
        }
        if !straight.is_empty() {
            Self::receive(engine, straight, out);
        }
        self.release(engine, authors, out);
        false
    }

    fn receive(engine: &mut Engine, entries: Vec<StoredEvent>, out: &mut Vec<Action>) {
        match engine.receive_batch(entries) {
            Ok(received) => {
                if received.batch.event_count > 0 {
                    out.push(Action::Folded(received.batch));
                }
            }
            // the log already holds the truth or nothing at all; the reconnect's join re-pages
            Err(e) => out.push(Action::Dropped(format!("the store refused a batch: {e}"))),
        }
    }

    /// Everything the holdback can let go of for these authors, in run order.
    fn release(
        &mut self,
        engine: &mut Engine,
        authors: impl IntoIterator<Item = PeerId>,
        out: &mut Vec<Action>,
    ) {
        for author in authors {
            let Some(live) = self.live.as_mut() else {
                return;
            };
            let batch = live.holdback.drain(&author, engine);
            if !batch.is_empty() {
                Self::receive(engine, batch, out);
            }
        }
    }

    /// Takes on the coverage a filtered catch-up ended with (D23) — a pass-over is one of these
    /// too: the events it accounts for are folded before this device claims to hold them.
    ///
    /// A coverage scoped to something other than what we asked with is dropped rather than
    /// adopted — it would be a claim about a slice this device did not request, and adopting it is
    /// how a cursor comes to describe events nobody will ever send again. An interest-only scope
    /// keeps D23's exact-text rule; one naming an entitlement (D24) is compared on what it asks
    /// for, since the relay wrote the interest back out of its own copy. One scoped to another
    /// *entitlement* is worse: the cursors it would replace skip what the old one withheld, so the
    /// session is abandoned and the next join asks from nothing — as `scopedCoverage` does.
    fn adopt_scoped(
        &mut self,
        engine: &mut Engine,
        scoped: PageScope,
        repaging: bool,
        out: &mut Vec<Action>,
    ) {
        let offered = scope_from(Some(&scoped.scope));
        let ours = match offered.entitlement {
            None => scoped.scope == interest_text(self.options.interest.as_ref()),
            Some(_) => same_interest(offered.interest.as_ref(), self.options.interest.as_ref()),
        };
        if !ours {
            return;
        }
        if !repaging && !Self::earned_under(engine, offered.entitlement.as_deref()) {
            self.reentitle(out);
            return;
        }
        let mut coverage = Coverage {
            synced: cursors_to_map(&scoped.synced),
            local: Cursors::new(),
            scope: Some(scoped.scope),
            floor: Cursors::new(),
        };
        for (author, seq) in &coverage.synced {
            let Some(live) = self.live.as_mut() else {
                return;
            };
            let held = live.holdback.up_to(author, seq.get());
            if !held.is_empty() {
                Self::receive(engine, held, out);
            }
        }
        // A pass-over only accounts for withheld events. A write this device
        // quarantined needs a fresh signed snapshot or a successful retry.
        let ours = engine.cursors();
        let mut blocked = false;
        for parked in engine.quarantine() {
            let event = &parked.entry.event;
            if !parked.entry.local
                && matches_interest(offered.interest.as_ref(), event)
                && ours
                    .get(&event.peer_id)
                    .is_none_or(|seq| *seq < event.seq_num)
                && coverage
                    .synced
                    .get(&event.peer_id)
                    .is_some_and(|seq| event.seq_num <= *seq)
            {
                coverage.synced.remove(&event.peer_id);
                blocked = true;
            }
        }
        if blocked && !repaging && self.live.as_ref().is_some_and(|live| live.answering) {
            self.reentitle(out);
            return;
        }
        engine.adopt_coverage(&coverage);
        let authors: Vec<PeerId> = coverage.synced.keys().cloned().collect();
        self.release(engine, authors, out);
    }

    /// Whether this device's cursors were earned under `offered` — or under something the relay
    /// could only have narrowed from: an unscoped cursor, or an interest with no entitlement. Any
    /// change of name is a change, since the names are opaque (`earnedUnder`, D24).
    fn earned_under(engine: &Engine, offered: Option<&str>) -> bool {
        let held = scope_from(engine.coverage().scope.as_deref()).entitlement;
        held.is_none() || held.as_deref() == offered
    }

    /// The cursors are from another entitlement: hang up, and ask from nothing on the next join.
    fn reentitle(&mut self, out: &mut Vec<Action>) {
        self.reentitled = true;
        self.hang_up(REENTITLED, out);
    }

    /// After a widening re-page the relay did not filter: the cursors this device holds are now
    /// true for the wider interest, because the repair ran from nothing and delivered the whole
    /// run. Saying so is what stops the next join re-paging the same history again.
    fn rescope(&mut self, engine: &mut Engine) {
        let Coverage { synced, local, .. } = engine.coverage();
        let scope = interest_text(self.options.interest.as_ref());
        // rebuilt rather than carried, so an interest that widened all the way back to
        // everything drops the old scope instead of keeping it
        engine.adopt_coverage(&Coverage {
            synced,
            local,
            scope: if scope.is_empty() { None } else { Some(scope) },
            floor: Cursors::new(),
        });
    }

    /// Everything this device holds that the relay does not, whoever wrote it — forwarding is the
    /// whole of carrying an event written where there was no network. `relay_cursors` moves with
    /// what is sent so a second call sends the difference rather than the run again.
    fn push_outstanding(&mut self, engine: &Engine, out: &mut Vec<Action>) {
        let Some(live) = self.live.as_ref() else {
            return;
        };
        let theirs = live.relay_cursors.clone();
        let Ok(entries) = engine.events_since(&theirs, None) else {
            return;
        };
        let mut sent = theirs;
        for entry in entries {
            let Some(wire) = self.outgoing(&entry) else {
                continue;
            };
            self.send_safe(event_frame(&wire), out);
            let at = sent
                .entry(entry.event.peer_id.clone())
                .or_insert(entry.event.seq_num);
            if entry.event.seq_num > *at {
                *at = entry.event.seq_num;
            }
        }
        if let Some(live) = self.live.as_mut() {
            live.relay_cursors = sent;
        }
    }

    /// Our contiguous position, for every other peer's `delivered`; the relay passes it on.
    /// The floor this device claims with no log behind it rides at index 4 (D46), as on a peer
    /// link, so a device below it that reaches this one only through the room is told (gaps U52).
    fn send_cursors(&mut self, engine: &Engine, out: &mut Vec<Action>) {
        let pairs = cursors_to_pairs(&engine.coverage().synced);
        // with the schema this build declares (D31), for every other peer's fleet reading. Index
        // 5 or 4 needs index 3 written, so that frame says what is held above the cursors, truthfully
        let version = engine.schema_version();
        let floor = cursors_to_pairs(&engine.floor());
        let floor = (!floor.is_empty()).then_some(floor.as_slice());
        let ahead: Vec<(PeerId, Vec<SeqNum>)> = engine.ahead().into_iter().collect();
        let held = (version.is_some() || floor.is_some()).then_some(ahead.as_slice());
        let frame = cursors_frame(self.identity.peer_id(), &pairs, held, floor, version);
        self.send_safe(frame, out);
    }

    // --- outbound -----------------------------------------------------------------------------

    /// Seals and sends where the link is, or says why it could not. Nothing leaves in the clear
    /// before the room has spoken: on a sealed link that would be a downgrade, and on a
    /// challenging room the first frame has to be the join.
    fn send_safe(&mut self, plain: Vec<u8>, out: &mut Vec<Action>) {
        let Some(live) = self.live.as_ref() else {
            return;
        };
        if live.closing {
            return;
        }
        match live.link.as_ref() {
            Some(link) => match link.seal(&plain) {
                Some(sealed) => out.push(Action::Send(sealed)),
                None => out.push(Action::Dropped(UNSECURED.to_owned())),
            },
            None if live.nonce.is_some() => out.push(Action::Send(plain)),
            None => out.push(Action::Dropped(UNSECURED.to_owned())),
        }
    }

    fn hang_up(&mut self, why: &str, out: &mut Vec<Action>) {
        if let Some(live) = self.live.as_mut() {
            if live.closing {
                return;
            }
            live.closing = true;
        }
        out.push(Action::Close {
            reason: why.to_owned(),
        });
    }

    /// The relay refused this build, in one of its voices. Permanent — no reconnect loop.
    fn refused(&mut self, why: &str, out: &mut Vec<Action>) {
        out.push(Action::Refused {
            reason: why.to_owned(),
        });
        self.fatal = true;
        self.hang_up(why, out);
    }

    /// The position to ask from — ours, unless our cursors describe a slice this device has since
    /// widened past (D23). Widening asks from nothing and re-pages the run under the new
    /// interest; the engine dedups on what it has stored, so the repair is complete. Narrowing
    /// keeps the cursor, because a cursor true for a wider slice is true for a smaller one.
    fn ask_from(&mut self, engine: &Engine) -> Vec<(PeerId, SeqNum)> {
        let (repaging, cursors) = self.next_join(engine);
        self.repaging = repaging;
        cursors
    }

    /// Whether the next join asks from nothing, and the cursors it sends: what [`Self::ask_from`]
    /// will answer, read without deciding it.
    fn next_join(&self, engine: &Engine) -> (bool, Vec<(PeerId, SeqNum)>) {
        let coverage = engine.coverage();
        let repaging = self.reentitled
            || !narrows(
                self.options.interest.as_ref(),
                scope_from(coverage.scope.as_deref()).interest.as_ref(),
            );
        let cursors = if repaging {
            Vec::new()
        } else {
            cursors_to_pairs(&coverage.synced)
        };
        (repaging, cursors)
    }

    /// Something new to hand over while holding off below a relay's floor (`retained.ts`
    /// `fresh`): the hold ends without clearing the issue, and the link dials once more after its
    /// backoff — at once if the socket is already gone, or on the close still to come. The room
    /// refuses that join again and takes the hand-over, and the refusal holds off again. Holding
    /// off until the floor was held kept every write after the first refusal off the room on a
    /// device that reaches the mesh only through it (chaos soak, `--retention`, seed 22).
    fn fresh(&mut self, out: &mut Vec<Action>) {
        if self.held.take().is_none() || self.stopped || self.fatal {
            return;
        }
        if self.live.is_none() {
            out.push(self.redial_later());
        }
    }

    /// Says the relay's issue is over, once.
    fn clear_below(&mut self, out: &mut Vec<Action>) {
        if std::mem::take(&mut self.below) {
            out.push(Action::FloorCleared);
        }
    }

    /// Joins the room. On a sealed link the join proves nothing itself: the hello already proved
    /// this key, and the room holds the join to that name. On a challenging room it signs the
    /// challenge, and nothing is sent before that challenge has arrived. Every registered grant
    /// follows the join, so the room can hand them to the next joiner.
    fn join(&mut self, engine: &Engine, now_ms: i64, out: &mut Vec<Action>) {
        let Some(live) = self.live.as_ref() else {
            return;
        };
        let (sealed, nonce) = (live.link.is_some(), live.nonce);
        let text = interest_text(self.options.interest.as_ref());
        let interest = (!text.is_empty()).then_some(text.as_str());
        let peer = self.identity.peer_id().clone();
        let versions = self.options.versions.clone();
        let frame = if sealed {
            let cursors = self.ask_from(engine);
            join_frame(&versions, &peer, &cursors, interest, None)
        } else {
            let Some(nonce) = nonce else { return };
            let cursors = self.ask_from(engine);
            let core = join_core(&versions, &peer, &cursors, interest);
            let proof = prove_join(&self.identity, &nonce, &core);
            join_frame(&versions, &peer, &cursors, interest, Some(&proof))
        };
        self.send_safe(frame, out);
        // how far into the room's log this link was last told, straight behind the join: the
        // blanks stored since are handed over whatever its positions say. A re-page from nothing
        // says nothing of it
        if let Some((epoch, offset)) = self.heard_log.clone().filter(|_| !self.repaging) {
            self.send_safe(heard_frame(&epoch, offset), out);
        }
        if let Some(live) = self.live.as_mut() {
            live.paging = true;
        }
        for wire in self.grant_wires.clone() {
            self.send_safe(grant_frame(&wire), out);
        }
        // behind the join and its grants, so a put is answered under the seat they make; a
        // re-join on the same socket sends nothing twice
        let session = self.session;
        let unsent: Vec<(usize, Vec<u8>)> = self
            .puts
            .iter()
            .enumerate()
            .filter(|(_, put)| put.sent_in != Some(session))
            .map(|(at, put)| (at, put.frame.clone()))
            .collect();
        for (at, frame) in unsent {
            if self.send_left(frame, out) {
                self.puts[at].sent_in = Some(session);
                self.puts[at].silent_at_ms = silent_at(now_ms);
            }
        }
    }

    /// Sends like [`Self::send_safe`], and says whether anything left.
    fn send_left(&mut self, plain: Vec<u8>, out: &mut Vec<Action>) -> bool {
        let before = out.len();
        self.send_safe(plain, out);
        out[before..]
            .iter()
            .any(|action| matches!(action, Action::Send(_)))
    }

    /// A fresh join from our contiguous position on the same socket — what the host calls when
    /// it has reason to believe the room holds something the session missed.
    pub fn resync(&mut self, engine: &Engine, now_ms: i64) -> Vec<Action> {
        let mut out = Vec::new();
        self.join(engine, now_ms, &mut out);
        out
    }

    /// This device wrote something. After catch-up it goes out at once; before, the push after the
    /// last page covers it, since it is already in the store the push reads.
    ///
    /// A link holding off below a relay's floor dials once more after its backoff: the room takes
    /// what a refused device hands over before it hangs up, so the write still reaches it.
    pub fn on_local_write(&mut self, entry: &StoredEvent) -> Vec<Action> {
        let mut out = Vec::new();
        if self.held.is_some() {
            self.fresh(&mut out);
            return out;
        }
        if !self.caught_up() {
            return out;
        }
        if let Some(wire) = self.outgoing(entry) {
            self.send_safe(event_frame(&wire), &mut out);
        }
        out
    }

    /// A fold of peers' events from another source moved our position: say so, and hand over
    /// what moved it. Saying so alone was the hole — a device that learns an event over
    /// Bluetooth and only reports its new cursor tells the relay that something happened and
    /// never what. Only once caught up; before that the push after the last page covers it.
    ///
    /// Also what a host calls after a snapshot install or any other adoption: a link holding off
    /// below a relay's floor dials again at once when its next join holds it (gaps U37), and
    /// otherwise once more after its backoff, to hand over what moved.
    pub fn on_remote_fold(&mut self, engine: &Engine) -> Vec<Action> {
        let mut out = Vec::new();
        if let Some(floor) = &self.held {
            let floor = cursors_to_pairs(floor);
            if below_relay_floor(&self.next_join(engine).1, &floor).is_empty() {
                self.held = None;
                self.clear_below(&mut out);
                self.backoff_ms = self.options.reconnect_ms;
                if self.live.is_none() && !self.stopped && !self.fatal {
                    out.push(Action::Redial { after_ms: 0 });
                }
            } else {
                // still below, but now carrying a neighbour's events: hand them over
                self.fresh(&mut out);
            }
            return out;
        }
        if !self.caught_up() {
            return out;
        }
        self.push_outstanding(engine, &mut out);
        self.send_cursors(engine, &mut out);
        out
    }

    pub fn send_presence(&mut self, wire: &[u8]) -> Vec<Action> {
        let mut out = Vec::new();
        self.send_safe(presence_frame(wire), &mut out);
        out
    }

    /// Grants this device holds. Remembered, so every join re-sends them; a wire already
    /// remembered is not sent twice.
    pub fn send_grants(&mut self, wires: Vec<Vec<u8>>) -> Vec<Action> {
        let mut out = Vec::new();
        for wire in wires {
            if self.grant_wires.contains(&wire) {
                continue;
            }
            self.grant_wires.push(wire.clone());
            self.send_safe(grant_frame(&wire), &mut out);
        }
        out
    }

    pub fn request_grant(&mut self, invite: Option<&str>) -> Vec<Action> {
        let mut out = Vec::new();
        let frame = grant_request_frame(self.identity.peer_id(), invite);
        self.send_safe(frame, &mut out);
        out
    }

    /// A plaintext relay or session frame the host built itself — what a blob channel's puts and
    /// gets go through — sealed and sent like anything else.
    pub fn send_raw_frame(&mut self, plain: Vec<u8>) -> Vec<Action> {
        let mut out = Vec::new();
        self.send_safe(plain, &mut out);
        out
    }

    /// A `blob-put` frame for `hash`, sealed and sent as [`RelayLink::send_raw_frame`] sends one,
    /// and kept until a relay answers it: one whose socket closes first goes again on the next
    /// join. One that cannot leave now is said at once ([`Action::BlobPutUnsent`]), so the put
    /// that asked does not wait out an answer that cannot come — and is kept all the same, so the
    /// next join carries the bytes. Answering such a put and forgetting it acknowledged bytes that
    /// never left the device (chaos soak, `--blobs`, seeds 2 and 6). Silence for
    /// [`BLOB_ANSWER_WAIT`] on the socket it left on lets it go ([`RelayLink::on_tick`]).
    pub fn send_blob_put(&mut self, hash: String, plain: Vec<u8>, now_ms: i64) -> Vec<Action> {
        let partition = match decode_relay_frame(&plain) {
            Ok(RelayFrame::BlobPut { partition, .. }) => partition,
            _ => None,
        };
        let mut out = Vec::new();
        let left = self.send_left(plain.clone(), &mut out);
        self.puts.push(KeptPut {
            hash: hash.clone(),
            partition,
            frame: plain,
            sent_in: left.then_some(self.session),
            silent_at_ms: silent_at(now_ms),
        });
        if !left {
            out.push(Action::BlobPutUnsent { hash });
        }
        out
    }
}

/// When a put that leaves at `now_ms` has waited out its answer.
fn silent_at(now_ms: i64) -> i64 {
    now_ms.saturating_add(i64::try_from(BLOB_ANSWER_WAIT.as_millis()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineOptions;
    use crate::store::MemoryEventStore;
    use syncmesh_core::relay_frames::{
        challenge_frame, error_frame, hello_frame, page_frame, retention_error_frame,
    };

    fn identity(n: u8) -> Identity {
        Identity::from_seed(&[n; 32])
    }

    fn engine(n: u8) -> Engine {
        Engine::open(
            identity(n),
            Box::new(MemoryEventStore::new()),
            None,
            EngineOptions::default(),
        )
        .unwrap()
    }

    /// The key holder of these tests, and a device that believes it.
    fn believing(n: u8) -> Engine {
        Engine::open(
            identity(n),
            Box::new(MemoryEventStore::new()),
            None,
            EngineOptions {
                key_holder: Some(identity(90).peer_id().clone()),
                ..EngineOptions::default()
            },
        )
        .unwrap()
    }

    /// A link seated in a challenging room, its hello taken at `epoch`.
    fn seated(engine: &mut Engine, n: u8, epoch: &str) -> RelayLink {
        let options = RelayOptions {
            versions: vec![2],
            ..RelayOptions::default()
        };
        let mut link = RelayLink::new(identity(n), options);
        link.on_dialed(0);
        link.on_bytes(engine, &challenge_frame(&[7; 32]), 0);
        link.on_bytes(engine, &hello_frame(2, 1000, epoch, &[], &[]), 0);
        link
    }

    fn note(key: &str, body: &str, ms: i64, partition: Option<&str>) -> SnapshotRow {
        let stamp = syncmesh_core::Stamp::new(
            syncmesh_core::hlc::Hlc::new(ms, 0),
            identity(50).peer_id().clone(),
        );
        let cell = syncmesh_core::Cell {
            value: syncmesh_core::CellValue::text(body),
            stamp: stamp.clone(),
        };
        SnapshotRow {
            table: "notes".into(),
            key: key.into(),
            record: syncmesh_core::RowRecord {
                cells: BTreeMap::from([("body".to_owned(), cell)]),
                write_stamp: Some(stamp),
                delete_stamp: None,
                partition: partition.map(str::to_owned),
            },
        }
    }

    /// A blank the key holder signed over a write of device 50 that touched `key`.
    fn blank_wire(signer: u8, key: &str) -> Vec<u8> {
        let event = syncmesh_core::SyncEvent {
            peer_id: identity(50).peer_id().clone(),
            seq_num: SeqNum::parse(1).unwrap(),
            hlc: syncmesh_core::hlc::Hlc::new(5, 0),
            procedure: "notes.edit".into(),
            partition: None,
            changes: Vec::new(),
            sealed: false,
            action: None,
            undo_of: None,
            schema_version: None,
            blank: Some(syncmesh_core::Blank {
                signer: identity(signer).peer_id().clone(),
                reason: syncmesh_core::BlankReason::Refused,
                tag: "NotAllowed".into(),
                touched: vec![("notes".to_owned(), key.to_owned())],
                hash: [0; 32],
            }),
            basis: Vec::new(),
            user: None,
        };
        syncmesh_core::sign_event(event, &identity(signer)).wire
    }

    fn statement(rows: &[SnapshotRow], partition: Option<&str>, coverage: &[(u8, u64)]) -> Vec<u8> {
        standing_statement(rows, &[], partition, coverage)
    }

    /// The key holder's statement over rows and the signed checkpoints of their documents.
    fn standing_statement(
        rows: &[SnapshotRow],
        documents: &[&[u8]],
        partition: Option<&str>,
        coverage: &[(u8, u64)],
    ) -> Vec<u8> {
        let hashed: Vec<CheckpointRow> = rows
            .iter()
            .map(|row| CheckpointRow {
                table: row.table.clone(),
                key: row.key.clone(),
                record: encode_record(&row.record),
            })
            .collect();
        syncmesh_core::checkpoint::issue_checkpoint(
            &identity(90),
            &syncmesh_core::checkpoint::CheckpointRequest {
                partition: partition.map(|p| syncmesh_core::event::PartitionKey::parse(p).unwrap()),
                state_hash: syncmesh_core::standing_hash(&hashed, documents).to_vec(),
                coverage: coverage
                    .iter()
                    .map(|(n, seq)| (identity(*n).peer_id().clone(), *seq))
                    .collect(),
                now_ms: 0,
            },
        )
    }

    /// A checkpoint of the document `notes/a1/content` over `bytes`, signed by device `signer`.
    fn document(bytes: &[u8], signer: u8) -> PageCheckpoint {
        use sha2::{Digest, Sha256};
        let checkpoint = syncmesh_core::doc_checkpoint::DocCheckpoint {
            table: "notes".into(),
            key: "a1".into(),
            column: "content".into(),
            adapter: "oplog@1".into(),
            lineage: None,
            covers: BTreeMap::from([(identity(50).peer_id().clone(), SeqNum::parse(4).unwrap())]),
            version: vec![1],
            snapshot: syncmesh_core::doc::DocBlobRef {
                hash: Sha256::digest(bytes).into(),
                size: bytes.len() as u64,
            },
            derived: Default::default(),
            at: syncmesh_core::hlc::Hlc::new(1, 0),
        };
        PageCheckpoint {
            producer: identity(signer).peer_id().clone(),
            checkpoint: syncmesh_core::doc_checkpoint::sign_doc_checkpoint(
                &checkpoint,
                &identity(signer),
            ),
            snapshot: bytes.to_vec(),
        }
    }

    /// A device handed one closing set of a row with its document: `sent` in the page, `signed`
    /// under the statement. Answers what the link said, and the engine.
    fn takes_document(
        n: u8,
        sent: &[PageCheckpoint],
        signed: &[PageCheckpoint],
    ) -> (Vec<Action>, Engine) {
        use syncmesh_core::relay_frames::rows_frame;
        use syncmesh_core::snapshot_codec::{PageDocs, encode_snapshot_page};
        let rows = [note("a1", "one", 3, None)];
        let envelopes: Vec<&[u8]> = signed.iter().map(|d| d.checkpoint.as_slice()).collect();
        let statement = standing_statement(&rows, &envelopes, None, &[(50, 4)]);
        let docs = PageDocs {
            checkpoints: sent.to_vec(),
            complete: true,
        };
        let page = encode_snapshot_page(&rows, (!sent.is_empty()).then_some(&docs));
        let mut engine = believing(n);
        let mut link = seated(&mut engine, n, "e");
        let frame = rows_frame(
            &page,
            false,
            Some(&statement),
            None,
            Some(RowsRole::Closing),
        );
        let out = link.on_bytes(&mut engine, &frame, 1);
        (out, engine)
    }

    #[test]
    fn a_document_that_comes_with_a_row_is_kept_as_signed_and_one_altered_swapped_or_forged_is_refused()
     {
        let doc = crate::DocAddress {
            table: "notes".into(),
            key: "a1".into(),
            column: "content".into(),
        };
        let author = identity(50).peer_id().clone();
        let held = b"the document as the server holds it";
        let abandoned = |out: &[Action]| {
            out.iter()
                .any(|action| matches!(action, Action::Close { reason } if reason == UNSOUND_ROWS))
        };

        // as signed: the snapshot is kept under its floor, and the position adopted after it
        let whole = document(held, 90);
        let signed = std::slice::from_ref(&whole);
        let (out, engine) = takes_document(1, signed, signed);
        assert!(!abandoned(&out), "{out:?}");
        let kept = engine
            .doc_snapshot(&doc)
            .unwrap()
            .expect("the document is kept");
        assert_eq!(kept.bytes, held);
        assert_eq!(kept.covers.get(&author).map(|s| s.get()), Some(4));
        assert_eq!(
            engine.coverage().synced.get(&author).map(|s| s.get()),
            Some(4)
        );
        assert_eq!(
            body(&engine, "a1"),
            Some(syncmesh_core::CellValue::text("one"))
        );

        // its bytes altered: not what the checkpoint names
        let altered = PageCheckpoint {
            snapshot: b"another document entirely, same length!".to_vec(),
            ..whole.clone()
        };
        let (out, engine) = takes_document(2, &[altered], signed);
        assert!(abandoned(&out), "{out:?}");
        assert!(engine.doc_snapshot(&doc).unwrap().is_none());
        assert!(engine.coverage().synced.is_empty());

        // swapped for another the key holder signed, or left out: not what the statement names
        for sent in [vec![document(b"an earlier document", 90)], vec![]] {
            let (out, engine) = takes_document(3, &sent, signed);
            assert!(abandoned(&out), "{out:?}");
            assert!(engine.doc_snapshot(&doc).unwrap().is_none());
            assert!(engine.coverage().synced.is_empty());
        }

        // signed by anybody else, whatever the statement names
        let forger = document(held, 77);
        let forged = std::slice::from_ref(&forger);
        let (out, engine) = takes_document(4, forged, forged);
        assert!(abandoned(&out), "{out:?}");
        assert!(engine.doc_snapshot(&doc).unwrap().is_none());
        assert!(engine.coverage().synced.is_empty());
    }

    fn body(engine: &Engine, key: &str) -> Option<syncmesh_core::CellValue> {
        engine.state().read_row("notes", key)?.get("body").cloned()
    }

    #[test]
    fn rows_with_no_statement_are_joined_only_when_a_blank_of_the_key_holders_names_them() {
        use syncmesh_core::relay_frames::{relayed_frame, rows_frame};
        use syncmesh_core::snapshot_codec::encode_snapshot_rows;
        let mut engine = believing(1);
        let mut link = seated(&mut engine, 1, "e");
        let page = encode_snapshot_rows(&[note("n1", "the key holder's", 3, None)]);
        // no blank names the row: nobody's to send
        let out = link.on_bytes(&mut engine, &rows_frame(&page, false, None, None, None), 1);
        assert!(
            matches!(out.as_slice(), [Action::Dropped(why)] if why.contains("named by no blank"))
        );
        assert_eq!(body(&engine, "n1"), None);
        // a blank a stranger signed names it: still nobody's
        link.on_bytes(&mut engine, &relayed_frame(&blank_wire(51, "n1"), 0), 2);
        let out = link.on_bytes(&mut engine, &rows_frame(&page, false, None, None, None), 3);
        assert!(matches!(out.as_slice(), [Action::Dropped(_)]));
        // the key holder's blank does, and the rows behind it are joined
        link.on_bytes(&mut engine, &relayed_frame(&blank_wire(90, "n1"), 0), 4);
        let out = link.on_bytes(&mut engine, &rows_frame(&page, false, None, None, None), 5);
        assert!(matches!(out.as_slice(), [Action::Folded(_)]));
        assert_eq!(
            body(&engine, "n1"),
            Some(syncmesh_core::CellValue::text("the key holder's"))
        );
        // rows through the server's gate are joined only for tables this device was told of
        let gated = rows_frame(&page, false, None, None, Some(RowsRole::Gated));
        let out = link.on_bytes(&mut engine, &gated, 6);
        assert!(
            matches!(out.as_slice(), [Action::Dropped(why)] if why.contains("does not decide"))
        );
    }

    #[test]
    fn a_position_is_adopted_only_at_the_closing_set_with_every_set_of_the_slice_in_hand() {
        use syncmesh_core::relay_frames::rows_frame;
        use syncmesh_core::snapshot_codec::encode_snapshot_rows;
        let rows = [note("a1", "acme's", 3, Some("org:acme"))];
        let page = encode_snapshot_rows(&rows);
        let acme = statement(&rows, Some("org:acme"), &[(50, 4)]);
        let everyone = statement(&[], None, &[(50, 2)]);
        let empty = encode_snapshot_rows(&[]);
        let closing = Some(RowsRole::Closing);
        let author = identity(50).peer_id().clone();

        // the room's own set alone: the rows, and no position
        let mut engine = believing(1);
        let mut link = seated(&mut engine, 1, "e");
        let out = link.on_bytes(
            &mut engine,
            &rows_frame(&page, false, Some(&acme), None, closing),
            1,
        );
        assert!(out.iter().any(|a| matches!(a, Action::Dropped(why) if why.contains("no set for the rows in no partition"))));
        assert_eq!(
            body(&engine, "a1"),
            Some(syncmesh_core::CellValue::text("acme's"))
        );
        assert!(engine.coverage().synced.is_empty());

        assert!(
            out.iter()
                .any(|action| matches!(action, Action::Close { reason } if reason == UNSOUND_ROWS))
        );

        // A broken closing frame has no next set to trigger validation.
        let mut engine = believing(4);
        let mut link = seated(&mut engine, 4, "e");
        let out = link.on_bytes(
            &mut engine,
            &rows_frame(&[0xff], false, Some(&acme), None, closing),
            1,
        );
        assert!(
            out.iter()
                .any(|action| matches!(action, Action::Close { reason } if reason == UNSOUND_ROWS))
        );

        // both sets: per author the lowest either names
        let mut engine = believing(2);
        let mut link = seated(&mut engine, 2, "e");
        let out = link.on_bytes(
            &mut engine,
            &rows_frame(&empty, false, Some(&everyone), None, None),
            1,
        );
        assert!(
            out.is_empty(),
            "a set that does not close adopts nothing yet: {out:?}"
        );
        assert!(engine.coverage().synced.is_empty());
        link.on_bytes(
            &mut engine,
            &rows_frame(&page, false, Some(&acme), None, closing),
            2,
        );
        assert_eq!(
            engine.coverage().synced.get(&author).map(|s| s.get()),
            Some(2)
        );

        // a set that does not match its statement fails them all
        let mut engine = believing(3);
        let mut link = seated(&mut engine, 3, "e");
        link.on_bytes(
            &mut engine,
            &rows_frame(&page, false, Some(&everyone), None, None),
            1,
        );
        let said = link.on_bytes(
            &mut engine,
            &rows_frame(&page, false, Some(&acme), None, closing),
            2,
        );
        assert_eq!(body(&engine, "a1"), None);
        assert!(engine.coverage().synced.is_empty());
        // and the session is abandoned: the pages behind the set start from positions this
        // device holds no rows for, so its next join asks from nothing
        assert!(
            said.iter()
                .any(|action| matches!(action, Action::Close { reason } if reason == UNSOUND_ROWS)),
            "{said:?}"
        );
    }

    #[test]
    fn a_write_told_later_is_offered_again_after_a_wait_that_doubles() {
        use syncmesh_core::answer::{AnswerRequest, issue_answer};
        use syncmesh_core::relay_frames::room_answer_frame;
        let mut engine = believing(1);
        let written = engine
            .mutate(
                "notes.create",
                vec![syncmesh_core::Change::Insert {
                    table: "notes".into(),
                    key: "n1".into(),
                    row: BTreeMap::from([("body".to_owned(), syncmesh_core::CellValue::text("x"))]),
                }],
                None,
            )
            .unwrap();
        let mut link = seated(&mut engine, 1, "e");
        let answer = |verdict| {
            room_answer_frame(&issue_answer(
                &identity(90),
                &AnswerRequest {
                    author: identity(1).peer_id().clone(),
                    seq: written.entry.event.seq_num,
                    through: None,
                    verdict,
                    tag: None,
                    now_ms: 0,
                },
            ))
        };
        link.on_bytes(&mut engine, &answer(AnswerVerdict::Later), 100);
        assert_eq!(
            link.next_deadline_ms(),
            Some(600),
            "the first wait is the reconnect wait"
        );
        assert!(link.on_tick(599).is_empty());
        let out = link.on_tick(600);
        assert!(
            matches!(out.as_slice(), [Action::Send(_)]),
            "offered again: {out:?}"
        );
        assert!(link.on_tick(700).is_empty(), "and once");
        // told later again, the wait doubles; any other answer ends it
        link.on_bytes(&mut engine, &answer(AnswerVerdict::Later), 1_000);
        assert_eq!(
            link.later.get(&1).and_then(|offer| offer.due_ms),
            Some(2_000)
        );
        link.on_bytes(&mut engine, &answer(AnswerVerdict::Accepted), 1_100);
        assert!(link.later.is_empty());
    }

    #[test]
    fn a_join_is_followed_by_how_far_into_the_rooms_log_the_device_was_last_told() {
        let mut engine = engine(1);
        let mut link = seated(&mut engine, 1, "epoch-1");
        link.on_bytes(&mut engine, &page_frame(&[], &[], false, 42, None), 1);
        link.on_closed(2);
        link.on_dialed(3);
        let out = link.on_bytes(&mut engine, &challenge_frame(&[8; 32]), 3);
        let sent: Vec<RelayFrame> = out
            .iter()
            .filter_map(|action| match action {
                Action::Send(bytes) => decode_relay_frame(bytes).ok(),
                _ => None,
            })
            .collect();
        assert!(matches!(sent.first(), Some(RelayFrame::Join(_))));
        assert_eq!(
            sent.get(1),
            Some(&RelayFrame::Heard {
                epoch: "epoch-1".to_owned(),
                offset: 42
            })
        );
        // another lineage is another log: what was told of the old one counts for nothing
        link.on_bytes(&mut engine, &hello_frame(2, 1000, "epoch-2", &[], &[]), 4);
        assert_eq!(link.heard_log, Some(("epoch-2".to_owned(), 0)));
    }

    #[test]
    fn a_link_offering_only_three_refuses_a_challenge_for_good() {
        let mut engine = engine(1);
        let mut link = RelayLink::new(identity(1), RelayOptions::default());
        assert!(link.on_dialed(0).is_empty());
        let out = link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 0);
        assert_eq!(
            out,
            vec![
                Action::Refused {
                    reason: REFUSED.to_owned()
                },
                Action::Close {
                    reason: REFUSED.to_owned()
                }
            ]
        );
        assert!(link.is_refused());
        // and nothing is dialled again
        assert!(link.on_closed(1).is_empty());
        assert!(link.wake().is_empty());
    }

    #[test]
    fn a_challenging_room_is_answered_with_a_signed_join_and_hello_arms_liveness() {
        let mut engine = engine(1);
        let mut link = RelayLink::new(
            identity(1),
            RelayOptions {
                versions: vec![2, 3],
                ..RelayOptions::default()
            },
        );
        link.on_dialed(0);
        let out = link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 0);
        let [Action::Send(join)] = out.as_slice() else {
            panic!("expected one join, got {out:?}");
        };
        let Ok(RelayFrame::Join(join)) = decode_relay_frame(join) else {
            panic!("not a join");
        };
        assert_eq!(join.versions, vec![2, 3]);
        assert!(join.proof.is_some());
        assert!(link.next_deadline_ms().is_none());
        let out = link.on_bytes(&mut engine, &hello_frame(2, 1000, "e", &[], &[]), 10);
        assert_eq!(out, vec![Action::Online(true)]);
        assert_eq!(link.next_deadline_ms(), Some(2510));
        assert!(link.on_tick(2509).is_empty());
        assert_eq!(
            link.on_tick(2510),
            vec![Action::Close {
                reason: MUTE.to_owned()
            }]
        );
        // a second tick does not close twice
        assert!(link.on_tick(2600).is_empty());
        assert_eq!(
            link.on_closed(2600),
            vec![Action::Online(false), Action::Redial { after_ms: 500 }]
        );
        assert_eq!(
            link.on_dial_failed(3100),
            vec![Action::Redial { after_ms: 1000 }]
        );
        assert_eq!(
            link.on_dial_failed(4100),
            vec![Action::Redial { after_ms: 2000 }]
        );
    }

    #[test]
    fn a_version_error_is_permanent_and_other_errors_merely_close() {
        let mut engine = engine(1);
        let mut link = RelayLink::new(
            identity(1),
            RelayOptions {
                versions: vec![2],
                ..RelayOptions::default()
            },
        );
        link.on_dialed(0);
        link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 0);
        let out = link.on_bytes(&mut engine, &error_frame("rate", "slow down"), 0);
        assert_eq!(
            out,
            vec![Action::Close {
                reason: "rate: slow down".to_owned()
            }]
        );
        assert!(!link.is_refused());
        link.on_closed(0);
        link.on_dialed(1);
        link.on_bytes(&mut engine, &challenge_frame(&[8; 32]), 1);
        let out = link.on_bytes(
            &mut engine,
            &error_frame("version", "this relay speaks 1"),
            1,
        );
        assert!(matches!(out[0], Action::Refused { .. }));
        assert!(matches!(out[1], Action::Close { .. }));
        assert!(link.is_refused());
    }

    /// A put kept while the link was down was sent on every socket after, for as long as the
    /// process lived, against a relay that predates `blob-stored`: the caller was answered at
    /// once, so nothing ever told the link the put had been met with silence. Each socket it
    /// leaves on now gives it [`BLOB_ANSWER_WAIT`], counted from when it left there, and that
    /// socket's silence lets it go.
    #[test]
    fn a_put_kept_while_down_is_let_go_by_the_silence_of_the_socket_it_left_on() {
        let mut engine = engine(1);
        let mut link = RelayLink::new(
            identity(1),
            RelayOptions {
                versions: vec![2],
                ..RelayOptions::default()
            },
        );
        let bytes = b"put while offline".to_vec();
        let hash = crate::blobs::hash_of(&bytes);
        let frame = syncmesh_core::relay_frames::blob_put_frame(&hash, &bytes, None);
        let wait = i64::try_from(BLOB_ANSWER_WAIT.as_millis()).unwrap();
        assert_eq!(
            link.send_blob_put(hash.clone(), frame, 0),
            vec![Action::BlobPutUnsent { hash }]
        );
        let sends = |out: &[Action]| out.iter().filter(|a| matches!(a, Action::Send(_))).count();
        // first socket: the join and the put; it closes before the wait runs out, so it is kept
        link.on_dialed(1_000);
        let out = link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 1_000);
        assert_eq!(sends(&out), 2);
        assert_eq!(link.next_deadline_ms(), Some(1_000 + wait));
        link.on_closed(5_000);
        // second socket: it goes again, and its wait starts there, not at the first send
        link.on_dialed(6_000);
        let out = link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 6_000);
        assert_eq!(sends(&out), 2);
        assert_eq!(link.next_deadline_ms(), Some(6_000 + wait));
        assert!(link.on_tick(6_000 + wait - 1).is_empty());
        assert_eq!(link.next_deadline_ms(), Some(6_000 + wait));
        assert!(link.on_tick(6_000 + wait).is_empty());
        assert_eq!(link.next_deadline_ms(), None);
        link.on_closed(20_000);
        // let go: the next socket carries the join alone
        link.on_dialed(21_000);
        let out = link.on_bytes(&mut engine, &challenge_frame(&[7; 32]), 21_000);
        assert_eq!(sends(&out), 1);
    }

    /// A peer's floor the room passed on reached a device below it and said nothing: a relay
    /// session read the cursors and dropped the floor, and the room carries no state (gaps U52).
    #[test]
    fn a_peer_floor_the_room_passes_on_is_said_to_the_host() {
        let mut engine = engine(1);
        let mut link = joined(&mut engine);
        link.on_bytes(&mut engine, &page_frame(&[], &[], false, 0, None), 0);
        assert!(link.caught_up());
        let peer = identity(2).peer_id().clone();
        let author = identity(3).peer_id().clone();
        let seq = |n| SeqNum::parse(n).unwrap();
        let frame = cursors_frame(
            &peer,
            &[(author.clone(), seq(9))],
            Some(&[]),
            Some(&[(author.clone(), seq(5))]),
            None,
        );
        let out = link.on_bytes(&mut engine, &frame, 1);
        assert!(
            out.contains(&Action::BelowPeerFloor {
                peer: peer.clone(),
                floor: [(author.clone(), seq(5))].into_iter().collect(),
            }),
            "{out:?}"
        );
        // with no floor, or one this device is not below, nothing is said
        let frame = cursors_frame(&peer, &[(author.clone(), seq(9))], None, None, None);
        let out = link.on_bytes(&mut engine, &frame, 2);
        assert!(
            !out.iter()
                .any(|a| matches!(a, Action::BelowPeerFloor { .. }))
        );
    }

    /// A device the room was about to serve heard a peer's floor between its catch-up pages and
    /// was told it was below it: the run it lacked was on the next page (gaps U52).
    #[test]
    fn a_peer_floor_heard_while_paging_is_judged_after_the_catch_up() {
        let author = identity(3);
        let mut writer = engine(3);
        let wires: Vec<Vec<u8>> = (0..2)
            .map(|n| {
                let mut row = BTreeMap::new();
                row.insert(
                    "body".to_owned(),
                    syncmesh_core::record::CellValue::text("x"),
                );
                let change = syncmesh_core::event::Change::Insert {
                    table: "notes".into(),
                    key: format!("k{n}"),
                    row,
                };
                writer
                    .mutate("notes.create", vec![change], None)
                    .unwrap()
                    .entry
                    .envelope()
                    .unwrap()
            })
            .collect();
        let peer = identity(2).peer_id().clone();
        let seq = |n| SeqNum::parse(n).unwrap();
        let floor = cursors_frame(
            &peer,
            &[(author.peer_id().clone(), seq(2))],
            Some(&[]),
            Some(&[(author.peer_id().clone(), seq(2))]),
            None,
        );
        let said = |out: &[Action]| {
            out.iter()
                .any(|a| matches!(a, Action::BelowPeerFloor { .. }))
        };

        // served the run: nothing is said, before or after the last page
        let mut engine = engine(1);
        let mut link = joined(&mut engine);
        assert!(!said(&link.on_bytes(&mut engine, &floor, 1)));
        let out = link.on_bytes(&mut engine, &page_frame(&[], &wires, false, 2, None), 2);
        assert!(!said(&out), "{out:?}");
        assert_eq!(
            engine.coverage().synced.get(author.peer_id()),
            Some(&seq(2))
        );

        // not served it: said once the catch-up has folded
        let mut engine = self::engine(1);
        let mut link = joined(&mut engine);
        assert!(!said(&link.on_bytes(&mut engine, &floor, 1)));
        let out = link.on_bytes(&mut engine, &page_frame(&[], &[], false, 0, None), 2);
        assert!(said(&out), "{out:?}");
    }

    /// A link on a challenging room, answered and joined: what a refusal is read on.
    fn joined(engine: &mut Engine) -> RelayLink {
        let mut link = RelayLink::new(
            identity(1),
            RelayOptions {
                versions: vec![2],
                ..RelayOptions::default()
            },
        );
        link.on_dialed(0);
        link.on_bytes(engine, &challenge_frame(&[7; 32]), 0);
        link
    }

    fn signed_by(author: u8, count: usize) -> Vec<StoredEvent> {
        let mut writer = self::engine(author);
        for i in 0..count {
            let mut row = std::collections::BTreeMap::new();
            row.insert(
                "body".to_owned(),
                syncmesh_core::record::CellValue::text("x"),
            );
            writer
                .mutate(
                    "notes.create",
                    vec![syncmesh_core::event::Change::Insert {
                        table: "notes".into(),
                        key: format!("k{i}"),
                        row,
                    }],
                    None,
                )
                .unwrap();
        }
        writer.events_since(&Cursors::new(), None).unwrap()
    }

    /// Gaps U37: the TypeScript's `retained.ts`, in the sans-IO link.
    #[test]
    fn a_retention_refusal_holds_off_until_the_floor_is_held_and_says_so() {
        let mut engine = engine(1);
        let author = identity(2).peer_id().clone();
        let seq = |n| SeqNum::parse(n).unwrap();
        let mut link = joined(&mut engine);
        let refusal = retention_error_frame("retention", "below", &[(author.clone(), seq(3))]);
        let out = link.on_bytes(&mut engine, &refusal, 0);
        let floor: Cursors = [(author.clone(), seq(3))].into_iter().collect();
        // its position goes out first, for a device below its floor to hear (gaps U52)
        let [Action::Send(said), rest @ ..] = out.as_slice() else {
            panic!("expected the cursors frame first, got {out:?}");
        };
        assert!(matches!(
            decode_relay_frame(said),
            Ok(RelayFrame::Session(Frame::Cursors { .. }))
        ));
        assert_eq!(
            rest,
            [
                Action::BelowFloor {
                    floor: floor.clone()
                },
                Action::Close {
                    reason: RETAINED.to_owned()
                }
            ]
        );
        assert!(link.is_holding());
        // no redial on the close: the room would refuse every one the same way
        assert!(link.on_closed(1).is_empty());
        // one that brings it to the floor clears the issue and dials at once
        engine.receive_batch(signed_by(2, 3)).unwrap();
        assert_eq!(
            link.on_remote_fold(&engine),
            vec![Action::FloorCleared, Action::Redial { after_ms: 0 }]
        );
        assert!(!link.is_holding());
        assert!(link.on_remote_fold(&engine).is_empty(), "said once");
    }

    /// Holding off until the floor was held kept everything written, or carried in, after the
    /// first refusal off the room for good on a device that reaches the mesh only through it
    /// (chaos soak, `--retention`, seed 22; `retained.ts` `fresh`).
    #[test]
    fn a_write_or_a_fold_below_the_floor_dials_once_more_to_hand_it_over() {
        let mut engine = engine(1);
        let author = identity(2).peer_id().clone();
        let refusal = retention_error_frame(
            "retention",
            "below",
            &[(author.clone(), SeqNum::parse(3).unwrap())],
        );
        let mut link = joined(&mut engine);
        link.on_bytes(&mut engine, &refusal, 0);
        assert!(link.on_closed(1).is_empty());
        // a write while held: one dial after the backoff, the issue still raised
        let wrote = signed_by(1, 1).remove(0);
        assert_eq!(
            link.on_local_write(&wrote),
            vec![Action::Redial { after_ms: 500 }]
        );
        assert!(!link.is_holding());
        assert!(
            link.on_local_write(&wrote).is_empty(),
            "one dial, not one per write"
        );
        // refused again; a neighbour's events carried in, still below, dial once more
        link.on_dialed(2);
        link.on_bytes(&mut engine, &challenge_frame(&[8; 32]), 2);
        link.on_bytes(&mut engine, &refusal, 2);
        assert!(link.on_closed(3).is_empty());
        engine.receive_batch(signed_by(2, 2)).unwrap();
        assert_eq!(
            link.on_remote_fold(&engine),
            vec![Action::Redial { after_ms: 1000 }]
        );
    }

    /// The room says hello before it refuses, and the hello reset the backoff: every redial at a
    /// room that keeps refusing waited the first delay, forever.
    #[test]
    fn a_hello_the_room_then_refuses_does_not_reset_the_backoff() {
        let mut engine = engine(1);
        let author = identity(2).peer_id().clone();
        let floor = [(author, SeqNum::parse(3).unwrap())];
        let mut link = joined(&mut engine);
        let mut waits = Vec::new();
        for at in 0..4 {
            link.on_bytes(&mut engine, &hello_frame(2, 15_000, "e", &[], &[]), at);
            link.on_bytes(
                &mut engine,
                &retention_error_frame("retention", "below", &floor),
                at,
            );
            link.on_closed(at);
            let wrote = signed_by(1, 1).remove(0);
            for action in link.on_local_write(&wrote) {
                if let Action::Redial { after_ms } = action {
                    waits.push(after_ms);
                }
            }
            link.on_dialed(at);
            link.on_bytes(&mut engine, &challenge_frame(&[8; 32]), at);
        }
        assert_eq!(waits, vec![500, 1000, 2000, 4000]);
    }

    #[test]
    fn a_woken_link_dials_once_and_a_served_join_or_a_stop_clears_the_issue() {
        let mut engine = engine(1);
        let author = identity(2).peer_id().clone();
        let refusal = retention_error_frame(
            "retention",
            "below",
            &[(author.clone(), SeqNum::parse(3).unwrap())],
        );
        let mut link = joined(&mut engine);
        link.on_bytes(&mut engine, &refusal, 0);
        link.on_closed(1);
        // woken: one dial, and the issue stays until a join is served
        assert_eq!(link.wake(), vec![Action::Redial { after_ms: 0 }]);
        assert!(!link.is_holding());
        link.on_dialed(2);
        link.on_bytes(&mut engine, &challenge_frame(&[8; 32]), 2);
        let served = link.on_bytes(&mut engine, &page_frame(&[], &[], false, 0, None), 2);
        assert!(served.contains(&Action::FloorCleared), "{served:?}");
        assert!(served.contains(&Action::CaughtUp));
        // refused again, then stopped: the issue goes with the link
        link.on_closed(3);
        link.on_dialed(4);
        link.on_bytes(&mut engine, &challenge_frame(&[9; 32]), 4);
        assert!(
            link.on_bytes(&mut engine, &refusal, 4)
                .iter()
                .any(|action| matches!(action, Action::BelowFloor { .. }))
        );
        assert!(link.stop().contains(&Action::FloorCleared));
    }

    #[test]
    fn a_refusal_the_next_join_already_holds_or_that_names_no_floor_redials_as_any_close() {
        let mut engine = engine(1);
        engine.receive_batch(signed_by(2, 3)).unwrap();
        let author = identity(2).peer_id().clone();
        let held =
            retention_error_frame("retention", "below", &[(author, SeqNum::parse(3).unwrap())]);
        for refusal in [held, error_frame("retention", "below")] {
            let mut link = joined(&mut engine);
            let out = link.on_bytes(&mut engine, &refusal, 0);
            // what the device holds is handed over first, then the close
            assert_eq!(
                out.last(),
                Some(&Action::Close {
                    reason: "retention: below".to_owned()
                })
            );
            assert!(
                out[..out.len() - 1]
                    .iter()
                    .all(|action| matches!(action, Action::Send(_))),
                "{out:?}"
            );
            assert!(!link.is_holding());
            assert_eq!(link.on_closed(1), vec![Action::Redial { after_ms: 500 }]);
        }
    }

    #[test]
    fn nothing_leaves_in_the_clear_before_the_room_speaks() {
        let mut link = RelayLink::new(identity(1), RelayOptions::default());
        assert!(link.send_presence(&[1, 2, 3]).is_empty()); // no socket: nothing to say it on
        link.on_dialed(0);
        assert_eq!(
            link.send_presence(&[1, 2, 3]),
            vec![Action::Dropped(UNSECURED.to_owned())]
        );
        assert_eq!(
            link.send_grants(vec![vec![9]]),
            vec![Action::Dropped(UNSECURED.to_owned())]
        );
        // remembered all the same, for the join to carry
        assert_eq!(link.grant_wires, vec![vec![9]]);
    }

    #[test]
    fn a_sealed_link_opens_only_what_its_peer_sealed() {
        let room = identity(9);
        let device = identity(1);
        let mut theirs = SealedLink::offer(&room);
        let mut ours = SealedLink::offer(&device);
        assert!(ours.receive(theirs.hello_frame()).unwrap().is_none());
        assert!(theirs.receive(ours.hello_frame()).unwrap().is_none());
        assert_eq!(ours.session_peer(), Some(room.peer_id()));
        let sealed = theirs.seal(b"hello there").unwrap();
        assert_eq!(
            ours.receive(&sealed).unwrap(),
            Some(b"hello there".to_vec())
        );
        assert_eq!(ours.receive(b"plain").unwrap_err(), LinkRefused::Unsealed);
        let mut other = SealedLink::offer(&identity(2));
        let mut stranger = SealedLink::offer(&identity(3));
        other.receive(stranger.hello_frame()).unwrap();
        stranger.receive(other.hello_frame()).unwrap();
        let foreign = stranger.seal(b"x").unwrap();
        assert!(matches!(
            ours.receive(&foreign).unwrap_err(),
            LinkRefused::Unopenable(_)
        ));
        // a hello with a broken signature is not one
        let mut broken = theirs.hello_frame().to_vec();
        broken[100] ^= 1;
        assert!(matches!(
            SealedLink::offer(&device).complete(&broken).unwrap_err(),
            LinkRefused::Handshake(HandshakeFailed::BadSignature)
        ));
    }
}
