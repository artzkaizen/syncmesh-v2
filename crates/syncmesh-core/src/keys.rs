//! Which keys a mesh has (`wire/src/key-chain.ts`, `group-keys.ts`): signed records that travel
//! beside those of access, so whoever hands on a device's access hands on what it takes to
//! believe it.
//!
//! A mesh with a server says which key signs access, by its recovery key alone, and which key the
//! server writes with, by the signing key. A group with no server says who owns it, by its
//! recovery key. Every reader checks each record by itself.

use std::collections::BTreeMap;

use crate::cbor::{Value, decode, encode};
use crate::event::{PeerId, SeqNum};
use crate::grant::SignedRecord;
use crate::identity::{Identity, verify};
use crate::signed::{peer_from_bytes, safe_non_negative};

const SIGNING: &str = "syncmesh/signing-key";
const SERVER: &str = "syncmesh/server-key";
const OWNER: &str = "syncmesh/group-owner";
const ENDED: &str = "syncmesh/group-key-ended";

fn fields(record: &SignedRecord) -> Vec<Value> {
    match decode(&record.core) {
        Ok(Value::Array(fields)) => fields,
        _ => Vec::new(),
    }
}

fn kind(fields: &[Value]) -> Option<&str> {
    match fields.first() {
        Some(Value::Text(kind)) => Some(kind),
        _ => None,
    }
}

/// Whether a record beside those of access is about a mesh's keys.
pub fn is_key_record(record: &SignedRecord) -> bool {
    // a record of access is a map: only a list is worth decoding, and its first byte says which
    record.core.first().is_some_and(|byte| byte >> 5 == 4)
        && matches!(
            kind(&fields(record)),
            Some(SIGNING | SERVER | OWNER | ENDED)
        )
}

fn signed_by(record: &SignedRecord, key: &PeerId) -> bool {
    verify(&record.core, &record.sig, &key.key_bytes())
}

fn peer(value: Option<&Value>) -> Option<PeerId> {
    match value {
        Some(Value::Bytes(bytes)) => peer_from_bytes(bytes).ok(),
        _ => None,
    }
}

fn instant(value: Option<&Value>) -> Option<i64> {
    safe_non_negative(value)
}

fn count(value: Option<&Value>) -> Option<u64> {
    safe_non_negative(value)
        .filter(|n| *n > 0)
        .map(|n| n as u64)
}

fn text(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::Text(text)) => Some(text.clone()),
        _ => None,
    }
}

fn sequence(value: Option<&Value>) -> Option<SeqNum> {
    count(value).and_then(SeqNum::parse)
}

fn bytes(key: &PeerId) -> Value {
    Value::Bytes(key.key_bytes().to_vec())
}

fn sign(by: &Identity, core: Vec<Value>) -> SignedRecord {
    let core = encode(&Value::Array(core));
    let sig = by.sign(&core).to_vec();
    SignedRecord { core, sig }
}

/// The key that signs access from now on, said by the recovery key alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SigningKeyRecord {
    /// Counts replacements from 1: a device follows the highest it has heard of.
    pub n: u64,
    pub key: PeerId,
    pub at_ms: i64,
    /// Until when what the key before it signed is still believed.
    pub overlap_ms: i64,
}

/// One key the server wrote with before.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetiredKey {
    pub peer: PeerId,
    /// Its last write; `None` where that is not known, as after a restore from a backup.
    pub through: Option<SeqNum>,
}

/// The key the server writes with from now on, said by the signing key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerKeyRecord {
    pub n: u64,
    pub key: PeerId,
    pub at_ms: i64,
    /// Every key it had before, each with where it ended.
    pub retired: Vec<RetiredKey>,
    /// The server went back to a backup of this time.
    pub restored_ms: Option<i64>,
}

pub fn sign_signing_key(recovery: &Identity, record: &SigningKeyRecord) -> SignedRecord {
    sign(
        recovery,
        vec![
            Value::text(SIGNING),
            Value::Int(record.n as i64),
            bytes(&record.key),
            Value::Int(record.at_ms),
            Value::Int(record.overlap_ms),
        ],
    )
}

pub fn sign_server_key(signing: &Identity, record: &ServerKeyRecord) -> SignedRecord {
    let retired = record.retired.iter().map(|each| {
        Value::Array(vec![
            bytes(&each.peer),
            each.through
                .map_or(Value::Null, |n| Value::Int(n.get() as i64)),
        ])
    });
    sign(
        signing,
        vec![
            Value::text(SERVER),
            Value::Int(record.n as i64),
            bytes(&record.key),
            Value::Int(record.at_ms),
            Value::Array(retired.collect()),
            record.restored_ms.map_or(Value::Null, Value::Int),
        ],
    )
}

fn read_signing(record: &SignedRecord, recovery: &PeerId) -> Option<SigningKeyRecord> {
    let f = fields(record);
    if kind(&f) != Some(SIGNING) || !signed_by(record, recovery) {
        return None;
    }
    Some(SigningKeyRecord {
        n: count(f.get(1))?,
        key: peer(f.get(2))?,
        at_ms: instant(f.get(3))?,
        overlap_ms: instant(f.get(4))?,
    })
}

fn read_server(record: &SignedRecord, signing: &PeerId) -> Option<ServerKeyRecord> {
    let f = fields(record);
    if kind(&f) != Some(SERVER) || !signed_by(record, signing) {
        return None;
    }
    let retired = match f.get(4) {
        Some(Value::Array(list)) => list
            .iter()
            .filter_map(|each| {
                let each = each.as_array()?;
                Some(RetiredKey {
                    peer: peer(each.first())?,
                    through: sequence(each.get(1)),
                })
            })
            .collect(),
        _ => Vec::new(),
    };
    Some(ServerKeyRecord {
        n: count(f.get(1))?,
        key: peer(f.get(2))?,
        at_ms: instant(f.get(3))?,
        retired,
        restored_ms: instant(f.get(5)),
    })
}

/// What a device believes of its server's keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BelievedKeys {
    /// Who alone may replace the signing key; `None` where the server has none.
    pub recovery: Option<PeerId>,
    pub signing: PeerId,
    /// The number of the replacement that named it; 0 for the first.
    pub signing_at: u64,
    /// Signing keys before it, the latest first, each believed until a time.
    pub earlier: Vec<(PeerId, i64)>,
    /// The key the server writes with.
    pub server: PeerId,
    pub server_at: u64,
    pub retired: Vec<RetiredKey>,
    pub restored_ms: Option<i64>,
}

/// The first of the highest number, or nothing where two that differ have it.
fn highest<R>(records: Vec<R>, n: impl Fn(&R) -> u64, key: impl Fn(&R) -> PeerId) -> Option<R> {
    let top = records.iter().map(&n).max()?;
    let mut found = records.into_iter().filter(|record| n(record) == top);
    let first = found.next()?;
    let named = key(&first);
    found.all(|record| key(&record) == named).then_some(first)
}

/// What a device believes once it has heard these records: the highest-numbered replacement of the
/// signing key its recovery key signed, then the highest-numbered key of the server that one named.
/// Two replacements with one number are both left out. Nothing here moves back.
///
/// `None` where nothing it did not know is said.
pub fn follow_keys(held: &BelievedKeys, records: &[SignedRecord]) -> Option<BelievedKeys> {
    let replaced = held.recovery.as_ref().and_then(|recovery| {
        let read = records
            .iter()
            .filter_map(|each| read_signing(each, recovery))
            .filter(|read| read.n > held.signing_at)
            .collect();
        highest(read, |r: &SigningKeyRecord| r.n, |r| r.key.clone())
    });
    let mut believed = held.clone();
    if let Some(next) = &replaced {
        believed
            .earlier
            .insert(0, (held.signing.clone(), next.overlap_ms));
        believed.signing = next.key.clone();
        believed.signing_at = next.n;
    }
    let read = records
        .iter()
        .filter_map(|each| read_server(each, &believed.signing))
        .filter(|read| read.n > held.server_at)
        .collect();
    match highest(read, |r: &ServerKeyRecord| r.n, |r| r.key.clone()) {
        Some(server) => {
            believed.server = server.key;
            believed.server_at = server.n;
            believed.retired = server.retired;
            believed.restored_ms = server.restored_ms;
            Some(believed)
        }
        // the signing key wrote for the server itself until a record says another key does
        None => replaced.map(|next| BelievedKeys {
            server: next.key,
            ..believed
        }),
    }
}

/// The devices of a group that shared one key, as whoever took it over knew them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedBefore {
    pub key: PeerId,
    /// Nobody else's access under that key is believed.
    pub devices: Vec<PeerId>,
}

/// One owner of a group with no server: the key they sign access with, and the phone it is on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupOwner {
    pub signing: PeerId,
    pub device: PeerId,
    pub at_ms: i64,
    /// What the group's devices find each other by; it outlives every key.
    pub mesh: String,
    pub partition: String,
    pub id: String,
    pub name: String,
    pub before: Option<SharedBefore>,
}

/// An owner's key that signs no more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndedOwner {
    pub signing: PeerId,
    /// What it signed up to then is still believed.
    pub until_ms: i64,
    /// The last write of its phone that counts as an owner's; `None` where every one does.
    pub through: Option<SeqNum>,
}

/// What the records of one group say together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupKeys {
    /// Who alone may say who owns the group.
    pub recovery: PeerId,
    /// Everybody who ever was an owner, the first one first.
    pub owners: Vec<GroupOwner>,
    pub ended: BTreeMap<PeerId, EndedOwner>,
}

pub fn sign_group_owner(recovery: &Identity, owner: &GroupOwner) -> SignedRecord {
    let name = [&owner.mesh, &owner.partition, &owner.id, &owner.name];
    let before = owner.before.as_ref().map_or(Value::Null, |before| {
        Value::Array(vec![
            bytes(&before.key),
            Value::Array(before.devices.iter().map(bytes).collect()),
        ])
    });
    sign(
        recovery,
        vec![
            Value::text(OWNER),
            bytes(recovery.peer_id()),
            bytes(&owner.signing),
            bytes(&owner.device),
            Value::Int(owner.at_ms),
            Value::Array(name.iter().map(|each| Value::text(each)).collect()),
            before,
        ],
    )
}

pub fn sign_ended_owner(recovery: &Identity, ended: &EndedOwner) -> SignedRecord {
    sign(
        recovery,
        vec![
            Value::text(ENDED),
            bytes(recovery.peer_id()),
            bytes(&ended.signing),
            Value::Int(ended.until_ms),
            ended
                .through
                .map_or(Value::Null, |n| Value::Int(n.get() as i64)),
        ],
    )
}

/// The recovery key a record of a group says it was signed by, once that is found to be so.
fn signer(record: &SignedRecord, f: &[Value]) -> Option<PeerId> {
    if !matches!(kind(f), Some(OWNER | ENDED)) {
        return None;
    }
    peer(f.get(1)).filter(|key| signed_by(record, key))
}

fn read_owner(f: &[Value]) -> Option<GroupOwner> {
    if kind(f) != Some(OWNER) {
        return None;
    }
    let name = f.get(5)?.as_array()?;
    let before = f.get(6).and_then(Value::as_array).and_then(|before| {
        Some(SharedBefore {
            key: peer(before.first())?,
            devices: before
                .get(1)?
                .as_array()?
                .iter()
                .filter_map(|each| peer(Some(each)))
                .collect(),
        })
    });
    Some(GroupOwner {
        signing: peer(f.get(2))?,
        device: peer(f.get(3))?,
        at_ms: instant(f.get(4))?,
        mesh: text(name.first())?,
        partition: text(name.get(1))?,
        id: text(name.get(2))?,
        name: text(name.get(3))?,
        before,
    })
}

fn read_ended(f: &[Value]) -> Option<EndedOwner> {
    if kind(f) != Some(ENDED) {
        return None;
    }
    Some(EndedOwner {
        signing: peer(f.get(2))?,
        until_ms: instant(f.get(3))?,
        through: sequence(f.get(4)),
    })
}

/// The one of two ends of a key that leaves it less: said twice, the stricter holds everywhere.
fn stricter(a: EndedOwner, b: EndedOwner) -> EndedOwner {
    EndedOwner {
        signing: a.signing,
        until_ms: a.until_ms.min(b.until_ms),
        through: match (a.through, b.through) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        },
    }
}

/// The groups some records are of, by the recovery key each was signed by. A forged one is of none.
pub fn read_groups(records: &[SignedRecord]) -> Vec<GroupKeys> {
    let mut groups: Vec<GroupKeys> = Vec::new();
    for record in records {
        let f = fields(record);
        let Some(recovery) = signer(record, &f) else {
            continue;
        };
        let at = groups
            .iter()
            .position(|group| group.recovery == recovery)
            .unwrap_or_else(|| {
                groups.push(GroupKeys {
                    recovery,
                    owners: Vec::new(),
                    ended: BTreeMap::new(),
                });
                groups.len() - 1
            });
        let group = &mut groups[at];
        if let Some(owner) = read_owner(&f)
            && !group.owners.iter().any(|o| o.signing == owner.signing)
        {
            group.owners.push(owner);
        }
        if let Some(end) = read_ended(&f) {
            let end = match group.ended.remove(&end.signing) {
                Some(before) => stricter(before, end),
                None => end,
            };
            group.ended.insert(end.signing.clone(), end);
        }
    }
    // by time and then by key, so every device names the same one first
    for group in &mut groups {
        group
            .owners
            .sort_by(|a, b| (a.at_ms, &a.signing).cmp(&(b.at_ms, &b.signing)));
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(n: u8) -> Identity {
        Identity::from_seed(&[n; 32])
    }

    fn replacement(recovery: &Identity, n: u64, key: &Identity) -> SignedRecord {
        sign_signing_key(
            recovery,
            &SigningKeyRecord {
                n,
                key: key.peer_id().clone(),
                at_ms: 10,
                overlap_ms: 20,
            },
        )
    }

    #[test]
    fn a_device_follows_what_the_recovery_key_and_then_the_signing_key_said() {
        let (recovery, first, second, server) =
            (identity(1), identity(2), identity(3), identity(4));
        let held = BelievedKeys {
            recovery: Some(recovery.peer_id().clone()),
            signing: first.peer_id().clone(),
            signing_at: 0,
            earlier: Vec::new(),
            server: first.peer_id().clone(),
            server_at: 0,
            retired: Vec::new(),
            restored_ms: None,
        };
        // the key that signs access may not replace itself
        assert_eq!(follow_keys(&held, &[replacement(&first, 1, &second)]), None);
        let next = follow_keys(&held, &[replacement(&recovery, 1, &second)]).expect("followed");
        assert_eq!(next.signing, *second.peer_id());
        assert_eq!(
            next.server,
            *second.peer_id(),
            "it writes until told otherwise"
        );
        assert_eq!(next.earlier, vec![(first.peer_id().clone(), 20)]);
        // two that differ under one number are both left out
        let two = [
            replacement(&recovery, 2, &first),
            replacement(&recovery, 2, &server),
        ];
        assert_eq!(follow_keys(&next, &two), None);
        let named = sign_server_key(
            &second,
            &ServerKeyRecord {
                n: 1,
                key: server.peer_id().clone(),
                at_ms: 30,
                retired: vec![RetiredKey {
                    peer: first.peer_id().clone(),
                    through: SeqNum::parse(7),
                }],
                restored_ms: Some(25),
            },
        );
        let last = follow_keys(&next, &[named]).expect("followed");
        assert_eq!(last.server, *server.peer_id());
        assert_eq!(last.retired[0].through, SeqNum::parse(7));
        assert_eq!(last.restored_ms, Some(25));
    }

    #[test]
    fn a_group_is_what_its_recovery_key_signed() {
        let (recovery, forger, ada, bob) = (identity(1), identity(9), identity(2), identity(3));
        let owner = |who: &Identity, at_ms: i64| GroupOwner {
            signing: who.peer_id().clone(),
            device: who.peer_id().clone(),
            at_ms,
            mesh: "m".into(),
            partition: "site".into(),
            id: "s1".into(),
            name: "North".into(),
            before: None,
        };
        let end = |until_ms, through| {
            sign_ended_owner(
                &recovery,
                &EndedOwner {
                    signing: ada.peer_id().clone(),
                    until_ms,
                    through,
                },
            )
        };
        let mut forged = sign_group_owner(&forger, &owner(&forger, 1));
        forged.sig = sign_group_owner(&recovery, &owner(&ada, 5)).sig;
        let records = [
            sign_group_owner(&recovery, &owner(&bob, 9)),
            forged,
            sign_group_owner(&recovery, &owner(&ada, 5)),
            end(50, None),
            end(40, SeqNum::parse(3)),
        ];
        assert!(records.iter().all(is_key_record));
        let [group] = &read_groups(&records)[..] else {
            panic!("one group");
        };
        let owners: Vec<_> = group.owners.iter().map(|o| &o.signing).collect();
        assert_eq!(owners, [ada.peer_id(), bob.peer_id()]);
        assert_eq!(
            group.ended[ada.peer_id()],
            EndedOwner {
                signing: ada.peer_id().clone(),
                until_ms: 40,
                through: SeqNum::parse(3),
            }
        );
    }
}
