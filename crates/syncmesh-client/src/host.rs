//! One device for a host that owns the event loop, the socket and the storage, and answers
//! storage on a later turn — an Exact Rust data module, natively or as importless wasm. Nothing
//! here knows about Exact: it is the engine, one relay link and the open documents behind a
//! frames-in, outputs-out surface, with JSON-friendly rows for whatever database the host has.
//!
//! The loop:
//!
//! ```text
//! open(rows, options)             rows = everything the host persisted before (any order)
//! on_dialed / on_bytes / on_closed / on_dial_failed / on_tick(now)   → Output
//! open_doc(column, partition, key); doc::<LoroDoc>(&addr) → edit, commit; poll(now) → Output
//! begin_action / end_action / undo / redo / mutate                    → Output
//! Output.persist  → persist the rows (one transaction, upsert by (kind, key)), then persisted(ticket)
//! Output.send     → frames cleared to go on the socket now
//! ```
//!
//! **Persist before send.** A frame produced after this device wrote an event of its own is held
//! until the host says the batch holding that event landed ([`Device::persisted`]). A reload
//! between send and persist would otherwise number a different event under the same
//! `(author, seq)`. Peers' events need no such order: losing one only means asking again.
//!
//! **What is durable.** Two kinds of rows: `event` (the signed envelope, keyed by event id) and
//! `meta` (the identity seed when this device drew it, and the writer incarnation). Rows, the doc
//! log and the undo stacks are rebuilt from events at open. A state snapshot and doc column
//! snapshots are later optimisations; replay is O(history) for now.

use std::collections::{BTreeSet, VecDeque};
use std::fmt;

use serde_json::{Value, json};
use syncmesh_core::doc::DocColumns;
use syncmesh_core::envelope::decode_and_verify;
use syncmesh_core::event::{Change, PartitionKey};
use syncmesh_core::identity::Identity;

use crate::doc_log::DocAddress;
use crate::doc_set::{ActionId, DocColumn, DocError, DocMut, DocSet, DocStatus, Pacing};
use crate::docs::{Adapters, replica_id};
use crate::engine::{Engine, EngineOptions, FoldBatch};
use crate::journal::{Journal, JournalOp, JournaledEventStore};
use crate::platform::{self, Platform};
use crate::relay::{Action, RelayLink, RelayOptions};
use crate::store::{EventStore, MemoryEventStore, StoreError, StoredEvent};

/// The meta key of the identity seed this device drew (secret: keep it where the host keeps keys).
pub const META_SEED: &str = "identity.seed";
/// The meta key of the writer incarnation (RFC-0023 §4.5): a new one on every new data directory.
/// A host that restores a backup must drop this row so the restore writes as a new replica.
pub const META_INCARNATION: &str = "writer.incarnation";

/// One persisted row. Upsert by `(kind, key)`; event rows never change once written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    /// `"event"` or `"meta"`.
    pub kind: String,
    /// The event id (`<peer>-<seq>`) or the meta key.
    pub key: String,
    pub bytes: Vec<u8>,
}

impl Row {
    pub fn event(entry: &StoredEvent) -> Option<Row> {
        Some(Row {
            kind: "event".into(),
            key: entry.id(),
            bytes: entry.envelope()?,
        })
    }

    pub fn meta(key: &str, bytes: &[u8]) -> Row {
        Row {
            kind: "meta".into(),
            key: key.into(),
            bytes: bytes.to_vec(),
        }
    }

    /// `{"kind":"event","key":"<peer>-3","bytes":"<base64>"}`.
    pub fn to_json(&self) -> Value {
        json!({ "kind": self.kind, "key": self.key, "bytes": base64_encode(&self.bytes) })
    }

    pub fn from_json(v: &Value) -> Result<Row, HostError> {
        let field = |name: &str| {
            v.get(name)
                .and_then(Value::as_str)
                .ok_or_else(|| HostError::BadRow(format!("row has no text `{name}`")))
        };
        Ok(Row {
            kind: field("kind")?.to_owned(),
            key: field("key")?.to_owned(),
            bytes: base64_decode(field("bytes")?)
                .ok_or_else(|| HostError::BadRow("row bytes are not base64".into()))?,
        })
    }
}

/// Rows to persist as one transaction, then acknowledge with [`Device::persisted`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Batch {
    pub ticket: u64,
    pub rows: Vec<Row>,
}

impl Batch {
    pub fn to_json(&self) -> Value {
        json!({ "ticket": self.ticket, "rows": self.rows.iter().map(Row::to_json).collect::<Vec<_>>() })
    }
}

/// What the host does next, in this order: persist, then send.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Output {
    /// Persist first. Frames that depend on it stay held until [`Device::persisted`].
    pub persist: Option<Batch>,
    /// Socket frames cleared to send now, in order.
    pub send: Vec<Vec<u8>>,
    /// Close the socket, then call `on_closed`.
    pub close: Option<String>,
    /// Dial again after this long, then `on_dialed` or `on_dial_failed`.
    pub redial_after_ms: Option<u64>,
    /// Permanent: no redial.
    pub refused: Option<String>,
    pub online: Option<bool>,
    pub caught_up: bool,
    /// Open documents a peer's update moved: re-read them.
    pub docs_changed: Vec<DocAddress>,
    /// Tables whose rows moved, locally or remotely.
    pub tables_changed: Vec<String>,
    /// Call `on_tick` by then (link liveness, paced flushes).
    pub next_deadline_ms: Option<i64>,
    /// Frames that became nothing and flushes that failed, said.
    pub notes: Vec<String>,
}

impl Output {
    /// The output as JSON, bytes as base64.
    pub fn to_json(&self) -> Value {
        json!({
            "persist": self.persist.as_ref().map(Batch::to_json),
            "send": self.send.iter().map(|f| base64_encode(f)).collect::<Vec<_>>(),
            "close": self.close,
            "redialAfterMs": self.redial_after_ms,
            "refused": self.refused,
            "online": self.online,
            "caughtUp": self.caught_up,
            "docsChanged": self.docs_changed.iter().map(address_json).collect::<Vec<_>>(),
            "tablesChanged": self.tables_changed,
            "nextDeadlineMs": self.next_deadline_ms,
            "notes": self.notes,
        })
    }

    fn merge(&mut self, other: Output) {
        // only used for persist-less parts; persist is set by poll alone
        self.send.extend(other.send);
        self.close = other.close.or(self.close.take());
        self.redial_after_ms = other.redial_after_ms.or(self.redial_after_ms);
        self.refused = other.refused.or(self.refused.take());
        self.online = other.online.or(self.online);
        self.caught_up |= other.caught_up;
        self.notes.extend(other.notes);
    }
}

/// `{"table":…,"key":…,"column":…}`.
pub fn address_json(a: &DocAddress) -> Value {
    json!({ "table": a.table, "key": a.key, "column": a.column })
}

/// Why the device would not open or act.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostError {
    BadRow(String),
    Store(StoreError),
    Doc(DocError),
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HostError::BadRow(m) => write!(f, "{m}"),
            HostError::Store(e) => write!(f, "{e}"),
            HostError::Doc(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for HostError {}

impl From<StoreError> for HostError {
    fn from(e: StoreError) -> Self {
        HostError::Store(e)
    }
}
impl From<DocError> for HostError {
    fn from(e: DocError) -> Self {
        HostError::Doc(e)
    }
}

/// How the device is set up.
#[derive(Debug, Default)]
pub struct DeviceOptions {
    /// The identity seed, when the host keeps it itself. Absent: the seed in the rows, or a fresh
    /// one that the first batch carries as a `meta` row.
    pub seed: Option<[u8; 32]>,
    pub relay: RelayOptions,
    /// The mesh's doc columns (table → column → adapter id); doc changes are judged against them.
    pub docs: Option<DocColumns>,
    pub adapters: Adapters,
    pub pacing: Pacing,
    /// Entropy and clock functions to install before anything draws (`platform::install`).
    /// Importless wasm leaves this `None` and uses `platform::hosted` instead.
    pub platform: Option<Platform>,
}

/// What `open` found in the rows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BootReport {
    pub events: usize,
    /// Event rows whose envelope did not verify; skipped.
    pub bad_rows: usize,
}

/// One device, sans-IO.
pub struct Device {
    engine: Engine,
    link: RelayLink,
    docs: DocSet,
    journal: Journal,
    pending_meta: Vec<Row>,
    boot: BootReport,
    next_ticket: u64,
    /// Highest ticket the host said landed.
    landed: u64,
    /// Highest ticket holding an own event.
    hold_until: u64,
    /// Frames, each with the ticket it waits for (`Some(0)` = none), `None` until assigned.
    outbox: VecDeque<(Vec<u8>, Option<u64>)>,
    pending: Output,
    docs_changed: BTreeSet<DocAddress>,
    tables_changed: BTreeSet<String>,
}

impl fmt::Debug for Device {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Device")
            .field("peer", self.engine.peer_id())
            .field("docs", &self.docs)
            .field("landed", &self.landed)
            .field("hold_until", &self.hold_until)
            .field("outbox", &self.outbox.len())
            .finish_non_exhaustive()
    }
}

impl Device {
    /// Opens the device over what the host persisted: identity and incarnation from `meta` rows
    /// (drawn fresh, and queued for persistence, when absent), events replayed into memory.
    pub fn open(rows: Vec<Row>, options: DeviceOptions) -> Result<Device, HostError> {
        if let Some(p) = options.platform {
            platform::install(p);
        }
        let mut pending_meta = Vec::new();
        let meta = |key: &str| rows.iter().find(|r| r.kind == "meta" && r.key == key);
        let seed: [u8; 32] = match (options.seed, meta(META_SEED)) {
            (Some(seed), _) => seed,
            (None, Some(row)) => row
                .bytes
                .as_slice()
                .try_into()
                .map_err(|_| HostError::BadRow("identity seed is not 32 bytes".into()))?,
            (None, None) => {
                let seed = crate::random::seed();
                pending_meta.push(Row::meta(META_SEED, &seed));
                seed
            }
        };
        let incarnation = match meta(META_INCARNATION) {
            Some(row) => row.bytes.clone(),
            None => {
                let fresh = crate::random::bytes::<16>().to_vec();
                pending_meta.push(Row::meta(META_INCARNATION, &fresh));
                fresh
            }
        };
        let identity = Identity::from_seed(&seed);

        let mut boot = BootReport::default();
        let mut log = MemoryEventStore::new();
        for row in rows.iter().filter(|r| r.kind == "event") {
            match decode_and_verify(&row.bytes) {
                Ok(v) => {
                    log.append(&StoredEvent::from_verified(v))?;
                    boot.events += 1;
                }
                Err(_) => boot.bad_rows += 1,
            }
        }
        let journal = Journal::new();
        let adapters = options.adapters;
        let engine = Engine::open(
            identity.clone(),
            Box::new(JournaledEventStore::new(log, journal.clone())),
            None,
            EngineOptions {
                docs: options.docs,
                doc_adapters: adapters.ids(),
                ..EngineOptions::default()
            },
        )?;
        let replica = replica_id(&identity.public_key(), &incarnation);
        let docs = DocSet::new(&engine, adapters, replica, options.pacing);
        Ok(Device {
            engine,
            link: RelayLink::new(identity, options.relay),
            docs,
            journal,
            pending_meta,
            boot,
            next_ticket: 1,
            landed: 0,
            hold_until: 0,
            outbox: VecDeque::new(),
            pending: Output::default(),
            docs_changed: BTreeSet::new(),
            tables_changed: BTreeSet::new(),
        })
    }

    /// Rows as JSON (`[{kind, key, bytes}]`, bytes base64).
    pub fn rows_to_json(rows: &[Row]) -> Value {
        Value::Array(rows.iter().map(Row::to_json).collect())
    }

    /// Parses persisted rows from JSON (`[{kind, key, bytes}]`).
    pub fn rows_from_json(rows: &Value) -> Result<Vec<Row>, HostError> {
        rows.as_array()
            .ok_or_else(|| HostError::BadRow("rows are not an array".into()))?
            .iter()
            .map(Row::from_json)
            .collect()
    }

    pub fn boot_report(&self) -> &BootReport {
        &self.boot
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    pub fn docs(&self) -> &DocSet {
        &self.docs
    }

    pub fn peer_id(&self) -> &syncmesh_core::event::PeerId {
        self.engine.peer_id()
    }

    pub fn is_online(&self) -> bool {
        self.link.is_online()
    }

    // ---- the socket ----

    pub fn on_dialed(&mut self, now: i64) -> Output {
        let actions = self.link.on_dialed(now);
        self.take(actions, now);
        self.poll(now)
    }

    pub fn on_dial_failed(&mut self, now: i64) -> Output {
        let actions = self.link.on_dial_failed(now);
        self.take(actions, now);
        self.poll(now)
    }

    pub fn on_closed(&mut self, now: i64) -> Output {
        // frames for a socket that is gone are not sent on the next one: the join re-pushes
        self.outbox.clear();
        let actions = self.link.on_closed(now);
        self.take(actions, now);
        self.poll(now)
    }

    /// One binary frame from the socket.
    pub fn on_bytes(&mut self, frame: &[u8], now: i64) -> Output {
        let actions = self.link.on_bytes(&mut self.engine, frame, now);
        self.take(actions, now);
        self.poll(now)
    }

    /// The deadline passed: link liveness, then paced flushes.
    pub fn on_tick(&mut self, now: i64) -> Output {
        let actions = self.link.on_tick(now);
        self.take(actions, now);
        self.poll(now)
    }

    /// The network moved: redial now.
    pub fn wake(&mut self, now: i64) -> Output {
        let actions = self.link.wake();
        self.take(actions, now);
        self.poll(now)
    }

    /// The host persisted the batch with this ticket (and every one before it).
    pub fn persisted(&mut self, ticket: u64, now: i64) -> Output {
        self.landed = self.landed.max(ticket);
        self.poll(now)
    }

    // ---- documents and writes ----

    /// Opens (or shares) a document; edit it through [`Device::doc`].
    pub fn open_doc(
        &mut self,
        column: &DocColumn,
        partition: Option<PartitionKey>,
        key: &str,
    ) -> Result<DocAddress, HostError> {
        Ok(self.docs.open(&self.engine, column, partition, key)?)
    }

    /// The document as the library's type, locked: edit it, `commit()` it, then [`Device::poll`].
    pub fn doc<D: 'static>(&self, doc: &DocAddress) -> Option<DocMut<'_, D>> {
        self.docs.doc::<D>(doc)
    }

    pub fn doc_status(&self, doc: &DocAddress) -> Option<DocStatus> {
        self.docs.status(doc)
    }

    /// Flushes the document now and closes it.
    pub fn close_doc(&mut self, doc: &DocAddress, now: i64) -> Result<Output, HostError> {
        let written = self.docs.close(&mut self.engine, doc, now)?;
        self.wrote(written, now);
        Ok(self.poll(now))
    }

    /// Flushes every open document now (app going to the background, `$flush()`).
    pub fn flush(&mut self, now: i64) -> Result<Output, HostError> {
        let written = self.docs.flush_all(&mut self.engine, now)?;
        self.wrote(written, now);
        Ok(self.poll(now))
    }

    /// A row write, in the open action if there is one.
    pub fn mutate(
        &mut self,
        procedure: &str,
        changes: Vec<Change>,
        partition: Option<PartitionKey>,
        now: i64,
    ) -> Result<Output, HostError> {
        let entry = self
            .docs
            .mutate(&mut self.engine, procedure, changes, partition)?;
        self.tables_changed
            .extend(entry.event.changes.iter().map(|c| c.table().to_owned()));
        self.wrote(vec![entry], now);
        Ok(self.poll(now))
    }

    pub fn begin_action(&mut self, now: i64) -> Result<(ActionId, Output), HostError> {
        let (action, written) = self.docs.begin_action(&mut self.engine, now)?;
        self.wrote(written, now);
        Ok((action, self.poll(now)))
    }

    pub fn end_action(&mut self, now: i64) -> Result<(ActionId, Output), HostError> {
        let (action, written) = self.docs.end_action(&mut self.engine, now)?;
        self.wrote(written, now);
        Ok((action, self.poll(now)))
    }

    pub fn can_undo(&self) -> bool {
        !self.docs.stacks().undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.docs.stacks().redo.is_empty()
    }

    /// Undoes this device's latest document action. Others' concurrent edits stay.
    pub fn undo(&mut self, now: i64) -> Result<Output, HostError> {
        let reverted = self.docs.undo(&mut self.engine, now)?;
        self.docs_changed.extend(reverted.changed);
        self.wrote(reverted.written, now);
        Ok(self.poll(now))
    }

    pub fn redo(&mut self, now: i64) -> Result<Output, HostError> {
        let reverted = self.docs.redo(&mut self.engine, now)?;
        self.docs_changed.extend(reverted.changed);
        self.wrote(reverted.written, now);
        Ok(self.poll(now))
    }

    /// After local edits and on every tick: paced flushes, then the output. Persist first.
    pub fn poll(&mut self, now: i64) -> Output {
        match self.docs.flush_due(&mut self.engine, now) {
            Ok(written) => self.wrote(written, now),
            Err(e) => self.pending.notes.push(format!("flush: {e}")),
        }
        let mut out = std::mem::take(&mut self.pending);

        let me = self.engine.peer_id().clone();
        let mut rows = std::mem::take(&mut self.pending_meta);
        let mut own = false;
        for op in self.journal.drain() {
            if let JournalOp::Events(entries) = op {
                for entry in &entries {
                    own |= entry.event.peer_id == me;
                    rows.extend(Row::event(entry));
                }
            }
        }
        if !rows.is_empty() {
            let ticket = self.next_ticket;
            self.next_ticket += 1;
            if own {
                self.hold_until = ticket;
            }
            out.persist = Some(Batch { ticket, rows });
        }
        let gate = if self.hold_until > self.landed {
            self.hold_until
        } else {
            0
        };
        for (_, wait) in self.outbox.iter_mut() {
            wait.get_or_insert(gate);
        }
        while let Some((_, Some(wait))) = self.outbox.front() {
            if *wait > self.landed {
                break;
            }
            let (frame, _) = self.outbox.pop_front().expect("front exists");
            out.send.push(frame);
        }

        out.docs_changed = std::mem::take(&mut self.docs_changed).into_iter().collect();
        out.tables_changed = std::mem::take(&mut self.tables_changed)
            .into_iter()
            .collect();
        out.next_deadline_ms = match (self.link.next_deadline_ms(), self.docs.next_deadline_ms()) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        out
    }

    /// Own entries were written: hand them to the link.
    fn wrote(&mut self, entries: Vec<StoredEvent>, now: i64) {
        for entry in entries {
            let actions = self.link.on_local_write(&entry);
            self.take(actions, now);
        }
    }

    fn take(&mut self, actions: Vec<Action>, now: i64) {
        let mut out = Output::default();
        for action in actions {
            match action {
                Action::Send(frame) => self.outbox.push_back((frame, None)),
                Action::Close { reason } => out.close = Some(reason),
                Action::Redial { after_ms } => out.redial_after_ms = Some(after_ms),
                Action::Refused { reason } => out.refused = Some(reason),
                Action::Online(on) => out.online = Some(on),
                Action::CaughtUp => out.caught_up = true,
                Action::Folded(batch) => self.folded(&batch, now, &mut out),
                Action::Dropped(why) => out.notes.push(why),
                Action::UpdateNeeded { versions } => out.notes.push(format!(
                    "update-needed: the server speaks protocol {versions:?}, which this build does not"
                )),
                // a floor this device is below (gaps U37, U52) waits for state from a peer, which
                // this one-link device has none of: said, so the host can show it
                Action::BelowFloor { floor } => out.notes.push(format!(
                    "the relay refused the join below its floor for {} author(s)",
                    floor.len()
                )),
                Action::BelowPeerFloor { peer, floor } => out.notes.push(format!(
                    "{} names a floor this device is below for {} author(s)",
                    peer.as_str(),
                    floor.len()
                )),
                // the ephemeral tier, grants and blobs are not part of this slice
                Action::Presence(_)
                | Action::Grant(_)
                | Action::GrantRequest { .. }
                | Action::BlobAnswer { .. }
                | Action::BlobPutAnswer { .. }
                | Action::BlobPutUnsent { .. }
                | Action::FloorCleared
                // read through the link's `write_status`, which already holds it
                | Action::Answered(_)
                | Action::PeerHeard(_) => {}
            }
        }
        self.pending.merge(out);
    }

    fn folded(&mut self, batch: &FoldBatch, now: i64, out: &mut Output) {
        self.tables_changed.extend(batch.write_keys.keys().cloned());
        match self.docs.on_fold(&mut self.engine, batch, now) {
            Ok(applied) => {
                self.docs_changed.extend(applied.changed);
                for entry in applied.written {
                    let actions = self.link.on_local_write(&entry);
                    for a in actions {
                        if let Action::Send(frame) = a {
                            self.outbox.push_back((frame, None));
                        }
                    }
                }
            }
            Err(e) => out.notes.push(format!("apply: {e}")),
        }
    }
}

/// Devices and a relay room in one process, wired frame for frame: what the tests and the wasm
/// smoke drive. Each device keeps its persisted rows in `db`, the way a host's SQLite would.
pub mod local {
    use std::collections::{BTreeMap, VecDeque};

    use syncmesh_core::identity::Identity;

    use super::{Batch, Device, Output, Row};
    use crate::doc_log::DocAddress;
    use crate::room::{Room, RoomAction, RoomOptions, SocketId};
    use crate::store::MemoryEventStore;

    pub struct Slot {
        pub device: Device,
        pub socket: Option<SocketId>,
        /// `(kind, key)` → bytes: the host's table.
        pub db: BTreeMap<(String, String), Vec<u8>>,
        /// When set, batches wait in `held` instead of landing.
        pub hold_persist: bool,
        pub held: Vec<Batch>,
        /// Frames handed to the socket so far.
        pub sent: usize,
        pub docs_changed: Vec<DocAddress>,
        pub notes: Vec<String>,
    }

    enum Hop {
        ToRoom(usize, Vec<u8>),
        ToDevice(usize, Vec<u8>),
    }

    pub struct LocalNet {
        pub room: Room,
        pub slots: Vec<Slot>,
        queue: VecDeque<Hop>,
    }

    impl Default for LocalNet {
        fn default() -> Self {
            Self::new()
        }
    }

    impl LocalNet {
        pub fn new() -> LocalNet {
            let room = Room::new(
                Identity::from_seed(&crate::random::seed()),
                Box::new(MemoryEventStore::new()),
                RoomOptions::default(),
            )
            .expect("a memory room opens");
            LocalNet {
                room,
                slots: Vec::new(),
                queue: VecDeque::new(),
            }
        }

        pub fn add(&mut self, device: Device) -> usize {
            self.slots.push(Slot {
                device,
                socket: None,
                db: BTreeMap::new(),
                hold_persist: false,
                held: Vec::new(),
                sent: 0,
                docs_changed: Vec::new(),
                notes: Vec::new(),
            });
            self.slots.len() - 1
        }

        pub fn device(&mut self, i: usize) -> &mut Device {
            &mut self.slots[i].device
        }

        /// The rows device `i` persisted, as a host reads them back at boot.
        pub fn rows(&self, i: usize) -> Vec<Row> {
            self.slots[i]
                .db
                .iter()
                .map(|((kind, key), bytes)| Row {
                    kind: kind.clone(),
                    key: key.clone(),
                    bytes: bytes.clone(),
                })
                .collect()
        }

        pub fn connect(&mut self, i: usize, now: i64) {
            let (socket, actions) = self.room.connect(now);
            self.slots[i].socket = Some(socket);
            self.room_actions(actions, now);
            let out = self.slots[i].device.on_dialed(now);
            self.handle(i, out, now);
            self.settle(now);
        }

        pub fn disconnect(&mut self, i: usize, now: i64) {
            if let Some(socket) = self.slots[i].socket.take() {
                self.room.closed(socket);
                let out = self.slots[i].device.on_closed(now);
                self.handle(i, out, now);
            }
        }

        /// Lands every held batch of device `i`, in order, and stops holding.
        pub fn release(&mut self, i: usize, now: i64) {
            self.slots[i].hold_persist = false;
            let held = std::mem::take(&mut self.slots[i].held);
            for batch in held {
                self.land(i, batch, now);
            }
            self.settle(now);
        }

        fn land(&mut self, i: usize, batch: Batch, now: i64) {
            let slot = &mut self.slots[i];
            for row in batch.rows {
                slot.db.insert((row.kind, row.key), row.bytes);
            }
            let out = slot.device.persisted(batch.ticket, now);
            self.handle(i, out, now);
        }

        /// Does what device `i`'s output asks: persist, then send.
        pub fn handle(&mut self, i: usize, out: Output, now: i64) {
            let slot = &mut self.slots[i];
            slot.docs_changed.extend(out.docs_changed);
            slot.notes.extend(out.notes);
            if slot.socket.is_some() {
                for frame in out.send {
                    slot.sent += 1;
                    self.queue.push_back(Hop::ToRoom(i, frame));
                }
            }
            if let Some(batch) = out.persist {
                if self.slots[i].hold_persist {
                    self.slots[i].held.push(batch);
                } else {
                    self.land(i, batch, now);
                }
            }
            if out.close.is_some() {
                self.disconnect(i, now);
            }
        }

        fn room_actions(&mut self, actions: Vec<RoomAction>, now: i64) {
            for a in actions {
                match a {
                    RoomAction::Send { socket, bytes } => {
                        if let Some(j) = self.slots.iter().position(|s| s.socket == Some(socket)) {
                            self.queue.push_back(Hop::ToDevice(j, bytes));
                        }
                    }
                    RoomAction::Close { socket, .. } => {
                        if let Some(j) = self.slots.iter().position(|s| s.socket == Some(socket)) {
                            self.slots[j].socket = None;
                            let out = self.slots[j].device.on_closed(now);
                            self.handle(j, out, now);
                        }
                    }
                }
            }
        }

        /// Delivers frames until nothing moves.
        pub fn settle(&mut self, now: i64) {
            while let Some(hop) = self.queue.pop_front() {
                match hop {
                    Hop::ToRoom(i, bytes) => {
                        let Some(socket) = self.slots[i].socket else {
                            continue;
                        };
                        let actions = self.room.receive(socket, &bytes, now);
                        self.room_actions(actions, now);
                    }
                    Hop::ToDevice(i, bytes) => {
                        if self.slots[i].socket.is_none() {
                            continue;
                        }
                        let out = self.slots[i].device.on_bytes(&bytes, now);
                        self.handle(i, out, now);
                    }
                }
            }
        }

        /// `poll` (or `on_tick`) on device `i`, handled and settled.
        pub fn tick(&mut self, i: usize, now: i64) {
            let out = self.slots[i].device.on_tick(now);
            self.handle(i, out, now);
            self.settle(now);
        }

        /// Runs `f` on device `i` and handles what it returns.
        pub fn act<E: std::fmt::Debug>(
            &mut self,
            i: usize,
            now: i64,
            f: impl FnOnce(&mut Device) -> Result<Output, E>,
        ) {
            let out = f(&mut self.slots[i].device).expect("the device acted");
            self.handle(i, out, now);
            self.settle(now);
        }
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding.
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if i <= chunk.len() {
                out.push(B64[((n >> shift) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Standard base64, padding optional; `None` on anything else.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=');
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = B64.iter().position(|&b| b == c)? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    (bits < 6).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips() {
        for n in 0..40u8 {
            let bytes: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37)).collect();
            let text = base64_encode(&bytes);
            assert_eq!(text.len() % 4, 0);
            assert_eq!(base64_decode(&text).unwrap(), bytes);
        }
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert!(base64_decode("a*").is_none());
    }
}
