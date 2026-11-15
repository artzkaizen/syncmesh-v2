//! The documents one device has open (RFC-0023 §4.3, §4.4, §5.4, §9), sans-IO.
//!
//! [`DocSet`] is what `mesh.docs()` and [`crate::host::Device`] share. It holds one document per
//! address (two opens share it, so one process never runs two replicas of one doc), watches each
//! for local commits, flushes bursts as one `doc` change per the pacing policy, applies peers'
//! updates as they fold, and turns an action into the one event that compensates it. Every
//! method takes the engine and the clock reading from the caller and hands back the entries it
//! wrote; the caller gives those to its links.
//!
//! The version a flush exports from (`flushed`) is the document's whole version after every
//! flush, every remote apply and every compensation. That is why a remote apply flushes the
//! document's pending local edits first: once the peer's updates are in, "everything since
//! flushed" would otherwise carry them back out as ours, and if `flushed` were only bumped past
//! them, the pending edits would never leave.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::marker::PhantomData;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use syncmesh_core::doc::{DocChange, DocUpdate, Id16, lineage_of};
use syncmesh_core::event::{Change, PartitionKey, PeerId};
use syncmesh_core::hex::{from_hex, to_hex};

use crate::doc_log::{DocAddress, DocLogEntry};
use crate::docs::{
    self, Adapters, AnyDoc, DocumentAdapter, DynDocumentAdapter, LoadError, Subscription,
    UpdateRejected, replica_id,
};
use crate::engine::{Engine, FoldBatch, FoldSource, MutateError};
use crate::store::{StoreError, StoredEvent};

/// The procedure a flush is written under.
pub const DOC_PROCEDURE: &str = "syncmesh.doc";
/// The procedure a compensation is written under.
pub const UNDO_PROCEDURE: &str = "syncmesh.undo";

/// When a burst of local commits leaves as one doc change (§5.4), and when bursts join one action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pacing {
    /// Flush after this much quiet. Default 300.
    pub idle_ms: i64,
    /// Flush at least this often during continuous editing. Default 1000.
    pub max_ms: i64,
    /// Consecutive bursts on one document whose gap is at most this share one action, so a typing
    /// session is one undo step (§4.4). Default 1000.
    pub action_idle_ms: i64,
    /// The largest update a flush writes inline. The RFC carries anything above 64 KiB as a blob
    /// (D18); until that lands, updates up to this go inline and a larger one is refused.
    /// Default 768 KiB, under the room's 1 MiB frame cap.
    pub inline_max: usize,
}

impl Default for Pacing {
    fn default() -> Self {
        Pacing {
            idle_ms: 300,
            max_ms: 1000,
            action_idle_ms: 1000,
            inline_max: 768 * 1024,
        }
    }
}

/// One action: 16 bytes on the wire (event key 10), 32 hex characters as text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ActionId(pub Id16);

impl ActionId {
    /// A fresh random id.
    pub fn fresh() -> ActionId {
        ActionId(crate::random::bytes())
    }

    pub fn to_hex(&self) -> String {
        to_hex(&self.0)
    }

    pub fn parse_hex(s: &str) -> Option<ActionId> {
        from_hex(s).ok()?.try_into().ok().map(ActionId)
    }
}

impl fmt::Display for ActionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

/// What `revert` undoes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Action(ActionId),
}

/// A doc column: the table, the column, and the adapter id it declares.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DocColumn {
    pub table: String,
    pub column: String,
    pub adapter: String,
}

impl DocColumn {
    /// The column `table.column`, backed by `adapter`.
    pub fn new<A: DocumentAdapter>(
        table: impl Into<String>,
        column: impl Into<String>,
        adapter: &A,
    ) -> Self {
        DocColumn {
            table: table.into(),
            column: column.into(),
            adapter: adapter.id().to_owned(),
        }
    }

    /// The document this column holds for row `key`.
    pub fn address(&self, key: impl Into<String>) -> DocAddress {
        DocAddress {
            table: self.table.clone(),
            key: key.into(),
            column: self.column.clone(),
        }
    }
}

/// `"current"` when every update the log holds for the document is in it, `"behind"` when some
/// wait on bytes (a blob) or on dependencies not yet held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocStatus {
    Current,
    Behind,
}

impl DocStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            DocStatus::Current => "current",
            DocStatus::Behind => "behind",
        }
    }
}

/// Why a document operation did not happen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocError {
    Load(LoadError),
    Adapter(UpdateRejected),
    Mutate(MutateError),
    Store(StoreError),
    /// The address is not open here.
    NotOpen,
    /// The log holds the document under another adapter than the column names.
    WrongAdapter {
        held: String,
        asked: String,
    },
    /// A flush larger than [`Pacing::inline_max`]; the edits stay in the document.
    TooLarge {
        size: usize,
        max: usize,
    },
    /// `begin_action` while one is open, or undo/redo inside one.
    ActionOpen,
    /// `end_action` with none open.
    NoAction,
}

impl fmt::Display for DocError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DocError::Load(e) => write!(f, "{e}"),
            DocError::Adapter(e) => write!(f, "{e}"),
            DocError::Mutate(e) => write!(f, "{e}"),
            DocError::Store(e) => write!(f, "{e}"),
            DocError::NotOpen => write!(f, "the document is not open"),
            DocError::WrongAdapter { held, asked } => {
                write!(f, "the document is held as {held}, not {asked}")
            }
            DocError::TooLarge { size, max } => {
                write!(
                    f,
                    "a flush of {size} bytes is over the inline limit of {max}"
                )
            }
            DocError::ActionOpen => write!(f, "an action is open"),
            DocError::NoAction => write!(f, "no action is open"),
        }
    }
}

impl std::error::Error for DocError {}

impl From<LoadError> for DocError {
    fn from(e: LoadError) -> Self {
        DocError::Load(e)
    }
}
impl From<UpdateRejected> for DocError {
    fn from(e: UpdateRejected) -> Self {
        DocError::Adapter(e)
    }
}
impl From<MutateError> for DocError {
    fn from(e: MutateError) -> Self {
        DocError::Mutate(e)
    }
}
impl From<StoreError> for DocError {
    fn from(e: StoreError) -> Self {
        DocError::Store(e)
    }
}

/// A document, shared between every opener of one address.
pub type SharedDoc = Arc<Mutex<AnyDoc>>;

fn lock(doc: &SharedDoc) -> MutexGuard<'_, AnyDoc> {
    doc.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The library's own document, borrowed: `DocMut<LoroDoc>` derefs to `LoroDoc`.
pub struct DocMut<'a, D> {
    guard: MutexGuard<'a, AnyDoc>,
    _doc: PhantomData<D>,
}

impl<'a, D: 'static> DocMut<'a, D> {
    /// `None` when the document is not a `D`.
    pub fn new(guard: MutexGuard<'a, AnyDoc>) -> Option<DocMut<'a, D>> {
        guard.downcast_ref::<D>()?;
        Some(DocMut {
            guard,
            _doc: PhantomData,
        })
    }
}

impl<D: 'static> Deref for DocMut<'_, D> {
    type Target = D;
    fn deref(&self) -> &D {
        self.guard
            .downcast_ref::<D>()
            .expect("checked at DocMut::new")
    }
}

impl<D: 'static> DerefMut for DocMut<'_, D> {
    fn deref_mut(&mut self) -> &mut D {
        self.guard
            .downcast_mut::<D>()
            .expect("checked at DocMut::new")
    }
}

struct OpenDoc {
    adapter: Arc<dyn DynDocumentAdapter>,
    doc: SharedDoc,
    partition: Option<PartitionKey>,
    lineage: Option<Id16>,
    flushed: Vec<u8>,
    /// Bumped by the adapter's local-commit watch; `seen` is how far the pacing has looked.
    commits: Arc<AtomicU64>,
    seen: u64,
    first_dirty: Option<i64>,
    last_dirty: Option<i64>,
    status: DocStatus,
    _watch: Subscription,
}

fn watch(
    adapter: &Arc<dyn DynDocumentAdapter>,
    doc: &AnyDoc,
    commits: &Arc<AtomicU64>,
) -> Result<Subscription, UpdateRejected> {
    let commits = commits.clone();
    adapter.watch_local(
        doc,
        Box::new(move || {
            commits.fetch_add(1, Ordering::Relaxed);
        }),
    )
}

/// This device's own undo and redo stacks of actions that touched a document, rebuilt from the
/// log at open (own events in sequence order) and kept by the same rule after: an action that
/// compensates the top of one stack moves it to the other; any other action clears redo.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UndoStacks {
    pub undo: Vec<ActionId>,
    pub redo: Vec<ActionId>,
    noted: BTreeSet<ActionId>,
}

impl UndoStacks {
    /// The first doc-bearing event of `action` was written, compensating `undo_of` if set.
    pub fn note(&mut self, action: ActionId, undo_of: Option<ActionId>) {
        if !self.noted.insert(action) {
            return;
        }
        match undo_of {
            Some(x) if self.undo.last() == Some(&x) => {
                self.undo.pop();
                self.redo.push(action);
            }
            Some(x) if self.redo.last() == Some(&x) => {
                self.redo.pop();
                self.undo.push(action);
            }
            _ => {
                self.undo.push(action);
                self.redo.clear();
            }
        }
    }

    /// The stacks the log says `peer` left.
    pub fn from_log<'a>(peer: &PeerId, events: impl IntoIterator<Item = &'a StoredEvent>) -> Self {
        let mut stacks = UndoStacks::default();
        let mut own: Vec<&StoredEvent> = events
            .into_iter()
            .filter(|e| &e.event.peer_id == peer)
            .collect();
        own.sort_by_key(|e| e.event.seq_num);
        for e in own {
            let has_doc = e.event.changes.iter().any(|c| matches!(c, Change::Doc(_)));
            if let (true, Some(action)) = (has_doc, e.event.action) {
                stacks.note(ActionId(action), e.event.undo_of.map(ActionId));
            }
        }
        stacks
    }
}

/// What a remote fold did to the open documents.
#[derive(Debug, Default)]
pub struct Applied {
    /// Own entries written first (pending local edits flushed before the peer's updates).
    pub written: Vec<StoredEvent>,
    /// Open documents whose visible state moved.
    pub changed: Vec<DocAddress>,
}

/// What an undo, redo or revert wrote.
#[derive(Debug, Default)]
pub struct Reverted {
    /// The action compensated, when there was one to compensate.
    pub undone: Option<ActionId>,
    /// The new action the compensation was written in; `None` when nothing remained to undo.
    pub action: Option<ActionId>,
    /// Every entry written, pending flushes first. Hand each to the links.
    pub written: Vec<StoredEvent>,
    pub changed: Vec<DocAddress>,
    /// Row changes in the action, which this slice does not compensate yet.
    pub rows_skipped: usize,
}

/// One document an action wrote: its column, partition and updates, in log order.
struct ActionDoc {
    column: DocColumn,
    partition: Option<PartitionKey>,
    updates: Vec<Vec<u8>>,
}

struct Burst {
    action: ActionId,
    doc: DocAddress,
    last_flush_ms: i64,
}

/// The open documents of one device.
pub struct DocSet {
    adapters: Adapters,
    replica: u64,
    pacing: Pacing,
    open: BTreeMap<DocAddress, OpenDoc>,
    explicit: Option<ActionId>,
    burst: Option<Burst>,
    stacks: UndoStacks,
}

impl fmt::Debug for DocSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocSet")
            .field("adapters", &self.adapters)
            .field("replica", &self.replica)
            .field("open", &self.open.keys().collect::<Vec<_>>())
            .field("explicit", &self.explicit)
            .field("stacks", &self.stacks)
            .finish_non_exhaustive()
    }
}

impl DocSet {
    /// An empty set writing as `replica`, with the undo stacks the engine's log implies.
    pub fn new(engine: &Engine, adapters: Adapters, replica: u64, pacing: Pacing) -> Self {
        let stacks = engine
            .all_events()
            .map(|all| UndoStacks::from_log(engine.peer_id(), all.iter()))
            .unwrap_or_default();
        DocSet {
            adapters,
            replica,
            pacing,
            open: BTreeMap::new(),
            explicit: None,
            burst: None,
            stacks,
        }
    }

    pub fn adapters(&self) -> &Adapters {
        &self.adapters
    }

    pub fn replica(&self) -> u64 {
        self.replica
    }

    pub fn pacing(&self) -> Pacing {
        self.pacing
    }

    pub fn stacks(&self) -> &UndoStacks {
        &self.stacks
    }

    pub fn is_open(&self, doc: &DocAddress) -> bool {
        self.open.contains_key(doc)
    }

    pub fn open_docs(&self) -> impl Iterator<Item = &DocAddress> {
        self.open.keys()
    }

    /// Opens (or shares) the document `column` holds for row `key`: the column's log replayed on
    /// the winning lineage, or the empty document when the log has nothing for it yet.
    pub fn open(
        &mut self,
        engine: &Engine,
        column: &DocColumn,
        partition: Option<PartitionKey>,
        key: &str,
    ) -> Result<DocAddress, DocError> {
        let addr = column.address(key);
        if self.open.contains_key(&addr) {
            return Ok(addr);
        }
        let adapter = self.adapters.get(&column.adapter).cloned().ok_or_else(|| {
            LoadError::AdapterMissing {
                adapter: column.adapter.clone(),
            }
        })?;
        let (doc, lineage, status) =
            match docs::load(engine, &self.adapters, &addr, None, self.replica) {
                Ok(loaded) => {
                    if loaded.adapter.id() != column.adapter {
                        return Err(DocError::WrongAdapter {
                            held: loaded.adapter.id().to_owned(),
                            asked: column.adapter.clone(),
                        });
                    }
                    let status = if loaded.is_current() {
                        DocStatus::Current
                    } else {
                        DocStatus::Behind
                    };
                    (loaded.doc, loaded.lineage, status)
                }
                Err(LoadError::UnknownDocument) => (
                    adapter.open(None, self.replica)?,
                    lineage_of(engine.state().record(&addr.table, &addr.key), &addr.column),
                    DocStatus::Current,
                ),
                Err(e) => return Err(e.into()),
            };
        let flushed = adapter.version(&doc)?;
        let commits = Arc::new(AtomicU64::new(0));
        let watch = watch(&adapter, &doc, &commits)?;
        self.open.insert(
            addr.clone(),
            OpenDoc {
                adapter,
                doc: Arc::new(Mutex::new(doc)),
                partition,
                lineage,
                flushed,
                commits,
                seen: 0,
                first_dirty: None,
                last_dirty: None,
                status,
                _watch: watch,
            },
        );
        Ok(addr)
    }

    /// The shared document at `doc`.
    pub fn shared(&self, doc: &DocAddress) -> Option<SharedDoc> {
        self.open.get(doc).map(|o| o.doc.clone())
    }

    /// The document at `doc` as the library's type, locked for editing. `None` when it is not
    /// open or not a `D`.
    pub fn doc<D: 'static>(&self, doc: &DocAddress) -> Option<DocMut<'_, D>> {
        DocMut::new(lock(&self.open.get(doc)?.doc))
    }

    pub fn status(&self, doc: &DocAddress) -> Option<DocStatus> {
        self.open.get(doc).map(|o| o.status)
    }

    /// Flushes and forgets the document.
    pub fn close(
        &mut self,
        engine: &mut Engine,
        doc: &DocAddress,
        now: i64,
    ) -> Result<Vec<StoredEvent>, DocError> {
        let written = self.flush(engine, doc, now)?.into_iter().collect();
        self.open.remove(doc);
        Ok(written)
    }

    /// Notes the local commits made since the last look, stamping the burst with `now`.
    pub fn observe(&mut self, now: i64) {
        for od in self.open.values_mut() {
            let commits = od.commits.load(Ordering::Relaxed);
            if commits != od.seen {
                od.seen = commits;
                od.first_dirty.get_or_insert(now);
                od.last_dirty = Some(now);
            }
        }
    }

    /// When the next paced flush is due, if anything waits.
    pub fn next_deadline_ms(&self) -> Option<i64> {
        self.open
            .values()
            .filter_map(|od| {
                let (first, last) = (od.first_dirty?, od.last_dirty?);
                Some((last + self.pacing.idle_ms).min(first + self.pacing.max_ms))
            })
            .min()
    }

    /// Flushes every document whose burst is due at `now` (§5.4).
    pub fn flush_due(
        &mut self,
        engine: &mut Engine,
        now: i64,
    ) -> Result<Vec<StoredEvent>, DocError> {
        self.observe(now);
        let due: Vec<DocAddress> = self
            .open
            .iter()
            .filter(|(_, od)| match (od.first_dirty, od.last_dirty) {
                (Some(first), Some(last)) => {
                    now >= last + self.pacing.idle_ms || now >= first + self.pacing.max_ms
                }
                _ => false,
            })
            .map(|(addr, _)| addr.clone())
            .collect();
        let mut written = Vec::new();
        for addr in due {
            written.extend(self.flush(engine, &addr, now)?);
        }
        Ok(written)
    }

    /// Flushes every open document now, whatever the pacing says.
    pub fn flush_all(
        &mut self,
        engine: &mut Engine,
        now: i64,
    ) -> Result<Vec<StoredEvent>, DocError> {
        self.observe(now);
        let addrs: Vec<DocAddress> = self.open.keys().cloned().collect();
        let mut written = Vec::new();
        for addr in addrs {
            written.extend(self.flush(engine, &addr, now)?);
        }
        Ok(written)
    }

    /// Writes everything `doc` holds beyond its flushed version as one doc change, in the open
    /// action or the document's current burst.
    pub fn flush(
        &mut self,
        engine: &mut Engine,
        doc: &DocAddress,
        now: i64,
    ) -> Result<Option<StoredEvent>, DocError> {
        let od = self.open.get_mut(doc).ok_or(DocError::NotOpen)?;
        let (bytes, version) = {
            let guard = lock(&od.doc);
            let bytes = od.adapter.updates_since(&guard, &od.flushed)?;
            (bytes, od.adapter.version(&guard)?)
        };
        let burst_start = od.first_dirty.unwrap_or(now);
        od.seen = od.commits.load(Ordering::Relaxed);
        od.first_dirty = None;
        od.last_dirty = None;
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        if bytes.len() > self.pacing.inline_max {
            return Err(DocError::TooLarge {
                size: bytes.len(),
                max: self.pacing.inline_max,
            });
        }
        let change = Change::Doc(DocChange {
            table: doc.table.clone(),
            key: doc.key.clone(),
            column: doc.column.clone(),
            adapter: od.adapter.id().to_owned(),
            lineage: od.lineage,
            update: DocUpdate::Bytes(bytes),
            genesis: false,
            legacy: false,
            rule: None,
            parent: None,
            settles: None,
        });
        let partition = od.partition.clone();
        let action = self.action_for_flush(doc, burst_start, now);
        let written =
            engine.mutate_with(DOC_PROCEDURE, vec![change], partition, Some(action.0), None)?;
        if let Some(od) = self.open.get_mut(doc) {
            od.flushed = version;
        }
        self.stacks.note(action, None);
        Ok(Some(written.entry))
    }

    fn action_for_flush(&mut self, doc: &DocAddress, burst_start: i64, now: i64) -> ActionId {
        if let Some(action) = self.explicit {
            return action;
        }
        if let Some(b) = self.burst.as_mut()
            && &b.doc == doc
            && burst_start - b.last_flush_ms <= self.pacing.action_idle_ms
        {
            b.last_flush_ms = now;
            return b.action;
        }
        let action = ActionId::fresh();
        self.burst = Some(Burst {
            action,
            doc: doc.clone(),
            last_flush_ms: now,
        });
        action
    }

    /// Applies a fold's peer updates to the open documents they touch: pending local edits are
    /// flushed first, a lineage that stopped winning reloads the document, and the flushed
    /// version moves to the document's whole version after.
    pub fn on_fold(
        &mut self,
        engine: &mut Engine,
        batch: &FoldBatch,
        now: i64,
    ) -> Result<Applied, DocError> {
        let mut out = Applied::default();
        if batch.source != FoldSource::Remote || batch.docs.is_empty() {
            return Ok(out);
        }
        let me = engine.peer_id().clone();
        let mut touched: BTreeMap<DocAddress, Vec<&DocLogEntry>> = BTreeMap::new();
        for a in &batch.docs {
            if self.open.contains_key(&a.entry.doc) && a.entry.author != me {
                touched
                    .entry(a.entry.doc.clone())
                    .or_default()
                    .push(&a.entry);
            }
        }
        for (addr, entries) in touched {
            out.written.extend(self.flush(engine, &addr, now)?);
            let winner = lineage_of(engine.state().record(&addr.table, &addr.key), &addr.column);
            let od = self.open.get_mut(&addr).ok_or(DocError::NotOpen)?;
            if winner != od.lineage {
                // a replace won: the document is the new lineage's, built again from the log
                let loaded = docs::load(engine, &self.adapters, &addr, None, self.replica)?;
                od._watch = watch(&od.adapter, &loaded.doc, &od.commits)?;
                od.status = if loaded.is_current() {
                    DocStatus::Current
                } else {
                    DocStatus::Behind
                };
                od.lineage = loaded.lineage;
                od.flushed = od.adapter.version(&loaded.doc)?;
                *lock(&od.doc) = loaded.doc;
                od.seen = od.commits.load(Ordering::Relaxed);
                out.changed.push(addr);
                continue;
            }
            let mut updates: Vec<Vec<u8>> = Vec::new();
            let mut behind = false;
            for entry in entries {
                if entry.lineage != od.lineage {
                    continue;
                }
                let change = engine
                    .event(&entry.author, entry.seq)?
                    .and_then(|e| e.event.changes.into_iter().nth(entry.index as usize));
                match change {
                    Some(Change::Doc(DocChange {
                        update: DocUpdate::Bytes(b),
                        ..
                    })) => updates.push(b),
                    _ => behind = true,
                }
            }
            let guard = lock(&od.doc);
            let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
            let applied = match od.adapter.apply(&guard, &refs) {
                Ok(a) => a,
                // one bad update must not sink the rest
                Err(_) => {
                    let mut all = docs::Applied::default();
                    for u in &refs {
                        if let Ok(a) = od.adapter.apply(&guard, &[u]) {
                            all.changed |= a.changed;
                            all.pending |= a.pending;
                        }
                    }
                    all
                }
            };
            od.flushed = od.adapter.version(&guard)?;
            drop(guard);
            od.seen = od.commits.load(Ordering::Relaxed);
            od.status = if behind || applied.pending {
                DocStatus::Behind
            } else {
                DocStatus::Current
            };
            if applied.changed {
                out.changed.push(addr);
            }
        }
        Ok(out)
    }

    /// The action open, if any: row writes and flushes join it.
    pub fn current_action(&self) -> Option<ActionId> {
        self.explicit
    }

    /// Opens an action. Edits made before it are flushed first, so they stay out of it.
    pub fn begin_action(
        &mut self,
        engine: &mut Engine,
        now: i64,
    ) -> Result<(ActionId, Vec<StoredEvent>), DocError> {
        if self.explicit.is_some() {
            return Err(DocError::ActionOpen);
        }
        let written = self.flush_all(engine, now)?;
        let action = ActionId::fresh();
        self.explicit = Some(action);
        self.burst = None;
        Ok((action, written))
    }

    /// Closes the open action, flushing every edit made in it into it.
    pub fn end_action(
        &mut self,
        engine: &mut Engine,
        now: i64,
    ) -> Result<(ActionId, Vec<StoredEvent>), DocError> {
        let action = self.explicit.ok_or(DocError::NoAction)?;
        let written = self.flush_all(engine, now)?;
        self.explicit = None;
        self.burst = None;
        Ok((action, written))
    }

    /// A row write, in the open action if there is one.
    pub fn mutate(
        &mut self,
        engine: &mut Engine,
        procedure: &str,
        changes: Vec<Change>,
        partition: Option<PartitionKey>,
    ) -> Result<StoredEvent, DocError> {
        let action = self.explicit.map(|a| a.0);
        Ok(engine
            .mutate_with(procedure, changes, partition, action, None)?
            .entry)
    }

    /// Undoes this device's latest document action that is still undone-able.
    pub fn undo(&mut self, engine: &mut Engine, now: i64) -> Result<Reverted, DocError> {
        self.step(engine, now, true)
    }

    /// Redoes the action the latest undo compensated.
    pub fn redo(&mut self, engine: &mut Engine, now: i64) -> Result<Reverted, DocError> {
        self.step(engine, now, false)
    }

    fn step(&mut self, engine: &mut Engine, now: i64, undo: bool) -> Result<Reverted, DocError> {
        if self.explicit.is_some() {
            return Err(DocError::ActionOpen);
        }
        let flushed = self.flush_all(engine, now)?;
        let top = if undo {
            self.stacks.undo.last()
        } else {
            self.stacks.redo.last()
        };
        let Some(top) = top.copied() else {
            return Ok(Reverted {
                written: flushed,
                ..Reverted::default()
            });
        };
        let mut reverted = self.revert(engine, Target::Action(top), now)?;
        if reverted.action.is_none() {
            // nothing of it remains to compensate: it leaves the stack without a step
            let stack = if undo {
                &mut self.stacks.undo
            } else {
                &mut self.stacks.redo
            };
            stack.pop();
        }
        let mut written = flushed;
        written.append(&mut reverted.written);
        reverted.written = written;
        Ok(reverted)
    }

    /// One compensating event per partition the action wrote documents in, in a new action with
    /// `undo_of` = the action (§9). Concurrent and later edits by others stay; row changes in the
    /// action are counted, not compensated, in this slice.
    pub fn revert(
        &mut self,
        engine: &mut Engine,
        target: Target,
        now: i64,
    ) -> Result<Reverted, DocError> {
        let Target::Action(undone) = target;
        let mut out = Reverted {
            undone: Some(undone),
            ..Reverted::default()
        };
        // the action's doc updates by document, in log order
        let mut by_doc: BTreeMap<DocAddress, ActionDoc> = BTreeMap::new();
        for stored in engine.all_events()? {
            let event = stored.event;
            if event.action != Some(undone.0) {
                continue;
            }
            for change in event.changes {
                let Change::Doc(d) = change else {
                    out.rows_skipped += 1;
                    continue;
                };
                let addr = DocAddress {
                    table: d.table.clone(),
                    key: d.key.clone(),
                    column: d.column.clone(),
                };
                let winner =
                    lineage_of(engine.state().record(&addr.table, &addr.key), &addr.column);
                if d.lineage != winner {
                    continue; // an orphaned lineage's update has nothing on screen to undo
                }
                let DocUpdate::Bytes(bytes) = d.update else {
                    return Err(UpdateRejected {
                        adapter: d.adapter,
                        message: "the action has a blob-carried update, which this slice does \
                                  not fetch"
                            .into(),
                    }
                    .into());
                };
                let column = DocColumn {
                    table: d.table,
                    column: d.column,
                    adapter: d.adapter,
                };
                by_doc
                    .entry(addr)
                    .or_insert_with(|| ActionDoc {
                        column,
                        partition: event.partition.clone(),
                        updates: Vec::new(),
                    })
                    .updates
                    .push(bytes);
            }
        }

        let mut by_partition: BTreeMap<Option<PartitionKey>, Vec<Change>> = BTreeMap::new();
        for (
            addr,
            ActionDoc {
                column,
                partition,
                updates,
            },
        ) in by_doc
        {
            self.open(engine, &column, partition.clone(), &addr.key)?;
            out.written.extend(self.flush(engine, &addr, now)?);
            let od = self.open.get_mut(&addr).ok_or(DocError::NotOpen)?;
            let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
            let compensation = {
                let guard = lock(&od.doc);
                // an action is undone where it happened: the document holds every op of it
                // (importing what it lacks is idempotent), or the adapter refuses
                od.adapter.apply(&guard, &refs)?;
                // made as a fresh replica, as the TypeScript's `deps.fresh()`: the compensation
                // is built on a fork at the action's version, where this replica's own later
                // counters would collide
                let fresh = replica_id(
                    &engine.identity().public_key(),
                    &crate::random::bytes::<16>(),
                );
                let compensation = od.adapter.compensate(&guard, &refs, fresh)?;
                if let Some(bytes) = &compensation {
                    od.adapter.apply(&guard, &[bytes])?;
                }
                // the compensation is written below, as itself: it is flushed already (and
                // whatever of the action this document lacked came from the log, not from here)
                od.flushed = od.adapter.version(&guard)?;
                compensation
            };
            od.seen = od.commits.load(Ordering::Relaxed);
            od.first_dirty = None;
            od.last_dirty = None;
            if let Some(bytes) = compensation {
                by_partition
                    .entry(od.partition.clone().or(partition))
                    .or_default()
                    .push(Change::Doc(DocChange {
                        table: addr.table.clone(),
                        key: addr.key.clone(),
                        column: addr.column.clone(),
                        adapter: column.adapter,
                        lineage: od.lineage,
                        update: DocUpdate::Bytes(bytes),
                        genesis: false,
                        legacy: false,
                        rule: None,
                        parent: None,
                        settles: None,
                    }));
                out.changed.push(addr);
            }
        }
        if by_partition.is_empty() {
            return Ok(out);
        }
        let action = ActionId::fresh();
        for (partition, changes) in by_partition {
            let written = engine.mutate_with(
                UNDO_PROCEDURE,
                changes,
                partition,
                Some(action.0),
                Some(undone.0),
            )?;
            out.written.push(written.entry);
        }
        self.stacks.note(action, Some(undone));
        self.burst = None;
        out.action = Some(action);
        Ok(out)
    }
}
