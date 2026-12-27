//! Requests to move a row to another partition (`engine/src/moves.ts`): each an ordinary signed
//! write of whoever asks, in the partition the row is in, held to its table's `move` rule. The key
//! holder answers one by moving the row.

use syncmesh_core::event::{Change, PartitionKey};
use syncmesh_core::policy::truth;
use syncmesh_core::record::{CellValue, Row};

use crate::manifest::TableDef;
use crate::validate::{Author, Probe, StateLookup, ValidationError, Validator};

/// The reserved table the requests are kept in.
pub(crate) const MOVES: &str = "_moves";

/// A request to move one row: which, and where to.
struct MoveRequest<'a> {
    table: &'a str,
    key: &'a str,
    to: &'a str,
    /// The role its user has there, on a request the server made for them.
    role: Option<&'a str>,
}

fn text<'a>(row: &'a Row, column: &str) -> Option<&'a str> {
    match row.get(column) {
        Some(CellValue::Text(text)) => Some(text),
        _ => None,
    }
}

/// The request a change makes; `None` for one that is no new request.
fn requested(change: &Change) -> Option<MoveRequest<'_>> {
    let Change::Insert { row, .. } = change else {
        return None;
    };
    if text(row, "ended").is_some() {
        return None;
    }
    text(row, "id")?;
    Some(MoveRequest {
        table: text(row, "table")?,
        key: text(row, "key")?,
        to: text(row, "to")?,
        role: text(row, "role"),
    })
}

/// Who asks, and what the request is judged against.
pub(crate) struct Asked<'a> {
    pub event: &'a Probe<'a>,
    pub before: &'a dyn StateLookup,
    pub author: Option<&'a Author>,
    pub by_server: bool,
    pub at_ms: Option<i64>,
}

fn wrong(table: &str, expected: &str) -> ValidationError {
    ValidationError::WrongPartition {
        table: table.to_owned(),
        expected: expected.to_owned(),
    }
}

/// `kind:id/id` as its kind and how many ids name it.
fn kind_and_depth(partition: &str) -> Option<(&str, usize)> {
    let (kind, id) = partition.split_once(':')?;
    Some((kind, id.split('/').count()))
}

impl Validator {
    /// Whether a request to move a row stands: it is a new one, asked by a member of the partition
    /// the row is in, and the table's `move` rule allows it. A device that does not know what its
    /// author is in the destination lets the request pass, which by itself does nothing; the key
    /// holder decides it.
    pub(crate) fn check_move(
        &self,
        change: &Change,
        asked: &Asked<'_>,
    ) -> Result<(), ValidationError> {
        let event = asked.event;
        if asked.by_server && event.user.is_none() {
            return Ok(());
        }
        let again = asked.before.row(MOVES, change.key()).is_some();
        let Some(request) = requested(change).filter(|_| !again) else {
            return Err(ValidationError::ReadOnlyPartition {
                table: MOVES.to_owned(),
            });
        };
        if let (Some(partition), false) = (event.partition, asked.by_server)
            && asked.author.is_some_and(|author| !author.is_in(partition))
        {
            return Err(ValidationError::PartitionNotGranted {
                table: MOVES.to_owned(),
                partition: partition.as_str().to_owned(),
            });
        }
        let Some(entry) = self.manifest().tables.get(request.table) else {
            return Err(ValidationError::UnknownTable {
                table: request.table.to_owned(),
            });
        };
        self.check_ends(&request, asked, entry)?;
        self.check_move_rule(&request, asked, entry)
    }

    /// The row is where the request is made, and it goes to another partition of the same kind.
    fn check_ends(
        &self,
        request: &MoveRequest<'_>,
        asked: &Asked<'_>,
        entry: &TableDef,
    ) -> Result<(), ValidationError> {
        let kind = entry.partition.as_str();
        let from = asked.event.partition.map(PartitionKey::as_str);
        let leaves = from.filter(|from| kind_and_depth(from).is_some_and(|(held, _)| held == kind));
        let arrives = kind_and_depth(request.to) == Some((kind, self.manifest().depth(kind)));
        if leaves.is_none() || !arrives || leaves == Some(request.to) {
            return Err(wrong(request.table, kind));
        }
        match asked.before.partition(request.table, request.key) {
            Some(at) if Some(at.as_str()) != from => Err(wrong(request.table, &at)),
            _ => Ok(()),
        }
    }

    /// The role the user has where the row is going; the outer `None` where this device cannot
    /// say. A device holds what its own partitions say of others, so only the key holder can
    /// always answer.
    fn destination(&self, request: &MoveRequest<'_>, event: &Probe<'_>) -> Option<Option<String>> {
        if event.user.is_some() {
            return Some(request.role.map(str::to_owned));
        }
        let to = PartitionKey::parse(request.to).ok()?;
        let grant = self.grant(event.peer_id);
        let read = grant.as_ref().map(|grant| grant.read_in(Some(&to)));
        match read.as_ref().and_then(|grant| grant.entry(&to)) {
            None => self.is_holder().then_some(None),
            Some(entry) => {
                let stood = entry.standings_at(event.hlc.map(|hlc| hlc.ms as f64));
                Some(stood.first().and_then(|standing| standing.role.clone()))
            }
        }
    }

    fn check_move_rule(
        &self,
        request: &MoveRequest<'_>,
        asked: &Asked<'_>,
        entry: &TableDef,
    ) -> Result<(), ValidationError> {
        let synced = self
            .published_block(request.table, asked.event.partition, asked.before)
            .filter(|block| block.get("move").is_some());
        let (Some(author), Some(rules)) = (asked.author, synced.as_ref().or(entry.allow.as_ref()))
        else {
            return Ok(());
        };
        let row = asked.before.row(request.table, request.key);
        let to = self.destination(request, asked.event);
        let mut ctx = self.policy_context(entry, author, row.as_ref(), None, asked.at_ms);
        ctx.to = to.as_ref().map(Option::as_deref);
        match truth(rules.resolve("move"), &ctx) {
            Some(true) => Ok(()),
            // another device may lack the row, or not know who its author is where it goes: it
            // cannot say no
            None if !self.is_holder() => Ok(()),
            _ => Err(ValidationError::PolicyDenied {
                table: request.table.to_owned(),
                key: request.key.to_owned(),
                op: "move".to_owned(),
            }),
        }
    }
}
