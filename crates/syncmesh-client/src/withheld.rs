//! Rows the key holder put out of use (`engine/src/withheld.ts`): one signed act erases or
//! restricts them, on every device that holds it they are in no query, and a write to one of
//! them is refused.

use std::collections::{BTreeMap, BTreeSet};

use syncmesh_core::event::{Change, PartitionKey};
use syncmesh_core::record::{CellValue, JsonValue, Row};
use syncmesh_core::state::TableState;

use crate::validate::moment;

/// The reserved table the acts are kept in.
pub const WITHHELD: &str = "_withheld";

/// Rows by table and key.
pub type RowKeys = BTreeMap<String, BTreeSet<String>>;

/// Why rows are out of use: they are gone for good, or nobody may use them for now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum WithheldKind {
    Restricted,
    Erased,
}

impl WithheldKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WithheldKind::Restricted => "restricted",
            WithheldKind::Erased => "erased",
        }
    }
}

/// One signed act of the key holder that puts rows out of use in one partition.
#[derive(Debug, Clone, PartialEq)]
pub struct Withheld {
    pub kind: WithheldKind,
    /// When it was made, in epoch milliseconds.
    pub at_ms: f64,
    pub rows: RowKeys,
    /// The whole partition is out of use, and takes no write at all.
    pub whole: bool,
    /// It was taken back: the rows are in use again.
    pub ended: bool,
    /// The values are gone from the key holder too, and every device drops what it has of them.
    pub destroyed: bool,
}

/// The rows a reserved row names, as its cell holds them: keys by table.
pub fn read_keys(cell: Option<&CellValue>) -> RowKeys {
    let Some(CellValue::Object(tables)) = cell else {
        return RowKeys::new();
    };
    let keys = |held: &JsonValue| match held {
        JsonValue::Array(keys) => keys
            .iter()
            .filter_map(|key| match key {
                JsonValue::Text(key) => Some(key.clone()),
                _ => None,
            })
            .collect(),
        _ => BTreeSet::new(),
    };
    tables
        .iter()
        .map(|(table, held)| (table.clone(), keys(held)))
        .collect()
}

fn read_kind(cell: Option<&CellValue>) -> Option<WithheldKind> {
    match cell {
        Some(CellValue::Text(kind)) if kind == "erased" => Some(WithheldKind::Erased),
        Some(CellValue::Text(kind)) if kind == "restricted" => Some(WithheldKind::Restricted),
        _ => None,
    }
}

/// An act read from its row's cells; nothing for a row that is not one.
pub fn read_withheld(row: &Row) -> Option<Withheld> {
    let number = |column: &str| moment(row.get(column));
    Some(Withheld {
        kind: read_kind(row.get("kind"))?,
        at_ms: number("at"),
        rows: read_keys(row.get("rows")),
        whole: number("whole") == 1.0,
        ended: number("ended") == 1.0,
        destroyed: number("destroyed") == 1.0,
    })
}

/// What every act that names one row says together: out of use from the first of them, and an
/// erasure is for good.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Hold {
    pub kind: WithheldKind,
    pub at_ms: f64,
}

/// What is said of one row by the acts this device holds; `None` for a row in use.
pub fn hold_on(
    acts: Option<&TableState>,
    table: &str,
    key: &str,
    partition: Option<&str>,
) -> Option<Hold> {
    acts?
        .values()
        .filter(|record| record.is_visible())
        .filter_map(|record| {
            // by its cells: every write asks, and an act holds the keys of every row it names
            let cell = |column: &str| record.cells.get(column).map(|cell| &cell.value);
            let kind = read_kind(cell("kind"))?;
            if moment(cell("ended")) == 1.0 {
                return None;
            }
            let named = match cell("rows") {
                Some(CellValue::Object(tables)) => match tables.get(table) {
                    Some(JsonValue::Array(keys)) => keys
                        .iter()
                        .any(|held| matches!(held, JsonValue::Text(held) if held == key)),
                    _ => false,
                },
                _ => false,
            };
            let whole = moment(cell("whole")) == 1.0
                && partition.is_some()
                && record.partition.as_deref() == partition;
            (named || whole).then_some(Hold {
                kind,
                at_ms: moment(cell("at")),
            })
        })
        .reduce(|a, b| Hold {
            kind: a.kind.max(b.kind),
            at_ms: a.at_ms.min(b.at_ms),
        })
}

/// Whether a change touches a row the key holder put out of use. The key holder refuses every
/// such write. Another device refuses the ones made after: one made before may be on its way to
/// be ruled out, and until then the row it wrote is hidden here as it is everywhere.
pub(crate) fn withheld_change(
    change: &Change,
    partition: Option<&PartitionKey>,
    made_ms: Option<i64>,
    acts: Option<&TableState>,
    holder: bool,
) -> Option<WithheldKind> {
    let partition = partition.map(PartitionKey::as_str);
    let hold = hold_on(acts, change.table(), change.key(), partition)?;
    let earlier = !holder && made_ms.is_some_and(|made| made as f64 <= hold.at_ms);
    (!earlier).then_some(hold.kind)
}

/// The rows a change to the table of acts names, which it hides or brings back.
pub(crate) fn withheld_by(change: &Change) -> RowKeys {
    match change {
        Change::Insert { table, row, .. } if table == WITHHELD => {
            read_withheld(row).map(|act| act.rows).unwrap_or_default()
        }
        _ => RowKeys::new(),
    }
}
