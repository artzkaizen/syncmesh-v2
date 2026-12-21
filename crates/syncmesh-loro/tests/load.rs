//! The adapter over the device's doc log: an engine folds doc changes whose bytes are real Loro
//! updates, and `docs::load` builds the document from the winning lineage's tail — the read half
//! of `mesh.docs().open(...)`.

use std::collections::BTreeMap;

use syncmesh_client::core::doc::{DocBlobRef, DocChange, DocColumns, DocUpdate, Id16};
use syncmesh_client::core::event::{Change, PartitionKey};
use syncmesh_client::core::identity::Identity;
use syncmesh_client::core::record::CellValue;
use syncmesh_client::doc_log::{DocAddress, DocEntryState};
use syncmesh_client::docs::{self, Adapters, DocLimits, DocumentAdapter, LoadError};
use syncmesh_client::{Engine, EngineOptions, MemoryEventStore};
use syncmesh_loro::LoroAdapter;
use syncmesh_loro::loro::LoroDoc;

const LORO: LoroAdapter = LoroAdapter::new(DocLimits::DEFAULT);

/// The version of the empty document, where every flush starts.
fn empty() -> Vec<u8> {
    LORO.version(&LORO.create(0))
}

fn engine(seed: u8, adapters: &Adapters) -> Engine {
    let docs: DocColumns = BTreeMap::from([(
        "notes".to_owned(),
        BTreeMap::from([("content".to_owned(), "loro@1".to_owned())]),
    )]);
    let n = std::sync::atomic::AtomicI64::new(0);
    Engine::open(
        Identity::from_seed(&[seed; 32]),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            docs: Some(docs),
            doc_adapters: adapters.ids(),
            now_ms: Some(Box::new(move || {
                1_000 * i64::from(seed) + n.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            })),
            ..EngineOptions::default()
        },
    )
    .unwrap()
}

fn partition() -> Option<PartitionKey> {
    Some(PartitionKey::parse("workspace:w1").unwrap())
}

fn address() -> DocAddress {
    DocAddress {
        table: "notes".into(),
        key: "n1".into(),
        column: "content".into(),
    }
}

fn doc_change(update: DocUpdate, lineage: Option<Id16>, genesis: bool) -> Change {
    Change::Doc(DocChange {
        table: "notes".into(),
        key: "n1".into(),
        column: "content".into(),
        adapter: "loro@1".into(),
        lineage,
        update,
        genesis,
        legacy: false,
        rule: None,
        parent: None,
        settles: None,
    })
}

fn insert() -> Change {
    Change::Insert {
        table: "notes".into(),
        key: "n1".into(),
        row: BTreeMap::from([("title".to_owned(), CellValue::text("t"))]),
    }
}

fn text_of(loaded: docs::Loaded) -> String {
    loaded
        .into_doc::<LoroDoc>()
        .unwrap()
        .get_text("body")
        .to_string()
}

/// One local edit burst on `doc`, flushed as one doc change.
fn flush_edit(
    engine: &mut Engine,
    doc: &LoroDoc,
    since: &mut Vec<u8>,
    lineage: Option<Id16>,
    f: impl FnOnce(&LoroDoc),
) {
    f(doc);
    doc.commit();
    let bytes = LORO.since(doc, since).unwrap();
    *since = LORO.version(doc);
    engine
        .mutate(
            "notes.edit",
            vec![doc_change(DocUpdate::Bytes(bytes), lineage, false)],
            partition(),
        )
        .unwrap();
}

#[test]
fn a_document_loads_from_the_log_here_and_on_a_receiving_device() {
    let adapters = Adapters::new().with(LORO);
    let mut a = engine(1, &adapters);
    a.mutate("notes.create", vec![insert()], partition())
        .unwrap();

    let editing = LORO.create(11);
    let mut since = empty();
    flush_edit(&mut a, &editing, &mut since, None, |d| {
        d.get_text("body").insert(0, "hello").unwrap()
    });
    flush_edit(&mut a, &editing, &mut since, None, |d| {
        d.get_text("body").insert(5, " world").unwrap()
    });

    let here = docs::load(&a, &adapters, &address(), None, 12).unwrap();
    assert!(here.is_current());
    assert_eq!(text_of(here), "hello world");

    // a device with the adapter receives the events and loads the same document
    let mut b = engine(2, &adapters);
    b.receive_batch(a.all_events().unwrap()).unwrap();
    assert!(
        b.doc_log()
            .unwrap()
            .iter()
            .all(|e| e.state == DocEntryState::Tail)
    );
    let there = docs::load(&b, &adapters, &address(), None, 21).unwrap();
    assert_eq!(text_of(there), "hello world");

    // a device without it folds the same log and refuses to open
    let none = Adapters::new();
    let mut c = engine(3, &none);
    c.receive_batch(a.all_events().unwrap()).unwrap();
    assert!(
        c.doc_log()
            .unwrap()
            .iter()
            .all(|e| e.state == DocEntryState::AdapterMissing)
    );
    assert_eq!(
        docs::load(&c, &none, &address(), None, 31).unwrap_err(),
        LoadError::AdapterMissing {
            adapter: "loro@1".into()
        }
    );
}

#[test]
fn a_genesis_starts_the_lineage_and_root_edits_are_left_out() {
    let adapters = Adapters::new().with(LORO);
    let mut a = engine(1, &adapters);
    a.mutate("notes.create", vec![insert()], partition())
        .unwrap();

    // an edit on the root lineage, then a replace() whose snapshot is an imported template
    let root = LORO.create(11);
    let mut root_since = empty();
    flush_edit(&mut a, &root, &mut root_since, None, |d| {
        d.get_text("body").insert(0, "root text").unwrap()
    });

    let template = LORO.create(12);
    template.get_text("body").insert(0, "template").unwrap();
    let snapshot = LORO.snapshot(&template).unwrap();
    let replaced = a
        .mutate(
            "notes.replace",
            vec![doc_change(DocUpdate::Bytes(snapshot), None, true)],
            partition(),
        )
        .unwrap();
    let Change::Doc(g) = &replaced.entry.event.changes[0] else {
        unreachable!()
    };
    let lineage = g.lineage;

    // an edit on the new lineage, made from the opened doc
    let loaded = docs::load(&a, &adapters, &address(), None, 13).unwrap();
    assert_eq!(loaded.lineage, lineage);
    let doc = loaded.into_doc::<LoroDoc>().unwrap();
    assert_eq!(doc.get_text("body").to_string(), "template");
    let mut since = LORO.version(&doc);
    flush_edit(&mut a, &doc, &mut since, lineage, |d| {
        d.get_text("body").insert(8, "!").unwrap()
    });

    // a late root edit is orphaned and never mixes in
    flush_edit(&mut a, &root, &mut root_since, None, |d| {
        d.get_text("body").insert(0, "late ").unwrap()
    });

    let reloaded = docs::load(&a, &adapters, &address(), None, 14).unwrap();
    assert_eq!(text_of(reloaded), "template!");
}

#[test]
fn missing_blob_bytes_and_bad_updates_are_reported_not_fatal() {
    let adapters = Adapters::new().with(LORO);
    let mut a = engine(1, &adapters);
    a.mutate("notes.create", vec![insert()], partition())
        .unwrap();

    let doc = LORO.create(11);
    let mut since = empty();
    flush_edit(&mut a, &doc, &mut since, None, |d| {
        d.get_text("body").insert(0, "kept").unwrap()
    });
    a.mutate(
        "notes.edit",
        vec![doc_change(
            DocUpdate::Bytes(b"not loro".to_vec()),
            None,
            false,
        )],
        partition(),
    )
    .unwrap();
    a.mutate(
        "notes.edit",
        vec![doc_change(
            DocUpdate::Blob(DocBlobRef {
                hash: [7; 32],
                size: 100_000,
            }),
            None,
            false,
        )],
        partition(),
    )
    .unwrap();

    let loaded = docs::load(&a, &adapters, &address(), None, 12).unwrap();
    assert_eq!(loaded.failed.len(), 1);
    assert_eq!(loaded.bytes_missing.len(), 1);
    assert!(!loaded.is_current());
    assert_eq!(text_of(loaded), "kept");
}

#[test]
fn a_column_snapshot_opens_under_the_tail() {
    let adapters = Adapters::new().with(LORO);
    let mut a = engine(1, &adapters);
    a.mutate("notes.create", vec![insert()], partition())
        .unwrap();
    let doc = LORO.create(11);
    let mut since = empty();
    flush_edit(&mut a, &doc, &mut since, None, |d| {
        d.get_text("body").insert(0, "abc").unwrap()
    });
    // the column holds what the log holds (nothing is marked covered yet), import is idempotent
    let column = LORO.snapshot(&doc).unwrap();
    flush_edit(&mut a, &doc, &mut since, None, |d| {
        d.get_text("body").insert(3, "def").unwrap()
    });

    let loaded = docs::load(&a, &adapters, &address(), Some(&column), 12).unwrap();
    assert_eq!(text_of(loaded), "abcdef");

    assert!(matches!(
        docs::load(&a, &adapters, &address(), Some(b"junk"), 13),
        Err(LoadError::Snapshot(_))
    ));
    let unknown = DocAddress {
        key: "n2".into(),
        ..address()
    };
    assert_eq!(
        docs::load(&a, &adapters, &unknown, None, 14).unwrap_err(),
        LoadError::UnknownDocument
    );
}

/// What a key holder signs for the document as `source` holds it: the checkpoint that comes
/// with the row as it stands, and the snapshot it names.
fn checkpoint_of(source: &Engine, adapters: &Adapters, holder: &Identity) -> (Vec<u8>, Vec<u8>) {
    use sha2::{Digest, Sha256};
    use syncmesh_client::core::doc_checkpoint::{DocCheckpoint, sign_doc_checkpoint};
    let held = docs::load(source, adapters, &address(), None, 90)
        .unwrap()
        .into_doc::<LoroDoc>()
        .unwrap();
    let snapshot = LORO.snapshot(&held).unwrap();
    let covers = source
        .doc_log()
        .unwrap()
        .into_iter()
        .map(|entry| (entry.author, entry.seq))
        .collect();
    let checkpoint = DocCheckpoint {
        table: "notes".into(),
        key: "n1".into(),
        column: "content".into(),
        adapter: "loro@1".into(),
        lineage: None,
        covers,
        version: LORO.version(&held),
        snapshot: DocBlobRef {
            hash: Sha256::digest(&snapshot).into(),
            size: snapshot.len() as u64,
        },
        derived: Default::default(),
        at: syncmesh_client::core::hlc::Hlc::new(1, 0),
    };
    (sign_doc_checkpoint(&checkpoint, holder), snapshot)
}

/// The row of the note as `source` holds it, installed on `device` as rows as they stand are.
fn take_row(device: &mut Engine, source: &Engine) {
    use syncmesh_client::core::snapshot_codec::SnapshotRow;
    let record = source.state().record("notes", "n1").unwrap().clone();
    device
        .install_snapshot(syncmesh_client::Snapshot {
            rows: vec![SnapshotRow::new("notes", "n1", record)],
            coverage: Default::default(),
            scope: None,
        })
        .unwrap();
}

#[test]
fn a_document_that_came_with_its_row_opens_as_on_a_device_that_replayed_it_and_takes_what_follows()
{
    let adapters = Adapters::new().with(LORO);
    let holder = Identity::from_seed(&[90; 32]);
    let mut a = engine(1, &adapters);
    a.mutate("notes.create", vec![insert()], partition())
        .unwrap();
    let editing = LORO.create(11);
    let mut since = empty();
    flush_edit(&mut a, &editing, &mut since, None, |d| {
        d.get_text("body").insert(0, "hello").unwrap()
    });

    // a device that was there from the start, and then wrote on its own out of reach
    let mut away = engine(3, &adapters);
    away.receive_batch(a.all_events().unwrap()).unwrap();
    let theirs = docs::load(&away, &adapters, &address(), None, 31)
        .unwrap()
        .into_doc::<LoroDoc>()
        .unwrap();
    let mut their_since = LORO.version(&theirs);
    flush_edit(&mut away, &theirs, &mut their_since, None, |d| {
        d.get_text("body").insert(0, "mine: ").unwrap()
    });

    flush_edit(&mut a, &editing, &mut since, None, |d| {
        d.get_text("body").insert(5, " world").unwrap()
    });
    let (wire, snapshot) = checkpoint_of(&a, &adapters, &holder);

    // a new device: the row, then the document as the key holder signed it
    let mut late = engine(2, &adapters);
    take_row(&mut late, &a);
    late.keep_doc_checkpoint(holder.peer_id(), &wire, &snapshot, 0)
        .unwrap();
    let opened = docs::load(&late, &adapters, &address(), None, 21).unwrap();
    assert!(opened.is_current());
    assert_eq!(text_of(opened), "hello world");

    // the one that was away keeps its own edit on top of what it is handed
    away.keep_doc_checkpoint(holder.peer_id(), &wire, &snapshot, 0)
        .unwrap();
    let merged = docs::load(&away, &adapters, &address(), None, 32).unwrap();
    assert_eq!(text_of(merged), "mine: hello world");

    // an edit after the checkpoint is an event on top of it, on every device
    let before = a.all_events().unwrap().len();
    flush_edit(&mut a, &editing, &mut since, None, |d| {
        d.get_text("body").insert(11, "!").unwrap()
    });
    let after: Vec<_> = a.all_events().unwrap().into_iter().skip(before).collect();
    let floor = syncmesh_client::Coverage {
        synced: a.coverage().synced.clone(),
        ..Default::default()
    };
    // the positions the rows stood for, adopted once the document is held: one below the edit
    let mut stood = floor.clone();
    let author = a.peer_id().clone();
    stood.synced.insert(
        author.clone(),
        syncmesh_client::core::event::SeqNum::parse(3).unwrap(),
    );
    late.install_snapshot(syncmesh_client::Snapshot {
        rows: Vec::new(),
        coverage: stood,
        scope: None,
    })
    .unwrap();
    late.receive_batch(after).unwrap();
    assert_eq!(
        text_of(docs::load(&late, &adapters, &address(), None, 22).unwrap()),
        text_of(docs::load(&a, &adapters, &address(), None, 13).unwrap()),
    );

    // a snapshot that does not open to the version its checkpoint names is refused at open
    let mut fooled = engine(4, &adapters);
    take_row(&mut fooled, &a);
    let other = LORO.create(99);
    other.get_text("body").insert(0, "something else").unwrap();
    other.commit();
    let swapped = LORO.snapshot(&other).unwrap();
    let (forged, _) = {
        use sha2::{Digest, Sha256};
        use syncmesh_client::core::doc_checkpoint::{decode_doc_checkpoint, sign_doc_checkpoint};
        let mut claim = decode_doc_checkpoint(&wire, holder.peer_id()).unwrap();
        claim.snapshot = DocBlobRef {
            hash: Sha256::digest(&swapped).into(),
            size: swapped.len() as u64,
        };
        (sign_doc_checkpoint(&claim, &holder), ())
    };
    fooled
        .keep_doc_checkpoint(holder.peer_id(), &forged, &swapped, 0)
        .unwrap();
    assert!(matches!(
        docs::load(&fooled, &adapters, &address(), None, 41),
        Err(LoadError::Snapshot(_))
    ));
}
