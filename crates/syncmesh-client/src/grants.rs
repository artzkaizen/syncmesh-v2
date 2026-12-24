//! Other peers' grants, held so a device can answer "who is this author?" offline (D08).
//!
//! Two ports with one shape and different trust: `GrantRegistry` (`wire/src/grant-registry.ts`)
//! is a device's, configured with the issuer's key and verifying every grant it holds;
//! `GrantCache` (`relay/src/grant-cache.ts`) is a room's, which holds no issuer key, verifies
//! nothing, and only decides which bytes are worth passing on. Both keep the exact wire they
//! received, because a re-encode of a decoded grant can be shorter than what was signed.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, PoisonError};

use syncmesh_core::event::{PartitionKey, PeerId};
use syncmesh_core::grant::{
    EarlierKey, Grant, GrantError, GrantRecord, HeldRecord, SignedRecord, device_record, is_within,
    join_grant, key_records, merge_grant_wires, parse_grant_by, read_grant_origin, slice_grant,
    split_grant, standing_records,
};

use crate::engine::Engine;
use crate::trust::{Keyring, Trust};

/// One device's records by the partition each is about, and what they say together.
#[derive(Debug)]
struct HeldGrant {
    records: Vec<HeldRecord>,
    grant: Grant,
    wire: Vec<u8>,
}

impl HeldGrant {
    /// `arrived` over what is held, as [`standing_records`] reads the two together. `None` when
    /// that is what was held already.
    fn merge(
        current: Option<&HeldGrant>,
        arrived: Vec<HeldRecord>,
        opened: &BTreeSet<PartitionKey>,
    ) -> Option<HeldGrant> {
        let held = current.map(|held| held.records.clone()).unwrap_or_default();
        let records = standing_records(held.into_iter().chain(arrived).collect());
        if current.is_some_and(|held| held.records == records) {
            return None;
        }
        let grant = read_records(&records, opened)?;
        let wire = join_grant(records.iter().map(|held| &held.signed));
        Some(HeldGrant {
            records,
            grant,
            wire,
        })
    }
}

/// Records already found signed, as the one grant they are, with what this device has opened.
fn read_records(records: &[HeldRecord], opened: &BTreeSet<PartitionKey>) -> Option<Grant> {
    let read: Vec<&GrantRecord> = records.iter().map(|held| &held.record).collect();
    Grant::from_records(&read, opened)
}

/// What an engine holds about other peers' grants. Each record is taken by itself: for each
/// partition the newest-issued wins, so a replay of an older one cannot raise or readmit anyone,
/// and a grant that carries some of a device's partitions leaves what is held of the others.
/// Expiry is a staleness bound rather than a tombstone.
#[derive(Debug)]
pub struct GrantRegistry {
    issuer: PeerId,
    /// Keys that signed access before the issuer's, or beside it.
    earlier: Vec<EarlierKey>,
    /// By what this device says whom it believes; `None` where the issuer never moves. Its
    /// records go with every grant handed on.
    keyring: Option<Keyring>,
    /// Whom it believes since it last heard of another key, until `take_trust` runs.
    moved: Option<Trust>,
    /// The keyring moved since `take_moved_keyring` last ran, which its host keeps.
    unkept: bool,
    /// The partitions this device works in, which a grant that covers one names from then on.
    opened: BTreeSet<PartitionKey>,
    held: BTreeMap<PeerId, HeldGrant>,
    /// Wires that became current since `take_registered` last ran — the sans-IO `onRegistered`.
    registered: Vec<Vec<u8>>,
    /// Why each record the issuer signed and this build cannot read was left out, since
    /// `take_unread` last ran.
    unread: Vec<GrantError>,
}

impl GrantRegistry {
    pub fn new(issuer: PeerId) -> GrantRegistry {
        GrantRegistry {
            issuer,
            earlier: Vec::new(),
            keyring: None,
            moved: None,
            unkept: false,
            opened: BTreeSet::new(),
            held: BTreeMap::new(),
            registered: Vec::new(),
            unread: Vec::new(),
        }
    }

    /// A registry that believes whom `keyring` says, and follows the records that move it.
    pub fn following(keyring: Keyring) -> GrantRegistry {
        let trust = keyring.trust();
        GrantRegistry {
            earlier: trust.earlier,
            keyring: Some(keyring),
            ..GrantRegistry::new(trust.issuer)
        }
    }

    /// By what this device says whom it believes: what a host keeps across a restart.
    pub fn keyring(&self) -> Option<&Keyring> {
        self.keyring.as_ref()
    }

    /// The keyring, where it moved since the last call: for the host to keep.
    pub fn take_moved_keyring(&mut self) -> Option<Keyring> {
        std::mem::take(&mut self.unkept)
            .then(|| self.keyring.clone())
            .flatten()
    }

    /// Takes what records of the mesh's keys say, before the access they came with is judged.
    pub fn hear(&mut self, records: &[SignedRecord]) {
        let Some(keyring) = self.keyring.as_mut() else {
            return;
        };
        if records.is_empty() || !keyring.hear(records) {
            return;
        }
        let trust = keyring.trust();
        self.issuer = trust.issuer.clone();
        self.earlier = trust.earlier.clone();
        self.moved = Some(trust);
        self.unkept = true;
    }

    /// Whom this device believes now, where that moved since the last call: for
    /// [`crate::Engine::follow`].
    pub fn take_trust(&mut self) -> Option<Trust> {
        self.moved.take()
    }

    /// This device works in these partitions from now on: a grant that covers one without naming
    /// it, as an organization's admin's does every workspace, names it from here.
    pub fn open(&mut self, partitions: impl IntoIterator<Item = PartitionKey>) {
        let fresh: Vec<_> = partitions
            .into_iter()
            .filter(|partition| self.opened.insert(partition.clone()))
            .collect();
        self.reread(&fresh);
    }

    /// Stops working in them: a grant names them only where a record of its own does.
    pub fn close<'a>(&mut self, partitions: impl IntoIterator<Item = &'a PartitionKey>) {
        let gone: Vec<_> = partitions
            .into_iter()
            .filter(|partition| self.opened.remove(partition))
            .cloned()
            .collect();
        self.reread(&gone);
    }

    /// Reads again each grant that covers, without naming it, something opened or closed.
    fn reread(&mut self, moved: &[PartitionKey]) {
        for held in self.held.values_mut() {
            let covers = held.grant.within.iter().any(|each| {
                moved
                    .iter()
                    .any(|partition| is_within(partition, &each.entry.partition, &each.of))
            });
            if !covers {
                continue;
            }
            if let Some(grant) = read_records(&held.records, &self.opened) {
                held.grant = grant;
                self.registered.push(held.wire.clone());
            }
        }
    }

    /// A grant as it leaves this device: with what it takes to believe who signed it.
    fn handed(&self, wire: &[u8]) -> Vec<u8> {
        let keys = self.keyring.as_ref().map_or(&[][..], Keyring::records);
        if keys.is_empty() {
            return wire.to_vec();
        }
        let records = split_grant(wire).unwrap_or_default();
        join_grant(records.iter().chain(keys))
    }

    pub fn issuer(&self) -> &PeerId {
        &self.issuer
    }

    /// Verifies each record under the issuer's key, then keeps the ones that are the newest of
    /// their partition. An older re-registration is not an error: the grant now held is
    /// returned, since that is the one the caller should be reasoning from.
    pub fn register(&mut self, wire: &[u8], now_ms: i64) -> Result<&Grant, GrantError> {
        self.hold(wire, now_ms).map(|(_, grant)| grant)
    }

    /// [`GrantRegistry::register`], answering with the device the grant names when anything of
    /// it became held, and `None` when the registry already held it or newer mints. What a link
    /// re-offers parked events on (gaps U42): a grant that changed nothing clears nothing.
    pub(crate) fn register_newer(
        &mut self,
        wire: &[u8],
        now_ms: i64,
    ) -> Result<Option<PeerId>, GrantError> {
        self.hold(wire, now_ms)
            .map(|(newer, grant)| newer.then(|| grant.device.clone()))
    }

    /// The grant held for the device after `wire` is offered, and whether `wire` changed it. A
    /// grant that has already ended is kept too: `get` reads it as absent, and `latest` is what a
    /// write made before it ended is judged by. So the clock is not read here.
    fn hold(&mut self, wire: &[u8], _now_ms: i64) -> Result<(bool, &Grant), GrantError> {
        self.hear(&key_records(wire));
        let open = parse_grant_by(wire, &self.issuer, &self.earlier)?;
        self.unread.extend(open.unread);
        let device = open.value.device;
        let merged = HeldGrant::merge(self.held.get(&device), open.records, &self.opened);
        let newer = merged.is_some();
        if let Some(next) = merged {
            self.registered.push(next.wire.clone());
            self.held.insert(device.clone(), next);
        }
        match self.held.get(&device) {
            Some(held) => Ok((newer, &held.grant)),
            // a parsed grant holds a record, so there is always one held here
            None => Err(GrantError::Malformed("the grant holds no record")),
        }
    }

    /// The device's grant, or `None` once it has expired — staleness, not a tombstone. Anything
    /// deciding what a device may do asks here.
    pub fn get(&self, device: &PeerId, now_ms: i64) -> Option<Grant> {
        self.held.get(device)?.grant.at(now_ms)
    }

    /// The newest grant held for the device, ended or not. What a write is judged by, against
    /// the write's own time. Anything deciding what a device may do now asks `get`.
    pub fn latest(&self, device: &PeerId) -> Option<&Grant> {
        self.held.get(device).map(|held| &held.grant)
    }

    /// The exact bytes of every record held of a live grant. Cut them to their reader
    /// ([`GrantRegistry::disclosed`]) before they leave.
    pub fn wire(&self, device: &PeerId, now_ms: i64) -> Option<Vec<u8>> {
        self.get(device, now_ms)?;
        self.held_wire(device)
    }

    /// The bytes held for a device, its grant ended or not: what its earlier writes are judged by.
    pub fn held_wire(&self, device: &PeerId) -> Option<Vec<u8>> {
        self.held.get(device).map(|held| self.handed(&held.wire))
    }

    /// Every wire held.
    pub fn all_wires(&self) -> Vec<Vec<u8>> {
        self.held
            .values()
            .map(|held| self.handed(&held.wire))
            .collect()
    }

    /// What one peer may be sent of the grants held, each cut as [`GrantRegistry::cut`] says. This
    /// device's own goes whole to a peer whose access it has not heard, since only the grant
    /// itself says which partitions the two share.
    pub fn disclosed(&self, own: &PeerId, reader: &GrantReader<'_>) -> Vec<Vec<u8>> {
        let known = self.held.contains_key(reader.peer) || reader.peer == &self.issuer;
        self.held
            .iter()
            .filter_map(|(device, held)| match known {
                true => self.cut(&self.handed(&held.wire), reader),
                false => (device == own).then(|| self.handed(&held.wire)),
            })
            .collect()
    }

    /// The part of one grant a peer may be sent: the records about partitions the peer's own
    /// access names, which name no other, and about the ones it carries sealed events of the
    /// grant's device in. The authority's says at least which device it is, since a write of its
    /// in no partition goes to everybody. Everything to the issuer.
    pub fn cut(&self, wire: &[u8], reader: &GrantReader<'_>) -> Option<Vec<u8>> {
        if reader.peer == &self.issuer {
            return Some(wire.to_vec());
        }
        let device = read_grant_origin(wire).ok()?.device;
        let theirs = self.latest(reader.peer).map(|grant| &grant.partitions);
        let beside = reader.carried.get(&device);
        let partitions: Vec<PartitionKey> = theirs
            .into_iter()
            .flatten()
            .chain(beside.into_iter().flatten())
            .cloned()
            .collect();
        slice_grant(wire, reader.peer, &partitions).or_else(|| {
            (reader.authority == Some(&device))
                .then(|| device_record(wire))
                .flatten()
        })
    }

    /// Every grant held, expired ones included — the same population `all_wires` reports,
    /// decoded. A lapsed grant still names the account, role and partitions a renewal re-issues
    /// on; filtering here would leave an authority unable to see the devices that most need
    /// renewing.
    pub fn all(&self) -> Vec<&Grant> {
        self.held.values().map(|held| &held.grant).collect()
    }

    /// Withdraws it here only; the propagating form is a `_revocations` row. `true` when a grant
    /// was actually dropped — the sans-IO `onForgotten`, which is what keeps a store that
    /// remembers grants from resurrecting one on the next restart.
    pub fn revoke(&mut self, device: &PeerId) -> bool {
        self.held.remove(device).is_some()
    }

    /// Why each signed record that arrived since the last call could not be read. It was left
    /// out, and what was held about its partition still stands.
    pub fn take_unread(&mut self) -> Vec<GrantError> {
        std::mem::take(&mut self.unread)
    }

    /// The wires that became current since the last call, in order.
    pub fn take_registered(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.registered)
    }
}

/// Has the engine believe whom the registry does, where what arrived moved it.
pub(crate) fn follow_trust(registry: &Mutex<GrantRegistry>, engine: &mut Engine) {
    // released before the engine is told: its validator reads the same registry
    let moved = registry
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take_trust();
    if let Some(trust) = moved {
        engine.follow(trust);
    }
}

/// What a link says of the signed records that arrived and could not be read.
pub(crate) fn unread_records(registry: &Mutex<GrantRegistry>) -> impl Iterator<Item = String> {
    let unread = registry
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take_unread();
    unread.into_iter().map(|e| {
        format!(
            "a signed record of a device's access cannot be read, so what was held before it still stands: {e}"
        )
    })
}

/// By author, the sealed partitions whose events a peer was sent and is not in.
pub type Carried = BTreeMap<PeerId, BTreeSet<PartitionKey>>;

/// Who a grant is about to be sent to.
#[derive(Debug, Clone, Copy)]
pub struct GrantReader<'a> {
    pub peer: &'a PeerId,
    /// The device whose events are the authority's.
    pub authority: Option<&'a PeerId>,
    /// What the peer carries and cannot read: the author's record for a sealed partition goes
    /// with its events, or no device past the peer could tell the author had access.
    pub carried: &'a Carried,
}

/// The grants circulating in one room, one per device — what a joiner is handed on its first
/// catch-up page. Keyed by device and partition rather than by bytes, so a re-issued record
/// *replaces* the one it revokes. Not a `GrantRegistry` — the relay holds no issuer key and
/// verifies nothing.
#[derive(Debug, Default)]
pub struct GrantCache {
    held: BTreeMap<PeerId, Vec<u8>>,
}

impl GrantCache {
    pub fn new() -> GrantCache {
        GrantCache::default()
    }

    /// Whether the room should pass this grant on: `false` for an echo or for a mint the room
    /// has already superseded, which is where those bytes stop. A grant whose core will not
    /// decode is passed on uncached — the relay is not the place that judges grants, so it
    /// forwards what it cannot read rather than dropping it.
    pub fn admit(&mut self, wire: &[u8]) -> bool {
        let Ok(origin) = read_grant_origin(wire) else {
            return true;
        };
        let next = match self.held.get(&origin.device) {
            None => Some(wire.to_vec()),
            Some(held) => merge_grant_wires(held, wire),
        };
        let Some(next) = next else {
            return false;
        };
        self.held.insert(origin.device, next);
        true
    }

    /// Every wire held, the newest record of each partition per device, in the bytes they
    /// arrived as.
    pub fn all(&self) -> Vec<Vec<u8>> {
        self.held.values().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.held.len()
    }

    pub fn is_empty(&self) -> bool {
        self.held.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use syncmesh_core::Identity;
    use syncmesh_core::event::PartitionKey;
    use syncmesh_core::grant::{GrantRequest, issue_grant};

    use super::*;

    const NOW: i64 = 1_700_000_000_000;
    const HOUR: i64 = 3_600_000;

    fn seed(start: u8) -> Identity {
        Identity::from_seed(&std::array::from_fn(|i| start + i as u8))
    }

    fn mint(issuer: &Identity, device: &Identity, partitions: &[&str], issued_ms: i64) -> Vec<u8> {
        issue_grant(
            issuer,
            &GrantRequest {
                account: "acct_a".to_owned(),
                device: device.peer_id().clone(),
                role: Some("member".to_owned()),
                partitions: partitions
                    .iter()
                    .map(|p| PartitionKey::parse(p).unwrap())
                    .collect(),
                claims: BTreeMap::new(),
                keys: Vec::new(),
                valid_for_ms: HOUR,
                now_ms: issued_ms,
            },
        )
    }

    fn partitions(grant: &Grant) -> Vec<&str> {
        grant.partitions.iter().map(|p| p.as_str()).collect()
    }

    #[test]
    fn registry_keeps_the_newest_record_of_each_partition() {
        let (issuer, device) = (seed(1), seed(101));
        let mut registry = GrantRegistry::new(issuer.peer_id().clone());
        let first = mint(&issuer, &device, &["org:acme", "shelf:s1"], NOW);
        let second = mint(&issuer, &device, &["org:acme"], NOW + 1_000);

        let held = registry.register(&first, NOW).unwrap();
        assert_eq!(partitions(held), ["org:acme", "shelf:s1"]);
        assert_eq!(registry.take_registered(), vec![first.clone()]);

        let held = registry.register(&second, NOW + 1_000).unwrap();
        assert_eq!(
            partitions(held),
            ["org:acme", "shelf:s1"],
            "a grant that carries one partition says nothing of the others"
        );
        let acme = PartitionKey::parse("org:acme").unwrap();
        assert_eq!(held.entry(&acme).unwrap().issued_at_ms, NOW + 1_000);
        let merged = registry.take_registered();
        assert_eq!(merged.len(), 1);

        let held = registry.register(&first, NOW + 2_000).unwrap();
        assert_eq!(
            held.entry(&acme).unwrap().issued_at_ms,
            NOW + 1_000,
            "a replay of the older record brings nothing back"
        );
        assert!(
            registry.take_registered().is_empty(),
            "nothing became current"
        );
        assert_eq!(registry.all_wires(), merged);
        assert_eq!(
            registry.wire(device.peer_id(), NOW + 2_000),
            Some(merged[0].clone())
        );
        assert_eq!(registry.all().len(), 1);

        assert!(registry.revoke(device.peer_id()));
        assert!(!registry.revoke(device.peer_id()), "already gone");
        assert!(registry.all().is_empty());
        assert_eq!(registry.get(device.peer_id(), NOW), None);
    }

    /// Wires registered one after another, ending on what the TypeScript registry ends on.
    #[test]
    fn registry_ends_each_vector_sequence_as_the_typescript_does() {
        let path: std::path::PathBuf = [
            env!("CARGO_MANIFEST_DIR"),
            "..",
            "..",
            "conformance",
            "grant-vectors.json",
        ]
        .iter()
        .collect();
        let doc: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("vectors")).expect("json");
        let peer = |key: &str| PeerId::parse(doc[key].as_str().unwrap()).unwrap();
        let sequences = doc["sequences"].as_array().unwrap();
        assert_eq!(sequences.len(), 7);
        for v in sequences {
            let what = v["description"].as_str().unwrap();
            let mut registry = GrantRegistry::new(peer("issuerId"));
            for wire in v["wiresHex"].as_array().unwrap() {
                let wire = syncmesh_core::from_hex(wire.as_str().unwrap()).unwrap();
                registry.register(&wire, NOW).unwrap();
            }
            let held = registry.latest(&peer("deviceId")).expect(what);
            let roles: serde_json::Map<String, serde_json::Value> = held
                .partitions
                .iter()
                .filter_map(|p| Some((p.as_str().to_owned(), held.standing(Some(p)).role?.into())))
                .collect();
            assert_eq!(
                held.account,
                v["says"]["account"].as_str().unwrap(),
                "{what}"
            );
            assert_eq!(
                serde_json::Value::Object(roles),
                v["says"]["roles"],
                "{what}"
            );
        }
    }

    fn told(peer: &PeerId) -> GrantReader<'_> {
        static NOTHING: Carried = Carried::new();
        GrantReader {
            peer,
            authority: None,
            carried: &NOTHING,
        }
    }

    #[test]
    fn a_peer_is_sent_the_records_about_partitions_it_is_in() {
        let (issuer, both, acme, stranger) = (seed(1), seed(101), seed(102), seed(103));
        let mut registry = GrantRegistry::new(issuer.peer_id().clone());
        let theirs = mint(&issuer, &both, &["org:acme", "org:globex"], NOW);
        let reader = mint(&issuer, &acme, &["org:acme"], NOW);
        for wire in [&theirs, &reader] {
            registry.register(wire, NOW).unwrap();
        }
        let sent = registry.disclosed(both.peer_id(), &told(acme.peer_id()));
        assert_eq!(sent.len(), 2);
        assert!(sent.contains(&reader), "its own, whole");
        for wire in &sent {
            let text = String::from_utf8_lossy(wire).into_owned();
            assert!(!text.contains("org:globex"), "{text}");
        }
        // one whose access is not known yet is sent this device's own, and nobody else's
        assert_eq!(
            registry.disclosed(both.peer_id(), &told(stranger.peer_id())),
            vec![theirs]
        );
    }

    #[test]
    fn registry_names_the_device_only_when_its_grant_became_current() {
        let (issuer, device) = (seed(1), seed(101));
        let mut registry = GrantRegistry::new(issuer.peer_id().clone());
        let first = mint(&issuer, &device, &["org:acme", "shelf:s1"], NOW);
        let second = mint(&issuer, &device, &["org:acme"], NOW + 1_000);
        let named = Some(device.peer_id().clone());

        assert_eq!(registry.register_newer(&first, NOW), Ok(named.clone()));
        assert_eq!(
            registry.register_newer(&first, NOW),
            Ok(None),
            "the same grant again"
        );
        assert_eq!(registry.register_newer(&second, NOW + 1_000), Ok(named));
        assert_eq!(
            registry.register_newer(&first, NOW + 1_000),
            Ok(None),
            "an older mint"
        );
    }

    #[test]
    fn registry_reads_expired_as_absent_but_still_lists_it() {
        let (issuer, device, other) = (seed(1), seed(101), seed(102));
        let mut registry = GrantRegistry::new(issuer.peer_id().clone());
        registry
            .register(&mint(&issuer, &device, &["org:acme"], NOW), NOW)
            .unwrap();
        registry
            .register(
                &mint(&issuer, &other, &["org:acme"], NOW + HOUR),
                NOW + HOUR,
            )
            .unwrap();
        assert!(
            registry.get(device.peer_id(), NOW + HOUR).is_some(),
            "the last valid ms"
        );
        assert_eq!(registry.get(device.peer_id(), NOW + HOUR + 1), None);
        assert_eq!(registry.wire(device.peer_id(), NOW + HOUR + 1), None);
        assert!(registry.get(other.peer_id(), NOW + HOUR + 1).is_some());
        assert_eq!(registry.all().len(), 2, "expiry is not a tombstone");
        assert_eq!(registry.all_wires().len(), 2);

        // a grant that has already ended is kept for the writes made under it, and is not live
        let late = seed(103);
        registry
            .register(&mint(&issuer, &late, &["org:acme"], NOW), NOW + 2 * HOUR)
            .unwrap();
        assert_eq!(registry.get(late.peer_id(), NOW + 2 * HOUR), None);
        assert_eq!(
            registry.latest(late.peer_id()).map(|g| g.expires_at_ms),
            Some(NOW + HOUR)
        );
    }

    #[test]
    fn registry_refuses_another_issuer_and_junk() {
        let (issuer, impostor, device) = (seed(1), seed(2), seed(101));
        let mut registry = GrantRegistry::new(issuer.peer_id().clone());
        assert_eq!(
            registry.register(&mint(&impostor, &device, &["org:acme"], NOW), NOW),
            Err(GrantError::BadSignature)
        );
        assert!(matches!(
            registry.register(&[0xff], NOW),
            Err(GrantError::Cbor(_))
        ));
        assert!(registry.all().is_empty());
        assert!(registry.take_registered().is_empty());
    }

    #[test]
    fn cache_admits_the_newest_mint_per_device_and_forwards_what_it_cannot_read() {
        let (issuer, device, other) = (seed(1), seed(101), seed(102));
        let mut cache = GrantCache::new();
        let first = mint(&issuer, &device, &["org:acme", "shelf:s1"], NOW);
        let second = mint(&issuer, &device, &["org:acme"], NOW + 1_000);
        let theirs = mint(&issuer, &other, &["org:acme"], NOW);

        assert!(cache.admit(&first));
        assert!(!cache.admit(&first), "an echo stops here");
        assert!(cache.admit(&theirs));
        assert!(cache.admit(&second));
        assert!(!cache.admit(&first), "a superseded mint stops here");
        assert_eq!(cache.len(), 2);
        let all = cache.all();
        assert!(all.contains(&theirs) && !all.contains(&first));

        assert!(cache.admit(b"not a grant"), "passed on, uncached");
        assert!(
            cache.admit(b"not a grant"),
            "and again: nothing was remembered"
        );
        assert_eq!(cache.len(), 2);
    }
}
