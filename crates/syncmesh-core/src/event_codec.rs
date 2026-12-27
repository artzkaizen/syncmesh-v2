//! The event core: a CBOR map with the keys the vectors froze (RFC-0002).
//! `v`0 `peerId`1 `seq`2 `hlc`3 `procedure`5 `partition`6 `changes`7 `sealed`8, and RFC-0023's
//! `schemaVersion`9 (D31), `action`10 `undoOf`11, then `blank`12, `basis`13 (D53) and `user`14 (D54).

use sha2::{Digest, Sha256};

use crate::cbor::{Key, MalformedCbor, Value, decode, encode};
use crate::claims::{claims_from_cbor, claims_to_cbor};
use crate::doc::{doc_data_to_cbor, doc_from_cbor, id16};
use crate::event::{
    Blank, BlankReason, Change, EventRef, EventUser, MAX_BASIS, PartitionKey, PeerId,
    SchemaVersion, SeqNum, SyncEvent,
};
use crate::hex::to_hex;
use crate::hlc::Hlc;
use crate::row_codec::{row_from_cbor, row_to_cbor};

const KEY_V: i64 = 0;
const KEY_PEER: i64 = 1;
const KEY_SEQ: i64 = 2;
const KEY_HLC: i64 = 3;
const KEY_PROCEDURE: i64 = 5;
const KEY_PARTITION: i64 = 6;
const KEY_CHANGES: i64 = 7;
const KEY_SEALED: i64 = 8;
/// Written only when the author's manifest declares a version (D31), so every event from a
/// build that declares none is the bytes it always was.
const KEY_SCHEMA_VERSION: i64 = 9;
const KEY_ACTION: i64 = 10;
const KEY_UNDO_OF: i64 = 11;
/// `[signer, reason, tag, touched, hash]`: this entry is a blank, signed by `signer` and not by the
/// author it names. Not a reading: a build with no name for the key checks the signature against
/// the author and drops the entry.
const KEY_BLANK: i64 = 12;
/// The events the author's permission rested on, each its own sequence number, or
/// `[peerId, seq, hash]` for one another device wrote. A reading: a list that is not one of these
/// forms decodes as empty.
const KEY_BASIS: i64 = 13;
const KEY_USER: i64 = 14;

/// One change's map keys.
const CHANGE_KIND: i64 = 0;
const CHANGE_TABLE: i64 = 1;
const CHANGE_KEY: i64 = 2;
const CHANGE_DATA: i64 = 3;

const KIND_INSERT: i64 = 0;
const KIND_UPDATE: i64 = 1;
const KIND_DELETE: i64 = 2;
/// 3–5 were the cell lattices D25 deleted and are never reused; they decode as `Unknown`.
const KIND_DOC: i64 = 6;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventDecodeError {
    Cbor(MalformedCbor),
    Malformed(&'static str),
}

impl std::fmt::Display for EventDecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EventDecodeError::Cbor(e) => write!(f, "{e}"),
            EventDecodeError::Malformed(m) => write!(f, "malformed event: {m}"),
        }
    }
}

impl std::error::Error for EventDecodeError {}

fn encode_change(change: &Change) -> Value {
    let (kind, data) = match change {
        Change::Insert { row, .. } => (Value::Int(KIND_INSERT), row_to_cbor(row)),
        Change::Update { patch, .. } => (Value::Int(KIND_UPDATE), row_to_cbor(patch)),
        Change::Delete { .. } => (Value::Int(KIND_DELETE), Value::Null),
        Change::Doc(doc) => (Value::Int(KIND_DOC), doc_data_to_cbor(doc)),
        Change::Unknown { tag, data, .. } => {
            (Value::Int(*tag as i64), data.clone().unwrap_or(Value::Null))
        }
    };
    Value::map([
        (Key::Int(CHANGE_KIND), kind),
        (
            Key::Int(CHANGE_TABLE),
            Value::Text(change.table().to_owned()),
        ),
        (Key::Int(CHANGE_KEY), Value::Text(change.key().to_owned())),
        (Key::Int(CHANGE_DATA), data),
    ])
}

/// The changes as the CBOR list a core carries them in — also what a sealed payload is made of.
pub fn encode_changes(changes: &[Change]) -> Value {
    Value::Array(changes.iter().map(encode_change).collect())
}

/// The core bytes a signature covers. Sealing is the caller's: pass the sealed bytes to put them
/// under key 8 instead of the plaintext list.
pub fn encode_event_core(event: &SyncEvent) -> Vec<u8> {
    encode_event_core_with(event, None)
}

pub fn encode_event_core_with(event: &SyncEvent, sealed: Option<Vec<u8>>) -> Vec<u8> {
    let mut core = vec![
        (Key::Int(KEY_V), Value::Int(SyncEvent::VERSION)),
        (
            Key::Int(KEY_PEER),
            Value::Bytes(event.peer_id.key_bytes().to_vec()),
        ),
        (Key::Int(KEY_SEQ), Value::Int(event.seq_num.get() as i64)),
        (
            Key::Int(KEY_HLC),
            Value::Array(vec![
                Value::Int(event.hlc.ms),
                Value::Int(event.hlc.logical as i64),
            ]),
        ),
        (
            Key::Int(KEY_PROCEDURE),
            Value::Text(event.procedure.clone()),
        ),
    ];
    if let Some(p) = &event.partition {
        core.push((Key::Int(KEY_PARTITION), Value::Text(p.as_str().to_owned())));
    }
    if let Some(version) = event.schema_version {
        core.push((
            Key::Int(KEY_SCHEMA_VERSION),
            Value::Int(version.get() as i64),
        ));
    }
    if let Some(action) = event.action {
        core.push((Key::Int(KEY_ACTION), Value::Bytes(action.to_vec())));
    }
    if let Some(undo_of) = event.undo_of {
        core.push((Key::Int(KEY_UNDO_OF), Value::Bytes(undo_of.to_vec())));
    }
    if let Some(blank) = &event.blank {
        core.push((Key::Int(KEY_BLANK), blank_to_cbor(blank)));
    }
    if !event.basis.is_empty() {
        let refs = event.basis.iter().map(ref_to_cbor).collect();
        core.push((Key::Int(KEY_BASIS), Value::Array(refs)));
    }
    if let Some(user) = &event.user {
        core.push((Key::Int(KEY_USER), user_to_cbor(user)));
    }
    // exactly one of the two: a sealed event has no plaintext to be inconsistent with
    match sealed {
        Some(bytes) => core.push((Key::Int(KEY_SEALED), Value::Bytes(bytes))),
        None => core.push((Key::Int(KEY_CHANGES), encode_changes(&event.changes))),
    }
    encode(&Value::map(core))
}

fn malformed<T>(m: &'static str) -> Result<T, EventDecodeError> {
    Err(EventDecodeError::Malformed(m))
}

fn user_to_cbor(user: &EventUser) -> Value {
    Value::Array(vec![
        Value::Text(user.id.clone()),
        user.role.clone().map_or(Value::Null, Value::Text),
        claims_to_cbor(&user.claims),
    ])
}

/// Key 14, whole or not at all. Unlike the readings beside it, a value in any other form refuses
/// the event: read as absent, a write made for a user would be judged as one the server made for
/// itself, which the members' rules do not bind.
fn user_from_cbor(value: Option<&Value>) -> Result<Option<EventUser>, EventDecodeError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some([id, role, claims]) = value.as_array() else {
        return malformed("the user is not [id, role, claims]");
    };
    let id = match id {
        Value::Text(id) if !id.is_empty() => id.clone(),
        _ => return malformed("the user's id is not text"),
    };
    let role = match role {
        Value::Null => None,
        Value::Text(role) => Some(role.clone()),
        _ => return malformed("the user's role is not text"),
    };
    let claims = claims_from_cbor(Some(claims)).map_err(EventDecodeError::Malformed)?;
    Ok(Some(EventUser { id, role, claims }))
}

fn blank_to_cbor(blank: &Blank) -> Value {
    Value::Array(vec![
        Value::Bytes(blank.signer.key_bytes().to_vec()),
        Value::Text(blank.reason.as_str().to_owned()),
        Value::Text(blank.tag.clone()),
        Value::Array(
            blank
                .touched
                .iter()
                .map(|(table, key)| {
                    Value::Array(vec![Value::Text(table.clone()), Value::Text(key.clone())])
                })
                .collect(),
        ),
        Value::Bytes(blank.hash.to_vec()),
    ])
}

/// Key 12 as a [`Blank`], or `None` when the core has none. A reason with no name here is kept
/// as written and the entry is a blank all the same; elements past the hash are a later build's
/// and are set aside. Anything else is malformed.
fn blank_from_cbor(value: Option<&Value>) -> Result<Option<Blank>, EventDecodeError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Value::Array(parts) = value else {
        return malformed("blank is not five things");
    };
    let Some(
        [
            Value::Bytes(signer),
            Value::Text(reason),
            Value::Text(tag),
            Value::Array(rows),
            Value::Bytes(hash),
        ],
    ) = parts.get(..5)
    else {
        return malformed("blank is not [signer, reason, tag, rows, hash]");
    };
    let Ok(hash) = <[u8; 32]>::try_from(hash.as_slice()) else {
        return malformed("blank content hash is not a hash");
    };
    let mut touched = Vec::with_capacity(rows.len());
    for row in rows {
        let Value::Array(pair) = row else {
            return malformed("a blank row is not a pair");
        };
        let [Value::Text(table), Value::Text(key)] = pair.as_slice() else {
            return malformed("a blank row is not text");
        };
        touched.push((table.clone(), key.clone()));
    }
    let signer = PeerId::parse(&to_hex(signer))
        .map_err(|_| EventDecodeError::Malformed(crate::event::HEX_ID_EXPECTED))?;
    Ok(Some(Blank {
        signer,
        reason: BlankReason::parse(reason),
        tag: tag.clone(),
        touched,
        hash,
    }))
}

fn ref_to_cbor(to: &EventRef) -> Value {
    let seq = Value::Int(to.seq_num.get() as i64);
    match &to.hash {
        None => seq,
        Some(hash) => Value::Array(vec![
            Value::Bytes(to.peer_id.key_bytes().to_vec()),
            seq,
            Value::Bytes(hash.to_vec()),
        ]),
    }
}

/// One reference of an event by `author` at `at`; `None` for anything that is not one.
fn ref_from_cbor(value: &Value, author: &PeerId, at: SeqNum) -> Option<EventRef> {
    let Value::Array(parts) = value else {
        // an author's own reference is to a write it had already made
        let seq_num = safe_non_negative(Some(value)).and_then(SeqNum::parse)?;
        return (seq_num < at).then(|| EventRef {
            peer_id: author.clone(),
            seq_num,
            hash: None,
        });
    };
    let [Value::Bytes(peer), seq, Value::Bytes(hash)] = parts.as_slice() else {
        return None;
    };
    let peer_id = PeerId::parse(&to_hex(peer)).ok()?;
    let seq_num = safe_non_negative(Some(seq)).and_then(SeqNum::parse)?;
    let hash = <[u8; 32]>::try_from(hash.as_slice()).ok()?;
    (&peer_id != author).then_some(EventRef {
        peer_id,
        seq_num,
        hash: Some(hash),
    })
}

/// Key 13 as this build reads it: one to [`MAX_BASIS`] references, or none. Lenient for the
/// reason `schema_version` is: a build without the key folds the event whatever it holds.
fn basis_from_cbor(value: Option<&Value>, author: &PeerId, at: SeqNum) -> Vec<EventRef> {
    match value {
        Some(Value::Array(refs)) if refs.len() <= MAX_BASIS => refs
            .iter()
            .map(|value| ref_from_cbor(value, author, at))
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// The two hashes a holder of an event checks a blank against (`contentBytes`): over `core` as
/// it is, and over the core without its content, which is what a core whose content is sealed
/// hashes to. A sealed payload is sealed again under a fresh nonce each time its author sends
/// it, so no two holders share its bytes; everything around it, they do. `None` when `core` is
/// not an event's core.
pub fn content_hashes(core: &[u8]) -> Option<([u8; 32], [u8; 32])> {
    let Ok(Value::Map(mut header)) = decode(core) else {
        return None;
    };
    let was_sealed = header.remove(&Key::Int(KEY_SEALED)).is_some();
    header.remove(&Key::Int(KEY_CHANGES));
    let sealed: [u8; 32] = Sha256::digest(encode(&Value::Map(header))).into();
    let whole = if was_sealed {
        sealed
    } else {
        Sha256::digest(core).into()
    };
    Some((whole, sealed))
}

/// The content hash a blank carries for the event with this signed core. `None` when `core` is
/// not an event's core.
pub fn content_hash(core: &[u8]) -> Option<[u8; 32]> {
    content_hashes(core).map(|(whole, _)| whole)
}

/// Whether `hash` is the content hash of the write whose signed core is `core`: the same
/// content, and not merely the same number (`sameContent`).
pub fn same_content(hash: &[u8; 32], core: &[u8]) -> bool {
    content_hashes(core).is_some_and(|(whole, sealed)| *hash == whole || *hash == sealed)
}

/// Whether `blank` stands for the write whose signed core is `core`, by its content
/// (`blankRulesOut`).
pub fn blank_rules_out(blank: &Blank, core: &[u8]) -> bool {
    same_content(&blank.hash, core)
}

fn safe_non_negative(v: Option<&Value>) -> Option<u64> {
    match v {
        Some(Value::Int(n)) if *n >= 0 => Some(*n as u64),
        _ => None,
    }
}

fn decode_change(v: &Value) -> Result<Change, EventDecodeError> {
    let Value::Map(m) = v else {
        return malformed("change is not a map");
    };
    let (Some(Value::Text(table)), Some(Value::Text(key))) =
        (m.get(&Key::Int(CHANGE_TABLE)), m.get(&Key::Int(CHANGE_KEY)))
    else {
        return malformed("change table/key are not text");
    };
    let (table, key) = (table.clone(), key.clone());
    let data = m.get(&Key::Int(CHANGE_DATA));
    let Some(kind) = safe_non_negative(m.get(&Key::Int(CHANGE_KIND))) else {
        return malformed("change kind is not a tag");
    };
    Ok(match kind as i64 {
        KIND_DELETE => Change::Delete { table, key },
        KIND_DOC => {
            Change::Doc(doc_from_cbor(table, key, data).map_err(EventDecodeError::Malformed)?)
        }
        KIND_INSERT => Change::Insert {
            table,
            key,
            row: row_from_cbor(data).map_err(|e| EventDecodeError::Malformed(e.message))?,
        },
        KIND_UPDATE => Change::Update {
            table,
            key,
            patch: row_from_cbor(data).map_err(|e| EventDecodeError::Malformed(e.message))?,
        },
        // a tag this build does not know is kept whole rather than refused (D22-A)
        _ => Change::Unknown {
            tag: kind,
            table,
            key,
            data: data.cloned(),
        },
    })
}

pub fn decode_change_list(v: &Value) -> Result<Vec<Change>, EventDecodeError> {
    let Value::Array(items) = v else {
        return malformed("changes is not an array");
    };
    items.iter().map(decode_change).collect()
}

/// Whether a core carries its content sealed, whoever can open it.
pub fn seals_content(core: &[u8]) -> bool {
    matches!(decode(core), Ok(Value::Map(m)) if m.contains_key(&Key::Int(KEY_SEALED)))
}

/// Decodes a core; refuses `v ≠ 1`; ignores unknown keys. A sealed payload this device holds no key
/// for decodes to an event with no readable changes and `sealed` set. Never panics.
pub fn decode_event_core(core: &[u8]) -> Result<SyncEvent, EventDecodeError> {
    decode_event_core_with(core, |_, _| None)
}

/// `open(partition, sealed_bytes)` returns the plaintext change list when this device holds the key.
pub fn decode_event_core_with(
    core: &[u8],
    open: impl Fn(&PartitionKey, &[u8]) -> Option<Vec<u8>>,
) -> Result<SyncEvent, EventDecodeError> {
    let value = decode(core).map_err(EventDecodeError::Cbor)?;
    let Value::Map(m) = value else {
        return malformed("core is not a map");
    };
    if m.get(&Key::Int(KEY_V)) != Some(&Value::Int(SyncEvent::VERSION)) {
        return malformed("unsupported version");
    }
    let Some(Value::Bytes(peer_bytes)) = m.get(&Key::Int(KEY_PEER)) else {
        return malformed("peerId is not bytes");
    };
    let partition = match m.get(&Key::Int(KEY_PARTITION)) {
        None => None,
        Some(Value::Text(p)) => Some(
            PartitionKey::parse(p)
                .map_err(|_| EventDecodeError::Malformed("partition is not kind:id"))?,
        ),
        Some(_) => return malformed("partition is not text"),
    };
    let Some(Value::Array(hlc)) = m.get(&Key::Int(KEY_HLC)) else {
        return malformed("hlc is not a pair");
    };
    if hlc.len() != 2 {
        return malformed("hlc is not a pair");
    }
    let Some(Value::Text(procedure)) = m.get(&Key::Int(KEY_PROCEDURE)) else {
        return malformed("procedure is not text");
    };
    let (Some(ms), Some(logical)) = (
        safe_non_negative(hlc.first()),
        safe_non_negative(hlc.get(1)),
    ) else {
        return malformed("hlc components are not integers");
    };
    let Some(seq) = safe_non_negative(m.get(&Key::Int(KEY_SEQ))) else {
        return malformed("seq is not an integer");
    };
    let peer_id = PeerId::parse(&to_hex(peer_bytes))
        .map_err(|_| EventDecodeError::Malformed(crate::event::HEX_ID_EXPECTED))?;
    let Some(seq_num) = SeqNum::parse(seq) else {
        return malformed("expected a positive safe integer");
    };
    let (changes, sealed) = match m.get(&Key::Int(KEY_SEALED)) {
        Some(Value::Bytes(under)) => match partition.as_ref().and_then(|p| open(p, under)) {
            // no key: the event is carried whole and folds to nothing, which is custody without judgment
            None => (Vec::new(), true),
            Some(plain) => {
                let list = decode(&plain).map_err(|e| EventDecodeError::Malformed(e.message))?;
                (decode_change_list(&list)?, false)
            }
        },
        Some(_) => return malformed("a sealed payload is not bytes"),
        None => match m.get(&Key::Int(KEY_CHANGES)) {
            Some(list) => (decode_change_list(list)?, false),
            None => return malformed("changes is not an array"),
        },
    };
    let blank = blank_from_cbor(m.get(&Key::Int(KEY_BLANK)))?;
    if blank.is_some() && (!changes.is_empty() || sealed) {
        return malformed("a blank carries no changes");
    }
    Ok(SyncEvent {
        blank,
        basis: basis_from_cbor(m.get(&Key::Int(KEY_BASIS)), &peer_id, seq_num),
        user: user_from_cbor(m.get(&Key::Int(KEY_USER)))?,
        peer_id,
        seq_num,
        hlc: Hlc::new(
            ms as i64,
            u32::try_from(logical)
                .map_err(|_| EventDecodeError::Malformed("logical counter too large"))?,
        ),
        procedure: procedure.clone(),
        partition,
        changes,
        sealed,
        // lenient on purpose: an old build skips both keys and folds the event, so refusing it
        // over a malformed one would park what every old peer folded
        action: id16(m.get(&Key::Int(KEY_ACTION))),
        undo_of: id16(m.get(&Key::Int(KEY_UNDO_OF))),
        // the same leniency, for the same reason: a build from before D31 skips the key whatever
        // it holds, so anything but a positive integer reads as no version at all
        schema_version: safe_non_negative(m.get(&Key::Int(KEY_SCHEMA_VERSION)))
            .and_then(SchemaVersion::parse),
    })
}
