//! Identifiers and the event itself: one local write as every peer will see it (RFC-0002).

use crate::hlc::Hlc;
use crate::record::Row;
use crate::stamp::Stamp;

/// A device identity: its Ed25519 public key as 64 lowercase hex characters.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PeerId(String);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidId {
    pub input: String,
    pub message: &'static str,
}

impl std::fmt::Display for InvalidId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {:?}", self.message, self.input)
    }
}

impl std::error::Error for InvalidId {}

pub const HEX_ID_EXPECTED: &str = "expected 64 lowercase hex characters";

fn is_hex_id(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl PeerId {
    pub fn parse(input: &str) -> Result<PeerId, InvalidId> {
        if is_hex_id(input) {
            Ok(PeerId(input.to_owned()))
        } else {
            Err(InvalidId {
                input: input.to_owned(),
                message: HEX_ID_EXPECTED,
            })
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The public key the id spells.
    pub fn key_bytes(&self) -> [u8; 32] {
        let bytes = crate::hex::from_hex(&self.0).expect("a peer id is valid hex by construction");
        bytes.try_into().expect("64 hex characters are 32 bytes")
    }
}

impl std::fmt::Display for PeerId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// An account, the same 64-hex shape as a device (D21). Nothing may render one as the other.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AccountId(String);

impl AccountId {
    pub fn parse(input: &str) -> Result<AccountId, InvalidId> {
        if is_hex_id(input) {
            Ok(AccountId(input.to_owned()))
        } else {
            Err(InvalidId {
                input: input.to_owned(),
                message: HEX_ID_EXPECTED,
            })
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A positive integer: the author's own count of its events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SeqNum(u64);

impl SeqNum {
    pub fn parse(n: u64) -> Option<SeqNum> {
        (1..=crate::cbor::MAX_SAFE_INTEGER as u64)
            .contains(&n)
            .then_some(SeqNum(n))
    }

    pub fn get(self) -> u64 {
        self.0
    }
}

/// Which app schema an event was written against (D31; event key 9): a positive integer the
/// manifest declares. A reading, never a gate; an event without one reads as `1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SchemaVersion(u64);

impl SchemaVersion {
    /// What an author that declared nothing is read as.
    pub const UNDECLARED: SchemaVersion = SchemaVersion(1);

    pub fn parse(n: u64) -> Option<SchemaVersion> {
        (1..=crate::cbor::MAX_SAFE_INTEGER as u64)
            .contains(&n)
            .then_some(SchemaVersion(n))
    }

    pub fn get(self) -> u64 {
        self.0
    }
}

/// `kind:id` — the one form a partition instance takes (D07): `^[a-z][a-z0-9_]{0,63}:[^\s:]{1,255}$`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PartitionKey(String);

impl PartitionKey {
    pub fn parse(input: &str) -> Result<PartitionKey, InvalidId> {
        let invalid = || InvalidId {
            input: input.to_owned(),
            message: "expected kind:id",
        };
        let (kind, id) = input.split_once(':').ok_or_else(invalid)?;
        let mut kind_bytes = kind.bytes();
        let head_ok = kind_bytes.next().is_some_and(|b| b.is_ascii_lowercase());
        let tail_ok = kind.len() <= 64
            && kind_bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
        let id_units = id.encode_utf16().count();
        let id_ok =
            (1..=255).contains(&id_units) && !id.chars().any(|c| c.is_whitespace() || c == ':');
        if head_ok && tail_ok && id_ok {
            Ok(PartitionKey(input.to_owned()))
        } else {
            Err(invalid())
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// `clinic` out of `clinic:ward-3`.
    pub fn kind(&self) -> &str {
        self.0.split_once(':').map(|(k, _)| k).unwrap_or(&self.0)
    }
}

pub type TableName = String;
pub type RowKey = String;
pub type Procedure = String;

#[derive(Debug, Clone, PartialEq)]
pub enum Change {
    Insert {
        table: TableName,
        key: RowKey,
        row: Row,
    },
    Update {
        table: TableName,
        key: RowKey,
        patch: Row,
    },
    Delete {
        table: TableName,
        key: RowKey,
    },
    /// An update to a document column (RFC-0023 §5.1, tag 6): the doc log's, never a cell's value.
    Doc(crate::doc::DocChange),
    /// A change a newer build wrote and this one has no fold for (D22-A), kept exactly as it arrived.
    Unknown {
        tag: u64,
        table: TableName,
        key: RowKey,
        data: Option<crate::cbor::Value>,
    },
}

impl Change {
    pub fn table(&self) -> &str {
        match self {
            Change::Insert { table, .. }
            | Change::Update { table, .. }
            | Change::Delete { table, .. }
            | Change::Unknown { table, .. } => table,
            Change::Doc(doc) => &doc.table,
        }
    }

    pub fn key(&self) -> &str {
        match self {
            Change::Insert { key, .. }
            | Change::Update { key, .. }
            | Change::Delete { key, .. }
            | Change::Unknown { key, .. } => key,
            Change::Doc(doc) => &doc.key,
        }
    }
}

/// Why the key holder ruled an event out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlankReason {
    Refused,
    Erased,
    /// A reason this build has no name for (plan/api-redesign.md, 15.0 part 1), as the key holder
    /// wrote it: the entry is a blank all the same, held and passed like any other, and only its
    /// reason is unread.
    Unknown(String),
}

impl BlankReason {
    /// The reason as it travels: a known one's name, an unknown one as it was written.
    pub fn as_str(&self) -> &str {
        match self {
            BlankReason::Refused => "refused",
            BlankReason::Erased => "erased",
            BlankReason::Unknown(named) => named,
        }
    }

    /// The reason a blank's text names; one with no name here is kept as [`BlankReason::Unknown`].
    pub fn parse(text: &str) -> Self {
        match text {
            "refused" => BlankReason::Refused,
            "erased" => BlankReason::Erased,
            other => BlankReason::Unknown(other.to_owned()),
        }
    }

    /// What this build reads the reason as: its name, or `unknown`.
    pub fn read(&self) -> &'static str {
        match self {
            BlankReason::Refused => "refused",
            BlankReason::Erased => "erased",
            BlankReason::Unknown(_) => "unknown",
        }
    }
}

/// What stands in a log at an event's id when the key holder has ruled that event out: an event
/// id a device will never hold, with the key holder's reason (plan/api-redesign.md, 15.0 part
/// 3). The event that carries it has no changes, keeps the stamp and the partition of the one it
/// stands for, and is signed by `signer` and not by its author.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blank {
    /// The key holder that ruled the event out, and whose signature the envelope carries.
    pub signer: PeerId,
    pub reason: BlankReason,
    /// Why, as a tag: the verdict the event was refused under.
    pub tag: String,
    /// The rows the event wrote, by table and key.
    pub touched: Vec<(String, String)>,
    /// The hash of the content of the event ruled out (`content_hash`): a blank stands for that
    /// one write, and for no other write that comes to hold its number.
    pub hash: [u8; 32],
}

/// One event a write's permission rested on when its author made it (event key 13): by its id,
/// and by its content where another device wrote it, since a restored device can reuse a number.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventRef {
    pub peer_id: PeerId,
    pub seq_num: SeqNum,
    /// The content hash of that event (`content_hash`); `None` for an author's own.
    pub hash: Option<[u8; 32]>,
}

/// The most references one event carries; a list with more reads as none.
pub const MAX_BASIS: usize = 16;

/// One local write as every peer will see it. Unsigned: the envelope carries the signature.
#[derive(Debug, Clone, PartialEq)]
pub struct SyncEvent {
    pub peer_id: PeerId,
    pub seq_num: SeqNum,
    pub hlc: Hlc,
    pub procedure: Procedure,
    pub partition: Option<PartitionKey>,
    pub changes: Vec<Change>,
    /// The content is sealed and this device holds no key: `changes` is empty because nothing is readable.
    pub sealed: bool,
    /// The action this event belongs to (key 10); `None`, the event is its own action. Drives
    /// history and undo only — an old build that skips it folds the event identically.
    pub action: Option<crate::doc::Id16>,
    /// The action this event compensates (key 11): an undo, and a redo is the undo of an undo.
    pub undo_of: Option<crate::doc::Id16>,
    /// The app schema the author's build declared (key 9, D31); `None` from a build that declared
    /// none. A reading: nothing refuses an event for it.
    pub schema_version: Option<SchemaVersion>,
    /// This entry is a blank (key 12): it stands where the event of this id would, and `changes`
    /// is empty because the key holder ruled that event out.
    pub blank: Option<Blank>,
    /// The events that wrote the cells its author's permission was read from (key 13), without
    /// the ones the key holder was known to hold; empty for none. A key holder that lacks one
    /// waits for it before it judges this event. Never a permission.
    pub basis: Vec<EventRef>,
    /// The user the server made this write for (key 14, plan/decisions/D54.md): the schema's
    /// rules are judged for them and not for the event's author. Believed from the server's key
    /// alone; any other author naming somebody is refused.
    pub user: Option<EventUser>,
}

/// Who a server's write was made for, whole: what a device needs to judge the rules for them.
#[derive(Debug, Clone, PartialEq)]
pub struct EventUser {
    pub id: String,
    /// The role held in the event's partition when the server made the write.
    pub role: Option<String>,
    /// What the server vouches for about them beside their id and role.
    pub claims: crate::claims::Claims,
}

impl SyncEvent {
    pub const VERSION: i64 = 1;

    pub fn id(&self) -> String {
        event_id(&self.peer_id, self.seq_num, false)
    }

    pub fn stamp(&self) -> Stamp {
        Stamp::new(self.hlc, self.peer_id.clone())
    }

    /// What the author declared, `1` for one that declared nothing (D31).
    pub fn declared_schema(&self) -> SchemaVersion {
        self.schema_version.unwrap_or(SchemaVersion::UNDECLARED)
    }
}

/// `${peerId}-${seqNum}`, or `${peerId}-L${seqNum}` for a local write.
pub fn event_id(peer: &PeerId, seq: SeqNum, local: bool) -> String {
    format!(
        "{}-{}{}",
        peer.as_str(),
        if local { "L" } else { "" },
        seq.get()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_checked_at_the_door() {
        assert!(PeerId::parse(&"a".repeat(64)).is_ok());
        assert!(PeerId::parse(&"A".repeat(64)).is_err());
        assert!(PeerId::parse(&"a".repeat(63)).is_err());
        assert!(SeqNum::parse(0).is_none());
        assert_eq!(SeqNum::parse(7).unwrap().get(), 7);
        assert!(PartitionKey::parse("org:acme").is_ok());
        assert_eq!(
            PartitionKey::parse("clinic:ward-3").unwrap().kind(),
            "clinic"
        );
        assert!(PartitionKey::parse("Org:acme").is_err());
        assert!(PartitionKey::parse("org:").is_err());
        assert!(PartitionKey::parse("org:a b").is_err());
        assert!(PartitionKey::parse("org:a:b").is_err());
        assert!(PartitionKey::parse("user:acct_b").is_ok());
    }
}
