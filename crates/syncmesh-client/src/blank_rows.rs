//! What a blank takes out of the rows (`engine/src/blank-rows.ts`, plan/api-redesign.md 15.0
//! part 3): by the blank's own stamp over the rows it names, whether or not the log still holds
//! the write. A device that folded the write, one that never saw it, and one that took its rows
//! from a peer that had folded it end with the same rows.

use std::collections::{BTreeMap, BTreeSet};

use crate::store::StoreError;
use syncmesh_core::apply::merge_record;
use syncmesh_core::doc::read_lineage_cell;
use syncmesh_core::event::{Change, RowKey, SyncEvent, TableName};
use syncmesh_core::record::{Cell, RowRecord, Unwritten};
use syncmesh_core::snapshot_codec::SnapshotRow;
use syncmesh_core::stamp::Stamp;
use syncmesh_core::state::State;
use syncmesh_core::strategy::{MergeSpec, StrategyName, counts_write, is_counter_record};

pub type RowKeys = BTreeMap<TableName, BTreeSet<RowKey>>;

/// The stamp a blank rules out: the write's own, which the blank carries.
pub fn blank_stamp(blank: &SyncEvent) -> Stamp {
    Stamp::new(blank.hlc, blank.peer_id.clone())
}

/// The rows a blank names, with the rows of the event it displaced when the log held one.
pub fn rows_named(blank: &SyncEvent, displaced: Option<&SyncEvent>) -> RowKeys {
    let mut keys = RowKeys::new();
    for (table, key) in blank.blank.iter().flat_map(|b| &b.touched) {
        keys.entry(table.clone()).or_default().insert(key.clone());
    }
    for change in displaced.iter().flat_map(|event| &event.changes) {
        if !matches!(change, Change::Unknown { .. }) {
            keys.entry(change.table().to_owned())
                .or_default()
                .insert(change.key().to_owned());
        }
    }
    keys
}

/// Whether `record` still shows the write stamped `stamp`: a mark, a cell or a genesis of its.
pub fn marked(
    record: &RowRecord,
    stamp: &Stamp,
    id: &str,
    merge: Option<&MergeSpec>,
    table: &str,
) -> bool {
    record.write_stamp.as_ref() == Some(stamp)
        || record.delete_stamp.as_ref() == Some(stamp)
        || record.cells.iter().any(|(column, cell)| {
            &cell.stamp == stamp
                || (rule(merge, table, column) == StrategyName::Counter
                    && counts_write(&cell.value, stamp, id))
                || read_lineage_cell(Some(&cell.value))
                    .geneses
                    .iter()
                    .any(|genesis| &genesis.stamp == stamp)
        })
}

fn rule(merge: Option<&MergeSpec>, table: &str, column: &str) -> StrategyName {
    merge
        .and_then(|m| m.get(table))
        .and_then(|columns| columns.get(column).copied())
        .unwrap_or(StrategyName::Lww)
}

/// Refuse aggregate counters before any record or coverage is installed.
pub fn check_counter_rows<'a>(
    rows: impl Iterator<Item = (&'a str, &'a str, &'a RowRecord)>,
    merge: Option<&MergeSpec>,
) -> Result<(), StoreError> {
    let Some(merge) = merge else {
        return Ok(());
    };
    for (table, key, record) in rows {
        let Some(rules) = merge.get(table) else {
            continue;
        };
        for (column, rule) in rules {
            if *rule == StrategyName::Counter
                && record
                    .cells
                    .get(column)
                    .is_some_and(|cell| !is_counter_record(&cell.value))
            {
                return Err(StoreError::new(format!(
                    "{table}/{key}.{column} lacks individual counter changes. Rebuild from the complete log or rejoin from an upgraded peer."
                )));
            }
        }
    }
    Ok(())
}

/// The cells a row change carries, or `None` for a delete and for anything that is no row write.
fn written<'a>(
    change: &'a Change,
    table: &str,
    key: &str,
) -> Option<&'a syncmesh_core::record::Row> {
    match change {
        Change::Insert {
            table: t,
            key: k,
            row,
        }
        | Change::Update {
            table: t,
            key: k,
            patch: row,
        } if t == table && k == key => Some(row),
        _ => None,
    }
}

/// One kept write of a row as records to join back: its marks, and the cells that are one write
/// whole. A counter's increment and a document's genesis are left out: the row still holds them,
/// including changes whose original events have been compacted.
fn kept_records(
    event: &SyncEvent,
    table: &str,
    key: &str,
    merge: Option<&MergeSpec>,
) -> Vec<RowRecord> {
    let stamp = Stamp::new(event.hlc, event.peer_id.clone());
    let partition = event.partition.as_ref().map(|p| p.as_str().to_owned());
    let mut records = Vec::new();
    for change in &event.changes {
        if matches!(change, Change::Delete { table: t, key: k } if t == table && k == key) {
            records.push(RowRecord {
                delete_stamp: Some(stamp.clone()),
                partition: partition.clone(),
                ..RowRecord::default()
            });
        }
        let Some(row) = written(change, table, key) else {
            continue;
        };
        let cells = row
            .iter()
            .filter(|(column, _)| {
                !matches!(
                    rule(merge, table, column),
                    StrategyName::Counter | StrategyName::Lineage
                )
            })
            .map(|(column, value)| {
                let cell = Cell {
                    value: value.clone(),
                    stamp: stamp.clone(),
                };
                (column.clone(), cell)
            })
            .collect();
        records.push(RowRecord {
            cells,
            write_stamp: Some(stamp.clone()),
            partition: partition.clone(),
            ..RowRecord::default()
        });
    }
    records
}

/// Takes the write stamped `stamp` out of the rows of `keys` and joins back what the events
/// still held say of them, so a value one of them had and the write replaced is back.
pub fn without_write(
    state: &mut State,
    merge: Option<&MergeSpec>,
    keys: &RowKeys,
    stamp: &Stamp,
    id: &str,
    kept: &[SyncEvent],
) {
    for (table, set) in keys {
        for key in set {
            let told = Unwritten {
                rules: merge.and_then(|m| m.get(table)),
                id: Some(id),
            };
            let Some(records) = state.tables.get_mut(table) else {
                continue;
            };
            match records
                .get(key)
                .map(|record| record.without_write(stamp, &told))
            {
                Some(Some(left)) => {
                    records.insert(key.clone(), left);
                }
                Some(None) => {
                    records.remove(key);
                }
                None => {}
            }
            for event in kept {
                for record in kept_records(event, table, key, merge) {
                    merge_record(state, table, key, record, merge);
                }
            }
        }
    }
}

/// `rows` as a peer handed them, without what the blanks this device holds rule out: a peer that
/// has not been handed a blank still shows the write, and its record must not bring it back.
pub fn unblanked(
    rows: Vec<SnapshotRow>,
    blanks: &[SyncEvent],
    merge: Option<&MergeSpec>,
) -> Vec<SnapshotRow> {
    let mut ruled: BTreeMap<(&str, &str), Vec<(Stamp, String)>> = BTreeMap::new();
    for blank in blanks {
        for (table, key) in blank.blank.iter().flat_map(|b| &b.touched) {
            ruled
                .entry((table.as_str(), key.as_str()))
                .or_default()
                .push((blank_stamp(blank), blank.id()));
        }
    }
    if ruled.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter_map(|mut row| {
            let Some(stamps) = ruled.get(&(row.table.as_str(), row.key.as_str())) else {
                return Some(row);
            };
            let mut record = Some(row.record);
            for (stamp, id) in stamps {
                let told = Unwritten {
                    rules: merge.and_then(|m| m.get(&row.table)),
                    id: Some(id),
                };
                record = record.and_then(|held| held.without_write(stamp, &told));
            }
            row.record = record?;
            Some(row)
        })
        .collect()
}
