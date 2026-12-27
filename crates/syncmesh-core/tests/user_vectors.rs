//! Event key 14 against `conformance/user-vectors.json` (D54): the user a write was made for, read
//! whole, and an event refused for a value in any other form.

use std::path::PathBuf;

use serde_json::Value;
use syncmesh_core::record::JsonValue;
use syncmesh_core::{decode_event_core, encode_event_core, from_hex, to_hex};

fn vectors() -> Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "user-vectors.json",
    ]
    .iter()
    .collect();
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .expect("json")
}

fn hex(v: &Value) -> Vec<u8> {
    from_hex(v.as_str().expect("hex")).expect("hex")
}

#[test]
fn the_user_is_read_whole_and_written_back_the_same() {
    let doc = vectors();
    let absent = decode_event_core(&hex(&doc["absent"])).expect("an event that names nobody");
    assert_eq!(absent.user, None);
    let users = doc["users"].as_array().expect("users");
    assert_eq!(users.len(), 2);
    for v in users {
        let what = v["description"].as_str().expect("description");
        let event =
            decode_event_core(&hex(&v["coreHex"])).unwrap_or_else(|e| panic!("{what}: {e}"));
        let user = event.user.as_ref().expect(what);
        assert_eq!(user.id, v["user"]["id"].as_str().expect("id"), "{what}");
        assert_eq!(user.role.as_deref(), v["user"]["role"].as_str(), "{what}");
        let claims = v["user"]["claims"].as_object().expect("claims");
        assert_eq!(user.claims.len(), claims.len(), "{what}");
        assert_eq!(
            user.claims.get("name"),
            claims
                .get("name")
                .and_then(Value::as_str)
                .map(|name| JsonValue::Text(name.to_owned()))
                .as_ref(),
            "{what}"
        );
        assert_eq!(
            to_hex(&encode_event_core(&event)),
            v["coreHex"].as_str().expect("hex")
        );
    }
}

#[test]
fn a_user_in_any_other_form_refuses_the_event() {
    let doc = vectors();
    let refused = doc["refused"].as_array().expect("refused");
    assert_eq!(refused.len(), 8);
    for v in refused {
        let what = v["description"].as_str().expect("description");
        assert!(decode_event_core(&hex(&v["coreHex"])).is_err(), "{what}");
    }
}
