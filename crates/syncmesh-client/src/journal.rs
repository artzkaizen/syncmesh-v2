//! Write-behind for hosts whose storage answers later.
//!
//! The engine's stores are synchronous on purpose (`store`): it appends, commits and folds in
//! one call. Some hosts only offer storage as a request answered on a later turn — an Exact data
//! module asks `exact_data::storage::request("sqlite.transaction", …)` and reads the reply in
//! `parse`. Such a host keeps the engine on memory stores and persists behind it: wrap each store
//! in a `Journaled*` store sharing one [`Journal`], let the engine run, then [`Journal::drain`]
//! what it wrote and turn it into one storage transaction. At boot the host reads its tables
//! back and fills the memory stores before [`crate::Engine::open`].
//!
//! Ordering is the host's to keep: an own write is not durable until its transaction lands, so
//! a host must not hand the link's `Send` frames for it to the socket before then. Otherwise a
//! crash between send and persist lets the device number a different event with the same
//! sequence after restart, and the room sees two events under one `(author, seq)`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use syncmesh_core::doc::Id16;
use syncmesh_core::event::{PeerId, SeqNum};
use syncmesh_core::hlc::Hlc;
use syncmesh_core::state::State;

use crate::doc_log::{DocAddress, DocEntryState, DocHead, DocLogEntry, DocSnapshot, DocStore};
use crate::store::{Coverage, Cursors, EventStore, RowWrite, StateStore, StoreError, StoredEvent};

/// One thing a store was asked to keep, in the order it was asked.
#[derive(Debug, Clone, PartialEq)]
pub enum JournalOp {
    /// Events appended to the log (idempotent by id on replay).
    Events(Vec<StoredEvent>),
    /// Rows and the coverage they reflect, which land together.
    StateCommit {
        rows: Vec<RowWrite>,
        coverage: Coverage,
    },
    StateClear,
    /// The floor a snapshot install left below the log's own history, per author
    /// ([`EventStore::record_installed`]); replayed, it only ever raises.
    Installed(Cursors),
    DocAppend(Vec<DocLogEntry>),
    DocState {
        author: PeerId,
        seq: SeqNum,
        index: u32,
        state: DocEntryState,
    },
    DocHead {
        doc: DocAddress,
        adapter: String,
        lineage: Option<Id16>,
        tail_count: u64,
        tail_bytes: u64,
    },
    /// A document's snapshot kept under a checkpoint ([`DocStore::keep_snapshot`]).
    DocSnapshot {
        doc: DocAddress,
        snapshot: DocSnapshot,
    },
}

/// The shared list the journaled stores write to. Cloning shares it.
#[derive(Debug, Clone, Default)]
pub struct Journal(Arc<Mutex<Vec<JournalOp>>>);

impl Journal {
    pub fn new() -> Journal {
        Journal::default()
    }

    /// Everything written since the last drain, oldest first. The host persists these as one
    /// transaction; on failure it keeps them and retries, since every op is idempotent.
    pub fn drain(&self) -> Vec<JournalOp> {
        std::mem::take(&mut *self.lock())
    }

    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    fn push(&self, op: JournalOp) {
        self.lock().push(op);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<JournalOp>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// An event store that records what it appended. Reads go to `inner`.
pub struct JournaledEventStore<S> {
    inner: S,
    journal: Journal,
}

impl<S> JournaledEventStore<S> {
    pub fn new(inner: S, journal: Journal) -> Self {
        JournaledEventStore { inner, journal }
    }
}

impl<S: EventStore> EventStore for JournaledEventStore<S> {
    fn append(&mut self, entry: &StoredEvent) -> Result<(), StoreError> {
        self.append_batch(std::slice::from_ref(entry))
    }
    fn append_batch(&mut self, entries: &[StoredEvent]) -> Result<(), StoreError> {
        self.inner.append_batch(entries)?;
        if !entries.is_empty() {
            self.journal.push(JournalOp::Events(entries.to_vec()));
        }
        Ok(())
    }
    fn replace(&mut self, entry: &StoredEvent) -> Result<(), StoreError> {
        self.inner.replace(entry)?;
        // journalled as the entry now held at that id: a host that persists by id keeps the blank
        self.journal.push(JournalOp::Events(vec![entry.clone()]));
        Ok(())
    }
    fn has(&self, id: &str) -> Result<bool, StoreError> {
        self.inner.has(id)
    }
    fn all(&self) -> Result<Vec<StoredEvent>, StoreError> {
        self.inner.all()
    }
    fn all_since(&self, cursors: &Cursors) -> Result<Vec<StoredEvent>, StoreError> {
        self.inner.all_since(cursors)
    }
    fn local_since(&self, cursors: &Cursors) -> Result<Vec<StoredEvent>, StoreError> {
        self.inner.local_since(cursors)
    }
    fn last_seq(&self, peer: &PeerId) -> Result<Option<SeqNum>, StoreError> {
        self.inner.last_seq(peer)
    }
    fn last_local_seq(&self, peer: &PeerId) -> Result<Option<SeqNum>, StoreError> {
        self.inner.last_local_seq(peer)
    }
    fn max_hlc(&self) -> Result<Option<Hlc>, StoreError> {
        self.inner.max_hlc()
    }
    fn installed_below(&self) -> Result<Cursors, StoreError> {
        self.inner.installed_below()
    }
    fn record_installed(&mut self, floor: &Cursors) -> Result<(), StoreError> {
        self.inner.record_installed(floor)?;
        if !floor.is_empty() {
            self.journal.push(JournalOp::Installed(floor.clone()));
        }
        Ok(())
    }
    fn get(&self, peer: &PeerId, seq: SeqNum) -> Result<Option<StoredEvent>, StoreError> {
        self.inner.get(peer, seq)
    }
}

/// A state store that records its commits. Reads go to `inner`.
pub struct JournaledStateStore<S> {
    inner: S,
    journal: Journal,
}

impl<S> JournaledStateStore<S> {
    pub fn new(inner: S, journal: Journal) -> Self {
        JournaledStateStore { inner, journal }
    }
}

impl<S: StateStore> StateStore for JournaledStateStore<S> {
    fn is_empty(&self) -> Result<bool, StoreError> {
        self.inner.is_empty()
    }
    fn load_all(&self) -> Result<State, StoreError> {
        self.inner.load_all()
    }
    fn load_coverage(&self) -> Result<Coverage, StoreError> {
        self.inner.load_coverage()
    }
    fn commit(&mut self, rows: &[RowWrite], coverage: &Coverage) -> Result<(), StoreError> {
        self.inner.commit(rows, coverage)?;
        self.journal.push(JournalOp::StateCommit {
            rows: rows.to_vec(),
            coverage: coverage.clone(),
        });
        Ok(())
    }
    fn clear(&mut self) -> Result<(), StoreError> {
        self.inner.clear()?;
        self.journal.push(JournalOp::StateClear);
        Ok(())
    }
}

/// A doc store that records its writes. Reads go to `inner`.
pub struct JournaledDocStore<S> {
    inner: S,
    journal: Journal,
}

impl<S> JournaledDocStore<S> {
    pub fn new(inner: S, journal: Journal) -> Self {
        JournaledDocStore { inner, journal }
    }
}

impl<S: DocStore> DocStore for JournaledDocStore<S> {
    fn append(&mut self, entries: &[DocLogEntry]) -> Result<(), StoreError> {
        self.inner.append(entries)?;
        if !entries.is_empty() {
            self.journal.push(JournalOp::DocAppend(entries.to_vec()));
        }
        Ok(())
    }
    fn entries(&self) -> Result<Vec<DocLogEntry>, StoreError> {
        self.inner.entries()
    }
    fn entries_of(&self, doc: &DocAddress) -> Result<Vec<DocLogEntry>, StoreError> {
        self.inner.entries_of(doc)
    }
    fn set_state(
        &mut self,
        author: &PeerId,
        seq: SeqNum,
        index: u32,
        state: DocEntryState,
    ) -> Result<(), StoreError> {
        self.inner.set_state(author, seq, index, state)?;
        self.journal.push(JournalOp::DocState {
            author: author.clone(),
            seq,
            index,
            state,
        });
        Ok(())
    }
    fn upsert_head(
        &mut self,
        doc: &DocAddress,
        adapter: &str,
        lineage: Option<Id16>,
        tail_count: u64,
        tail_bytes: u64,
    ) -> Result<(), StoreError> {
        self.inner
            .upsert_head(doc, adapter, lineage, tail_count, tail_bytes)?;
        self.journal.push(JournalOp::DocHead {
            doc: doc.clone(),
            adapter: adapter.to_owned(),
            lineage,
            tail_count,
            tail_bytes,
        });
        Ok(())
    }
    fn heads(&self) -> Result<Vec<DocHead>, StoreError> {
        self.inner.heads()
    }
    fn uncovered_floor(&self) -> Result<BTreeMap<PeerId, u64>, StoreError> {
        self.inner.uncovered_floor()
    }
    fn keep_snapshot(
        &mut self,
        doc: &DocAddress,
        snapshot: &DocSnapshot,
    ) -> Result<(), StoreError> {
        self.inner.keep_snapshot(doc, snapshot)?;
        self.journal.push(JournalOp::DocSnapshot {
            doc: doc.clone(),
            snapshot: snapshot.clone(),
        });
        Ok(())
    }
    fn snapshot(&self, doc: &DocAddress) -> Result<Option<DocSnapshot>, StoreError> {
        self.inner.snapshot(doc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{Engine, EngineOptions};
    use crate::store::{MemoryEventStore, MemoryStateStore};
    use syncmesh_core::event::Change;
    use syncmesh_core::identity::Identity;
    use syncmesh_core::record::CellValue;

    fn insert(key: &str) -> Change {
        let mut row = BTreeMap::new();
        row.insert("body".to_owned(), CellValue::text("x"));
        Change::Insert {
            table: "notes".into(),
            key: key.into(),
            row,
        }
    }

    #[test]
    fn a_write_is_journaled_and_a_replayed_journal_reopens_the_same_state() {
        let journal = Journal::new();
        let id = Identity::from_seed(&[7; 32]);
        let mut engine = Engine::open(
            id.clone(),
            Box::new(JournaledEventStore::new(
                MemoryEventStore::new(),
                journal.clone(),
            )),
            Some(Box::new(JournaledStateStore::new(
                MemoryStateStore::new(),
                journal.clone(),
            ))),
            EngineOptions::default(),
        )
        .unwrap();
        journal.drain(); // whatever boot wrote
        engine
            .mutate("notes.create", vec![insert("a")], None)
            .unwrap();
        engine
            .mutate("notes.create", vec![insert("b")], None)
            .unwrap();
        let ops = journal.drain();
        assert!(journal.is_empty());
        let events: Vec<StoredEvent> = ops
            .iter()
            .filter_map(|op| match op {
                JournalOp::Events(e) => Some(e.clone()),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(events.len(), 2);
        assert!(
            ops.iter()
                .any(|op| matches!(op, JournalOp::StateCommit { .. }))
        );

        // What a host does at boot: fill memory stores from what it persisted, then open.
        let mut log = MemoryEventStore::new();
        log.append_batch(&events).unwrap();
        let reopened = Engine::open(id, Box::new(log), None, EngineOptions::default()).unwrap();
        assert_eq!(reopened.state(), engine.state());
        let next = engine
            .mutate("notes.create", vec![insert("c")], None)
            .unwrap();
        assert_eq!(next.entry.event.seq_num.get(), 3);
    }
}
