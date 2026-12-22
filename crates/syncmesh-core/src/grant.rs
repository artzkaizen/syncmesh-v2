//! A grant: whose a device is, and what it may do in each partition it is in (D08, D54).
//!
//! A grant travels as a list of records, `[[core, sig], …]`: one that names no partition, and one
//! per partition with the role held there. Each is signed by itself, so a device is handed the
//! records about partitions it is in and checks them without learning that there are others.
//!
//! Record core map keys, frozen by `conformance/grant-vectors.json`: `v`0 `account`1 `device`2
//! `role`3 `scope`4 `issuedAt`5 `expiresAt`6 `claims`7 `keys`8 `past`9 `endedAt`10. Signed by the
//! issuing server, whose key the verifier is configured with: the core does not name its own
//! verifier.

use std::collections::BTreeMap;

use crate::cbor::{Key, MalformedCbor, Value, decode, encode};
use crate::claims::{Claims, claims_from_cbor, claims_to_cbor};
use crate::event::{PartitionKey, PeerId};
use crate::identity::{Identity, verify};
use crate::signed::{peer_from_bytes, safe_non_negative};

const KEY_V: i64 = 0;
const KEY_ACCOUNT: i64 = 1;
const KEY_DEVICE: i64 = 2;
const KEY_ROLE: i64 = 3;
const KEY_SCOPE: i64 = 4;
const KEY_ISSUED_AT: i64 = 5;
const KEY_EXPIRES_AT: i64 = 6;
const KEY_CLAIMS: i64 = 7;
const KEY_KEYS: i64 = 8;
const KEY_PAST: i64 = 9;
const KEY_ENDED_AT: i64 = 10;

/// The first element of a scope that names one partition by its exact key.
const SCOPE_PARTITION: i64 = 0;

/// One partition's content key for one epoch, sealed to the grant's device. A list of these,
/// because after a rotation a device needs the newest epoch to write and the older ones to read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedKey {
    pub partition: PartitionKey,
    pub epoch: u64,
    pub wrapped: Vec<u8>,
}

/// What somebody was in one partition: the role they held, and what was vouched for.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Standing {
    pub role: Option<String>,
    pub claims: Claims,
}

/// A standing somebody no longer has, and the moment they stopped having it.
#[derive(Debug, Clone, PartialEq)]
pub struct PastStanding {
    pub until_ms: i64,
    pub standing: Standing,
}

/// What one record is about. "Every workspace within an organization" (plan/api-redesign.md,
/// 15.8) is a second form; a record of a form this build does not know is skipped, and the
/// records beside it stand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrantScope {
    Partition(PartitionKey),
}

/// One signed record of a device's access.
#[derive(Debug, Clone, PartialEq)]
pub struct GrantRecord {
    pub account: String,
    pub device: PeerId,
    pub standing: Standing,
    /// `None` on the record that says whose the device is and names no partition.
    pub scope: Option<GrantScope>,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// What the holder was here before, oldest first: a write is judged by the standing its
    /// author had when it was made.
    pub past: Vec<PastStanding>,
    /// When the holder's access here ended.
    pub ended_at_ms: Option<i64>,
    /// `(epoch, wrapped)` for each content key of a sealed partition.
    pub keys: Vec<(u64, Vec<u8>)>,
}

impl GrantRecord {
    pub const VERSION: i64 = 2;
}

/// One record as it travels: its core, and the issuer's signature over exactly those bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedRecord {
    pub core: Vec<u8>,
    pub sig: Vec<u8>,
}

/// What a grant says about its device in one partition.
#[derive(Debug, Clone, PartialEq)]
pub struct GrantEntry {
    pub partition: PartitionKey,
    pub account: String,
    pub standing: Standing,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub past: Vec<PastStanding>,
    /// The entry stays once access ended: earlier writes are judged by it.
    pub ended_at_ms: Option<i64>,
}

impl GrantEntry {
    /// What the holder was when a write was made, then each thing they have been since. `None`
    /// is a write being made now. Empty when their access here had ended.
    pub fn standings_at(&self, at_ms: Option<f64>) -> Vec<&Standing> {
        let before = |until: i64| at_ms.is_some_and(|at| at < until as f64);
        let last = self.ended_at_ms.is_none_or(before);
        self.past
            .iter()
            .filter(|was| before(was.until_ms))
            .map(|was| &was.standing)
            .chain(last.then_some(&self.standing))
            .collect()
    }
}

/// What is held of one device's access, read from its records.
#[derive(Debug, Clone, PartialEq)]
pub struct Grant {
    pub account: String,
    pub device: PeerId,
    /// The role held in every partition named here, where it is one role; `None` when the roles
    /// differ. [`Grant::standing`] answers for one partition.
    pub role: Option<String>,
    /// The partitions the device is in now: every entry that has not ended.
    pub partitions: Vec<PartitionKey>,
    pub entries: Vec<GrantEntry>,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// Free-form facts the issuing server vouches for; `allow` rules read them.
    pub claims: Claims,
    /// Content keys for the sealed partitions this grant admits; empty for most grants.
    pub keys: Vec<WrappedKey>,
}

/// A person's own partition declares no roles, so it says nothing about which one they hold.
fn is_personal(partition: &PartitionKey) -> bool {
    partition.as_str().starts_with("user:")
}

impl Grant {
    /// What a device's records say together: one entry per partition, and the newest word on the
    /// rest. `None` for no record at all.
    pub fn from_records(records: &[&GrantRecord]) -> Option<Grant> {
        let newest = newest(records.iter().copied())?;
        let own = records.iter().find(|record| record.scope.is_none());
        let mut entries = Vec::new();
        let mut keys = Vec::new();
        for record in records {
            let Some(GrantScope::Partition(partition)) = &record.scope else {
                continue;
            };
            entries.push(GrantEntry {
                partition: partition.clone(),
                account: record.account.clone(),
                standing: record.standing.clone(),
                issued_at_ms: record.issued_at_ms,
                expires_at_ms: record.expires_at_ms,
                past: record.past.clone(),
                ended_at_ms: record.ended_at_ms,
            });
            keys.extend(record.keys.iter().map(|(epoch, wrapped)| WrappedKey {
                partition: partition.clone(),
                epoch: *epoch,
                wrapped: wrapped.clone(),
            }));
        }
        let live: Vec<&GrantEntry> = entries.iter().filter(|e| e.ended_at_ms.is_none()).collect();
        let mut shared = live.iter().filter(|e| !is_personal(&e.partition));
        let role = match shared.next() {
            None => newest.standing.role.clone(),
            Some(first) => shared
                .all(|e| e.standing.role == first.standing.role)
                .then(|| first.standing.role.clone())
                .flatten(),
        };
        Some(Grant {
            account: newest.account.clone(),
            device: newest.device.clone(),
            role,
            partitions: live.iter().map(|e| e.partition.clone()).collect(),
            issued_at_ms: newest.issued_at_ms,
            expires_at_ms: own.map(|record| record.expires_at_ms).unwrap_or_else(|| {
                records
                    .iter()
                    .map(|record| record.expires_at_ms)
                    .max()
                    .unwrap_or(newest.expires_at_ms)
            }),
            claims: newest.standing.claims.clone(),
            keys,
            entries,
        })
    }

    pub fn entry(&self, partition: &PartitionKey) -> Option<&GrantEntry> {
        self.entries.iter().find(|e| &e.partition == partition)
    }

    /// The grant as it holds at `now_ms`: without the partitions whose record has ended, or
    /// `None` once all of it has.
    pub fn at(&self, now_ms: i64) -> Option<Grant> {
        if now_ms > self.expires_at_ms {
            return None;
        }
        let mut live = self.clone();
        live.partitions
            .retain(|p| self.entry(p).is_some_and(|e| now_ms <= e.expires_at_ms));
        Some(live)
    }

    /// What the holder is in one partition: the role held there, and none where they have no
    /// access. What is in no partition, and what is a person's own, needs no entry to be theirs.
    pub fn standing(&self, partition: Option<&PartitionKey>) -> Standing {
        let entry = partition.and_then(|p| self.entry(p));
        let role = match (partition, entry) {
            (_, Some(entry)) if entry.ended_at_ms.is_none() => entry.standing.role.clone(),
            (None, _) => self.role.clone(),
            (Some(p), None) if is_personal(p) => self.role.clone(),
            _ => None,
        };
        Standing {
            role,
            claims: entry.map_or(&self.claims, |e| &e.standing.claims).clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrantError {
    Cbor(MalformedCbor),
    Malformed(&'static str),
    /// No record verifies: the signature covers other bytes, or is not the issuer's.
    BadSignature,
    /// Well-signed, but the caller's clock is past `expires_at_ms`.
    Expired {
        expires_at_ms: i64,
    },
}

impl std::fmt::Display for GrantError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GrantError::Cbor(e) => write!(f, "{e}"),
            GrantError::Malformed(m) => write!(f, "malformed grant: {m}"),
            GrantError::BadSignature => {
                f.write_str("signature does not cover the received core, or is not the issuer's")
            }
            GrantError::Expired { expires_at_ms } => {
                write!(f, "grant expired at epoch ms {expires_at_ms}")
            }
        }
    }
}

impl std::error::Error for GrantError {}

fn malformed<T>(m: &'static str) -> Result<T, GrantError> {
    Err(GrantError::Malformed(m))
}

/// The core bytes one record's signature covers.
pub fn encode_grant_record(record: &GrantRecord) -> Vec<u8> {
    let mut core = vec![
        (Key::Int(KEY_V), Value::Int(GrantRecord::VERSION)),
        (Key::Int(KEY_ACCOUNT), Value::Text(record.account.clone())),
        (
            Key::Int(KEY_DEVICE),
            Value::Bytes(record.device.key_bytes().to_vec()),
        ),
        (Key::Int(KEY_ISSUED_AT), Value::Int(record.issued_at_ms)),
        (Key::Int(KEY_EXPIRES_AT), Value::Int(record.expires_at_ms)),
        (
            Key::Int(KEY_CLAIMS),
            claims_to_cbor(&record.standing.claims),
        ),
    ];
    if let Some(role) = &record.standing.role {
        core.push((Key::Int(KEY_ROLE), Value::Text(role.clone())));
    }
    if let Some(GrantScope::Partition(partition)) = &record.scope {
        let named = Value::Text(partition.as_str().to_owned());
        core.push((
            Key::Int(KEY_SCOPE),
            Value::Array(vec![Value::Int(SCOPE_PARTITION), named]),
        ));
    }
    if !record.keys.is_empty() {
        let keys = record.keys.iter().map(|(epoch, wrapped)| {
            Value::Array(vec![
                Value::Int(*epoch as i64),
                Value::Bytes(wrapped.clone()),
            ])
        });
        core.push((Key::Int(KEY_KEYS), Value::Array(keys.collect())));
    }
    if !record.past.is_empty() {
        let past = record.past.iter().map(|was| {
            Value::Array(vec![
                Value::Int(was.until_ms),
                was.standing.role.clone().map_or(Value::Null, Value::Text),
                claims_to_cbor(&was.standing.claims),
            ])
        });
        core.push((Key::Int(KEY_PAST), Value::Array(past.collect())));
    }
    if let Some(ended) = record.ended_at_ms {
        core.push((Key::Int(KEY_ENDED_AT), Value::Int(ended)));
    }
    encode(&Value::map(core))
}

/// What an issuer is asked for; `issue_grant` turns it into a signed grant.
#[derive(Debug, Clone, PartialEq)]
pub struct GrantRequest {
    pub account: String,
    pub device: PeerId,
    /// The role held in every partition named.
    pub role: Option<String>,
    pub partitions: Vec<PartitionKey>,
    pub claims: Claims,
    /// Already wrapped to `device`; the issuer holds the partition keys, the grant carries copies.
    pub keys: Vec<WrappedKey>,
    /// How long the grant holds. The TypeScript takes a `Temporal.Duration` and reads days as UTC
    /// calendar days, which in UTC are always exactly 86 400 000 ms — so milliseconds lose nothing.
    pub valid_for_ms: i64,
    pub now_ms: i64,
}

/// Mints a signed grant as wire bytes: the record that names no partition, then one for each. A
/// grant issued over an earlier one, with what its holder was before, is the TypeScript
/// authority's to mint: a Rust device never re-issues.
pub fn issue_grant(issuer: &Identity, request: &GrantRequest) -> Vec<u8> {
    let own = GrantRecord {
        account: request.account.clone(),
        device: request.device.clone(),
        standing: Standing {
            role: request.role.clone(),
            claims: request.claims.clone(),
        },
        scope: None,
        issued_at_ms: request.now_ms,
        expires_at_ms: request.now_ms.saturating_add(request.valid_for_ms),
        past: Vec::new(),
        ended_at_ms: None,
        keys: Vec::new(),
    };
    let named = request.partitions.iter().map(|partition| GrantRecord {
        scope: Some(GrantScope::Partition(partition.clone())),
        keys: request
            .keys
            .iter()
            .filter(|key| &key.partition == partition)
            .map(|key| (key.epoch, key.wrapped.clone()))
            .collect(),
        ..own.clone()
    });
    let records: Vec<GrantRecord> = std::iter::once(own.clone()).chain(named).collect();
    issue_records(issuer, &records)
}

/// Signs records exactly as given, as one grant's wire bytes.
pub fn issue_records(issuer: &Identity, records: &[GrantRecord]) -> Vec<u8> {
    let signed: Vec<SignedRecord> = records
        .iter()
        .map(|record| {
            let core = encode_grant_record(record);
            let sig = issuer.sign(&core).to_vec();
            SignedRecord { core, sig }
        })
        .collect();
    join_grant(signed.iter())
}

/// A grant's bytes as its records, none of them judged.
pub fn split_grant(wire: &[u8]) -> Result<Vec<SignedRecord>, GrantError> {
    let Value::Array(items) = decode(wire).map_err(GrantError::Cbor)? else {
        return malformed("a grant is not a list");
    };
    if items.is_empty() {
        return malformed("a grant is not a list");
    }
    items
        .into_iter()
        .map(|item| match item.as_array() {
            Some([Value::Bytes(core), Value::Bytes(sig)]) => Ok(SignedRecord {
                core: core.clone(),
                sig: sig.clone(),
            }),
            _ => malformed("a record is not [core, sig]"),
        })
        .collect()
}

pub fn join_grant<'a>(records: impl Iterator<Item = &'a SignedRecord>) -> Vec<u8> {
    encode(&Value::Array(
        records
            .map(|record| {
                Value::Array(vec![
                    Value::Bytes(record.core.clone()),
                    Value::Bytes(record.sig.clone()),
                ])
            })
            .collect(),
    ))
}

/// A record that verified, beside the bytes it was read from.
#[derive(Debug, Clone, PartialEq)]
pub struct HeldRecord {
    pub record: GrantRecord,
    pub signed: SignedRecord,
}

/// A grant whose records verified, and exactly the records that stand.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenGrant {
    pub value: Grant,
    pub records: Vec<HeldRecord>,
    /// Why each record the issuer signed and this build cannot read was left out. What was held
    /// about its partition goes on standing, so whoever runs the device is told.
    pub unread: Vec<GrantError>,
}

/// The records of one device that stand, wherever they are read: the newest about each partition,
/// and of those only the ones of the account the newest of all names. A device is one person's,
/// so what an earlier account held on it is over, whichever parts of the two a reader was sent.
pub fn standing_records(records: Vec<HeldRecord>) -> Vec<HeldRecord> {
    let mut held: Vec<HeldRecord> = Vec::new();
    for next in records {
        match held
            .iter_mut()
            .find(|h| h.record.scope == next.record.scope)
        {
            Some(h) if next.record.issued_at_ms <= h.record.issued_at_ms => {}
            Some(h) => *h = next,
            None => held.push(next),
        }
    }
    let account = newest(held.iter().map(|h| &h.record)).map(|record| record.account.clone());
    held.retain(|h| Some(&h.record.account) == account.as_ref());
    held
}

/// The newest mint; of two minted at once, the one every device picks alike.
fn newest<'a>(records: impl Iterator<Item = &'a GrantRecord>) -> Option<&'a GrantRecord> {
    records.reduce(|a, b| {
        let later = b.issued_at_ms > a.issued_at_ms
            || (b.issued_at_ms == a.issued_at_ms && b.account < a.account);
        if later { b } else { a }
    })
}

/// Decodes a grant and keeps the records the issuer signed. One that does not verify, or whose
/// form this build does not know, is left out and the rest stand; with none left the first
/// failure is the answer. Records of two accounts read as [`standing_records`] says. It does not
/// ask whether the grant is still good: one that has ended is still what a write made while it
/// was good is judged by. Never panics.
pub fn parse_grant(wire: &[u8], issuer: &PeerId) -> Result<OpenGrant, GrantError> {
    let mut read: Vec<HeldRecord> = Vec::new();
    let mut unread = Vec::new();
    let mut failed = None;
    for signed in split_grant(wire)? {
        if !verify(&signed.core, &signed.sig, &issuer.key_bytes()) {
            failed = failed.or(Some(GrantError::BadSignature));
            continue;
        }
        match decode_grant_record(&signed.core) {
            Ok(record) => {
                let of_device = read
                    .first()
                    .is_none_or(|first| first.record.device == record.device);
                if of_device {
                    read.push(HeldRecord { record, signed });
                }
            }
            Err(e) => {
                failed = failed.or(Some(e.clone()));
                unread.push(e);
            }
        }
    }
    let records = standing_records(read);
    let standing: Vec<&GrantRecord> = records.iter().map(|held| &held.record).collect();
    match Grant::from_records(&standing) {
        Some(value) => Ok(OpenGrant {
            value,
            records,
            unread,
        }),
        None => Err(failed.unwrap_or(GrantError::BadSignature)),
    }
}

/// [`parse_grant`], and the grant has not ended: expiry is judged against the caller's `now_ms`
/// (a grant is expired only once `now` is past `expires_at_ms`). Never panics.
pub fn verify_grant(wire: &[u8], issuer: &PeerId, now_ms: i64) -> Result<OpenGrant, GrantError> {
    let mut open = parse_grant(wire, issuer)?;
    match open.value.at(now_ms) {
        Some(live) => {
            open.value = live;
            Ok(open)
        }
        None => Err(GrantError::Expired {
            expires_at_ms: open.value.expires_at_ms,
        }),
    }
}

/// Which device a grant is for and when its newest record was minted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantOrigin {
    pub device: PeerId,
    pub issued_at_ms: i64,
}

/// One record's place among its device's, read from its core without judging the rest of it.
struct RecordOrigin {
    device: PeerId,
    issued_at_ms: i64,
    scope: Option<GrantScope>,
}

fn record_origin(core: &[u8]) -> Result<RecordOrigin, GrantError> {
    let Value::Map(m) = decode(core).map_err(GrantError::Cbor)? else {
        return malformed("core is not a map");
    };
    if m.get(&Key::Int(KEY_V)) != Some(&Value::Int(GrantRecord::VERSION)) {
        return malformed("unsupported version");
    }
    let Some(issued_at_ms) = safe_non_negative(m.get(&Key::Int(KEY_ISSUED_AT))) else {
        return malformed("issuedAt is not epoch ms");
    };
    Ok(RecordOrigin {
        device: decode_device(&m)?,
        issued_at_ms,
        scope: decode_scope(m.get(&Key::Int(KEY_SCOPE)))?,
    })
}

/// The records of `wire` this build can place, unverified; an error when there are none.
fn placed(wire: &[u8]) -> Result<Vec<(RecordOrigin, SignedRecord)>, GrantError> {
    let found: Vec<_> = split_grant(wire)?
        .into_iter()
        .filter_map(|signed| Some((record_origin(&signed.core).ok()?, signed)))
        .collect();
    if found.is_empty() {
        return malformed("this build reads no record of it");
    }
    Ok(found)
}

/// Reads a grant's device and mint time *without* checking a signature, for a hop that routes
/// grants but holds no issuer key (the relay, D09/D14). No right may follow from this; anything
/// that decides what a device may do calls `verify_grant`.
pub fn read_grant_origin(wire: &[u8]) -> Result<GrantOrigin, GrantError> {
    let newest = placed(wire)?
        .into_iter()
        .rev()
        .map(|(origin, _)| origin)
        .max_by_key(|origin| origin.issued_at_ms);
    newest.map_or_else(
        || malformed("this build reads no record of it"),
        |origin| {
            Ok(GrantOrigin {
                device: origin.device,
                issued_at_ms: origin.issued_at_ms,
            })
        },
    )
}

/// The part of a grant one reader may be sent: whose the device is, and the records about
/// partitions the reader is in. It names no other partition. A device's own grant is its to read
/// whole. `None` when the grant names partitions and the reader is in none of them.
pub fn slice_grant(wire: &[u8], reader: &PeerId, partitions: &[PartitionKey]) -> Option<Vec<u8>> {
    let records = placed(wire).ok()?;
    if records.first().is_some_and(|(o, _)| &o.device == reader) {
        return Some(wire.to_vec());
    }
    let kept: Vec<_> = records
        .iter()
        .filter(|(origin, _)| match &origin.scope {
            None => true,
            Some(GrantScope::Partition(p)) => partitions.contains(p),
        })
        .collect();
    let names = |origin: &RecordOrigin| origin.scope.is_some();
    if records.iter().any(|(o, _)| names(o)) && !kept.iter().any(|(o, _)| names(o)) {
        return None;
    }
    Some(join_grant(kept.into_iter().map(|(_, signed)| signed)))
}

/// The record of a grant that names no partition: what a reader in none of its partitions needs
/// to check a write that is in no partition either. `None` when the grant came without one.
pub fn device_record(wire: &[u8]) -> Option<Vec<u8>> {
    let records = placed(wire).ok()?;
    let own: Vec<_> = records
        .iter()
        .filter(|(origin, _)| origin.scope.is_none())
        .map(|(_, signed)| signed)
        .collect();
    (!own.is_empty()).then(|| join_grant(own.into_iter()))
}

/// Two grants of one device as one, the newer record of each partition kept, unverified as
/// [`read_grant_origin`] is. `None` when `wire` brings nothing `held` lacks.
pub fn merge_grant_wires(held: &[u8], wire: &[u8]) -> Option<Vec<u8>> {
    let mut records = placed(held).unwrap_or_default();
    let mut moved = false;
    for (origin, signed) in placed(wire).unwrap_or_default() {
        match records.iter_mut().find(|(o, _)| o.scope == origin.scope) {
            Some((current, _)) if origin.issued_at_ms <= current.issued_at_ms => continue,
            Some(slot) => *slot = (origin, signed),
            None => records.push((origin, signed)),
        }
        moved = true;
    }
    moved.then(|| join_grant(records.iter().map(|(_, signed)| signed)))
}

type Core = BTreeMap<Key, Value>;

fn decode_device(m: &Core) -> Result<PeerId, GrantError> {
    match m.get(&Key::Int(KEY_DEVICE)) {
        Some(Value::Bytes(device)) => peer_from_bytes(device).map_err(GrantError::Malformed),
        _ => malformed("device is not bytes"),
    }
}

/// Decodes one record's core without judging its signature or expiry; ignores keys it has no
/// name for.
pub fn decode_grant_record(core: &[u8]) -> Result<GrantRecord, GrantError> {
    let Value::Map(m) = decode(core).map_err(GrantError::Cbor)? else {
        return malformed("core is not a map");
    };
    let get = |k: i64| m.get(&Key::Int(k));
    if get(KEY_V) != Some(&Value::Int(GrantRecord::VERSION)) {
        return malformed("unsupported version");
    }
    let account = match get(KEY_ACCOUNT) {
        Some(Value::Text(a)) if !a.is_empty() => a.clone(),
        _ => return malformed("account is not text"),
    };
    let role = match get(KEY_ROLE) {
        None => None,
        Some(Value::Text(r)) => Some(r.clone()),
        Some(_) => return malformed("role is not text"),
    };
    let window = safe_non_negative(get(KEY_ISSUED_AT)).zip(safe_non_negative(get(KEY_EXPIRES_AT)));
    let Some((issued_at_ms, expires_at_ms)) = window.filter(|(from, to)| from <= to) else {
        return malformed("validity window is not two ordered epoch ms");
    };
    let ended_at_ms = match get(KEY_ENDED_AT) {
        None => None,
        value => match safe_non_negative(value).filter(|at| *at <= issued_at_ms) {
            None => return malformed("endedAt is not an epoch ms before the record was issued"),
            at => at,
        },
    };
    Ok(GrantRecord {
        account,
        device: decode_device(&m)?,
        scope: decode_scope(get(KEY_SCOPE))?,
        issued_at_ms,
        expires_at_ms,
        keys: decode_keys(get(KEY_KEYS))?,
        past: decode_past(get(KEY_PAST), ended_at_ms.unwrap_or(issued_at_ms))?,
        standing: Standing {
            role,
            claims: claims_from_cbor(get(KEY_CLAIMS)).map_err(GrantError::Malformed)?,
        },
        ended_at_ms,
    })
}

fn decode_scope(value: Option<&Value>) -> Result<Option<GrantScope>, GrantError> {
    let Some(value) = value else {
        return Ok(None);
    };
    match value.as_array() {
        Some([Value::Int(SCOPE_PARTITION), Value::Text(partition)]) => {
            PartitionKey::parse(partition)
                .map(|key| Some(GrantScope::Partition(key)))
                .map_err(|e| GrantError::Malformed(e.message))
        }
        Some([Value::Int(SCOPE_PARTITION), _]) => malformed("partition is not text"),
        _ => malformed("this build does not read the scope"),
    }
}

/// `[[epoch, wrapped], …]`, or nothing. Entries longer than two are read by their first two, as
/// the TypeScript destructures them.
fn decode_keys(value: Option<&Value>) -> Result<Vec<(u64, Vec<u8>)>, GrantError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Value::Array(entries) = value else {
        return malformed("keys is not a list");
    };
    entries
        .iter()
        .map(|entry| {
            let Some([epoch, wrapped, ..]) = entry.as_array() else {
                return malformed("a key is not a pair");
            };
            let Some(epoch) = safe_non_negative(Some(epoch)) else {
                return malformed("a key's epoch is not a count");
            };
            let Value::Bytes(wrapped) = wrapped else {
                return malformed("a wrapped key is not bytes");
            };
            Ok((epoch as u64, wrapped.clone()))
        })
        .collect()
}

/// `[[until, role or null, claims], …]`, oldest first and none after `end`.
fn decode_past(value: Option<&Value>, end: i64) -> Result<Vec<PastStanding>, GrantError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Value::Array(entries) = value else {
        return malformed("past is not a list");
    };
    let mut last = 0;
    entries
        .iter()
        .map(|entry| {
            let Some([until, role, claims, ..]) = entry.as_array() else {
                return malformed("a past standing is short");
            };
            let Some(until_ms) =
                safe_non_negative(Some(until)).filter(|at| (last..=end).contains(at))
            else {
                return malformed("past standings are not in order");
            };
            last = until_ms;
            let role = match role {
                Value::Null => None,
                Value::Text(role) => Some(role.clone()),
                _ => return malformed("role is not text"),
            };
            let claims = claims_from_cbor(Some(claims)).map_err(GrantError::Malformed)?;
            Ok(PastStanding {
                until_ms,
                standing: Standing { role, claims },
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::JsonValue;

    const NOW: i64 = 1_700_000_000_000;
    const HOUR: i64 = 3_600_000;

    fn issuer() -> Identity {
        Identity::from_seed(&[1; 32])
    }

    fn device() -> PeerId {
        Identity::from_seed(&[2; 32]).peer_id().clone()
    }

    fn request() -> GrantRequest {
        GrantRequest {
            account: "acct_a".into(),
            device: device(),
            role: Some("member".into()),
            partitions: vec![PartitionKey::parse("org:acme").unwrap()],
            claims: BTreeMap::new(),
            keys: Vec::new(),
            valid_for_ms: HOUR,
            now_ms: NOW,
        }
    }

    fn signed(core: &Value) -> Vec<u8> {
        let core = encode(core);
        let sig = issuer().sign(&core).to_vec();
        join_grant([SignedRecord { core, sig }].iter())
    }

    #[test]
    fn round_trips_every_field_including_keys() {
        let mut req = request();
        req.claims.insert(
            "permissions".into(),
            JsonValue::Array(vec![JsonValue::Text("read".into()), JsonValue::Number(1.5)]),
        );
        req.keys = vec![WrappedKey {
            partition: PartitionKey::parse("org:acme").unwrap(),
            epoch: 3,
            wrapped: vec![9; 48],
        }];
        let wire = issue_grant(&issuer(), &req);
        let got = verify_grant(&wire, issuer().peer_id(), NOW).unwrap();
        assert_eq!(got.value.expires_at_ms, NOW + HOUR);
        assert_eq!(got.value.keys, req.keys);
        assert_eq!(got.value.claims, req.claims);
        for held in &got.records {
            assert_eq!(encode_grant_record(&held.record), held.signed.core);
        }
        assert_eq!(join_grant(got.records.iter().map(|r| &r.signed)), wire);
    }

    #[test]
    fn expiry_is_judged_against_the_callers_clock() {
        let wire = issue_grant(&issuer(), &request());
        assert!(verify_grant(&wire, issuer().peer_id(), NOW + HOUR).is_ok());
        assert_eq!(
            verify_grant(&wire, issuer().peer_id(), NOW + HOUR + 1),
            Err(GrantError::Expired {
                expires_at_ms: NOW + HOUR
            })
        );
    }

    #[test]
    fn a_wrong_issuer_or_flipped_byte_is_a_bad_signature_and_garbage_is_a_value() {
        let wire = issue_grant(&issuer(), &request());
        assert_eq!(
            verify_grant(&wire, &device(), NOW),
            Err(GrantError::BadSignature)
        );
        // the record that was changed gives nothing, and the one beside it stands
        let mut flipped = wire.clone();
        let last = flipped.len() - 1;
        flipped[last] ^= 1;
        let left = verify_grant(&flipped, issuer().peer_id(), NOW).unwrap();
        assert!(left.value.partitions.is_empty());
        let records = split_grant(&wire).unwrap();
        let mut alone = join_grant(records[..1].iter());
        alone[10] ^= 1;
        assert!(verify_grant(&alone, issuer().peer_id(), NOW).is_err());
        for bad in [&[][..], &[0x80], &[0x82], &[0x82, 0x40, 0x41]] {
            assert!(verify_grant(bad, issuer().peer_id(), NOW).is_err());
        }
    }

    #[test]
    fn a_well_signed_core_with_the_wrong_shape_is_malformed() {
        let base = |extra: Vec<(Key, Value)>| {
            let mut m = vec![
                (Key::Int(0), Value::Int(2)),
                (Key::Int(1), Value::text("acct")),
                (Key::Int(2), Value::Bytes(device().key_bytes().to_vec())),
                (Key::Int(5), Value::Int(1)),
                (Key::Int(6), Value::Int(2)),
                (Key::Int(7), Value::map([])),
            ];
            m.extend(extra);
            Value::map(m)
        };
        let cases = [
            (
                vec![(
                    Key::Int(4),
                    Value::Array(vec![Value::Int(0), Value::text("acme")]),
                )],
                "expected kind:id",
            ),
            (vec![(Key::Int(0), Value::Int(1))], "unsupported version"),
            (vec![(Key::Int(1), Value::text(""))], "account is not text"),
            (
                vec![(Key::Int(5), Value::Int(3))],
                "validity window is not two ordered epoch ms",
            ),
            (vec![(Key::Int(3), Value::Int(1))], "role is not text"),
            (
                vec![(Key::Int(7), Value::Bytes(vec![1]))],
                "claims cannot carry bytes",
            ),
            (
                vec![(Key::Int(7), Value::Array(vec![]))],
                "claims is not an object",
            ),
            (
                vec![(Key::Int(7), Value::map([(Key::Int(1), Value::Null)]))],
                "claim keys must be text",
            ),
            (vec![(Key::Int(8), Value::Int(1))], "keys is not a list"),
            (
                vec![(
                    Key::Int(8),
                    Value::Array(vec![Value::Array(vec![Value::Int(1)])]),
                )],
                "a key is not a pair",
            ),
            (
                vec![(Key::Int(2), Value::Bytes(vec![0; 31]))],
                crate::event::HEX_ID_EXPECTED,
            ),
        ];
        for (extra, says) in cases {
            assert_eq!(
                verify_grant(&signed(&base(extra)), issuer().peer_id(), 0),
                Err(GrantError::Malformed(says)),
                "{says}"
            );
        }
        // absent claims read as an empty object; unknown keys are ignored
        let mut ok = base(vec![(Key::Int(99), Value::text("from a newer build"))]);
        if let Value::Map(m) = &mut ok {
            m.remove(&Key::Int(7));
        }
        let got = verify_grant(&signed(&ok), issuer().peer_id(), 0).unwrap();
        assert!(got.value.claims.is_empty());
        let held = &got.records[0];
        assert_ne!(encode_grant_record(&held.record), held.signed.core);
    }

    #[test]
    fn origin_is_read_without_a_key() {
        let wire = issue_grant(&issuer(), &request());
        assert_eq!(
            read_grant_origin(&wire).unwrap(),
            GrantOrigin {
                device: device(),
                issued_at_ms: NOW
            }
        );
        assert!(read_grant_origin(&[0x82, 0x40, 0x40]).is_err());
    }
}
