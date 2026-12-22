//! What a blank takes out of a Rust device's rows (plan/api-redesign.md, 15.0 part 3), held to
//! the cases `engine/src/__tests__/blank-rows.test.ts` holds the TypeScript to: by the blank's
//! own stamp whether or not the log holds the write, a counter losing the write's own increment
//! and nothing else, and a peer's rows never bringing a ruled-out write back.

use std::collections::BTreeMap;

use proptest::prelude::*;
use syncmesh_client::digest::table_digests;
use syncmesh_client::snapshot::Snapshot;
use syncmesh_client::store::Coverage;
use syncmesh_client::{Engine, EngineOptions, MemoryEventStore, StoredEvent};
use syncmesh_core::envelope::sign_event;
use syncmesh_core::event::{Blank, BlankReason, Change, SeqNum, SyncEvent};
use syncmesh_core::event_codec::{content_hash, encode_event_core};
use syncmesh_core::hlc::Hlc;
use syncmesh_core::identity::Identity;
use syncmesh_core::record::{CellValue, JsonValue, Row};
use syncmesh_core::snapshot_codec::SnapshotRow;
use syncmesh_core::strategy::{MergeSpec, StrategyName, counter_value};

const HOLDER: u8 = 1;
const ADA: u8 = 2;
const BOB: u8 = 3;

fn identity(seed: u8) -> Identity {
    Identity::from_seed(&[seed; 32])
}

fn counters() -> MergeSpec {
    let columns = BTreeMap::from([("views".to_owned(), StrategyName::Counter)]);
    BTreeMap::from([("notes".to_owned(), columns)])
}

fn device(seed: u8) -> Engine {
    Engine::open(
        identity(seed),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            merge: Some(counters()),
            key_holder: Some(identity(HOLDER).peer_id().clone()),
            now_ms: Some(Box::new(|| 50)),
            max_drift_ms: None,
            ..EngineOptions::default()
        },
    )
    .unwrap()
}

fn text(pairs: &[(&str, &str)]) -> Row {
    pairs
        .iter()
        .map(|(c, v)| ((*c).to_owned(), CellValue::text(v)))
        .collect()
}

fn insert(key: &str, pairs: &[(&str, &str)]) -> Change {
    Change::Insert {
        table: "notes".into(),
        key: key.into(),
        row: text(pairs),
    }
}

fn update(key: &str, pairs: &[(&str, &str)]) -> Change {
    Change::Update {
        table: "notes".into(),
        key: key.into(),
        patch: text(pairs),
    }
}

fn bump(key: &str, by: f64) -> Change {
    let delta = BTreeMap::from([("+".to_owned(), JsonValue::Number(by))]);
    Change::Update {
        table: "notes".into(),
        key: key.into(),
        patch: BTreeMap::from([("views".to_owned(), CellValue::Object(delta))]),
    }
}

fn remove(key: &str) -> Change {
    Change::Delete {
        table: "notes".into(),
        key: key.into(),
    }
}

fn stored(event: SyncEvent, signer: u8) -> StoredEvent {
    let signed = sign_event(event, &identity(signer));
    StoredEvent {
        event: signed.event,
        core: Some(signed.core),
        sig: Some(signed.sig),
        local: false,
    }
}

/// One signed write by `author`, its `n`th, stamped at `ms`.
fn write(author: u8, n: u64, ms: i64, changes: Vec<Change>) -> StoredEvent {
    let event = SyncEvent {
        peer_id: identity(author).peer_id().clone(),
        seq_num: SeqNum::parse(n).unwrap(),
        hlc: Hlc::new(ms, 0),
        procedure: "notes.create".into(),
        partition: None,
        changes,
        sealed: false,
        action: None,
        undo_of: None,
        schema_version: None,
        blank: None,
        basis: Vec::new(),
        user: None,
    };
    stored(event, author)
}

/// The bytes `entry`'s author signed.
fn core_of(entry: &StoredEvent) -> Vec<u8> {
    entry
        .core
        .clone()
        .unwrap_or_else(|| encode_event_core(&entry.event))
}

/// The blank of `entry`, signed by the key holder: the entry's id and stamp, and none of its changes.
fn blank_of(entry: &StoredEvent) -> StoredEvent {
    let mut touched: Vec<(String, String)> = Vec::new();
    for change in &entry.event.changes {
        let row = (change.table().to_owned(), change.key().to_owned());
        if !touched.contains(&row) {
            touched.push(row);
        }
    }
    let event = SyncEvent {
        changes: Vec::new(),
        blank: Some(Blank {
            signer: identity(HOLDER).peer_id().clone(),
            reason: BlankReason::Refused,
            tag: "NotAllowed".into(),
            touched,
            hash: content_hash(&core_of(entry)).expect("an event's core"),
        }),
        ..entry.event.clone()
    };
    stored(event, HOLDER)
}

fn body(engine: &Engine, key: &str) -> Option<CellValue> {
    engine.state().read_row("notes", key)?.get("body").cloned()
}

fn views(engine: &Engine) -> f64 {
    engine
        .state()
        .read_row("notes", "n1")
        .and_then(|row| row.get("views").map(counter_value))
        .unwrap_or(0.0)
}

fn digest(engine: &Engine) -> BTreeMap<String, u64> {
    table_digests(engine.state(), None)
}

fn rows_of(engine: &Engine, keys: &[&str]) -> Vec<SnapshotRow> {
    keys.iter()
        .filter_map(|key| {
            let record = engine.state().record("notes", key)?.clone();
            Some(SnapshotRow {
                table: "notes".into(),
                key: (*key).to_owned(),
                record,
            })
        })
        .collect()
}

fn take(engine: &mut Engine, entries: &[&StoredEvent]) {
    for entry in entries {
        engine.receive((*entry).clone()).unwrap();
    }
}

#[test]
fn a_blank_takes_a_folded_write_out_and_gives_back_what_it_replaced() {
    let first = write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]);
    let refused = write(
        BOB,
        1,
        110,
        vec![
            update("n1", &[("body", "refused value")]),
            insert("n9", &[("body", "a refused row")]),
        ],
    );
    let blank = blank_of(&refused);
    let mut never = device(11);
    take(&mut never, &[&first, &blank]);
    let mut folded = device(12);
    take(&mut folded, &[&first, &refused]);
    assert_eq!(body(&folded, "n1"), Some(CellValue::text("refused value")));
    take(&mut folded, &[&blank]);
    assert_eq!(body(&folded, "n1"), Some(CellValue::text("one")));
    assert!(folded.state().record("notes", "n9").is_none());
    assert_eq!(digest(&folded), digest(&never));
    // handed the blank first, the write is never taken afterwards
    let mut first_blank = device(13);
    take(&mut first_blank, &[&first, &blank, &refused]);
    assert_eq!(digest(&first_blank), digest(&never));
}

#[test]
fn a_device_that_took_its_rows_from_a_peer_which_had_folded_the_write_loses_it_by_the_blanks_stamp()
{
    let first = write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]);
    let refused = write(
        BOB,
        1,
        110,
        vec![
            update("n1", &[("body", "refused value")]),
            insert("n9", &[("body", "a refused row")]),
        ],
    );
    let blank = blank_of(&refused);
    let mut never = device(11);
    take(&mut never, &[&first, &blank]);
    let mut peer = device(12);
    take(&mut peer, &[&first, &refused]);
    let adopted = |engine: &mut Engine| {
        engine
            .install_snapshot(Snapshot {
                rows: rows_of(&peer, &["n1", "n9"]),
                coverage: Coverage::default(),
                scope: None,
            })
            .unwrap();
    };

    // rows first, then the blank: the write's cells leave by the blank's own stamp
    let mut before = device(13);
    adopted(&mut before);
    assert_eq!(body(&before, "n1"), Some(CellValue::text("refused value")));
    take(&mut before, &[&blank]);
    assert_eq!(body(&before, "n1"), None);
    assert!(before.state().record("notes", "n9").is_none());
    // the key holder's rows, which come with its blank, bring back what the write replaced
    before
        .take_blank_rows(rows_of(&never, &["n1", "n9"]))
        .unwrap();
    assert_eq!(body(&before, "n1"), Some(CellValue::text("one")));
    assert_eq!(digest(&before), digest(&never));

    // the blank first: a peer's rows do not bring the write back, by snapshot or by repair
    let mut after = device(14);
    take(&mut after, &[&first, &blank]);
    adopted(&mut after);
    after.merge_rows(rows_of(&peer, &["n1", "n9"])).unwrap();
    assert_eq!(body(&after, "n1"), Some(CellValue::text("one")));
    assert!(after.state().record("notes", "n9").is_none());
    assert_eq!(digest(&after), digest(&never));
}

#[test]
fn a_blank_on_a_row_with_a_counter_takes_out_the_writes_own_increment_and_nothing_else() {
    let events = [
        write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]),
        write(ADA, 2, 105, vec![bump("n1", 1.0)]),
        write(ADA, 3, 110, vec![bump("n1", 1.0)]),
    ];
    let cases = [
        // an edit of another column, the latest increment, one between two kept, a decrement, two in one write
        write(BOB, 1, 120, vec![update("n1", &[("body", "not allowed")])]),
        write(BOB, 1, 130, vec![bump("n1", 5.0)]),
        write(BOB, 1, 108, vec![bump("n1", 5.0)]),
        write(BOB, 1, 130, vec![bump("n1", -3.0)]),
        write(BOB, 1, 130, vec![bump("n1", 2.0), bump("n1", 4.0)]),
    ];
    for refused in &cases {
        let blank = blank_of(refused);
        let mut never = device(11);
        take(&mut never, &events.iter().collect::<Vec<_>>());
        take(&mut never, &[&blank]);
        let mut folded = device(12);
        take(&mut folded, &events.iter().collect::<Vec<_>>());
        take(&mut folded, &[refused, &blank]);
        assert_eq!(views(&folded), 2.0);
        assert_eq!(digest(&folded), digest(&never));
    }
}

#[test]
fn a_blank_removes_only_the_refused_increment_from_an_adopted_counter() {
    let first = write(
        ADA,
        1,
        100,
        vec![insert("n1", &[("body", "one")]), bump("n1", 1.0)],
    );
    let refused = write(BOB, 1, 110, vec![bump("n1", 5.0)]);
    let kept = write(BOB, 2, 120, vec![bump("n1", 2.0)]);
    let blank = blank_of(&refused);
    let mut never = device(11);
    take(&mut never, &[&first, &blank, &kept]);
    let mut peer = device(12);
    take(&mut peer, &[&first, &refused, &kept]);
    let mut adopting = device(13);
    adopting
        .install_snapshot(Snapshot {
            rows: rows_of(&peer, &["n1"]),
            coverage: Coverage::default(),
            scope: None,
        })
        .unwrap();
    assert_eq!(views(&adopting), 8.0);
    take(&mut adopting, &[&blank]);
    assert_eq!(digest(&adopting), digest(&never));
    let mut holder = device(14);
    take(&mut holder, &[&first, &blank]);
    adopting.take_blank_rows(rows_of(&holder, &["n1"])).unwrap();
    adopting.merge_rows(rows_of(&peer, &["n1"])).unwrap();
    assert_eq!(views(&adopting), 3.0);
    assert_eq!(digest(&adopting), digest(&never));
}

#[test]
fn aggregate_counters_are_refused_before_rows_or_coverage_change() {
    let first = write(ADA, 1, 100, vec![bump("n1", 1.0)]);
    let mut peer = device(11);
    take(&mut peer, &[&first]);
    let mut rows = rows_of(&peer, &["n1"]);
    let p = BTreeMap::from([(
        first.event.peer_id.as_str().to_owned(),
        JsonValue::Number(1.0),
    )]);
    rows[0].record.cells.get_mut("views").unwrap().value = CellValue::Object(BTreeMap::from([
        ("p".into(), JsonValue::Object(p)),
        ("n".into(), JsonValue::Object(BTreeMap::new())),
    ]));
    let mut receiver = device(12);
    assert!(receiver.merge_rows(rows.clone()).is_err());
    assert!(
        receiver
            .install_snapshot(Snapshot {
                rows,
                coverage: peer.coverage(),
                scope: None
            })
            .is_err()
    );
    assert!(receiver.state().record("notes", "n1").is_none());
    assert!(receiver.coverage().synced.is_empty());
}

#[test]
fn a_refused_delete_gives_the_row_and_its_cells_back() {
    let first = write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]);
    let gone = write(BOB, 1, 110, vec![remove("n1")]);
    let blank = blank_of(&gone);
    let mut never = device(11);
    take(&mut never, &[&first, &blank]);
    let mut folded = device(12);
    take(&mut folded, &[&first, &gone]);
    assert_eq!(body(&folded, "n1"), None);
    take(&mut folded, &[&blank]);
    assert_eq!(body(&folded, "n1"), Some(CellValue::text("one")));
    assert_eq!(digest(&folded), digest(&never));
}

#[test]
fn a_key_written_again_after_its_delete_shows_and_digests_as_where_the_tombstone_was_collected() {
    let first = write(
        ADA,
        1,
        100,
        vec![insert("n1", &[("body", "first"), ("title", "old")])],
    );
    let gone = write(ADA, 2, 110, vec![remove("n1")]);
    let again = write(ADA, 3, 120, vec![insert("n1", &[("body", "again")])]);
    // a device that held the tombstone when the key came back, and one that only ever saw the last write
    let mut held = device(11);
    take(&mut held, &[&first, &gone, &again]);
    let mut collected = device(12);
    collected
        .install_snapshot(Snapshot {
            rows: Vec::new(),
            coverage: Coverage {
                synced: BTreeMap::from([(
                    identity(ADA).peer_id().clone(),
                    SeqNum::parse(2).unwrap(),
                )]),
                ..Coverage::default()
            },
            scope: None,
        })
        .unwrap();
    take(&mut collected, &[&again]);
    let row = held.state().read_row("notes", "n1").unwrap();
    assert_eq!(row.keys().collect::<Vec<_>>(), ["body"]);
    assert_eq!(digest(&held), digest(&collected));
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    /// Every order of arrival, on a device that folded the refused write, one that never saw it,
    /// one handed the blank first, and one that took its rows from a peer that had folded it.
    #[test]
    fn every_kind_of_device_ends_with_the_rows_of_one_that_never_saw_the_refused_write(
        order in Just((0..6usize).collect::<Vec<_>>()).prop_shuffle(),
        kind in 0..4u8,
    ) {
        let events = [
            write(ADA, 1, 100, vec![insert("n1", &[("body", "a1"), ("title", "t1")]), bump("n1", 1.0)]),
            write(BOB, 1, 105, vec![insert("n2", &[("body", "b1")])]),
            write(BOB, 2, 110, vec![
                update("n1", &[("body", "b2")]),
                bump("n1", 5.0),
                remove("n2"),
                insert("n3", &[("body", "b2")]),
            ]),
            write(ADA, 2, 115, vec![update("n1", &[("title", "t2")]), bump("n1", 1.0)]),
            write(BOB, 3, 120, vec![update("n2", &[("body", "b3")])]),
        ];
        let blank = blank_of(&events[2]);
        let mut never = device(11);
        take(&mut never, &[&events[0], &events[1], &blank, &events[3], &events[4]]);
        let arrival: Vec<&StoredEvent> =
            order.iter().map(|i| events.get(*i).unwrap_or(&blank)).collect();

        let mut engine = device(12);
        match kind {
            // folded it, in any order with its blank: the blank first means it is never taken
            0 => take(&mut engine, &arrival),
            // never saw it
            1 => take(&mut engine, &arrival.iter().copied().filter(|e| *e != &events[2]).collect::<Vec<_>>()),
            // Stale rows both before and after the blank.
            _ => {
                let mut peer = device(13);
                take(&mut peer, &arrival.iter().copied().filter(|e| *e != &blank).collect::<Vec<_>>());
                if kind == 3 { take(&mut engine, &[&blank]); }
                engine.install_snapshot(Snapshot {
                    rows: rows_of(&peer, &["n1", "n2", "n3"]),
                    coverage: peer.coverage(),
                    scope: None,
                }).unwrap();
                if kind == 2 { take(&mut engine, &[&blank]); }
            }
        }
        // the key holder's rows come with its blank, on every kind of device alike
        engine.take_blank_rows(rows_of(&never, &["n1", "n2", "n3"])).unwrap();
        prop_assert_eq!(body(&engine, "n1"), Some(CellValue::text("a1")));
        prop_assert_eq!(body(&engine, "n2"), Some(CellValue::text("b3")));
        prop_assert!(engine.state().record("notes", "n3").is_none());
        prop_assert_eq!(views(&engine), 2.0);
        prop_assert_eq!(digest(&engine), digest(&never));
    }
}

/// plan/api-redesign.md, 15.0 part 3: a blank stands for one write's content. A device restored
/// from a backup numbers its next write with a number it had used; the blank of the old write
/// under that number takes nothing of the new one.
#[test]
fn a_blank_does_not_displace_another_write_under_the_same_number() {
    let first = write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]);
    let refused = write(BOB, 1, 110, vec![update("n1", &[("body", "not allowed")])]);
    let renumbered = write(
        BOB,
        1,
        500,
        vec![insert("n2", &[("body", "after the restore")])],
    );

    let mut engine = device(31);
    engine
        .receive_batch(vec![first.clone(), renumbered.clone()])
        .unwrap();
    engine.receive_batch(vec![blank_of(&refused)]).unwrap();
    assert_eq!(
        body(&engine, "n2"),
        Some(CellValue::text("after the restore"))
    );
    assert!(
        engine.blanks().unwrap().is_empty(),
        "the blank is not stored"
    );

    // the write the blank was made from is displaced as before
    let mut folded = device(32);
    folded
        .receive_batch(vec![first.clone(), refused.clone()])
        .unwrap();
    folded.receive_batch(vec![blank_of(&refused)]).unwrap();
    assert_eq!(body(&folded, "n1"), Some(CellValue::text("one")));
    assert_eq!(folded.blanks().unwrap().len(), 1);

    // and a device holding neither stores the blank, and takes neither write afterwards
    let mut fresh = device(33);
    fresh
        .receive_batch(vec![first, blank_of(&refused)])
        .unwrap();
    fresh.receive_batch(vec![renumbered, refused]).unwrap();
    assert_eq!(body(&fresh, "n2"), None);
    assert_eq!(fresh.blanks().unwrap().len(), 1);
}

/// plan/api-redesign.md, 15.0 part 1: a reason this build has no name for is a blank all the
/// same: held, passed by its author's run, and the write it rules out taken back out.
#[test]
fn a_blank_with_an_unknown_reason_is_still_a_blank() {
    let first = write(ADA, 1, 100, vec![insert("n1", &[("body", "one")])]);
    let refused = write(BOB, 1, 110, vec![update("n1", &[("body", "not allowed")])]);
    let next = write(BOB, 2, 120, vec![insert("n2", &[("body", "two")])]);
    let made = blank_of(&refused);
    let vetoed = stored(
        SyncEvent {
            blank: made.event.blank.clone().map(|blank| Blank {
                reason: BlankReason::Unknown("vetoed".to_owned()),
                ..blank
            }),
            ..made.event.clone()
        },
        HOLDER,
    );
    let mut engine = device(34);
    engine.receive_batch(vec![first, refused]).unwrap();
    engine.receive_batch(vec![vetoed.clone(), next]).unwrap();
    assert_eq!(body(&engine, "n1"), Some(CellValue::text("one")));
    assert_eq!(body(&engine, "n2"), Some(CellValue::text("two")));
    let held = engine.blanks().unwrap();
    assert_eq!(held.len(), 1);
    let blank = held[0].event.blank.as_ref().unwrap();
    assert_eq!(blank.reason.read(), "unknown");
    assert_eq!(blank.reason.as_str(), "vetoed");
    // handed on as the key holder signed it
    assert_eq!(held[0].core, vetoed.core);
}
