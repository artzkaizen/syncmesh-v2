//! The document-adapter SPI (RFC-0023 §2.8): what syncmesh needs from a CRDT library to carry and
//! store its documents, mirroring `DocumentAdapter` in `@syncmesh/docs`.
//!
//! Beside the contract: its object-safe erasure ([`DynDocumentAdapter`]), the registry a device
//! holds ([`Adapters`], RFC-0023 §4.5), and the loader that turns the doc log into an open
//! document ([`load`]). Syncmesh never reads update bytes itself. The fold appends doc changes to
//! the log whether or not an adapter is here (`doc_log`); an adapter only runs when a document is
//! opened or materialised, after the fold. That is why the registry's one job inside the engine
//! is to say which ids it holds ([`Adapters::ids`] → [`crate::EngineOptions::doc_adapters`]).

use std::any::Any;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use sha2::{Digest, Sha256};

use crate::doc_log::{DocAddress, DocEntryState};
use crate::doc_rules::DerivedColumns;
use crate::engine::Engine;
use crate::store::StoreError;
use syncmesh_core::doc::{DocUpdate, Id16, lineage_of};
use syncmesh_core::event::{Change, PeerId, SeqNum, SyncEvent};
use syncmesh_core::record::{CellValue, Row};

/// The bounds an adapter holds every document to (RFC-0023 §5.4, §8.2, §10). Exceeding one is a
/// value, never a crash.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocLimits {
    /// The largest update a flush exports or an import accepts (RFC-0023 §5.4's inline bound).
    pub max_update_bytes: usize,
    /// The largest snapshot a document may grow to; past it, edits are refused.
    pub max_snapshot_bytes: usize,
    /// Tail length at which a document is materialised and its log may be trimmed (§8.2).
    pub snapshot_every: usize,
    /// Tail bytes at which the same happens.
    pub snapshot_every_bytes: usize,
}

impl DocLimits {
    /// RFC-0023's numbers: 64 KiB inline, 200 updates or 256 KiB of tail, 16 MiB of document.
    pub const DEFAULT: DocLimits = DocLimits {
        max_update_bytes: 64 * 1024,
        max_snapshot_bytes: 16 * 1024 * 1024,
        snapshot_every: 200,
        snapshot_every_bytes: 256 * 1024,
    };
}

impl Default for DocLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// The adapter refused: bytes it could not take — malformed, oversized, or from another library —
/// or a document it could not export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateRejected {
    pub adapter: String,
    pub message: String,
}

impl std::fmt::Display for UpdateRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.adapter, self.message)
    }
}

impl std::error::Error for UpdateRejected {}

/// A CRDT library behind syncmesh's document columns (RFC-0023 §2.8). [`Doc`](Self::Doc) is the
/// library's own document, handed to the app untouched; nothing here edits it.
///
/// Every method is total on foreign bytes: they come back as [`UpdateRejected`], never as a
/// panic. Two runtimes implementing one adapter id write one `version` for one history, byte for
/// byte on every target. Their `snapshot` and `since` outputs agree as documents: imported into a
/// fresh replica, they land on the same `version` and value; byte for byte only between builds of
/// one word size (`conformance/loro-vectors.json` for `loro@1`).
pub trait DocumentAdapter {
    type Doc;

    /// The adapter id, `name@major` (`loro@1`); the major is the compatibility contract (§10).
    fn id(&self) -> &str;
    fn limits(&self) -> DocLimits;
    /// An empty document whose own operations are attributed to `replica` (see [`replica_id`]).
    fn create(&self, replica: u64) -> Self::Doc;
    /// Imports updates or snapshots, in any order and any number of times. `true` when it changed
    /// the document.
    fn apply(&self, doc: &Self::Doc, updates: &[&[u8]]) -> Result<bool, UpdateRejected>;
    /// Whether imported operations wait on others the document has not seen. A snapshot leaves
    /// them out, so a document with any is never materialised.
    fn pending(&self, doc: &Self::Doc) -> bool;
    /// The whole document as one importable snapshot; a library that cannot encode it answers
    /// [`UpdateRejected`], never a panic.
    fn snapshot(&self, doc: &Self::Doc) -> Result<Vec<u8>, UpdateRejected>;
    /// The document's version, in the adapter's canonical encoding; what `since` reads back.
    fn version(&self, doc: &Self::Doc) -> Vec<u8>;
    /// One update holding every operation the document has past `version`.
    fn since(&self, doc: &Self::Doc, version: &[u8]) -> Result<Vec<u8>, UpdateRejected>;
    /// One update, made as `replica`, that takes back what `updates` did to `doc` — the undo of a
    /// write (RFC-0023 §9). `doc` holds `updates` and whatever was written after them; the
    /// compensation is made against the document as `updates` left it and merges with everything
    /// since as a concurrent edit would, so later edits by anyone stand. `None` when nothing of
    /// `updates` still shows in `doc`. Compensating a compensation is redo.
    fn compensate(
        &self,
        doc: &Self::Doc,
        updates: &[&[u8]],
        replica: u64,
    ) -> Result<Option<Vec<u8>>, UpdateRejected>;
    /// A snapshot whose history below `floor` (a [`version`](Self::version), the causally stable
    /// cut) may be dropped. The default keeps the full history, which is always correct.
    fn shallow_snapshot(&self, doc: &Self::Doc, floor: &[u8]) -> Result<Vec<u8>, UpdateRejected> {
        let _ = floor;
        self.snapshot(doc)
    }
    /// Calls `notify` after every local commit to `doc`, until the [`Subscription`] is dropped:
    /// what paces a flush. The default watches nothing, so only explicit flushes leave.
    fn watch_local(&self, doc: &Self::Doc, notify: Box<dyn Fn() + Send + Sync>) -> Subscription {
        let _ = (doc, notify);
        Subscription::none()
    }
}

/// What an [`DynDocumentAdapter::apply`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Applied {
    /// The document moved.
    pub changed: bool,
    /// Some imported operations wait on others not yet held (see [`DocumentAdapter::pending`]).
    pub pending: bool,
}

/// A local-commit watch. Dropping it stops the notifications.
#[must_use]
pub struct Subscription {
    _guard: Option<Box<dyn Any + Send>>,
}

impl Subscription {
    /// Keeps `guard` alive for as long as the subscription is; dropping it unsubscribes.
    pub fn new(guard: impl Any + Send) -> Subscription {
        Subscription {
            _guard: Some(Box::new(guard)),
        }
    }

    /// A subscription that watches nothing.
    pub fn none() -> Subscription {
        Subscription { _guard: None }
    }
}

impl fmt::Debug for Subscription {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Subscription").finish_non_exhaustive()
    }
}

const REPLICA_DOMAIN: &[u8] = b"syncmesh/doc-replica";

/// The replica a document handle edits as: `sha256("syncmesh/doc-replica" ‖ peer ‖ nonce)`, first
/// eight bytes big-endian, top bit cleared. A fresh nonce per open keeps two handles of one device
/// off one replica (RFC-0023 §13).
pub fn replica_id(peer: &[u8; 32], nonce: &[u8]) -> u64 {
    let hash = Sha256::new()
        .chain_update(REPLICA_DOMAIN)
        .chain_update(peer)
        .chain_update(nonce)
        .finalize();
    let mut head = [0u8; 8];
    head.copy_from_slice(&hash[..8]);
    u64::from_be_bytes(head) & (u64::MAX >> 1)
}

/// One document column as the manifest's shareable half carries it (RFC-0023 §4.1):
/// `{ "column": "content", "doc": "loro@1", "derive": ["title", "wordCount"] }`. The TypeScript
/// schema writes it (`JSON.stringify(schema.docs.get(table))`); the derive functions themselves
/// never leave the runtime that declared them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocColumnEntry {
    pub column: String,
    /// The adapter id, `name@major`.
    pub doc: String,
    /// The columns derived from this one, in declaration order.
    pub derive: Vec<String>,
}

/// Per table, the columns its manifest entries derive: what [`crate::EngineOptions::derived`] takes
/// so the engine refuses a local write naming one.
///
/// # Examples
///
/// ```
/// use syncmesh_client::docs::{DocColumnEntry, derived_columns};
///
/// let manifest = r#"[{ "column": "content", "doc": "loro@1", "derive": ["title"] }]"#;
/// let entries = DocColumnEntry::parse_list(manifest).unwrap();
/// let derived = derived_columns([("notes", entries.as_slice())]);
/// assert!(derived["notes"].contains("title"));
/// ```
pub fn derived_columns<'a>(
    tables: impl IntoIterator<Item = (&'a str, &'a [DocColumnEntry])>,
) -> DerivedColumns {
    tables
        .into_iter()
        .map(|(table, entries)| {
            let columns = entries
                .iter()
                .flat_map(|e| e.derive.iter().cloned())
                .collect();
            (table.to_owned(), columns)
        })
        .collect()
}

impl DocColumnEntry {
    /// Reads one table's entries from the manifest's JSON: an array of
    /// `{ column, doc, derive }` objects. Anything else is [`InvalidDerive`].
    pub fn parse_list(json: &str) -> Result<Vec<DocColumnEntry>, InvalidDerive> {
        let refuse = |message: &str| InvalidDerive {
            column: String::new(),
            message: format!("manifest: {message}"),
        };
        let value: serde_json::Value =
            serde_json::from_str(json).map_err(|e| refuse(&e.to_string()))?;
        let entries = value.as_array().ok_or_else(|| refuse("not an array"))?;
        entries
            .iter()
            .map(|entry| {
                let text = |key: &str| {
                    entry
                        .get(key)
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                        .ok_or_else(|| refuse(&format!("`{key}` is not text")))
                };
                let derive = entry
                    .get("derive")
                    .and_then(serde_json::Value::as_array)
                    .ok_or_else(|| refuse("`derive` is not a list"))?
                    .iter()
                    .map(|name| {
                        name.as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| refuse("a derived column is not text"))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(DocColumnEntry {
                    column: text("column")?,
                    doc: text("doc")?,
                    derive,
                })
            })
            .collect()
    }
}

/// A derive declaration that does not fit the manifest, or a manifest that cannot be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidDerive {
    pub column: String,
    pub message: String,
}

impl std::fmt::Display for InvalidDerive {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for InvalidDerive {}

/// A derive closure panicked. The document is unharmed; the derived column keeps its last value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeriveFailed {
    pub column: String,
    pub message: String,
}

impl std::fmt::Display for DeriveFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DeriveFailed {}

type DeriveFn<D> = Box<dyn Fn(&D) -> CellValue + Send + Sync>;

/// The derived columns of one document column, as a Rust app declares them (RFC-0023 §16.4,
/// §16.8): a builder over the manifest's names, no macro. Every replica computes its own values
/// from its own document; they are written to the local row only, never sent as cells.
///
/// # Examples
///
/// ```
/// use syncmesh_client::core::record::CellValue;
/// use syncmesh_client::docs::{Derive, DocColumnEntry};
///
/// let manifest = r#"[{ "column": "content", "doc": "loro@1", "derive": ["title"] }]"#;
/// let entry = &DocColumnEntry::parse_list(manifest).unwrap()[0];
/// let derive = Derive::<String>::new("notes", "content")
///     .with("title", |doc: &String| CellValue::text(doc.lines().next().unwrap_or("")));
/// derive.check(entry).unwrap();
/// let row = derive.compute(&"Q3 plan\nbody".to_owned()).unwrap();
/// assert_eq!(row.get("title"), Some(&CellValue::text("Q3 plan")));
/// ```
pub struct Derive<D> {
    table: String,
    column: String,
    targets: Vec<(String, DeriveFn<D>)>,
}

impl<D> Derive<D> {
    /// No derived columns yet, for the document column `column` of `table`.
    pub fn new(table: impl Into<String>, column: impl Into<String>) -> Self {
        Self {
            table: table.into(),
            column: column.into(),
            targets: Vec::new(),
        }
    }

    /// Declares how `target` is computed from the document.
    pub fn with(
        mut self,
        target: impl Into<String>,
        derive: impl Fn(&D) -> CellValue + Send + Sync + 'static,
    ) -> Self {
        self.targets.push((target.into(), Box::new(derive)));
        self
    }

    /// The derived columns this declares, in the order they were declared.
    pub fn columns(&self) -> impl Iterator<Item = &str> {
        self.targets.iter().map(|(name, _)| name.as_str())
    }

    /// Refuses a declaration that does not match the manifest's entry for this column: another
    /// column, a target the manifest does not derive, one it derives that has no closure here, or
    /// one declared twice. Two runtimes computing different column sets would disagree on rows.
    pub fn check(&self, entry: &DocColumnEntry) -> Result<(), InvalidDerive> {
        let at = |name: &str| format!("{}.{name}", self.table);
        let refuse = |name: &str, why: &str| {
            Err(InvalidDerive {
                column: at(name),
                message: format!("{}: {why}", at(name)),
            })
        };
        if entry.column != self.column {
            return refuse(
                &self.column,
                &format!("the manifest entry is for {}", entry.column),
            );
        }
        for (index, (name, _)) in self.targets.iter().enumerate() {
            if self.targets[..index].iter().any(|(other, _)| other == name) {
                return refuse(name, "derived twice");
            }
            if !entry.derive.contains(name) {
                return refuse(
                    name,
                    &format!("the manifest does not derive it from {}", self.column),
                );
            }
        }
        match entry
            .derive
            .iter()
            .find(|name| !self.targets.iter().any(|(target, _)| target == *name))
        {
            Some(missing) => refuse(
                missing,
                "the manifest derives it, and no closure computes it",
            ),
            None => Ok(()),
        }
    }

    /// Runs every closure over `doc`: the row's derived values. A closure that panics is
    /// [`DeriveFailed`], and nothing is half-computed.
    pub fn compute(&self, doc: &D) -> Result<Row, DeriveFailed> {
        self.targets
            .iter()
            .map(|(name, derive)| {
                catch_unwind(AssertUnwindSafe(|| derive(doc)))
                    .map(|value| (name.clone(), value))
                    .map_err(|_| DeriveFailed {
                        column: format!("{}.{name}", self.table),
                        message: format!("{}.{name}: the derive closure panicked", self.table),
                    })
            })
            .collect()
    }
}

/// An erased document: what [`DynDocumentAdapter`] opens and takes.
pub type AnyDoc = Box<dyn Any + Send>;

/// The object-safe erasure of [`DocumentAdapter`] the registry holds. A document of another
/// adapter's type is [`UpdateRejected`], never a panic.
pub trait DynDocumentAdapter: Send + Sync {
    fn id(&self) -> &str;
    fn limits(&self) -> DocLimits;
    /// An empty document (`snapshot` = `None`) or one opened from a snapshot, writing as `replica`.
    fn open(&self, snapshot: Option<&[u8]>, replica: u64) -> Result<AnyDoc, UpdateRejected>;
    fn apply(&self, doc: &AnyDoc, updates: &[&[u8]]) -> Result<Applied, UpdateRejected>;
    /// The whole document, or with `floor` a shallow snapshot that may drop history below it.
    fn snapshot(&self, doc: &AnyDoc, floor: Option<&[u8]>) -> Result<Vec<u8>, UpdateRejected>;
    fn version(&self, doc: &AnyDoc) -> Result<Vec<u8>, UpdateRejected>;
    /// Everything since `since`, or `None` when nothing is new — what a flush exports.
    fn updates_since(&self, doc: &AnyDoc, since: &[u8]) -> Result<Option<Vec<u8>>, UpdateRejected>;
    fn compensate(
        &self,
        doc: &AnyDoc,
        updates: &[&[u8]],
        replica: u64,
    ) -> Result<Option<Vec<u8>>, UpdateRejected>;
    fn watch_local(
        &self,
        doc: &AnyDoc,
        notify: Box<dyn Fn() + Send + Sync>,
    ) -> Result<Subscription, UpdateRejected>;
}

impl<A> DynDocumentAdapter for A
where
    A: DocumentAdapter + Send + Sync,
    A::Doc: Send + 'static,
{
    fn id(&self) -> &str {
        DocumentAdapter::id(self)
    }
    fn limits(&self) -> DocLimits {
        DocumentAdapter::limits(self)
    }
    fn open(&self, snapshot: Option<&[u8]>, replica: u64) -> Result<AnyDoc, UpdateRejected> {
        let doc = self.create(replica);
        if let Some(bytes) = snapshot {
            DocumentAdapter::apply(self, &doc, &[bytes])?;
        }
        Ok(Box::new(doc))
    }
    fn apply(&self, doc: &AnyDoc, updates: &[&[u8]]) -> Result<Applied, UpdateRejected> {
        let doc = typed::<A>(self, doc)?;
        let changed = DocumentAdapter::apply(self, doc, updates)?;
        Ok(Applied {
            changed,
            pending: self.pending(doc),
        })
    }
    fn snapshot(&self, doc: &AnyDoc, floor: Option<&[u8]>) -> Result<Vec<u8>, UpdateRejected> {
        let doc = typed::<A>(self, doc)?;
        match floor {
            Some(floor) => self.shallow_snapshot(doc, floor),
            None => DocumentAdapter::snapshot(self, doc),
        }
    }
    fn version(&self, doc: &AnyDoc) -> Result<Vec<u8>, UpdateRejected> {
        Ok(DocumentAdapter::version(self, typed::<A>(self, doc)?))
    }
    fn updates_since(&self, doc: &AnyDoc, since: &[u8]) -> Result<Option<Vec<u8>>, UpdateRejected> {
        let doc = typed::<A>(self, doc)?;
        // the export settles the library's open transaction, so the version is read after it
        let bytes = self.since(doc, since)?;
        Ok((DocumentAdapter::version(self, doc) != since).then_some(bytes))
    }
    fn compensate(
        &self,
        doc: &AnyDoc,
        updates: &[&[u8]],
        replica: u64,
    ) -> Result<Option<Vec<u8>>, UpdateRejected> {
        DocumentAdapter::compensate(self, typed::<A>(self, doc)?, updates, replica)
    }
    fn watch_local(
        &self,
        doc: &AnyDoc,
        notify: Box<dyn Fn() + Send + Sync>,
    ) -> Result<Subscription, UpdateRejected> {
        Ok(DocumentAdapter::watch_local(
            self,
            typed::<A>(self, doc)?,
            notify,
        ))
    }
}

fn typed<'a, A: DocumentAdapter>(adapter: &A, doc: &'a AnyDoc) -> Result<&'a A::Doc, UpdateRejected>
where
    A::Doc: 'static,
{
    doc.downcast_ref::<A::Doc>().ok_or_else(|| UpdateRejected {
        adapter: adapter.id().to_owned(),
        message: "a document of another adapter".to_owned(),
    })
}

/// The adapters a device holds, by id. `Adapters::new().with(LoroAdapter::default())`.
#[derive(Clone, Default)]
pub struct Adapters {
    by_id: BTreeMap<String, Arc<dyn DynDocumentAdapter>>,
}

impl fmt::Debug for Adapters {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.by_id.keys()).finish()
    }
}

impl Adapters {
    pub fn new() -> Adapters {
        Adapters::default()
    }

    /// Adds `adapter` under its id; a second adapter for one id replaces the first.
    pub fn with<A>(mut self, adapter: A) -> Adapters
    where
        A: DocumentAdapter + Send + Sync + 'static,
        A::Doc: Send + 'static,
    {
        self.by_id
            .insert(DocumentAdapter::id(&adapter).to_owned(), Arc::new(adapter));
        self
    }

    pub fn get(&self, id: &str) -> Option<&Arc<dyn DynDocumentAdapter>> {
        self.by_id.get(id)
    }

    pub fn has(&self, id: &str) -> bool {
        self.by_id.contains_key(id)
    }

    /// The ids held — what [`crate::EngineOptions::doc_adapters`] takes, so the fold labels a
    /// document's entries `tail` here and `adapter-missing` on a device without it.
    pub fn ids(&self) -> BTreeSet<String> {
        self.by_id.keys().cloned().collect()
    }
}

/// Why a document could not be loaded from the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadError {
    /// The log holds no head for this document, so its adapter is unknown.
    UnknownDocument,
    /// No adapter for the document's id is held here (`adapter-missing` mode, §10).
    AdapterMissing {
        adapter: String,
    },
    /// The column snapshot itself would not open.
    Snapshot(UpdateRejected),
    Store(StoreError),
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LoadError::UnknownDocument => write!(f, "no doc log for this document"),
            LoadError::AdapterMissing { adapter } => write!(f, "no adapter for {adapter}"),
            LoadError::Snapshot(e) => write!(f, "column snapshot: {e}"),
            LoadError::Store(e) => write!(f, "{}", e.message),
        }
    }
}

impl std::error::Error for LoadError {}

impl From<StoreError> for LoadError {
    fn from(e: StoreError) -> LoadError {
        LoadError::Store(e)
    }
}

/// A doc-log position: `(author, seq, index)`.
pub type DocPosition = (PeerId, SeqNum, u32);

/// A document opened from its column snapshot and the log's tail.
pub struct Loaded {
    pub adapter: Arc<dyn DynDocumentAdapter>,
    pub doc: AnyDoc,
    /// The winning lineage the document was built on (`None` = root).
    pub lineage: Option<Id16>,
    /// Some tail updates are blob-carried and their bytes are not here: the doc is `"behind"`.
    pub bytes_missing: Vec<DocPosition>,
    /// Updates the adapter would not import — the log should mark them `failed` (§10).
    pub failed: Vec<(DocPosition, UpdateRejected)>,
    /// Some imported updates wait on dependencies the log does not hold yet.
    pub pending: bool,
}

impl fmt::Debug for Loaded {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Loaded")
            .field("adapter", &self.adapter.id())
            .field("lineage", &self.lineage)
            .field("bytes_missing", &self.bytes_missing)
            .field("failed", &self.failed)
            .field("pending", &self.pending)
            .finish_non_exhaustive()
    }
}

impl Loaded {
    /// `"current"` when every tail update was imported, `"behind"` otherwise.
    pub fn is_current(&self) -> bool {
        self.bytes_missing.is_empty() && !self.pending
    }

    /// The library's own document type, when `D` is the adapter's; the loaded value back when not.
    pub fn into_doc<D: 'static>(self) -> Result<D, Loaded> {
        let Loaded {
            adapter,
            doc,
            lineage,
            bytes_missing,
            failed,
            pending,
        } = self;
        doc.downcast::<D>().map(|d| *d).map_err(|doc| Loaded {
            adapter,
            doc,
            lineage,
            bytes_missing,
            failed,
            pending,
        })
    }
}

/// Opens `doc` from its column snapshot plus the tail the engine's doc log holds on the winning
/// lineage — the read half of `mesh.docs().open(...)`.
///
/// `column` is the column's snapshot bytes (`None` = NULL). With none given, the snapshot the
/// engine keeps under a checkpoint of the winning lineage is the base (what rows as they stand
/// brought for the document), and it must open to the version its checkpoint named. With no
/// snapshot at all, entries the log calls `covered` are replayed too, since nothing else holds
/// them; a genesis on the winning lineage opens the document from its snapshot either way.
/// Orphaned and failed entries are never applied.
pub fn load(
    engine: &Engine,
    adapters: &Adapters,
    doc: &DocAddress,
    column: Option<&[u8]>,
    replica: u64,
) -> Result<Loaded, LoadError> {
    let head = engine
        .doc_heads()?
        .into_iter()
        .find(|h| &h.doc == doc)
        .ok_or(LoadError::UnknownDocument)?;
    let adapter =
        adapters
            .get(&head.adapter)
            .cloned()
            .ok_or_else(|| LoadError::AdapterMissing {
                adapter: head.adapter.clone(),
            })?;
    let lineage = lineage_of(engine.state().record(&doc.table, &doc.key), &doc.column);
    let kept = match column {
        Some(_) => None,
        None => engine.doc_snapshot(doc)?,
    };
    let column = column.or(kept.as_ref().map(|k| k.bytes.as_slice()));

    let wanted: Vec<DocPosition> = engine
        .doc_log()?
        .into_iter()
        .filter(|e| &e.doc == doc && e.lineage == lineage)
        .filter(|e| match e.state {
            DocEntryState::Tail | DocEntryState::BytesMissing | DocEntryState::AdapterMissing => {
                true
            }
            DocEntryState::Covered => column.is_none(),
            DocEntryState::Orphaned | DocEntryState::Failed => false,
        })
        .map(|e| (e.author, e.seq, e.index))
        .collect();

    let events: BTreeMap<(PeerId, SeqNum), SyncEvent> = engine
        .all_events()?
        .into_iter()
        .filter(|s| {
            wanted
                .iter()
                .any(|(a, q, _)| a == &s.event.peer_id && *q == s.event.seq_num)
        })
        .map(|s| ((s.event.peer_id.clone(), s.event.seq_num), s.event))
        .collect();

    let mut genesis: Option<(DocPosition, &[u8])> = None;
    let mut updates: Vec<(DocPosition, &[u8])> = Vec::new();
    let mut bytes_missing = Vec::new();
    for pos in wanted {
        let change = events
            .get(&(pos.0.clone(), pos.1))
            .and_then(|e| e.changes.get(pos.2 as usize));
        let Some(Change::Doc(d)) = change else {
            // compacted away under a covering snapshot, or never held: nothing to import
            bytes_missing.push(pos);
            continue;
        };
        match &d.update {
            DocUpdate::Bytes(b) if d.genesis && column.is_none() => genesis = Some((pos, b)),
            // the column snapshot already holds the genesis it grew from
            DocUpdate::Bytes(_) if d.genesis => {}
            DocUpdate::Bytes(b) => updates.push((pos, b)),
            DocUpdate::Blob(_) => bytes_missing.push(pos),
        }
    }

    let mut failed = Vec::new();
    let base = column.or(genesis.as_ref().map(|(_, b)| *b));
    let opened = match adapter.open(base, replica) {
        Ok(d) => d,
        Err(e) if column.is_some() => return Err(LoadError::Snapshot(e)),
        Err(e) => {
            // a bad genesis is that entry's failure; the lineage then starts empty
            if let Some((pos, _)) = genesis.take() {
                failed.push((pos, e));
            }
            adapter.open(None, replica).map_err(LoadError::Snapshot)?
        }
    };

    // a snapshot kept as its checkpoint signed it was never opened: it is held to the version
    // the checkpoint named before anything lands on it
    if let Some(kept) = &kept {
        let version = adapter.version(&opened).map_err(LoadError::Snapshot)?;
        if version != kept.version {
            return Err(LoadError::Snapshot(UpdateRejected {
                adapter: adapter.id().to_owned(),
                message: "the snapshot kept does not open to the version its checkpoint names"
                    .to_owned(),
            }));
        }
    }

    let mut pending = false;
    let batch: Vec<&[u8]> = updates.iter().map(|(_, b)| *b).collect();
    if !batch.is_empty() {
        match adapter.apply(&opened, &batch) {
            Ok(a) => pending = a.pending,
            // one bad update must not sink the rest: apply them one by one, record the bad ones
            Err(_) => {
                for (pos, bytes) in updates {
                    match adapter.apply(&opened, &[bytes]) {
                        Ok(a) => pending |= a.pending,
                        Err(e) => failed.push((pos, e)),
                    }
                }
            }
        }
    }

    Ok(Loaded {
        adapter,
        doc: opened,
        lineage,
        bytes_missing,
        failed,
        pending,
    })
}

/// Conformance checks every adapter runs (RFC-0023 §13), adapter-agnostic: the adapter's own
/// tests produce the updates, these say what must hold of them. Each returns a description of the
/// first violation.
pub mod testing {
    use super::DocumentAdapter;

    /// The version of an empty document after applying `updates` in `order`, in batches of
    /// `batch`.
    pub fn version_after<A: DocumentAdapter>(
        adapter: &A,
        updates: &[Vec<u8>],
        order: &[usize],
        batch: usize,
    ) -> Result<Vec<u8>, String> {
        let doc = adapter.create(1);
        for chunk in order.chunks(batch.max(1)) {
            let slice: Vec<&[u8]> = chunk.iter().map(|&i| updates[i].as_slice()).collect();
            adapter.apply(&doc, &slice).map_err(|e| e.to_string())?;
        }
        Ok(adapter.version(&doc))
    }

    /// `snapshot` (shallow at `floor` when given) reopens to the same version as the source.
    pub fn snapshot_round_trip<A: DocumentAdapter>(
        adapter: &A,
        doc: &A::Doc,
        floor: Option<&[u8]>,
    ) -> Result<A::Doc, String> {
        let bytes = match floor {
            Some(floor) => adapter.shallow_snapshot(doc, floor),
            None => adapter.snapshot(doc),
        }
        .map_err(|e| e.to_string())?;
        let reopened = adapter.create(2);
        adapter
            .apply(&reopened, &[&bytes])
            .map_err(|e| e.to_string())?;
        let (want, got) = (adapter.version(doc), adapter.version(&reopened));
        if want != got {
            return Err(format!("snapshot reopened at {got:?}, source at {want:?}"));
        }
        Ok(reopened)
    }

    /// `apply` on arbitrary bytes, as a snapshot or as an update, returns, error or not, and never
    /// panics.
    pub fn total_on<A: DocumentAdapter>(adapter: &A, bytes: &[u8]) {
        let doc = adapter.create(3);
        let _ = adapter.apply(&doc, &[bytes]);
        let _ = adapter.since(&doc, bytes);
        let _ = adapter.compensate(&doc, &[bytes], 4);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replica_ids_differ_by_nonce_and_peer_and_avoid_the_reserved_id() {
        let a = replica_id(&[1; 32], b"inc-1");
        let b = replica_id(&[1; 32], b"inc-2");
        let c = replica_id(&[2; 32], b"inc-1");
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_eq!(a, replica_id(&[1; 32], b"inc-1"));
        assert_ne!(a, u64::MAX);
    }
}
