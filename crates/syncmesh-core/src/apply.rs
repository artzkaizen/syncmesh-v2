//! The fold: one change or one whole record joined into the state. Every step is a max-based join,
//! so any order and any replay of the same changes converge.

use std::collections::BTreeMap;

use crate::event::{Change, PartitionKey};
use crate::record::{Cell, Row, RowRecord};
use crate::stamp::Stamp;
use crate::state::State;
use crate::strategy::{ChangePosition, MergeSpec, StrategyName, join_at};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unfoldable {
    pub tag: u64,
}

fn later(a: Option<Stamp>, b: Option<Stamp>) -> Option<Stamp> {
    match (a, b) {
        (None, b) => b,
        (a, None) => a,
        (Some(a), Some(b)) => Some(if a > b { a } else { b }),
    }
}

fn stamp_all(row: &Row, stamp: &Stamp) -> BTreeMap<String, Cell> {
    row.iter()
        .map(|(c, v)| {
            (
                c.clone(),
                Cell {
                    value: v.clone(),
                    stamp: stamp.clone(),
                },
            )
        })
        .collect()
}

/// Folds one change into the state. `insert` and `update` both merge column by column (RFC-0014 §1);
/// `merge` names the strategy per column, defaulting to `lww`; a row keeps the first partition it saw.
/// An `unknown` change has no fold (D22-A) and is returned as such, the state untouched.
///
/// A `doc` change touches state only as a genesis, and then only its column's lineage cell, joined
/// by the lineage rule whatever `merge` says (RFC-0023 §5.3). It sets no write stamp: a document
/// edit neither resurrects a deleted row nor outlives a later delete.
pub fn apply_change(
    state: &mut State,
    change: &Change,
    stamp: &Stamp,
    merge: Option<&MergeSpec>,
    partition: Option<&PartitionKey>,
) -> Result<(), Unfoldable> {
    apply_change_at(state, change, stamp, merge, partition, None)
}

/// Fold a change at its original position, including when several changes touch one counter.
pub fn apply_change_at(
    state: &mut State,
    change: &Change,
    stamp: &Stamp,
    merge: Option<&MergeSpec>,
    partition: Option<&PartitionKey>,
    position: Option<ChangePosition<'_>>,
) -> Result<(), Unfoldable> {
    let (table, key, incoming) = match change {
        Change::Delete { table, key } => (
            table,
            key,
            RowRecord {
                delete_stamp: Some(stamp.clone()),
                ..RowRecord::default()
            },
        ),
        Change::Insert { table, key, row }
        | Change::Update {
            table,
            key,
            patch: row,
        } => (
            table,
            key,
            RowRecord {
                cells: stamp_all(row, stamp),
                write_stamp: Some(stamp.clone()),
                ..RowRecord::default()
            },
        ),
        Change::Unknown { tag, .. } => return Err(Unfoldable { tag: *tag }),
        Change::Doc(doc) => {
            let (true, false, Some(lineage)) = (doc.genesis, doc.legacy, doc.lineage) else {
                return Ok(());
            };
            let mut spec = merge.cloned().unwrap_or_default();
            spec.entry(doc.table.clone())
                .or_default()
                .insert(doc.column.clone(), StrategyName::Lineage);
            let cell = crate::doc::lineage_cell(
                &crate::doc::Genesis {
                    lineage,
                    parent: doc.parent,
                    stamp: stamp.clone(),
                },
                doc.settles.as_ref(),
            );
            let incoming = RowRecord {
                cells: BTreeMap::from([(doc.column.clone(), cell)]),
                partition: partition.map(|p| p.as_str().to_owned()),
                ..RowRecord::default()
            };
            merge_record(state, &doc.table, &doc.key, incoming, Some(&spec));
            return Ok(());
        }
    };
    let incoming = RowRecord {
        partition: partition.map(|p| p.as_str().to_owned()),
        ..incoming
    };
    merge_record_at(state, table, key, incoming, merge, position);
    Ok(())
}

/// Whether a delete takes a cell under `rule` with it: only `lww`, whose cell is one write whole.
/// A cell under any other rule is one value joined from many writes, and what the delete passed
/// cannot be told from what came after it.
pub fn deletable(rule: StrategyName) -> bool {
    rule == StrategyName::Lww
}

/// Joins a whole record — a snapshot row — into the state; equivalent to folding its cells and stamps as changes.
///
/// A delete takes the `lww` cells stamped at or below it: a device that collected the tombstone
/// holds none of them, so a device that still holds it shows none either (gaps O1).
pub fn merge_record(
    state: &mut State,
    table: &str,
    key: &str,
    record: RowRecord,
    merge: Option<&MergeSpec>,
) {
    merge_record_at(state, table, key, record, merge, None);
}

fn merge_record_at(
    state: &mut State,
    table: &str,
    key: &str,
    record: RowRecord,
    merge: Option<&MergeSpec>,
    position: Option<ChangePosition<'_>>,
) {
    let columns = merge.and_then(|m| m.get(table));
    let rule = |column: &str| {
        columns
            .and_then(|c| c.get(column).copied())
            .unwrap_or(StrategyName::Lww)
    };
    let table_state = state.tables.entry(table.to_owned()).or_default();
    let current = table_state.entry(key.to_owned()).or_default();
    for (column, candidate) in record.cells {
        let strategy = rule(&column);
        // a first arrival passes `None` so `counter` can tell an increment landing on nothing from
        // one landing on totals
        let existing = current.cells.remove(&column);
        current
            .cells
            .insert(column, join_at(strategy, candidate, existing, position));
    }
    current.write_stamp = later(current.write_stamp.take(), record.write_stamp);
    current.delete_stamp = later(current.delete_stamp.take(), record.delete_stamp);
    if let Some(deleted) = current.delete_stamp.clone() {
        current
            .cells
            .retain(|column, cell| !deletable(rule(column)) || cell.stamp > deleted);
    }
    if current.partition.is_none() {
        current.partition = record.partition;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::PeerId;
    use crate::hlc::Hlc;
    use crate::record::CellValue;

    fn peer(c: char) -> PeerId {
        PeerId::parse(&c.to_string().repeat(64)).unwrap()
    }

    fn stamp(ms: i64, p: char) -> Stamp {
        Stamp::new(Hlc::new(ms, 0), peer(p))
    }

    fn row(pairs: &[(&str, CellValue)]) -> Row {
        pairs
            .iter()
            .map(|(c, v)| (c.to_string(), v.clone()))
            .collect()
    }

    #[test]
    fn insert_update_delete_fold_in_any_order() {
        let insert = Change::Insert {
            table: "notes".into(),
            key: "n1".into(),
            row: row(&[
                ("body", CellValue::text("a")),
                ("pinned", CellValue::Bool(false)),
            ]),
        };
        let update = Change::Update {
            table: "notes".into(),
            key: "n1".into(),
            patch: row(&[("body", CellValue::text("b"))]),
        };
        let delete = Change::Delete {
            table: "notes".into(),
            key: "n1".into(),
        };
        let steps = [
            (insert, stamp(1, 'a')),
            (update, stamp(2, 'a')),
            (delete, stamp(3, 'b')),
        ];
        let mut forward = State::new();
        for (c, s) in &steps {
            apply_change(&mut forward, c, s, None, None).unwrap();
        }
        let mut backward = State::new();
        for (c, s) in steps.iter().rev() {
            apply_change(&mut backward, c, s, None, None).unwrap();
        }
        assert_eq!(forward, backward);
        assert!(
            forward.read_row("notes", "n1").is_none(),
            "deleted after its last write"
        );
        // the delete took every cell it passed, as on a device that collected the tombstone
        let record = forward.record("notes", "n1").unwrap();
        assert!(record.cells.is_empty());

        // a later write revives the row
        let revive = Change::Update {
            table: "notes".into(),
            key: "n1".into(),
            patch: row(&[("body", CellValue::text("c"))]),
        };
        apply_change(&mut forward, &revive, &stamp(4, 'a'), None, None).unwrap();
        assert_eq!(
            forward.read_row("notes", "n1").unwrap()["body"],
            CellValue::text("c")
        );
    }

    #[test]
    fn a_row_keeps_the_first_partition_it_saw_and_an_unknown_change_does_not_fold() {
        let mut state = State::new();
        let p1 = PartitionKey::parse("org:a").unwrap();
        let p2 = PartitionKey::parse("org:b").unwrap();
        let c = Change::Insert {
            table: "t".into(),
            key: "k".into(),
            row: row(&[("x", CellValue::Number(1.0))]),
        };
        apply_change(&mut state, &c, &stamp(1, 'a'), None, Some(&p1)).unwrap();
        apply_change(&mut state, &c, &stamp(2, 'a'), None, Some(&p2)).unwrap();
        assert_eq!(
            state.record("t", "k").unwrap().partition.as_deref(),
            Some("org:a")
        );
        let before = state.clone();
        let unknown = Change::Unknown {
            tag: 9,
            table: "t".into(),
            key: "k".into(),
            data: None,
        };
        assert_eq!(
            apply_change(&mut state, &unknown, &stamp(3, 'a'), None, None),
            Err(Unfoldable { tag: 9 })
        );
        assert_eq!(state, before);
    }
}
