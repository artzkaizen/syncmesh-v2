//! Event key 13 against `conformance/basis-vectors.json` (D53): the references a write's
//! permission rested on, read as the TypeScript reads them, the odd ones among them, and the
//! content hash one names held against what a holder has under that number.

use std::path::PathBuf;

use syncmesh_core::envelope::envelope;
use syncmesh_core::event_codec::same_content;
use syncmesh_core::{decode_and_verify, encode_event_core, from_hex, to_hex};

fn vectors() -> serde_json::Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "basis-vectors.json",
    ]
    .iter()
    .collect();
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .expect("json")
}

fn hex(v: &serde_json::Value, key: &str) -> Vec<u8> {
    from_hex(v[key].as_str().expect(key)).expect("hex")
}

#[test]
fn every_event_decodes_and_reads_the_references_typescript_reads() {
    let doc = vectors();
    let list = doc["events"].as_array().unwrap();
    assert_eq!(list.len(), 14);
    for v in list {
        let what = v["description"].as_str().unwrap();
        let core = hex(v, "coreHex");
        let verified = decode_and_verify(&envelope(&core, &hex(v, "sigHex")))
            .unwrap_or_else(|e| panic!("{what}: {e}"));
        let read: Vec<serde_json::Value> = verified
            .event
            .basis
            .iter()
            .map(|to| {
                serde_json::json!({
                    "peerId": to.peer_id.as_str(),
                    "seq": to.seq_num.get(),
                    "hashHex": to.hash.map(|hash| to_hex(&hash)),
                })
            })
            .collect();
        assert_eq!(&serde_json::Value::Array(read), &v["basis"], "{what}");
        assert_eq!(verified.event.changes.len(), 1, "{what}");
        assert_eq!(
            to_hex(&encode_event_core(&verified.event)) == to_hex(&core),
            v["reencodes"].as_bool().unwrap(),
            "{what}: re-encode"
        );
    }
}

#[test]
fn a_reference_names_one_writes_content_and_no_other() {
    for group in vectors()["matches"].as_array().unwrap() {
        let hash = <[u8; 32]>::try_from(hex(group, "hashHex").as_slice()).unwrap();
        for v in group["held"].as_array().unwrap() {
            let held = decode_and_verify(&hex(v, "heldWireHex")).unwrap();
            assert_eq!(
                same_content(&hash, &held.core),
                v["matches"].as_bool().unwrap(),
                "{}: {}",
                group["description"],
                v["description"]
            );
        }
    }
}
