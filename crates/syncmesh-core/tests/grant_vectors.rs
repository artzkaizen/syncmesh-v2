//! A device's access as records against `conformance/grant-vectors.json` (D54): what each wire
//! says of each partition, which records of one are left out, which wires are refused and why,
//! and what a reader is sent of one.

use std::path::PathBuf;

use serde_json::{Value, json};
use syncmesh_core::claims::Claims;
use syncmesh_core::event::{PartitionKey, PeerId};
use syncmesh_core::grant::{
    Grant, GrantError, Standing, decode_grant_record, encode_grant_record, parse_grant,
    slice_grant, split_grant,
};
use syncmesh_core::record::JsonValue;
use syncmesh_core::{from_hex, to_hex};

fn vectors() -> Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "grant-vectors.json",
    ]
    .iter()
    .collect();
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .expect("json")
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key} is a list"))
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_else(|| panic!("{key} is text"))
}

fn wire(v: &Value) -> Vec<u8> {
    from_hex(text(v, "wireHex")).expect("hex")
}

fn peer(v: &Value, key: &str) -> PeerId {
    PeerId::parse(text(v, key)).expect("peer id")
}

fn claims(of: &Claims) -> Value {
    fn value(v: &JsonValue) -> Value {
        match v {
            JsonValue::Null => Value::Null,
            JsonValue::Bool(b) => json!(b),
            JsonValue::Number(n) => json!(n),
            JsonValue::Text(s) => json!(s),
            JsonValue::Array(items) => items.iter().map(value).collect(),
            JsonValue::Object(o) => claims(o),
        }
    }
    Value::Object(of.iter().map(|(k, v)| (k.clone(), value(v))).collect())
}

fn role(standing: &Standing) -> Value {
    json!(standing.role)
}

/// What the TypeScript's `said` writes of a grant.
fn said(grant: &Grant) -> Value {
    let entries = grant.entries.iter().map(|entry| {
        let past = entry.past.iter().map(|was| {
            json!({
                "untilMs": was.until_ms,
                "role": role(&was.standing),
                "claims": claims(&was.standing.claims),
            })
        });
        let entry_said = json!({
            "role": role(&entry.standing),
            "issuedAtMs": entry.issued_at_ms,
            "endedAtMs": entry.ended_at_ms,
            "past": past.collect::<Vec<_>>(),
        });
        (entry.partition.as_str().to_owned(), entry_said)
    });
    let roles = grant.partitions.iter().filter_map(|p| {
        let held = grant.standing(Some(p)).role?;
        Some((p.as_str().to_owned(), json!(held)))
    });
    json!({
        "account": grant.account,
        "role": grant.role,
        "partitions": grant.partitions.iter().map(PartitionKey::as_str).collect::<Vec<_>>(),
        "roles": Value::Object(roles.collect()),
        "claims": claims(&grant.claims),
        "entries": Value::Object(entries.collect()),
    })
}

/// Numbers read back from claims are floats here and integers in the file: compared as text of
/// the same canonical shape.
fn same(got: &Value, want: &Value) -> bool {
    match (got, want) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w)))
        }
        _ => got == want,
    }
}

#[test]
fn every_grant_says_what_the_typescript_reads() {
    let doc = vectors();
    let issuer = peer(&doc, "issuerId");
    let kinds = ["vectors", "partial", "mixed"];
    for v in kinds.iter().flat_map(|kind| list(&doc, kind)) {
        let what = text(v, "description");
        let open = parse_grant(&wire(v), &issuer).unwrap_or_else(|e| panic!("{what}: {e}"));
        let got = said(&open.value);
        assert!(same(&got, &v["says"]), "{what}: {got} is not {}", v["says"]);
        for held in &open.records {
            assert_eq!(
                encode_grant_record(&held.record),
                held.signed.core,
                "{what}: re-encode"
            );
        }
    }
    for v in list(&doc, "vectors") {
        for signed in split_grant(&wire(v)).expect("a list of records") {
            decode_grant_record(&signed.core).expect("every record of an issued grant is read");
        }
    }
}

#[test]
fn a_wire_with_nothing_to_believe_is_refused_for_the_typescripts_reason() {
    let doc = vectors();
    let issuer = peer(&doc, "issuerId");
    assert_eq!(list(&doc, "refused").len(), 8);
    for v in list(&doc, "refused") {
        let what = text(v, "description");
        let tag = match parse_grant(&wire(v), &issuer) {
            Ok(open) => panic!("{what}: read as {:?}", open.value.partitions),
            Err(GrantError::BadSignature) => "BadGrantSignature",
            Err(GrantError::Malformed(_)) => "MalformedGrant",
            Err(GrantError::Cbor(_)) => "MalformedCbor",
            Err(GrantError::Expired { .. }) => "GrantExpired",
        };
        assert_eq!(tag, text(v, "error"), "{what}");
    }
}

#[test]
fn a_reader_is_sent_the_records_the_typescript_sends_it() {
    let doc = vectors();
    let slices = &doc["slices"];
    let whole = wire(slices);
    let stranger = peer(&doc, "issuerId");
    for reader in list(slices, "readers") {
        let what = text(reader, "description");
        let partitions: Vec<PartitionKey> = list(reader, "partitions")
            .iter()
            .map(|p| PartitionKey::parse(p.as_str().expect("text")).expect("partition"))
            .collect();
        let cut = slice_grant(&whole, &stranger, &partitions);
        assert_eq!(
            cut.as_deref().map(to_hex),
            reader["wireHex"].as_str().map(str::to_owned),
            "{what}"
        );
    }
    // a device's own grant is its to read whole
    let device = peer(&doc, "deviceId");
    assert_eq!(slice_grant(&whole, &device, &[]), Some(whole));
}
