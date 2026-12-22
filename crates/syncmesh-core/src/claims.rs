//! What a server vouches for about a user beside their id and role, as the wire carries it: JSON
//! all the way down (`wire/src/claims-codec.ts`). Read in a grant's records and in the user an
//! event names.

use std::collections::BTreeMap;

use crate::cbor::{Key, Value};
use crate::record::JsonValue;

/// Vouched fields, by name.
pub type Claims = BTreeMap<String, JsonValue>;

fn json_to_cbor(v: &JsonValue) -> Value {
    match v {
        JsonValue::Null => Value::Null,
        JsonValue::Bool(b) => Value::Bool(*b),
        JsonValue::Number(n) => Value::number(*n),
        JsonValue::Text(s) => Value::Text(s.clone()),
        JsonValue::Array(items) => Value::Array(items.iter().map(json_to_cbor).collect()),
        JsonValue::Object(o) => claims_to_cbor(o),
    }
}

pub(crate) fn claims_to_cbor(o: &Claims) -> Value {
    Value::Map(
        o.iter()
            .map(|(k, v)| (Key::Text(k.clone()), json_to_cbor(v)))
            .collect(),
    )
}

/// Bytes anywhere, or a key that is not text, refuse whatever carries the claims.
fn json_from_cbor(v: &Value) -> Result<JsonValue, &'static str> {
    Ok(match v {
        Value::Null => JsonValue::Null,
        Value::Bool(b) => JsonValue::Bool(*b),
        Value::Int(n) => JsonValue::Number(*n as f64),
        Value::Float(f) => JsonValue::Number(*f),
        Value::Text(s) => JsonValue::Text(s.clone()),
        Value::Bytes(_) => return Err("claims cannot carry bytes"),
        Value::Array(items) => {
            JsonValue::Array(items.iter().map(json_from_cbor).collect::<Result<_, _>>()?)
        }
        Value::Map(m) => {
            let mut o = BTreeMap::new();
            for (k, v) in m {
                let Key::Text(k) = k else {
                    return Err("claim keys must be text");
                };
                o.insert(k.clone(), json_from_cbor(v)?);
            }
            JsonValue::Object(o)
        }
    })
}

/// Absent claims read as none.
pub(crate) fn claims_from_cbor(value: Option<&Value>) -> Result<Claims, &'static str> {
    match value.map(json_from_cbor).transpose()? {
        None => Ok(Claims::new()),
        Some(JsonValue::Object(o)) => Ok(o),
        Some(_) => Err("claims is not an object"),
    }
}
