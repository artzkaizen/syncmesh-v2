//! The fold vectors, from Rust (`conformance/fold-vectors.json`): a delete takes the last-writer
//! cells it passed, a delete stamp a later write beat is no part of a visible row's digest, and a
//! blank takes out what its write left and nothing else. Folded in every order a device can be
//! handed them, the records are the TypeScript's byte for byte and the digests the same numbers.

use std::collections::BTreeMap;
use std::path::PathBuf;

use syncmesh_client::digest::table_digests;
use syncmesh_client::{Engine, EngineOptions, MemoryEventStore, StoredEvent};
use syncmesh_core::envelope::decode_and_verify;
use syncmesh_core::event::PeerId;
use syncmesh_core::identity::Identity;
use syncmesh_core::record_codec::encode_record;
use syncmesh_core::strategy::{MergeSpec, StrategyName};
use syncmesh_core::{from_hex, to_hex};

fn vectors() -> serde_json::Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "fold-vectors.json",
    ]
    .iter()
    .collect();
    serde_json::from_str(&std::fs::read_to_string(&path).expect("fold-vectors.json")).expect("json")
}

fn device(holder: &PeerId, merge: &MergeSpec) -> Engine {
    Engine::open(
        Identity::from_seed(&[9; 32]),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            merge: Some(merge.clone()),
            key_holder: Some(holder.clone()),
            now_ms: Some(Box::new(|| 50)),
            max_drift_ms: None,
            ..EngineOptions::default()
        },
    )
    .unwrap()
}

/// What a device holds once it has folded `events` in this order: each record's bytes by key, and
/// each table's digest as a decimal.
fn folded(
    holder: &PeerId,
    merge: &MergeSpec,
    events: &[StoredEvent],
) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
    let mut engine = device(holder, merge);
    for entry in events {
        engine.receive(entry.clone()).unwrap();
    }
    let rows = engine
        .state()
        .tables
        .get("notes")
        .into_iter()
        .flatten()
        .map(|(key, record)| (key.clone(), to_hex(&encode_record(record))))
        .collect();
    let digests = table_digests(engine.state(), None)
        .into_iter()
        .map(|(table, sum)| (table, sum.to_string()))
        .collect();
    (rows, digests)
}

#[test]
fn every_order_of_the_frozen_events_folds_to_the_typescripts_records_and_digests() {
    let doc = vectors();
    let holder = PeerId::parse(doc["holder"].as_str().unwrap()).unwrap();
    let merge: MergeSpec = doc["merge"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(table, columns)| {
            let rules = columns
                .as_object()
                .unwrap()
                .iter()
                .map(|(column, rule)| {
                    let rule = StrategyName::parse(rule.as_str().unwrap()).unwrap();
                    (column.clone(), rule)
                })
                .collect();
            (table.clone(), rules)
        })
        .collect();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 6);
    for case in cases {
        let what = case["description"].as_str().unwrap();
        let events: Vec<StoredEvent> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hex| {
                let wire = from_hex(hex.as_str().unwrap()).unwrap();
                StoredEvent::from_verified(decode_and_verify(&wire).unwrap())
            })
            .collect();
        let want_rows: BTreeMap<String, String> = case["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                (
                    row["key"].as_str().unwrap().to_owned(),
                    row["recordHex"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        let want_digests: BTreeMap<String, String> = case["digests"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(table, sum)| (table.clone(), sum.as_str().unwrap().to_owned()))
            .collect();
        // every rotation of the arrival order, and its reverse
        for start in 0..events.len() {
            let mut order: Vec<StoredEvent> = events[start..]
                .iter()
                .chain(&events[..start])
                .cloned()
                .collect();
            for _ in 0..2 {
                let (rows, digests) = folded(&holder, &merge, &order);
                assert_eq!(rows, want_rows, "{what}: records, from position {start}");
                assert_eq!(
                    digests, want_digests,
                    "{what}: digests, from position {start}"
                );
                order.reverse();
            }
        }
    }
}
