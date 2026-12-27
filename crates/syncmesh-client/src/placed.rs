//! Where moved rows are (`engine/src/placed.ts`): a row keeps the partition of the first write
//! that reached it, and the key holder's latest word on it is the one thing that says otherwise.

use std::collections::{BTreeMap, BTreeSet};

use syncmesh_core::event::{Change, PartitionKey};
use syncmesh_core::record::{CellValue, JsonValue, Row};
use syncmesh_core::stamp::Stamp;
use syncmesh_core::state::State;
use syncmesh_core::strategy::is_counter_record;

use crate::withheld::{RowKeys, read_keys, withheld_by};

/// The reserved table the key holder says it in.
pub const PLACED: &str = "_placed";

/// Where the key holder put some rows.
struct Placement {
    to: String,
    rows: RowKeys,
}

fn read_placement(row: &Row) -> Option<Placement> {
    let Some(CellValue::Text(to)) = row.get("to") else {
        return None;
    };
    Some(Placement {
        to: to.clone(),
        rows: read_keys(row.get("rows")),
    })
}

/// The rows a change says are somewhere else from now on; none for any other change.
fn placed_by(change: &Change) -> RowKeys {
    match change {
        Change::Insert { table, row, .. } if table == PLACED => read_placement(row)
            .map(|placed| placed.rows)
            .unwrap_or_default(),
        _ => RowKeys::new(),
    }
}

/// The rows of the app's tables a change to a reserved one hides, brings back or puts elsewhere.
pub(crate) fn named_by(change: &Change) -> RowKeys {
    let mut named = withheld_by(change);
    named.extend(placed_by(change));
    named
}

/// Whether a write is the key holder's own move of this row: it leaves one partition, or arrives
/// in another.
fn moves_row(changes: &[Change], table: &str, key: &str) -> bool {
    changes.iter().any(|change| {
        placed_by(change)
            .get(table)
            .is_some_and(|keys| keys.contains(key))
    })
}

/// Puts every moved row in the partition the key holder's latest word puts it in, whatever order
/// the writes arrived in. `touched` are the rows that changed, where they are known; every moved
/// row is looked at else. Answers the rows it moved.
pub(crate) fn place_moved(
    state: &mut State,
    touched: Option<&BTreeMap<String, BTreeSet<String>>>,
) -> Vec<(String, String)> {
    let Some(records) = state.tables.get(PLACED).filter(|held| !held.is_empty()) else {
        return Vec::new();
    };
    let all = touched.is_none_or(|touched| touched.contains_key(PLACED));
    let mut latest: BTreeMap<(String, String), (Stamp, String)> = BTreeMap::new();
    for record in records.values().filter(|record| record.is_visible()) {
        let (Some(placed), Some(at)) = (read_placement(&record.values()), &record.write_stamp)
        else {
            continue;
        };
        for (table, keys) in placed.rows {
            for key in keys {
                let changed = all
                    || touched
                        .and_then(|touched| touched.get(&table))
                        .is_some_and(|keys| keys.contains(&key));
                let row = (table.clone(), key);
                if changed && latest.get(&row).is_none_or(|(held, _)| at > held) {
                    latest.insert(row, (at.clone(), placed.to.clone()));
                }
            }
        }
    }
    let mut moved = Vec::new();
    for ((table, key), (_, to)) in latest {
        let record = state
            .tables
            .get_mut(&table)
            .and_then(|held| held.get_mut(&key));
        if let Some(record) = record.filter(|record| record.partition.as_ref() != Some(&to)) {
            record.partition = Some(to);
            moved.push((table, key));
        }
    }
    moved
}

/// The partition a row belongs to, where a change may not touch it from the one it was written
/// in; `None` where it may.
pub(crate) fn placed_elsewhere(
    change: &Change,
    changes: &[Change],
    partition: Option<&PartitionKey>,
    by_authority: bool,
    held: Option<String>,
) -> Option<String> {
    held.filter(|held| Some(held.as_str()) != partition.map(PartitionKey::as_str))
        // the key holder's own move of the row says where it is from now on
        .filter(|_| !(by_authority && moves_row(changes, change.table(), change.key())))
}

/// A row as the key holder's move writes it, as its columns are checked: a counter arrives with
/// every increment it holds, so that a device which held the row counts none twice, and no other
/// write may say one so.
pub(crate) fn without_counts(change: &Change, changes: &[Change]) -> Option<Change> {
    let Change::Insert { table, key, row } = change else {
        return None;
    };
    if !moves_row(changes, table, key) {
        return None;
    }
    let nothing = || CellValue::Object(BTreeMap::from([("+".to_owned(), JsonValue::Number(0.0))]));
    let row = row
        .iter()
        .map(|(name, value)| match is_counter_record(value) {
            true => (name.clone(), nothing()),
            false => (name.clone(), value.clone()),
        })
        .collect();
    Some(Change::Insert {
        table: table.clone(),
        key: key.clone(),
        row,
    })
}
