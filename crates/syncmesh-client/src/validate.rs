//! The shared validator (`engine/src/validate.ts` and the rungs it calls), ported so a Rust device
//! reaches the TypeScript's verdict on every event (gap U3): the same ladder, the same refusal
//! tags, the same quarantine buckets, driven by the manifest as data ([`Manifest`]).
//!
//! The ladder, first failure wins: clock → user → grant → device → revocation → grace → (per change)
//! reserved tables → table → partition → the row's partition → cells and documents → policy.
//! `conformance/policy-vectors.json` freezes its verdicts and both runtimes replay them.
//!
//! A column's `check()` runs as the JSON Schema the manifest carries for it (`checkSchema`), or as
//! the host's own [`ColumnCheck`] where one is registered, which wins; a check that said itself as
//! no schema and has no host check is not run ([`Manifest::unported_checks`]). A `local` table
//! takes this device's own local-only writes (`Engine::mutate_local`) and refuses every other
//! write as `LocalOnly`, as the TypeScript does.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, PoisonError};

use sha2::{Digest, Sha256};
use syncmesh_core::account::{AccountCore, LinkOp, encode_account_core, verify_link};
use syncmesh_core::doc::DocColumns;
use syncmesh_core::envelope::split_envelope;
use syncmesh_core::event::{AccountId, Change, EventUser, PartitionKey, PeerId, SeqNum, SyncEvent};
use syncmesh_core::grant::{Grant, Standing};
use syncmesh_core::hex::to_hex;
use syncmesh_core::hlc::Hlc;
use syncmesh_core::policy::{
    AllowBlock, PolicyContext, PolicyDoc, PolicyGrant, evaluate, evaluate_relied, parse_policy_doc,
};
use syncmesh_core::record::{CellValue, JsonValue, Row};
use syncmesh_core::state::{State, TableState};

use crate::doc_rules::{DocEvent, DocRung, check_doc};
use crate::grants::GrantRegistry;
use crate::manifest::{ColumnDef, ColumnKind, Manifest, TableDef, Visibility};
use crate::moves::{Asked, MOVES};
use crate::placed::{PLACED, placed_elsewhere, without_counts};
use crate::quarantine::ParkReason;
use crate::row_check::{checked_columns, goes_with_parent, satisfies_check};
use crate::withheld::{WITHHELD, WithheldKind, withheld_change};

/// A host's own check for one column: what its TypeScript `check()` says and JSON Schema cannot
/// (a `.refine()`, a `z.custom`). `true` accepts the value.
pub type ColumnCheck = Box<dyn Fn(&CellValue) -> bool + Send + Sync>;

/// The host's checks, per `(table, column)`; each replaces the manifest's `checkSchema` there.
pub type ColumnChecks = BTreeMap<(String, String), ColumnCheck>;

/// Why a link row is refused — the TypeScript's `LinkRung`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkRung {
    Columns,
    Key,
    Isolation,
    Author,
    Signature,
}

impl LinkRung {
    pub fn as_str(self) -> &'static str {
        match self {
            LinkRung::Columns => "columns",
            LinkRung::Key => "key",
            LinkRung::Isolation => "isolation",
            LinkRung::Author => "author",
            LinkRung::Signature => "signature",
        }
    }
}

/// The ladder's verdict on an event, one variant per TypeScript `ValidationError` tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidationError {
    /// Stamped further ahead of `now` than the drift bound (D34).
    ClockAhead {
        peer: PeerId,
        at_ms: i64,
        limit_ms: i64,
    },
    NoGrant {
        peer: PeerId,
    },
    GrantDeviceMismatch {
        peer: PeerId,
        device: PeerId,
    },
    /// The device's powers were withdrawn in this instance before the event was written.
    GrantRevoked {
        peer: PeerId,
        partition: String,
    },
    /// The write names a user it was made for, and its author is not the server (D54).
    UserForged {
        peer: PeerId,
        user: String,
    },
    /// The instance's grace window says the grant is too old for it (RFC-0016).
    GrantStale {
        peer: PeerId,
        expires_at_ms: i64,
    },
    LinkRefused {
        key: String,
        rung: LinkRung,
        message: &'static str,
    },
    UnknownTable {
        table: String,
    },
    /// A table the manifest dropped (D31).
    TableDropped {
        table: String,
    },
    /// This device's own write to a retired table or column (D31).
    RetiredWrite {
        table: String,
        column: Option<String>,
    },
    UnknownChangeKind {
        table: String,
        kind: String,
    },
    PartitionNotGranted {
        table: String,
        partition: String,
    },
    WrongPartition {
        table: String,
        expected: String,
    },
    LocalOnly {
        table: String,
    },
    ReadOnlyPartition {
        table: String,
    },
    SchemaViolation {
        table: String,
        key: String,
        column: String,
        message: &'static str,
    },
    DocChangeRefused {
        table: String,
        key: String,
        column: String,
        rung: DocRung,
        message: &'static str,
    },
    /// A row write naming a document or derived column.
    DocColumnWrite {
        table: String,
        key: String,
        column: String,
    },
    PolicyDenied {
        table: String,
        key: String,
        op: String,
    },
    /// The row would not be what its table's `check` says every row is; it binds every writer.
    CheckRefused {
        table: String,
        key: String,
    },
    /// The partition's published rules use something this build cannot judge. The write is kept
    /// and passed on and not judged by older rules; an update of the app reads them.
    RulesUnreadable {
        table: String,
        partition: String,
    },
    /// The key holder put the row out of use: erased for good, or restricted until that is lifted.
    RowWithheld {
        table: String,
        key: String,
        kind: WithheldKind,
    },
}

impl ValidationError {
    /// The TypeScript's `_tag`: what a refusal receipt names as its verdict.
    pub fn tag(&self) -> &'static str {
        match self {
            ValidationError::ClockAhead { .. } => "ClockAhead",
            ValidationError::NoGrant { .. } => "NoGrant",
            ValidationError::GrantDeviceMismatch { .. } => "GrantDeviceMismatch",
            ValidationError::GrantRevoked { .. } => "GrantRevoked",
            ValidationError::UserForged { .. } => "UserForged",
            ValidationError::GrantStale { .. } => "GrantStale",
            ValidationError::LinkRefused { .. } => "LinkRefused",
            ValidationError::UnknownTable { .. } => "UnknownTable",
            ValidationError::TableDropped { .. } => "TableDropped",
            ValidationError::RetiredWrite { .. } => "RetiredWrite",
            ValidationError::UnknownChangeKind { .. } => "UnknownChangeKind",
            ValidationError::PartitionNotGranted { .. } => "PartitionNotGranted",
            ValidationError::WrongPartition { .. } => "WrongPartition",
            ValidationError::LocalOnly { .. } => "LocalOnly",
            ValidationError::ReadOnlyPartition { .. } => "ReadOnlyPartition",
            ValidationError::SchemaViolation { .. } => "SchemaViolation",
            ValidationError::DocChangeRefused { .. } => "DocChangeRefused",
            ValidationError::DocColumnWrite { .. } => "DocColumnWrite",
            ValidationError::PolicyDenied { .. } => "PolicyDenied",
            ValidationError::CheckRefused { .. } => "CheckRefused",
            ValidationError::RulesUnreadable { .. } => "RulesUnreadable",
            ValidationError::RowWithheld { .. } => "RowWithheld",
        }
    }

    /// The rung a doc or link refusal names; `None` for every other verdict.
    pub fn rung(&self) -> Option<&'static str> {
        match self {
            ValidationError::DocChangeRefused { rung, .. } => Some(rung.as_str()),
            ValidationError::LinkRefused { rung, .. } => Some(rung.as_str()),
            _ => None,
        }
    }

    /// Whether the author's grant decides this verdict — the capability half of the ladder, as
    /// against its rules (`CAPABILITY_VERDICTS` in `engine/src/quarantine.ts`). A newer grant for
    /// the author is new state for exactly these, which is what [`Engine::retry_author`]
    /// re-offers on.
    ///
    /// [`Engine::retry_author`]: crate::engine::Engine::retry_author
    pub fn is_capability(&self) -> bool {
        matches!(
            self,
            ValidationError::NoGrant { .. }
                | ValidationError::GrantStale { .. }
                | ValidationError::GrantRevoked { .. }
                | ValidationError::GrantDeviceMismatch { .. }
                | ValidationError::PartitionNotGranted { .. }
        )
    }

    /// The bucket the verdict parks in.
    pub fn reason(&self) -> ParkReason {
        match self {
            ValidationError::UnknownTable { .. } => ParkReason::UnknownTable,
            ValidationError::TableDropped { .. } => ParkReason::DroppedTable,
            ValidationError::UnknownChangeKind { .. } => ParkReason::UnknownKind,
            _ => ParkReason::Refused,
        }
    }
}

impl std::fmt::Display for ValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ValidationError::ClockAhead {
                at_ms, limit_ms, ..
            } => {
                write!(
                    f,
                    "stamped {at_ms}, past the {limit_ms} this device believes in"
                )
            }
            ValidationError::NoGrant { .. } => f.write_str("no grant held for this author"),
            ValidationError::GrantDeviceMismatch { .. } => {
                f.write_str("the grant names another device")
            }
            ValidationError::UserForged { user, .. } => {
                write!(
                    f,
                    "only the server writes for {user}, and the author is not the server"
                )
            }
            ValidationError::GrantRevoked { partition, .. } => {
                write!(f, "this device was revoked from {partition}")
            }
            ValidationError::GrantStale { .. } => f.write_str("this grant is too old: renew it"),
            ValidationError::LinkRefused { message, .. } => f.write_str(message),
            ValidationError::UnknownTable { table } => write!(f, "{table}: not in the schema"),
            ValidationError::TableDropped { table } => {
                write!(
                    f,
                    "{table}: dropped from the schema; an older build still writes it"
                )
            }
            ValidationError::RetiredWrite {
                table,
                column: None,
            } => {
                write!(f, "{table} is retired: nothing here writes it")
            }
            ValidationError::RetiredWrite {
                table,
                column: Some(column),
            } => {
                write!(f, "{table}.{column} is retired: nothing here writes it")
            }
            ValidationError::UnknownChangeKind { table, kind } => {
                write!(f, "{table}: this build has no fold for a {kind} change")
            }
            ValidationError::PartitionNotGranted { .. } => {
                f.write_str("the author's grant does not list this partition")
            }
            ValidationError::WrongPartition { table, expected } => {
                write!(f, "{table}: expected a {expected} partition")
            }
            ValidationError::LocalOnly { table } => {
                write!(f, "{table}: a local table never travels")
            }
            ValidationError::ReadOnlyPartition { table } => {
                write!(f, "{table} is written by the authority")
            }
            ValidationError::SchemaViolation {
                table,
                column,
                message,
                ..
            } => {
                write!(f, "{table}.{column}: {message}")
            }
            ValidationError::DocChangeRefused { message, .. } => f.write_str(message),
            ValidationError::DocColumnWrite { table, column, .. } => {
                write!(
                    f,
                    "{table}.{column} is opened or computed, never written as a value"
                )
            }
            ValidationError::PolicyDenied { table, op, .. } => write!(f, "{op} on {table} denied"),
            ValidationError::CheckRefused { table, .. } => {
                write!(f, "{table} would hold a row its check refuses")
            }
            ValidationError::RulesUnreadable { partition, .. } => write!(
                f,
                "the rules published for {partition} use something this build cannot judge: update it"
            ),
            ValidationError::RowWithheld { table, kind, .. } => {
                write!(f, "this row of {table} is {}", kind.as_str())
            }
        }
    }
}

impl std::error::Error for ValidationError {}

/// Who may write: the grants a device holds for other peers, looked up by author.
pub trait GrantSource {
    /// The newest grant held for the author, ended or not. Whether it was still good is read
    /// against the stamp each event carries, never against the moment the validator runs.
    fn latest(&self, peer: &PeerId) -> Option<Grant>;
}

impl GrantSource for GrantRegistry {
    fn latest(&self, peer: &PeerId) -> Option<Grant> {
        GrantRegistry::latest(self, peer).cloned()
    }
}

/// A registry the mesh shares with its link, which registers grants as they arrive.
impl GrantSource for Arc<Mutex<GrantRegistry>> {
    fn latest(&self, peer: &PeerId) -> Option<Grant> {
        let registry = self.lock().unwrap_or_else(PoisonError::into_inner);
        GrantRegistry::latest(&registry, peer).cloned()
    }
}

/// What the validator runs on.
pub struct ValidatorOptions {
    pub manifest: Manifest,
    /// `None` is ungranted mode: grant and policy rungs are skipped; schema never is. So a `deny`
    /// rule is not enforced — there is nobody to deny, because no write names a grant.
    /// Under a `Mesh` with an issuer, `None` is filled with the mesh's own
    /// registry, which its link registers arriving grants into; a source given here is kept.
    pub grants: Option<Box<dyn GrantSource + Send>>,
    /// The one peer whose events may write `global`, authority and the authority's reserved
    /// tables; checked against the event's author. `None`, those are read-only everywhere.
    pub authority: Option<PeerId>,
    /// Resolves an author to the account a `_links` row binds it to, where no grant is held
    /// (D21). Shipped config on every peer, never a capability.
    pub accounts: bool,
    /// Checks the host runs for columns whose `check()` JSON Schema cannot carry; empty runs the
    /// manifest's `checkSchema`s alone.
    pub checks: ColumnChecks,
    /// Authorities trusted before a key rotation: what one wrote up to `through` is judged as the
    /// authority's, and a later write of its is refused.
    pub retired: Vec<RetiredAuthority>,
    /// This device is the key holder itself, which refuses every write to a row it put out of use
    /// and decides every request to move one.
    pub holder: bool,
}

/// An authority this mesh trusted before its key was rotated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetiredAuthority {
    pub peer: PeerId,
    /// The sequence number of its last event before the rotation.
    pub through: SeqNum,
}

impl ValidatorOptions {
    /// Ungranted, with no authority, no accounts and no host checks.
    pub fn new(manifest: Manifest) -> ValidatorOptions {
        ValidatorOptions {
            manifest,
            grants: None,
            authority: None,
            accounts: false,
            checks: ColumnChecks::new(),
            retired: Vec::new(),
            holder: false,
        }
    }
}

/// Who a policy question is asked for (`Principal` in `engine/src/validate.ts`): a grant's
/// account, role and claims, or an account a `_links` row binds a device to.
#[derive(Debug, Clone, PartialEq)]
pub struct Principal {
    pub account: String,
    pub role: Option<String>,
    pub claims: BTreeMap<String, JsonValue>,
}

/// Where the rules that bind a [`Validator::can`] question are found: the instance whose
/// `_policy` row governs it, and the rows this device holds to read that row from. Withheld,
/// `can` answers from the manifest alone.
#[derive(Clone, Copy)]
pub struct PolicySource<'a> {
    pub partition: &'a PartitionKey,
    pub rows: &'a dyn StateLookup,
}

/// The event as validation reads it. A probe — this device's own write before it is numbered —
/// has no `seq` and no `hlc`, which reads as "now".
#[derive(Debug, Clone, Copy)]
pub struct Probe<'a> {
    pub peer_id: &'a PeerId,
    pub partition: Option<&'a PartitionKey>,
    pub changes: &'a [Change],
    pub seq: Option<SeqNum>,
    pub hlc: Option<Hlc>,
    /// This device's own local-only write (`Engine::mutate_local`): what a `local` table takes,
    /// and what no document change rides. A numbered event from a peer never is one.
    pub local: bool,
    /// The user the server made the write for ([`SyncEvent::user`]).
    pub user: Option<&'a EventUser>,
}

impl<'a> Probe<'a> {
    /// A numbered event as every receiving peer judges it.
    pub fn event(event: &'a SyncEvent) -> Probe<'a> {
        Probe {
            peer_id: &event.peer_id,
            partition: event.partition.as_ref(),
            changes: &event.changes,
            seq: Some(event.seq_num),
            hlc: Some(event.hlc),
            local: false,
            user: event.user.as_ref(),
        }
    }

    /// No change at all, by `peer` in `partition`: what a link lookup reads an author from.
    fn own(peer_id: &'a PeerId, partition: &'a PartitionKey) -> Probe<'a> {
        Probe {
            peer_id,
            partition: Some(partition),
            changes: &[],
            seq: None,
            hlc: None,
            local: false,
            user: None,
        }
    }
}

/// What the device holds about the rows an event touches.
pub trait StateLookup {
    /// The visible row; `None` when absent or deleted.
    fn row(&self, table: &str, key: &str) -> Option<Row>;
    /// The instance the row was first written in.
    fn partition(&self, table: &str, key: &str) -> Option<String>;
    /// Every record of a table, for the one reader that needs more than a key: resolving a link.
    fn records(&self, table: &str) -> Option<&TableState>;
}

impl StateLookup for State {
    fn row(&self, table: &str, key: &str) -> Option<Row> {
        self.read_row(table, key)
    }

    fn partition(&self, table: &str, key: &str) -> Option<String> {
        self.record(table, key)?.partition.clone()
    }

    fn records(&self, table: &str) -> Option<&TableState> {
        self.tables.get(table)
    }
}

/// The clock a verdict is reached under: `now`, and how far ahead of it a stamp may run.
#[derive(Debug, Clone, Copy)]
pub struct ValidationClock {
    pub now_ms: i64,
    pub max_drift_ms: Option<i64>,
}

const POLICY: &str = "_policy";
const CORRECTIONS: &str = "_corrections";
const REVOCATIONS: &str = "_revocations";
const LINKS: &str = "_links";
const CDC: &str = "_cdc";
const RESERVED_TABLES: [&str; 8] = [
    POLICY,
    CORRECTIONS,
    REVOCATIONS,
    LINKS,
    CDC,
    WITHHELD,
    MOVES,
    PLACED,
];

/// The kinds every app has; what they are is their rule.
const RESERVED_KINDS: [&str; 3] = ["global", "user", "local"];

/// Who a rule is evaluated for, as the author rung resolved it.
#[derive(Debug, Clone)]
pub(crate) struct Author {
    account: String,
    role: Option<String>,
    claims: BTreeMap<String, JsonValue>,
    /// The partitions whatever vouched for it confined it to; `None` when it named none (a link).
    partitions: Option<Vec<PartitionKey>>,
}

impl Author {
    /// Whether whatever vouched for them names this partition, or names none.
    pub(crate) fn is_in(&self, partition: &PartitionKey) -> bool {
        self.partitions
            .as_ref()
            .is_none_or(|named| named.contains(partition))
    }

    /// A grant's holder as they stand in one partition.
    fn standing(grant: &Grant, standing: &Standing) -> Author {
        Author {
            account: grant.account.clone(),
            role: standing.role.clone(),
            claims: standing.claims.clone(),
            partitions: Some(grant.entries.iter().map(|e| e.partition.clone()).collect()),
        }
    }

    /// The user the server made a write for.
    fn named(user: &EventUser) -> Author {
        Author {
            account: user.id.clone(),
            role: user.role.clone(),
            claims: user.claims.clone(),
            partitions: None,
        }
    }
}

/// Who one write is judged as (`Writer` in `engine/src/author.ts`).
struct Writer {
    /// What its author was in the event's partition when it was made, then each thing they have
    /// been there since: the write stands if the rules let any of them make it, and the first is
    /// what a refusal is told of. Holds `None` where nothing says who the author is.
    standings: Vec<Option<Author>>,
    /// The server made it for itself, naming no user: the tables' rules are the members'.
    server: bool,
}

/// An event, and what of it the tables' rules and checks bind.
struct Judged<'a> {
    event: &'a Probe<'a>,
    before: &'a dyn StateLookup,
    /// The authority it is judged against: a retired one for its own history.
    authority: Option<&'a PeerId>,
    /// When it was made; a probe is being made now.
    at_ms: Option<i64>,
    /// Whether the tables' rules bind it: what the server writes for itself, they do not.
    ruled: bool,
    /// Whether the tables' checks bind it.
    checked: bool,
    corrected: Vec<(&'a str, &'a str)>,
}

impl Judged<'_> {
    fn by_authority(&self) -> bool {
        self.authority == Some(self.event.peer_id)
    }
}

/// The rows an event overwrites as the authority's correction: one for each `_corrections` row
/// it carries, by the table and key that row names. Empty unless the authority wrote the event.
/// Such an overwrite is judged by who wrote it, never by the table's own rules, which are about
/// what a member may do.
fn corrected_rows<'a>(event: &Probe<'a>, authority: Option<&PeerId>) -> Vec<(&'a str, &'a str)> {
    if authority != Some(event.peer_id) {
        return Vec::new();
    }
    event
        .changes
        .iter()
        .filter_map(|change| match change {
            Change::Insert { table, row, .. } if table.as_str() == CORRECTIONS => {
                match (row.get("table"), row.get("key")) {
                    (Some(CellValue::Text(table)), Some(CellValue::Text(key))) => {
                        Some((table.as_str(), key.as_str()))
                    }
                    _ => None,
                }
            }
            _ => None,
        })
        .collect()
}

fn relied_cells<'a>(
    table: &'a str,
    key: &'a str,
    columns: &'a BTreeSet<&str>,
) -> impl Iterator<Item = ReliedCell> + 'a {
    columns.iter().map(move |column| ReliedCell {
        table: table.to_owned(),
        key: key.to_owned(),
        column: (*column).to_owned(),
    })
}

/// One cell a write's permission was read from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReliedCell {
    pub table: String,
    pub key: String,
    pub column: String,
}

/// The operation a change is judged as and the columns it sets; the tag of a change of a kind
/// this build does not know otherwise. To the ladder a doc change is an update of its row, and a genesis is
/// `replace`, which falls back to `update` when the block has no rule of its own (§16.2).
fn change_op(change: &Change) -> Result<(&'static str, Option<Row>), u64> {
    Ok(match change {
        Change::Insert { row, .. } => ("insert", Some(row.clone())),
        Change::Update { patch, .. } => ("update", Some(patch.clone())),
        Change::Delete { .. } => ("delete", None),
        Change::Doc(d) => (
            if d.genesis { "replace" } else { "update" },
            Some(Row::from([(d.column.clone(), CellValue::Null)])),
        ),
        Change::Unknown { tag, .. } => return Err(*tag),
    })
}

/// The operations a change is judged as. An insert onto a row that already has its key is a
/// second insert of a row somebody holds: it must pass as the update it is as well as the insert
/// it says it is. A row with no key yet is what an edit left when it arrived before its insert.
fn judged_ops(entry: &TableDef, op: &'static str, row: Option<&Row>) -> Vec<&'static str> {
    let inserted = row.is_some_and(|held| {
        entry
            .columns
            .iter()
            .any(|(name, column)| column.primary_key && held.contains_key(name))
    });
    if op == "insert" && inserted {
        vec!["insert", "update"]
    } else {
        vec![op]
    }
}

/// The ladder, over one manifest.
pub struct Validator {
    manifest: Manifest,
    docs: DocColumns,
    grants: Option<Box<dyn GrantSource + Send>>,
    authority: Option<PeerId>,
    accounts: bool,
    checks: ColumnChecks,
    retired: Vec<RetiredAuthority>,
    holder: bool,
    /// Every `_links` wire whose signature was checked, and whether it held: an Ed25519 verify
    /// per wire, not per wire per event judged (`accounts.ts` keeps the same per-wire memo).
    signed: Mutex<BTreeMap<Vec<u8>, bool>>,
}

impl Validator {
    pub fn new(options: ValidatorOptions) -> Validator {
        Validator {
            docs: options.manifest.doc_columns(),
            manifest: options.manifest,
            grants: options.grants,
            authority: options.authority,
            accounts: options.accounts,
            checks: options.checks,
            retired: options.retired,
            holder: options.holder,
            signed: Mutex::default(),
        }
    }

    /// The authority every event is judged against from here on, and the ones before it.
    pub fn follow(&mut self, authority: PeerId, retired: Vec<RetiredAuthority>) {
        self.authority = Some(authority);
        self.retired = retired;
    }

    pub(crate) fn is_holder(&self) -> bool {
        self.holder
    }

    /// The newest grant held for a device, ended or not.
    pub(crate) fn grant(&self, peer: &PeerId) -> Option<Grant> {
        self.grants.as_ref()?.latest(peer)
    }

    /// The authority an event is judged against: the configured one or, for a retired one's own
    /// history, that one. By sequence number, never by stamp: a retired key that leaked could
    /// back-date whatever it liked.
    fn resolve_authority(&self, event: &Probe<'_>) -> Result<Option<&PeerId>, ValidationError> {
        let Some(rotated) = self.retired.iter().find(|r| &r.peer == event.peer_id) else {
            return Ok(self.authority.as_ref());
        };
        if event.seq.is_some_and(|seq| seq <= rotated.through) {
            return Ok(Some(&rotated.peer));
        }
        Err(access_ended(event))
    }

    /// Whether the account signed this link, checked once per wire.
    fn link_signed(&self, wire: &[u8]) -> bool {
        let mut signed = self.signed.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&held) = signed.get(wire) {
            return held;
        }
        let held = verify_link(wire).is_ok();
        signed.insert(wire.to_vec(), held);
        held
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// The doc columns the ladder judges by — the manifest's own, unless the engine was handed
    /// others, and always what the engine's fold joins by the lineage rule.
    pub fn doc_columns(&self) -> &DocColumns {
        &self.docs
    }

    /// Judges doc changes against `docs` rather than the manifest's: the engine's own, when its
    /// options name them.
    pub(crate) fn judge_docs(&mut self, docs: DocColumns) {
        self.docs = docs;
    }

    /// Whether the manifest marks the column retired (D31): what a compensation leaves out.
    pub fn retired_column(&self, table: &str, column: &str) -> bool {
        self.manifest
            .tables
            .get(table)
            .and_then(|t| t.columns.get(column))
            .is_some_and(|c| c.retired)
    }

    /// Whether the manifest puts the table in the `local` kind: its rows never leave this device,
    /// so a snapshot leaves them out (gaps U36).
    pub fn local_table(&self, table: &str) -> bool {
        self.manifest
            .tables
            .get(table)
            .is_some_and(|t| t.partition == "local")
    }

    /// Who `peer` writes as in `partition`, as the ladder would resolve it: the newest grant held
    /// where this validator reads grants, ended or not, since an ended grant does not stop a
    /// device writing; else the instance's `_links` row in an accounts mesh; else nobody. What
    /// [`Validator::can`] is asked for on this device's behalf. `_now_ms` is no longer read.
    pub fn principal(
        &self,
        peer: &PeerId,
        partition: Option<&PartitionKey>,
        before: &dyn StateLookup,
        _now_ms: i64,
    ) -> Option<Principal> {
        let author = match &self.grants {
            Some(grants) => grants
                .latest(peer)
                .filter(|g| &g.device == peer)
                .map(|g| Author::standing(&g, &g.read_in(partition).standing(partition))),
            None if self.accounts => {
                let signed = |wire: &[u8]| self.link_signed(wire);
                match partition {
                    Some(partition) => linked_author(&Probe::own(peer, partition), before, &signed),
                    None => linked_account(peer, before, &signed),
                }
            }
            None => None,
        }?;
        Some(Principal {
            account: author.account,
            role: author.role,
            claims: author.claims,
        })
    }

    /// The UI's question (`engine/src/can.ts`), answered by the rule the receivers enforce:
    /// `"table.op"` against a row, for a principal. Given a `source`, the instance's synced
    /// `_policy` doc is preferred over the manifest's block exactly as validation prefers it, so a
    /// button that lights up is a write that lands. A table with no rules at all is readable by
    /// anyone who holds it and writable only where its kind says so (`user`, `local`).
    pub fn can(
        &self,
        principal: Option<&Principal>,
        what: &str,
        row: Option<&Row>,
        patch: Option<&Row>,
        source: Option<PolicySource<'_>>,
        now_ms: i64,
    ) -> bool {
        let Some((table, op)) = what.split_once('.') else {
            return false;
        };
        let (Some(entry), Some(principal)) = (self.manifest.tables.get(table), principal) else {
            return false;
        };
        let synced = match source.map(|s| published_rules(Some(s.partition), s.rows)) {
            Some(Published::Unreadable) if op != "read" => return false,
            Some(Published::Rules(mut doc)) => doc.remove(table),
            _ => None,
        };
        let Some(rules) = synced.as_ref().or(entry.allow.as_ref()) else {
            return op == "read" || entry.partition == "user" || entry.partition == "local";
        };
        let ctx = PolicyContext {
            grant: PolicyGrant {
                account: &principal.account,
                role: principal.role.as_deref(),
                claims: &principal.claims,
            },
            roles: self.manifest.roles(&entry.partition),
            row,
            patch,
            at: Some(now_ms as f64),
            to: None,
        };
        evaluate(rules.resolve(op), &ctx)
    }

    /// The ladder's verdict on one event against what the device holds. `clock` absent, no stamp
    /// is judged by the clock and no grace window applies — the same as a TypeScript validator
    /// given no `now`.
    pub fn validate(
        &self,
        event: &Probe<'_>,
        before: &dyn StateLookup,
        clock: Option<ValidationClock>,
    ) -> Result<(), ValidationError> {
        check_clock(event, clock)?;
        let now_ms = clock.map(|c| c.now_ms);
        let authority = self.resolve_authority(event)?;
        let writer = self.check_author(event, before, now_ms, authority)?;
        let judged = Judged {
            event,
            before,
            authority,
            at_ms: event.hlc.map(|hlc| hlc.ms).or(now_ms),
            ruled: !writer.server,
            // what the server writes for itself is held to a check where it is made, and by
            // nobody after: a row it recorded may have been there before the check was
            checked: !(writer.server && event.seq.is_some()),
            corrected: corrected_rows(event, authority),
        };
        let mut refused = None;
        for author in &writer.standings {
            match self.judge(&judged, author.as_ref()) {
                Ok(()) => return Ok(()),
                Err(e) => refused = refused.or(Some(e)),
            }
        }
        refused.map_or(Ok(()), Err)
    }

    /// Every change of an event, under one reading of who made it.
    fn judge(&self, judged: &Judged<'_>, author: Option<&Author>) -> Result<(), ValidationError> {
        let Judged { event, before, .. } = *judged;
        for (index, change) in event.changes.iter().enumerate() {
            let table = change.table();
            if let Some(columns) = self.reserved_table(table) {
                self.check_reserved(table, columns, change, judged)?;
                if table == MOVES {
                    let by_server = judged.by_authority();
                    self.check_move(
                        change,
                        &Asked {
                            event,
                            before,
                            author,
                            by_server,
                            at_ms: judged.at_ms,
                        },
                    )?;
                }
                continue;
            }
            let entry = self.resolve_entry(table, event)?;
            self.check_change(index, change, entry, judged, author)?;
        }
        Ok(())
    }

    /// One change under one reading of who made it, once its table is known to be the app's own.
    fn check_change(
        &self,
        index: usize,
        change: &Change,
        entry: &TableDef,
        judged: &Judged<'_>,
        author: Option<&Author>,
    ) -> Result<(), ValidationError> {
        let Judged { event, before, .. } = *judged;
        let (table, key) = (change.table(), change.key());
        let made_ms = event.hlc.map(|hlc| hlc.ms);
        let acts = before.records(WITHHELD);
        if let Some(kind) = withheld_change(change, event.partition, made_ms, acts, self.holder) {
            return Err(ValidationError::RowWithheld {
                table: table.to_owned(),
                key: key.to_owned(),
                kind,
            });
        }
        self.check_partition(table, entry, judged, author)?;
        let by_authority = judged.by_authority();
        let held = before.partition(table, key);
        if let Some(expected) =
            placed_elsewhere(change, event.changes, event.partition, by_authority, held)
        {
            return Err(ValidationError::WrongPartition {
                table: table.to_owned(),
                expected,
            });
        }
        let moved = match by_authority {
            true => without_counts(change, event.changes),
            false => None,
        };
        let said = moved.as_ref().unwrap_or(change);
        if self.check_cells(table, entry, said, event, index, before)? == Cells::Settled {
            return Ok(());
        }
        // the authority's overwrite of a row it is correcting is not a member's write, and it may
        // put back one written before the table said what is true of it
        let corrected = judged.corrected.contains(&(table, key));
        let row = before.row(table, key);
        if judged.ruled
            && !corrected
            && !goes_with_parent(entry, change, event.changes, row.as_ref())
        {
            let rules = self.rules_in_force(table, entry, event.partition, before)?;
            self.check_policy(
                entry,
                rules.as_deref(),
                change,
                author,
                row.as_ref(),
                judged.at_ms,
            )?;
        }
        if judged.checked
            && !corrected
            && !satisfies_check(entry, change, row.as_ref(), judged.at_ms)
        {
            return Err(ValidationError::CheckRefused {
                table: table.to_owned(),
                key: key.to_owned(),
            });
        }
        Ok(())
    }

    /// The rules one table is judged by in one partition: the published ones, else the bundled.
    /// Published ones this build cannot judge are never answered by the bundled ones.
    fn rules_in_force<'a>(
        &self,
        table: &str,
        entry: &'a TableDef,
        partition: Option<&PartitionKey>,
        before: &dyn StateLookup,
    ) -> Result<Option<Cow<'a, AllowBlock>>, ValidationError> {
        let synced = match published_rules(partition, before) {
            Published::Unreadable => {
                return Err(ValidationError::RulesUnreadable {
                    table: table.to_owned(),
                    partition: partition.map_or("", PartitionKey::as_str).to_owned(),
                });
            }
            Published::Rules(mut doc) => doc.remove(table),
            Published::None => None,
        };
        Ok(synced
            .map(Cow::Owned)
            .or(entry.allow.as_ref().map(Cow::Borrowed)))
    }

    /// One table's rules as its partition publishes them, where this build can read them.
    pub(crate) fn published_block(
        &self,
        table: &str,
        partition: Option<&PartitionKey>,
        before: &dyn StateLookup,
    ) -> Option<AllowBlock> {
        match published_rules(partition, before) {
            Published::Rules(mut doc) => doc.remove(table),
            _ => None,
        }
    }

    /// The stored cells the permission of an allowed event was read from, each as its table, key
    /// and column: what its author names the writers of (`Validator.relied`).
    pub fn relied(
        &self,
        event: &Probe<'_>,
        before: &dyn StateLookup,
        now_ms: i64,
    ) -> Vec<ReliedCell> {
        let Ok(authority) = self.resolve_authority(event) else {
            return Vec::new();
        };
        let Ok(writer) = self.check_author(event, before, None, authority) else {
            return Vec::new();
        };
        let author = writer.standings.first().filter(|_| !writer.server);
        let mut cells = Vec::new();
        for change in event.changes {
            let table = change.table();
            let Some(entry) = self.manifest.tables.get(table) else {
                continue;
            };
            let Some(row) = before.row(table, change.key()) else {
                continue;
            };
            let mut columns: BTreeSet<&str> = checked_columns(entry, change)
                .into_iter()
                .filter(|column| row.contains_key(*column))
                .collect();
            let rules = self.rules_in_force(table, entry, event.partition, before);
            if let (Some(Some(author)), Ok(Some(rules)), Ok((op, patch))) =
                (author, &rules, change_op(change))
            {
                let at_ms = event.hlc.map_or(now_ms, |hlc| hlc.ms);
                let ctx =
                    self.policy_context(entry, author, Some(&row), patch.as_ref(), Some(at_ms));
                for as_op in judged_ops(entry, op, Some(&row)) {
                    columns.extend(evaluate_relied(rules.resolve(as_op), &ctx).1);
                }
                cells.extend(relied_cells(table, change.key(), &columns));
                continue;
            }
            cells.extend(relied_cells(table, change.key(), &columns));
        }
        cells
    }

    /// The reserved table's columns, when the change names one this mesh installs.
    fn reserved_table(&self, table: &str) -> Option<Option<&BTreeMap<String, ColumnDef>>> {
        RESERVED_TABLES
            .contains(&table)
            .then(|| self.manifest.reserved.get(table))
    }

    /// Whoever a write of this device's own is made for, where it holds the authority's key and a
    /// person is at it: whoever its access is signed for. An owner's phone writes as its person,
    /// so that the tables' rules bind them on every device. `None` on any other device, which may
    /// name nobody.
    pub(crate) fn person(
        &self,
        device: &PeerId,
        partition: Option<&PartitionKey>,
    ) -> Option<EventUser> {
        if self.authority.as_ref() != Some(device) {
            return None;
        }
        let grant = self.grants.as_ref()?.latest(device)?;
        let standing = grant.read_in(partition).standing(partition);
        Some(EventUser {
            id: grant.account,
            role: standing.role,
            claims: standing.claims,
        })
    }

    /// Who is writing, and whether they may still write at all: a grant held, naming this
    /// device, not withdrawn since it was issued, and recent enough for the instance. A write the
    /// server made for a user is judged as that user, by the role and the vouched fields written
    /// into it; only the server's key may name anybody.
    fn check_author(
        &self,
        event: &Probe<'_>,
        before: &dyn StateLookup,
        now_ms: Option<i64>,
        authority: Option<&PeerId>,
    ) -> Result<Writer, ValidationError> {
        let peer = event.peer_id;
        let by_server = authority == Some(peer);
        if let Some(user) = event.user.filter(|_| !by_server) {
            return Err(ValidationError::UserForged {
                peer: peer.clone(),
                user: user.id.clone(),
            });
        }
        let writer = |standings: Vec<Option<Author>>| Writer {
            standings,
            server: by_server && event.user.is_none(),
        };
        let Some(grants) = &self.grants else {
            let linked = || linked_author(event, before, &|wire| self.link_signed(wire));
            return Ok(writer(vec![match event.user {
                Some(user) => Some(Author::named(user)),
                None => self.accounts.then(linked).flatten(),
            }]));
        };
        let Some(held) = grants.latest(peer) else {
            return Err(ValidationError::NoGrant { peer: peer.clone() });
        };
        let grant = held.read_in(event.partition);
        if &grant.device != peer {
            return Err(ValidationError::GrantDeviceMismatch {
                peer: peer.clone(),
                device: grant.device.clone(),
            });
        }
        let entry = event.partition.and_then(|p| grant.entry(p));
        let issued_at_ms = entry.map_or(grant.issued_at_ms, |e| e.issued_at_ms);
        check_revoked(event, issued_at_ms, before)?;
        // the authority is exempt from the window it publishes, never from a revocation, and
        // an ended grant binds it as it binds everyone
        if entry.is_none_or(|e| e.ended_at_ms.is_none()) {
            let expires_at_ms = entry.map_or(grant.expires_at_ms, |e| e.expires_at_ms);
            check_stale(event, expires_at_ms, before, now_ms, by_server)?;
        }
        let stood = entry.map(|e| e.standings_at(event.hlc.map(|hlc| hlc.ms as f64)));
        // the server writes for nobody where its own access has ended
        if stood.as_ref().is_some_and(Vec::is_empty) {
            return Err(access_ended(event));
        }
        if let Some(user) = event.user {
            let own = Author::standing(&grant, &Standing::default());
            return Ok(writer(vec![Some(Author {
                partitions: own.partitions,
                ..Author::named(user)
            })]));
        }
        let Some(stood) = stood else {
            let standing = grant.standing(event.partition);
            return Ok(writer(vec![Some(Author::standing(&grant, &standing))]));
        };
        Ok(writer(
            stood
                .into_iter()
                .map(|was| Some(Author::standing(&grant, was)))
                .collect(),
        ))
    }

    /// The manifest's own tables, held to the signature their author class names.
    fn check_reserved(
        &self,
        table: &str,
        columns: Option<&BTreeMap<String, ColumnDef>>,
        change: &Change,
        judged: &Judged<'_>,
    ) -> Result<(), ValidationError> {
        let event = judged.event;
        let Some(columns) = columns else {
            return Err(ValidationError::UnknownTable {
                table: table.to_owned(),
            });
        };
        if table == CDC && event.partition.is_some() {
            return Err(ValidationError::WrongPartition {
                table: table.to_owned(),
                expected: String::new(),
            });
        }
        if table == LINKS {
            check_link(change, event, &|wire| self.link_signed(wire))?;
        } else if table != MOVES && !judged.by_authority() {
            return Err(ValidationError::ReadOnlyPartition {
                table: table.to_owned(),
            });
        }
        if let Change::Doc(d) = change {
            return Err(ValidationError::DocChangeRefused {
                table: table.to_owned(),
                key: d.key.clone(),
                column: d.column.clone(),
                rung: DocRung::Column,
                message: "the manifest's own tables have no document columns",
            });
        }
        check_columns(table, columns, change, None, true, &|_, _, _| true)
    }

    /// Whether `value` passes the column's `check()`: the host's check where one is registered,
    /// else the manifest's JSON Schema, else nothing to run.
    fn passes_check(&self, table: &str, column: &str, def: &ColumnDef, value: &CellValue) -> bool {
        if let Some(host) = self.checks.get(&(table.to_owned(), column.to_owned())) {
            return host(value);
        }
        match (&def.check_schema, cell_json(value)) {
            (Some(schema), Some(json)) => schema.accepts(&json),
            // bytes have no JSON form: a blob column's check is the host's to run
            _ => true,
        }
    }

    /// The entry a change's table has, as this build may write it.
    fn resolve_entry(&self, table: &str, event: &Probe<'_>) -> Result<&TableDef, ValidationError> {
        let Some(entry) = self.manifest.tables.get(table) else {
            return Err(if self.manifest.dropped.contains(table) {
                ValidationError::TableDropped {
                    table: table.to_owned(),
                }
            } else {
                ValidationError::UnknownTable {
                    table: table.to_owned(),
                }
            });
        };
        if entry.retired && event.seq.is_none() {
            return Err(ValidationError::RetiredWrite {
                table: table.to_owned(),
                column: None,
            });
        }
        Ok(entry)
    }

    fn check_partition(
        &self,
        table: &str,
        entry: &TableDef,
        judged: &Judged<'_>,
        author: Option<&Author>,
    ) -> Result<(), ValidationError> {
        let (event, by_authority) = (judged.event, judged.by_authority());
        let read_only = || ValidationError::ReadOnlyPartition {
            table: table.to_owned(),
        };
        let kind = entry.partition.as_str();
        if entry.visibility == Visibility::Authority {
            if !by_authority {
                return Err(read_only());
            }
            if kind == "global" {
                return Ok(());
            }
        }
        if kind == "local" {
            return if event.local {
                Ok(())
            } else {
                Err(ValidationError::LocalOnly {
                    table: table.to_owned(),
                })
            };
        }
        if kind == "global" {
            return if by_authority {
                Ok(())
            } else {
                Err(read_only())
            };
        }
        let actual = event.partition.map(PartitionKey::as_str).unwrap_or("");
        let matches = match author {
            Some(author) if kind == "user" => actual == format!("user:{}", author.account),
            _ => actual
                .strip_prefix(kind)
                .and_then(|rest| rest.strip_prefix(':'))
                .is_some_and(|instance| !instance.is_empty()),
        };
        // a partition within others is named by all of their ids
        let depth = self.manifest.depth(kind);
        if !matches || (depth > 1 && actual.split('/').count() != depth) {
            return Err(ValidationError::WrongPartition {
                table: table.to_owned(),
                expected: kind.to_owned(),
            });
        }
        let confined = author.and_then(|a| a.partitions.as_ref());
        match confined {
            Some(partitions)
                if !RESERVED_KINDS.contains(&kind)
                    && !partitions.iter().any(|p| p.as_str() == actual) =>
            {
                Err(ValidationError::PartitionNotGranted {
                    table: table.to_owned(),
                    partition: actual.to_owned(),
                })
            }
            _ => Ok(()),
        }
    }

    /// A change's cells against its table, and a doc change against the rules only a document
    /// has. `Settled` when a doc change rides on an insert of its row in the same event, which
    /// is judged as part of that insert (RFC-0023 §11).
    fn check_cells(
        &self,
        table: &str,
        entry: &TableDef,
        change: &Change,
        event: &Probe<'_>,
        index: usize,
        before: &dyn StateLookup,
    ) -> Result<Cells, ValidationError> {
        let declared = self.docs.get(table);
        let check = |column: &str, def: &ColumnDef, value: &CellValue| {
            self.passes_check(table, column, def, value)
        };
        check_columns(
            table,
            &entry.columns,
            change,
            declared,
            event.seq.is_none(),
            &check,
        )?;
        let Change::Doc(d) = change else {
            return Ok(Cells::Policy);
        };
        let at = DocEvent {
            peer: event.peer_id,
            seq: event.seq,
            hlc: event.hlc,
            changes: event.changes,
            local: event.local,
        };
        let adapter = declared.and_then(|cols| cols.get(&d.column));
        if let Some(refused) =
            check_doc(d, index, at, adapter, entry.columns.contains_key(&d.column))
        {
            return Err(ValidationError::DocChangeRefused {
                table: table.to_owned(),
                key: d.key.clone(),
                column: d.column.clone(),
                rung: refused.rung,
                message: refused.message,
            });
        }
        if before.row(table, &d.key).is_some() {
            return Ok(Cells::Policy);
        }
        let inserts = event.changes.iter().any(
            |c| matches!(c, Change::Insert { table: t, key, .. } if t == table && key == &d.key),
        );
        Ok(if inserts {
            Cells::Settled
        } else {
            Cells::Policy
        })
    }

    pub(crate) fn policy_context<'a>(
        &'a self,
        entry: &TableDef,
        author: &'a Author,
        row: Option<&'a Row>,
        patch: Option<&'a Row>,
        at_ms: Option<i64>,
    ) -> PolicyContext<'a> {
        PolicyContext {
            grant: PolicyGrant {
                account: &author.account,
                role: author.role.as_deref(),
                claims: &author.claims,
            },
            roles: self.manifest.roles(&entry.partition),
            row,
            patch,
            at: at_ms.map(|ms| ms as f64),
            to: None,
        }
    }

    fn check_policy(
        &self,
        entry: &TableDef,
        rules: Option<&AllowBlock>,
        change: &Change,
        author: Option<&Author>,
        row: Option<&Row>,
        at_ms: Option<i64>,
    ) -> Result<(), ValidationError> {
        let (Some(author), Some(rules)) = (author, rules) else {
            return Ok(());
        };
        // check_columns refuses an unknown kind first; said as a value all the same, never a panic
        let table = change.table();
        let (op, patch) = change_op(change).map_err(|tag| unknown_kind(table, tag))?;
        let ctx = self.policy_context(entry, author, row, patch.as_ref(), at_ms);
        match judged_ops(entry, op, row)
            .iter()
            .find(|as_op| !evaluate(rules.resolve(as_op), &ctx))
        {
            None => Ok(()),
            Some(refused) => Err(ValidationError::PolicyDenied {
                table: table.to_owned(),
                key: change.key().to_owned(),
                op: (*refused).to_owned(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cells {
    Policy,
    Settled,
}

/// A change kind no fold here understands, checked over the whole event before any rung reads a
/// cell — and with no validator too, because the crash it prevents is the fold's (D22-A).
pub fn unfoldable(event: &SyncEvent) -> Option<ValidationError> {
    event.changes.iter().find_map(|change| match change {
        Change::Unknown { tag, table, .. } => Some(unknown_kind(table, *tag)),
        _ => None,
    })
}

/// The refusal of a change kind this build has no fold for, named as the TypeScript names it.
fn unknown_kind(table: &str, tag: u64) -> ValidationError {
    ValidationError::UnknownChangeKind {
        table: table.to_owned(),
        kind: format!("unknown({tag})"),
    }
}

/// A stamp further ahead of `now` than the bound is `ClockAhead`. A probe carries no stamp and is
/// not judged; ahead only, since a stamp from the past is history.
fn check_clock(event: &Probe<'_>, clock: Option<ValidationClock>) -> Result<(), ValidationError> {
    let (
        Some(hlc),
        Some(ValidationClock {
            now_ms,
            max_drift_ms: Some(drift),
        }),
    ) = (event.hlc, clock)
    else {
        return Ok(());
    };
    let limit_ms = now_ms.saturating_add(drift);
    if hlc.ms <= limit_ms {
        return Ok(());
    }
    Err(ValidationError::ClockAhead {
        peer: event.peer_id.clone(),
        at_ms: hlc.ms,
        limit_ms,
    })
}

/// A reserved integer cell, as the TypeScript's `moment`: a number, or 0 for anything else.
pub(crate) fn moment(value: Option<&CellValue>) -> f64 {
    match value {
        Some(CellValue::Number(n)) => *n,
        _ => 0.0,
    }
}

/// The `_policy` record for one instance, as this device holds it.
fn policy_row(partition: Option<&PartitionKey>, before: &dyn StateLookup) -> Option<Row> {
    before.row(POLICY, partition?.as_str())
}

/// Whether this device's powers were withdrawn in the instance, before the event was written
/// and after the grant was issued (RFC-0016).
fn check_revoked(
    event: &Probe<'_>,
    issued_at_ms: i64,
    before: &dyn StateLookup,
) -> Result<(), ValidationError> {
    let Some(partition) = event.partition else {
        return Ok(());
    };
    let key = format!("{}:{}", partition.as_str(), event.peer_id.as_str());
    let Some(record) = before.row(REVOCATIONS, &key) else {
        return Ok(());
    };
    let at = moment(record.get("at"));
    if issued_at_ms as f64 > at {
        return Ok(());
    }
    // a probe has no stamp, so it is happening now, which is after any revocation already folded
    if event.hlc.is_some_and(|hlc| (hlc.ms as f64) < at) {
        return Ok(());
    }
    Err(access_ended(event))
}

fn access_ended(event: &Probe<'_>) -> ValidationError {
    ValidationError::GrantRevoked {
        peer: event.peer_id.clone(),
        partition: event
            .partition
            .map(|p| p.as_str().to_owned())
            .unwrap_or_default(),
    }
}

/// Whether the grant was still good when the event was written: not ended, and not inside the
/// grace window the instance's `_policy` row sets, both against the event's own stamp. With no
/// clock no grace window applies. A probe carries no stamp: with no grace window it is not judged
/// here at all, because a write this device is about to make is never refused for an ended grant.
fn check_stale(
    event: &Probe<'_>,
    expires_at_ms: i64,
    before: &dyn StateLookup,
    now_ms: Option<i64>,
    exempt: bool,
) -> Result<(), ValidationError> {
    let grace = if now_ms.is_none() || exempt {
        None
    } else {
        policy_row(event.partition, before).and_then(|row| match row.get("grace") {
            None | Some(CellValue::Null) => None,
            other => Some(moment(other)),
        })
    };
    let at = match (event.hlc, grace, now_ms) {
        (Some(hlc), _, _) => hlc.ms,
        (None, Some(_), Some(now_ms)) => now_ms,
        (None, _, _) => return Ok(()),
    } as f64;
    if at + grace.unwrap_or(0.0) < expires_at_ms as f64 {
        return Ok(());
    }
    Err(ValidationError::GrantStale {
        peer: event.peer_id.clone(),
        expires_at_ms,
    })
}

/// What an instance's `_policy` row publishes: permissions deploy by sync, so a change binds every
/// device that holds the instance without an app release.
enum Published {
    /// Nothing: the bundled rules stand.
    None,
    /// Rules that use something this build has no evaluator for.
    Unreadable,
    Rules(PolicyDoc),
}

fn published_rules(partition: Option<&PartitionKey>, before: &dyn StateLookup) -> Published {
    let row = policy_row(partition, before);
    // a json column's cell is the doc itself; anything not an object was never a doc
    let Some(rules @ CellValue::Object(_)) = row.as_ref().and_then(|row| row.get("rules")) else {
        return Published::None;
    };
    match rules.as_json().map(|rules| parse_policy_doc(&rules)) {
        Some(Ok(doc)) => Published::Rules(doc),
        _ => Published::Unreadable,
    }
}

/// The value a row write sets per column, and the columns its change names.
fn written_cells(change: &Change) -> Option<&Row> {
    match change {
        Change::Insert { row, .. } => Some(row),
        Change::Update { patch, .. } => Some(patch),
        _ => None,
    }
}

/// A change against the table it names: a kind this build can fold, cells that pass the columns
/// it declares, and no row write to a document column. Derived and retired columns are refused
/// only on a `probe`; on a numbered event their cells are dropped from the check, as an
/// undeclared column's are (D13).
fn check_columns(
    table: &str,
    columns: &BTreeMap<String, ColumnDef>,
    change: &Change,
    docs: Option<&BTreeMap<String, String>>,
    probe: bool,
    check: &dyn Fn(&str, &ColumnDef, &CellValue) -> bool,
) -> Result<(), ValidationError> {
    if let Change::Unknown { tag, .. } = change {
        return Err(unknown_kind(table, *tag));
    }
    if probe {
        let named: Vec<&String> = match change {
            Change::Doc(d) => vec![&d.column],
            _ => written_cells(change)
                .map(|c| c.keys().collect())
                .unwrap_or_default(),
        };
        if let Some(column) = named
            .into_iter()
            .find(|c| columns.get(*c).is_some_and(|def| def.retired))
        {
            return Err(ValidationError::RetiredWrite {
                table: table.to_owned(),
                column: Some(column.clone()),
            });
        }
    }
    let (Some(cells), insert) = (
        written_cells(change),
        matches!(change, Change::Insert { .. }),
    ) else {
        return Ok(());
    };
    let key = change.key();
    let derived = |column: &str| columns.get(column).is_some_and(|def| def.derived.is_some());
    if let Some(column) = cells
        .keys()
        .find(|c| docs.is_some_and(|d| d.contains_key(*c)) || (probe && derived(c)))
    {
        return Err(ValidationError::DocColumnWrite {
            table: table.to_owned(),
            key: key.to_owned(),
            column: column.clone(),
        });
    }
    let violation = |column: &str, message| ValidationError::SchemaViolation {
        table: table.to_owned(),
        key: key.to_owned(),
        column: column.to_owned(),
        message,
    };
    // the cells this build checks: declared, and not derived
    let checked = |column: &str| columns.contains_key(column) && !derived(column);
    if insert {
        for (column, def) in columns {
            let value = cells.get(column).filter(|_| checked(column));
            if value.is_none() && (def.nullable || def.derived.is_some()) {
                continue;
            }
            check_value(def, value, |v| check(column, def, v)).map_err(|m| violation(column, m))?;
        }
        return Ok(());
    }
    for (column, value) in cells.iter().filter(|(c, _)| checked(c)) {
        let def = &columns[column];
        check_value(def, Some(value), |v| check(column, def, v))
            .map_err(|m| violation(column, m))?;
    }
    Ok(())
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// JavaScript's `Number.isSafeInteger`.
fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER
}

/// `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`.
fn is_canonical_uuid(s: &str) -> bool {
    let groups: Vec<&str> = s.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(g, n)| g.len() == n && g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// A cell as the JSON a check reads; `None` for bytes, which have no JSON form. A whole number is
/// written as an integer, as JavaScript holds no difference between `3` and `3.0`.
fn cell_json(value: &CellValue) -> Option<serde_json::Value> {
    fn json(value: &JsonValue) -> serde_json::Value {
        match value {
            JsonValue::Null => serde_json::Value::Null,
            JsonValue::Bool(b) => serde_json::Value::Bool(*b),
            JsonValue::Number(n) => number(*n),
            JsonValue::Text(s) => serde_json::Value::String(s.clone()),
            JsonValue::Array(a) => serde_json::Value::Array(a.iter().map(json).collect()),
            JsonValue::Object(o) => {
                serde_json::Value::Object(o.iter().map(|(k, v)| (k.clone(), json(v))).collect())
            }
        }
    }
    fn number(n: f64) -> serde_json::Value {
        if is_safe_integer(n) {
            serde_json::Value::from(n as i64)
        } else {
            serde_json::Number::from_f64(n)
                .map_or(serde_json::Value::Null, serde_json::Value::Number)
        }
    }
    match value {
        CellValue::Bytes(_) => None,
        CellValue::Null => Some(serde_json::Value::Null),
        CellValue::Bool(b) => Some(serde_json::Value::Bool(*b)),
        CellValue::Number(n) => Some(number(*n)),
        CellValue::Text(s) => Some(serde_json::Value::String(s.clone())),
        CellValue::Array(a) => Some(serde_json::Value::Array(a.iter().map(json).collect())),
        CellValue::Object(o) => Some(serde_json::Value::Object(
            o.iter().map(|(k, v)| (k.clone(), json(v))).collect(),
        )),
    }
}

/// One wire value against its column: nullability, the kind, then its `check()` (`passes`).
fn check_value(
    column: &ColumnDef,
    value: Option<&CellValue>,
    passes: impl FnOnce(&CellValue) -> bool,
) -> Result<(), &'static str> {
    let value = match value {
        None => {
            return Err(if column.nullable {
                "undefined is not null"
            } else {
                "column is not nullable"
            });
        }
        Some(CellValue::Null) if column.nullable => return Ok(()),
        Some(CellValue::Null) => return Err("column is not nullable"),
        Some(v) => v,
    };
    if column.merge.as_deref() == Some("counter") {
        return syncmesh_core::strategy::counter_delta(value)
            .is_some_and(is_safe_integer)
            .then_some(())
            .ok_or("expected a counter increment");
    }
    let accepted = match column.kind {
        ColumnKind::Text => matches!(value, CellValue::Text(_)),
        ColumnKind::Integer => matches!(value, CellValue::Number(n) if is_safe_integer(*n)),
        ColumnKind::Float | ColumnKind::Timestamp => {
            matches!(value, CellValue::Number(n) if n.is_finite())
        }
        ColumnKind::Boolean => matches!(value, CellValue::Bool(_)),
        ColumnKind::Json => !matches!(value, CellValue::Bytes(_)),
        ColumnKind::Blob => matches!(value, CellValue::Bytes(_)),
        ColumnKind::Uuid => matches!(value, CellValue::Text(s) if is_canonical_uuid(s)),
    };
    if !accepted {
        return Err("the value is not of the column's kind");
    }
    passes(value)
        .then_some(())
        .ok_or("the value fails the column's check()")
}

/// What `instance:device:digest` names, sliced as the TypeScript slices it: by UTF-16 code unit
/// from the end, since device and digest are fixed-width hex.
fn split_link_key(key: &str) -> (String, String) {
    let units: Vec<u16> = key.encode_utf16().collect();
    let slice = |from: isize, to: isize| {
        let len = units.len() as isize;
        let at = |i: isize| (if i < 0 { (len + i).max(0) } else { i.min(len) }) as usize;
        let (from, to) = (at(from), at(to));
        String::from_utf16_lossy(if from < to { &units[from..to] } else { &[] })
    };
    (slice(0, -130), slice(-129, -65))
}

/// The key a link is filed under: the instance, the device, and the digest of the signed core.
fn link_key(partition: &PartitionKey, device: &PeerId, core: &[u8]) -> String {
    format!(
        "{}:{}:{}",
        partition.as_str(),
        device.as_str(),
        to_hex(&Sha256::digest(core))
    )
}

fn refuse_link(key: &str, rung: LinkRung, message: &'static str) -> ValidationError {
    ValidationError::LinkRefused {
        key: key.to_owned(),
        rung,
        message,
    }
}

/// Whether a `_links` change is one every peer should fold, with the Ed25519 verify last.
fn check_link(
    change: &Change,
    event: &Probe<'_>,
    signed: &dyn Fn(&[u8]) -> bool,
) -> Result<(), ValidationError> {
    let key = change.key();
    let cells = match change {
        Change::Delete { .. } => {
            return Err(refuse_link(
                key,
                LinkRung::Columns,
                "a link ends with an unlink, never with a delete",
            ));
        }
        Change::Unknown { .. } => {
            return Err(refuse_link(
                key,
                LinkRung::Columns,
                "a link this build cannot read is not a link it can admit",
            ));
        }
        Change::Doc(_) => {
            return Err(refuse_link(
                key,
                LinkRung::Columns,
                "a link carries no document",
            ));
        }
        Change::Insert { row, .. } | Change::Update { patch: row, .. } => row,
    };
    let (instance, device) = split_link_key(key);
    let device = PeerId::parse(&device).ok();
    let in_instance = instance == event.partition.map(PartitionKey::as_str).unwrap_or("");
    let Some(device) = device.filter(|_| in_instance) else {
        return Err(refuse_link(
            key,
            LinkRung::Key,
            "a link is filed as `instance:device:digest`, in the instance it holds in",
        ));
    };
    if event.changes.len() > 1 {
        return Err(refuse_link(
            key,
            LinkRung::Isolation,
            "a link travels alone, or it takes the write beside it down",
        ));
    }
    // a device may claim only itself; anyone may carry an unlink
    if moment(cells.get("kind")) == 0.0 && event.peer_id != &device {
        return Err(refuse_link(
            key,
            LinkRung::Author,
            "a device may claim only itself",
        ));
    }
    resolve_link(key, |name| cells.get(name), signed).map(|_| ())
}

/// What a row's own bytes say, once its columns have been proved to say the same thing.
fn resolve_link<'a>(
    key: &str,
    cell: impl Fn(&str) -> Option<&'a CellValue>,
    signed: &dyn Fn(&[u8]) -> bool,
) -> Result<AccountCore, ValidationError> {
    let Some(CellValue::Bytes(wire)) = cell("wire") else {
        return Err(refuse_link(
            key,
            LinkRung::Columns,
            "the row carries no link bytes",
        ));
    };
    let Some(stated) = stated_core(key, &cell) else {
        return Err(refuse_link(
            key,
            LinkRung::Columns,
            "the columns are not a link core",
        ));
    };
    let Ok((core, _)) = split_envelope(wire) else {
        return Err(refuse_link(
            key,
            LinkRung::Columns,
            "the link bytes are not an envelope",
        ));
    };
    if core != encode_account_core(&stated) {
        return Err(refuse_link(
            key,
            LinkRung::Columns,
            "the columns do not say what the signed core says",
        ));
    }
    if key != link_key(&stated.partition, &stated.device, &core) {
        return Err(refuse_link(
            key,
            LinkRung::Key,
            "this row is not filed under its own core",
        ));
    }
    if signed(wire) {
        Ok(stated)
    } else {
        Err(refuse_link(
            key,
            LinkRung::Signature,
            "the account did not sign this link",
        ))
    }
}

/// The core a row states, read from its key and its columns alone — never from the blob.
fn stated_core<'a>(
    key: &str,
    cell: &impl Fn(&str) -> Option<&'a CellValue>,
) -> Option<AccountCore> {
    let (instance, device) = split_link_key(key);
    let account = match cell("account") {
        Some(CellValue::Text(s)) => AccountId::parse(s).ok()?,
        _ => AccountId::parse("").ok()?,
    };
    let device = PeerId::parse(&device).ok()?;
    let partition = PartitionKey::parse(&instance).ok()?;
    let op = match moment(cell("kind")) {
        0.0 => LinkOp::Link,
        1.0 => LinkOp::Unlink,
        _ => return None,
    };
    let at = moment(cell("at"));
    // a fractional instant is no instant: the TypeScript's `fromEpochMilliseconds` refuses it too
    if at.fract() != 0.0 {
        return None;
    }
    Some(AccountCore {
        op,
        account,
        device,
        partition,
        at_ms: at as i64,
    })
}

/// Whether link `a` stands over link `b` for one `(instance, device)`: the later `at`, an unlink
/// winning a tie, and the smaller account id beyond that.
fn beats(a: &AccountCore, b: &AccountCore) -> bool {
    if a.at_ms != b.at_ms {
        return a.at_ms > b.at_ms;
    }
    if a.op != b.op {
        return a.op == LinkOp::Unlink;
    }
    a.account.as_str() < b.account.as_str()
}

/// The account this device answers to in this instance, when a standing link says so and the
/// row's own bytes still agree. No role and no partitions: a link signs neither.
fn linked_author(
    event: &Probe<'_>,
    before: &dyn StateLookup,
    signed: &dyn Fn(&[u8]) -> bool,
) -> Option<Author> {
    let partition = event.partition?;
    let rows = before.records(LINKS)?;
    let mut standing: Option<AccountCore> = None;
    for (key, record) in rows {
        if record.delete_stamp.is_some() {
            continue;
        }
        let Ok(core) = resolve_link(key, |name| record.cells.get(name).map(|c| &c.value), signed)
        else {
            continue;
        };
        if &core.partition != partition || &core.device != event.peer_id {
            continue;
        }
        if standing.as_ref().is_none_or(|held| beats(&core, held)) {
            standing = Some(core);
        }
    }
    let link = standing.filter(|core| core.op == LinkOp::Link)?;
    Some(Author {
        account: link.account.as_str().to_owned(),
        role: None,
        claims: BTreeMap::new(),
        partitions: None,
    })
}

/// The account `peer`'s links agree on across every instance they name, as an author with no
/// claims (`linkedAccount` in `client/src/accounts.ts`). Two instances naming two accounts is no
/// account: with no instance in hand there is no single link to read.
fn linked_account(
    peer: &PeerId,
    before: &dyn StateLookup,
    signed: &dyn Fn(&[u8]) -> bool,
) -> Option<Author> {
    let partitions: BTreeSet<PartitionKey> = before
        .records(LINKS)?
        .iter()
        .filter(|(_, record)| record.delete_stamp.is_none())
        .filter_map(|(key, record)| {
            resolve_link(key, |name| record.cells.get(name).map(|c| &c.value), signed).ok()
        })
        .filter(|core| &core.device == peer)
        .map(|core| core.partition)
        .collect();
    let mut found: Option<Author> = None;
    for partition in &partitions {
        let Some(author) = linked_author(&Probe::own(peer, partition), before, signed) else {
            continue;
        };
        if found
            .as_ref()
            .is_some_and(|held| held.account != author.account)
        {
            return None;
        }
        found = Some(author);
    }
    found
}

/// What the batch has already admitted, layered over what the device held before it, so an
/// update is judged against the row an insert beside it made (`engine/src/admit.ts`). Only
/// admitted events are layered: a refusal never furnishes the row that clears the next one.
pub struct Overlay<'a> {
    before: &'a State,
    rows: BTreeMap<(String, String), Option<Row>>,
    partitions: BTreeMap<(String, String), String>,
}

impl<'a> Overlay<'a> {
    pub fn new(before: &'a State) -> Overlay<'a> {
        Overlay {
            before,
            rows: BTreeMap::new(),
            partitions: BTreeMap::new(),
        }
    }

    /// Layers an admitted event's row writes. A doc change moves no cell a rule reads.
    pub fn took(&mut self, event: &SyncEvent) {
        for change in &event.changes {
            let id = (change.table().to_owned(), change.key().to_owned());
            match change {
                Change::Delete { .. } => {
                    self.rows.insert(id, None);
                }
                Change::Insert { row, .. } => {
                    if let Some(p) = &event.partition {
                        self.partitions.insert(id.clone(), p.as_str().to_owned());
                    }
                    self.rows.insert(id, Some(row.clone()));
                }
                Change::Update { patch, .. } => {
                    let current = match self.rows.get(&id) {
                        Some(Some(row)) => Some(row.clone()),
                        _ => self.before.read_row(&id.0, &id.1),
                    };
                    // an update to a row nothing has written stays absent
                    let Some(mut row) = current else { continue };
                    row.extend(patch.iter().map(|(c, v)| (c.clone(), v.clone())));
                    self.rows.insert(id, Some(row));
                }
                Change::Doc(_) | Change::Unknown { .. } => {}
            }
        }
    }
}

impl StateLookup for Overlay<'_> {
    fn row(&self, table: &str, key: &str) -> Option<Row> {
        match self.rows.get(&(table.to_owned(), key.to_owned())) {
            Some(layered) => layered.clone(),
            None => self.before.read_row(table, key),
        }
    }

    fn partition(&self, table: &str, key: &str) -> Option<String> {
        self.partitions
            .get(&(table.to_owned(), key.to_owned()))
            .cloned()
            .or_else(|| StateLookup::partition(self.before, table, key))
    }

    fn records(&self, table: &str) -> Option<&TableState> {
        self.before.tables.get(table)
    }
}
