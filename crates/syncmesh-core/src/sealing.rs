//! Sealed event content for relay v4. The room only needs the signed outer envelope.
use std::collections::BTreeMap;

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use sha2::Sha256;

use crate::cbor::{Value, encode};
use crate::envelope::{WireError, envelope};
use crate::event::{PartitionKey, PeerId, SyncEvent};
use crate::event_codec::{decode_event_core_with, encode_changes, encode_event_core_with};
use crate::grant::verify_grant;
use crate::identity::Identity;

/// Epoch keys for a single recipient. Refresh from the trusted issuer before opening a v4 link.
#[derive(Clone, Default)]
pub struct EventKeys(BTreeMap<PartitionKey, BTreeMap<u16, [u8; 32]>>);

fn aad(event: &SyncEvent, partition: &PartitionKey) -> Vec<u8> {
    encode(&Value::Array(vec![
        Value::Bytes(event.peer_id.key_bytes().to_vec()),
        Value::Int(event.seq_num.get() as i64),
        Value::Text(partition.as_str().to_owned()),
    ]))
}

impl EventKeys {
    /// Load a verified issuer grant, rejecting other recipients, duplicates and unusable wraps.
    pub fn from_grant(
        identity: &Identity,
        issuer: &PeerId,
        wire: &[u8],
        now_ms: i64,
    ) -> Result<Self, WireError> {
        let grant = verify_grant(wire, issuer, now_ms)
            .map_err(|_| WireError::Envelope("invalid grant"))?
            .value;
        if &grant.device != identity.peer_id() {
            return Err(WireError::Envelope("wrong key recipient"));
        }
        let mut keys = Self::default();
        for entry in grant.keys {
            if !grant.partitions.contains(&entry.partition) || entry.wrapped.len() != 104 {
                return Err(WireError::Envelope("invalid partition key"));
            }
            let epoch =
                u16::try_from(entry.epoch).map_err(|_| WireError::Envelope("invalid epoch"))?;
            let key =
                unwrap(identity, &entry.wrapped).ok_or(WireError::Envelope("key wrap refused"))?;
            keys.insert(entry.partition, epoch, key)?;
        }
        Ok(keys)
    }

    /// Provision from a trusted host key store. Epoch zero is reserved.
    pub fn insert(
        &mut self,
        partition: PartitionKey,
        epoch: u16,
        key: [u8; 32],
    ) -> Result<(), WireError> {
        let epochs = self.0.entry(partition).or_default();
        if epoch == 0 || epochs.contains_key(&epoch) {
            return Err(WireError::Envelope("invalid or duplicate epoch"));
        }
        epochs.insert(epoch, key);
        Ok(())
    }

    /// Only the author may replace its plaintext core with a sealed, newly signed core.
    /// The caller supplies a unique, random nonce for every invocation.
    pub fn seal(
        &self,
        event: &SyncEvent,
        identity: &Identity,
        nonce: &[u8; 24],
    ) -> Option<Vec<u8>> {
        if event.sealed || &event.peer_id != identity.peer_id() {
            return None;
        }
        let scope = event.partition.as_ref()?;
        let (epoch, key) = self.0.get(scope)?.last_key_value()?;
        let plain = encode(&encode_changes(&event.changes));
        let body = XChaCha20Poly1305::new(key.into())
            .encrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: &plain,
                    aad: &aad(event, scope),
                },
            )
            .ok()?;
        let mut sealed = epoch.to_be_bytes().to_vec();
        sealed.extend_from_slice(nonce);
        sealed.extend_from_slice(&body);
        let core = encode_event_core_with(event, Some(sealed));
        Some(envelope(&core, &identity.sign(&core)))
    }

    /// Open an already verified signed core. An absent key must not advance device coverage.
    pub fn open(&self, event: &SyncEvent, core: &[u8]) -> Result<SyncEvent, WireError> {
        let opened = decode_event_core_with(core, |scope, bytes| {
            let epoch = u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?);
            let key = self.0.get(scope)?.get(&epoch)?;
            let nonce = XNonce::from_slice(bytes.get(2..26)?);
            XChaCha20Poly1305::new(key.into())
                .decrypt(
                    nonce,
                    Payload {
                        msg: bytes.get(26..)?,
                        aad: &aad(event, scope),
                    },
                )
                .ok()
        })?;
        if opened.sealed {
            return Err(WireError::Event("sealed content unavailable"));
        }
        Ok(opened)
    }
}

fn unwrap(identity: &Identity, wrap: &[u8]) -> Option<[u8; 32]> {
    let shared = identity.agree(wrap.get(..32)?.try_into().ok()?)?;
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(None, &shared)
        .expand(&identity.public_key(), &mut key)
        .ok()?;
    XChaCha20Poly1305::new((&key).into())
        .decrypt(XNonce::from_slice(wrap.get(32..56)?), wrap.get(56..)?)
        .ok()?
        .try_into()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{envelope::decode_and_verify, event_codec::decode_event_core, hex::from_hex};
    #[test]
    fn typescript_key_wrap_and_sealed_core_are_byte_identical() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../../conformance/sealing-vectors.json"))
                .unwrap();
        let hex = |k: &str| from_hex(v[k].as_str().unwrap()).unwrap();
        let id = Identity::from_seed(&std::array::from_fn(|i| 200 + i as u8));
        let wrapped = from_hex(v["wrap"]["wrappedHex"].as_str().unwrap()).unwrap();
        let key = unwrap(&id, &wrapped).unwrap();
        assert_eq!(key.to_vec(), hex("keyHex"));
        assert!(unwrap(&Identity::from_seed(&[4; 32]), &wrapped).is_none());
        let event = decode_event_core(&hex("plainCoreHex")).unwrap();
        let mut keys = EventKeys::default();
        keys.insert(event.partition.clone().unwrap(), 1, key)
            .unwrap();
        let wire = keys
            .seal(&event, &id, &hex("nonceHex").try_into().unwrap())
            .unwrap();
        let verified = decode_and_verify(&wire).unwrap();
        assert_eq!(verified.core, hex("sealedCoreHex"));
        assert!(verified.event.sealed);
        assert!(
            EventKeys::default()
                .open(&verified.event, &verified.core)
                .is_err()
        );
        assert_eq!(keys.open(&verified.event, &verified.core).unwrap(), event);
    }
}
