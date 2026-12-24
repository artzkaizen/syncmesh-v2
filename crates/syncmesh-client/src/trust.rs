//! Whom a device believes, and how that moves (`procedures/src/device/believed.ts`,
//! `group-standing.ts`): the key that signs access and the one whose word on a row stands, each
//! replaced by records that travel beside those of access.

use std::collections::BTreeMap;

use syncmesh_core::cbor::MAX_SAFE_INTEGER;
use syncmesh_core::event::{PeerId, SeqNum};
use syncmesh_core::grant::{EarlierKey, SignedRecord};
use syncmesh_core::keys::{BelievedKeys, GroupKeys, follow_keys, read_groups};

use crate::validate::RetiredAuthority;

/// The end of what a JavaScript instant can say.
const ALWAYS_MS: i64 = 8_640_000_000_000_000;

fn every_write() -> SeqNum {
    SeqNum::parse(MAX_SAFE_INTEGER as u64).expect("the largest number an author may count to")
}

/// Whose word a mesh takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trust {
    /// The key that signs access.
    pub issuer: PeerId,
    /// The device whose corrections and settings stand.
    pub authority: PeerId,
    /// Keys that signed access before the issuer's, or beside it.
    pub earlier: Vec<EarlierKey>,
    /// Devices that were the authority, each for what it wrote then.
    pub retired: Vec<RetiredAuthority>,
}

/// What a device goes by to say whom it believes: what a host keeps across a restart, and what
/// the records that arrive with others' access are read against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Keyring {
    /// A mesh with a server, by the last of its keys this device heard of.
    Server {
        believed: BelievedKeys,
        /// The records it was believed by, which go with every grant handed on.
        records: Vec<SignedRecord>,
    },
    /// A group with no server, by what its recovery key said of its owners.
    Group {
        recovery: PeerId,
        records: Vec<SignedRecord>,
        /// The key this device signs access with, where it is an owner.
        own: Option<PeerId>,
    },
}

impl Keyring {
    pub fn records(&self) -> &[SignedRecord] {
        match self {
            Keyring::Server { records, .. } | Keyring::Group { records, .. } => records,
        }
    }

    /// Takes what these records say, where whoever may say it signed them. Whether anything is
    /// believed now that was not before; nothing here moves back.
    pub fn hear(&mut self, heard: &[SignedRecord]) -> bool {
        match self {
            Keyring::Server { believed, records } => {
                let Some(next) = follow_keys(believed, heard) else {
                    return false;
                };
                *believed = next;
                *records = heard.to_vec();
                true
            }
            Keyring::Group {
                recovery, records, ..
            } => {
                let known = records.len();
                for record in heard {
                    let signed = read_groups(std::slice::from_ref(record))
                        .iter()
                        .any(|group| group.recovery == *recovery);
                    if signed && !records.contains(record) {
                        records.push(record.clone());
                    }
                }
                records.len() > known
            }
        }
    }

    /// Whom this device believes by it.
    pub fn trust(&self) -> Trust {
        match self {
            Keyring::Server { believed, .. } => server_trust(believed),
            Keyring::Group {
                recovery,
                records,
                own,
            } => {
                let keys = read_groups(records)
                    .into_iter()
                    .find(|group| group.recovery == *recovery)
                    .unwrap_or_else(|| GroupKeys {
                        recovery: recovery.clone(),
                        owners: Vec::new(),
                        ended: BTreeMap::new(),
                    });
                group_trust(&keys, own.as_ref())
            }
        }
    }
}

fn server_trust(believed: &BelievedKeys) -> Trust {
    let earlier = believed.earlier.iter().map(|(key, until_ms)| EarlierKey {
        key: key.clone(),
        until_ms: *until_ms,
        devices: None,
    });
    let retired = believed.retired.iter().map(|each| RetiredAuthority {
        peer: each.peer.clone(),
        through: each.through.unwrap_or_else(every_write),
    });
    Trust {
        issuer: believed.signing.clone(),
        authority: believed.server.clone(),
        earlier: earlier.collect(),
        retired: retired.collect(),
    }
}

/// Every owner signs access and writes corrections, each until the group's own words said
/// otherwise. No two owners' devices name the same one first, which changes nothing they conclude.
fn group_trust(keys: &GroupKeys, own: Option<&PeerId>) -> Trust {
    let mut owners = keys
        .owners
        .iter()
        .filter(|owner| !keys.ended.contains_key(&owner.signing));
    let mine = own.and_then(|own| owners.clone().find(|owner| owner.signing == *own));
    let first = mine.or_else(|| owners.next());
    // with no owner left there is still a key nobody can sign access or a correction with
    let issuer = first.map_or(&keys.recovery, |owner| &owner.signing).clone();
    let authority = first.map_or(&keys.recovery, |owner| &owner.device).clone();
    let beside = keys
        .owners
        .iter()
        .filter(|owner| owner.signing != issuer)
        .map(|owner| EarlierKey {
            key: owner.signing.clone(),
            until_ms: keys
                .ended
                .get(&owner.signing)
                .map_or(ALWAYS_MS, |end| end.until_ms),
            devices: None,
        });
    let shared = keys.owners.iter().find_map(|owner| {
        let before = owner.before.as_ref()?;
        Some(EarlierKey {
            key: before.key.clone(),
            until_ms: owner.at_ms,
            devices: Some(before.devices.iter().cloned().collect()),
        })
    });
    // how far each owner's phone wrote as one, whichever of its keys signed for others
    let mut last: BTreeMap<&PeerId, SeqNum> = BTreeMap::new();
    for owner in &keys.owners {
        let through = keys
            .ended
            .get(&owner.signing)
            .and_then(|end| end.through)
            .unwrap_or_else(every_write);
        last.entry(&owner.device)
            .and_modify(|known| *known = (*known).max(through))
            .or_insert(through);
    }
    Trust {
        earlier: beside.chain(shared).collect(),
        retired: last
            .into_iter()
            .filter(|(device, _)| **device != authority)
            .map(|(peer, through)| RetiredAuthority {
                peer: peer.clone(),
                through,
            })
            .collect(),
        issuer,
        authority,
    }
}

#[cfg(test)]
mod tests {
    use syncmesh_core::Identity;
    use syncmesh_core::keys::{
        EndedOwner, GroupOwner, SigningKeyRecord, sign_ended_owner, sign_group_owner,
        sign_signing_key,
    };

    use super::*;

    fn identity(n: u8) -> Identity {
        Identity::from_seed(&[n; 32])
    }

    #[test]
    fn a_replaced_signing_key_is_believed_and_the_one_before_it_for_a_while() {
        let (recovery, first, second) = (identity(1), identity(2), identity(3));
        let mut ring = Keyring::Server {
            believed: BelievedKeys {
                recovery: Some(recovery.peer_id().clone()),
                signing: first.peer_id().clone(),
                signing_at: 0,
                earlier: Vec::new(),
                server: first.peer_id().clone(),
                server_at: 0,
                retired: Vec::new(),
                restored_ms: None,
            },
            records: Vec::new(),
        };
        let said = |by: &Identity| {
            sign_signing_key(
                by,
                &SigningKeyRecord {
                    n: 1,
                    key: second.peer_id().clone(),
                    at_ms: 10,
                    overlap_ms: 20,
                },
            )
        };
        assert!(!ring.hear(&[said(&first)]), "only the recovery key may say");
        assert!(ring.hear(&[said(&recovery)]));
        assert!(!ring.hear(&[said(&recovery)]), "heard already");
        let trust = ring.trust();
        assert_eq!(trust.issuer, *second.peer_id());
        assert_eq!(trust.earlier[0].until_ms, 20);
        assert_eq!(ring.records().len(), 1);
    }

    #[test]
    fn every_owner_of_a_group_is_believed_until_its_key_ended() {
        let (recovery, ada, bob) = (identity(1), identity(2), identity(3));
        let owner = |who: &Identity, at_ms: i64| {
            sign_group_owner(
                &recovery,
                &GroupOwner {
                    signing: who.peer_id().clone(),
                    device: who.peer_id().clone(),
                    at_ms,
                    mesh: "m".into(),
                    partition: "site".into(),
                    id: "s1".into(),
                    name: "North".into(),
                    before: None,
                },
            )
        };
        let mut ring = Keyring::Group {
            recovery: recovery.peer_id().clone(),
            records: vec![owner(&ada, 1), owner(&bob, 2)],
            own: None,
        };
        assert_eq!(ring.trust().issuer, *ada.peer_id());
        let end = sign_ended_owner(
            &recovery,
            &EndedOwner {
                signing: ada.peer_id().clone(),
                until_ms: 40,
                through: SeqNum::parse(3),
            },
        );
        assert!(ring.hear(&[end]));
        let trust = ring.trust();
        assert_eq!(trust.issuer, *bob.peer_id());
        assert_eq!(trust.earlier[0].until_ms, 40);
        assert_eq!(
            trust.retired,
            [RetiredAuthority {
                peer: ada.peer_id().clone(),
                through: SeqNum::parse(3).unwrap(),
            }]
        );
    }
}
