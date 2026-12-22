//! How a column merges when two devices wrote it while apart (D25): `lww`, `max`, `min`, `counter`.
//! All four are lattice joins — commutative, associative and idempotent over their normal forms.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::cbor::cmp_utf16;
use crate::event::{PeerId, SeqNum};
use crate::hlc::Hlc;
use crate::record::{Cell, CellValue, JsonValue, canonical_json};
use crate::stamp::Stamp;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StrategyName {
    Lww,
    Max,
    Min,
    Counter,
    /// A doc column's lineage cell (RFC-0023 §5.3). Put there by `doc::with_doc_columns`, never
    /// declared by an app, so `parse` does not know its name.
    Lineage,
}

impl StrategyName {
    pub fn parse(name: &str) -> Option<StrategyName> {
        Some(match name {
            "lww" => StrategyName::Lww,
            "max" => StrategyName::Max,
            "min" => StrategyName::Min,
            "counter" => StrategyName::Counter,
            _ => return None,
        })
    }
}

/// table → column → strategy; anything not named is `lww`.
pub type MergeSpec = BTreeMap<String, BTreeMap<String, StrategyName>>;

fn rank(v: &CellValue) -> u8 {
    match v {
        CellValue::Null => 0,
        CellValue::Bool(_) => 1,
        CellValue::Number(_) => 2,
        CellValue::Text(_) => 3,
        CellValue::Bytes(_) => 4,
        CellValue::Array(_) | CellValue::Object(_) => 5,
    }
}

/// Total order on cell values: null < booleans < numbers < strings < bytes < JSON containers, each by
/// its natural order, containers by their canonical text. Total on every value and never failing.
pub fn compare_value(a: &CellValue, b: &CellValue) -> Ordering {
    let by_kind = rank(a).cmp(&rank(b));
    if by_kind != Ordering::Equal {
        return by_kind;
    }
    match (a, b) {
        (CellValue::Null, CellValue::Null) => Ordering::Equal,
        (CellValue::Bool(x), CellValue::Bool(y)) => x.cmp(y),
        (CellValue::Number(x), CellValue::Number(y)) => x.partial_cmp(y).unwrap_or(Ordering::Equal),
        (CellValue::Text(x), CellValue::Text(y)) => cmp_utf16(x, y),
        (CellValue::Bytes(x), CellValue::Bytes(y)) => x.cmp(y),
        _ => {
            let (x, y) = (
                a.as_json().expect("rank 5 is json"),
                b.as_json().expect("rank 5 is json"),
            );
            cmp_utf16(&canonical_json(&x), &canonical_json(&y))
        }
    }
}

fn lww(incoming: Cell, current: Option<Cell>) -> Cell {
    match current {
        Some(current) if incoming.stamp <= current.stamp => current,
        _ => incoming,
    }
}

fn by_value(sign: Ordering, incoming: Cell, current: Option<Cell>) -> Cell {
    let Some(current) = current else {
        return incoming;
    };
    let order = compare_value(&incoming.value, &current.value);
    if order == sign {
        incoming
    } else if order == Ordering::Equal {
        lww(incoming, Some(current))
    } else {
        current
    }
}

type Amounts = BTreeMap<String, f64>;

fn totals_of(v: Option<&JsonValue>) -> Amounts {
    match v {
        Some(JsonValue::Object(o)) => o
            .iter()
            .filter_map(|(k, v)| match v {
                JsonValue::Number(n) if n.is_finite() && *n >= 0.0 => Some((k.clone(), *n)),
                _ => None,
            })
            .collect(),
        _ => Amounts::new(),
    }
}

/// Individual changes up (`p`) and down (`n`); anything not in normal form reads as empty.
fn contributions_of(value: &CellValue) -> (Amounts, Amounts) {
    match value.as_object() {
        Some(o) => (totals_of(o.get("p")), totals_of(o.get("n"))),
        None => (Amounts::new(), Amounts::new()),
    }
}

/// The `n` of `{"+": n}` — the shape an increment travels in — or `None` for anything else, which
/// is normal form.
pub fn counter_delta(value: &CellValue) -> Option<f64> {
    match value.as_object()?.get("+")? {
        JsonValue::Number(n) => Some(*n),
        _ => None,
    }
}

fn join_totals(mut a: Amounts, b: Amounts) -> Amounts {
    for (key, total) in b {
        let held = a.entry(key).or_insert(0.0);
        *held = held.max(total);
    }
    a
}

fn totals_json(t: Amounts) -> JsonValue {
    JsonValue::Object(
        t.into_iter()
            .map(|(k, v)| (k, JsonValue::Number(v)))
            .collect(),
    )
}

fn normal_form(p: Amounts, n: Amounts) -> CellValue {
    let mut o = BTreeMap::new();
    o.insert("p".to_owned(), totals_json(p));
    o.insert("n".to_owned(), totals_json(n));
    CellValue::Object(o)
}

/// The original change index distinguishes two increments of one column in one event.
#[derive(Clone, Copy)]
pub struct ChangePosition<'a> {
    pub id: &'a str,
    pub index: usize,
}

fn write_key(stamp: &Stamp, id: Option<&str>) -> String {
    format!(
        "{}:{}:{}:",
        id.unwrap_or(stamp.peer.as_str()),
        stamp.hlc.ms,
        stamp.hlc.logical
    )
}

/// Read the stamp back even after the log entry that made this counter has been compacted.
fn read_stamp(key: &str) -> Option<Stamp> {
    let mut fields = key.split(':');
    let name = fields.next()?;
    let peer = match name.split_once('-') {
        Some((peer, seq)) => {
            let seq = seq.strip_prefix('L').unwrap_or(seq);
            if SeqNum::parse(seq.parse().ok()?)?.get().to_string() != seq {
                return None;
            }
            peer
        }
        None => name,
    };
    let ms: i64 = fields.next()?.parse().ok()?;
    let logical = fields.next()?.parse().ok()?;
    let index: u64 = fields.next()?.parse().ok()?;
    if fields.next().is_some()
        || format!("{name}:{ms}:{logical}:{index}") != key
        || ms.unsigned_abs() > 8_640_000_000_000_000
        || index > crate::cbor::MAX_SAFE_INTEGER as u64
    {
        return None;
    }
    Some(Stamp::new(Hlc::new(ms, logical), PeerId::parse(peer).ok()?))
}

/// A stored or received counter must identify each contribution. An older aggregate
/// could overlap individual changes that the receiver already counted.
pub fn is_counter_record(value: &CellValue) -> bool {
    let Some(cell) = value.as_object() else {
        return false;
    };
    !cell.contains_key("+")
        && ["p", "n"].iter().all(|side| {
            let Some(JsonValue::Object(map)) = cell.get(*side) else {
                return false;
            };
            map.iter().all(|(key, n)| {
                matches!(n, JsonValue::Number(n) if n.is_finite() && *n >= 0.0)
                    && key.as_bytes().get(64) == Some(&b'-')
                    && read_stamp(key).is_some()
            })
        })
}

/// Replaying a change or an overlapping snapshot contributes once, by maximum at each key.
fn counter(incoming: Cell, current: Option<Cell>, position: Option<ChangePosition<'_>>) -> Cell {
    let (held_p, held_n) = match &current {
        Some(c) => contributions_of(&c.value),
        None => (Amounts::new(), Amounts::new()),
    };
    let stamp = match &current {
        Some(c) if incoming.stamp <= c.stamp => c.stamp.clone(),
        _ => incoming.stamp.clone(),
    };
    if let Some(delta) = counter_delta(&incoming.value) {
        let key = format!(
            "{}{}",
            write_key(&incoming.stamp, position.map(|p| p.id)),
            position.map_or(0, |p| p.index)
        );
        let (mut p, mut n) = (held_p, held_n);
        let side = if delta >= 0.0 { &mut p } else { &mut n };
        let amount = side.entry(key).or_insert(0.0);
        *amount = amount.max(delta.abs());
        return Cell {
            value: normal_form(p, n),
            stamp,
        };
    }
    let (arrived_p, arrived_n) = contributions_of(&incoming.value);
    Cell {
        value: normal_form(
            join_totals(held_p, arrived_p),
            join_totals(held_n, arrived_n),
        ),
        stamp,
    }
}

/// A blank can name a write older than the latest stamp of a counter.
pub fn counts_write(value: &CellValue, stamp: &Stamp, id: &str) -> bool {
    let prefix = write_key(stamp, Some(id));
    let (p, n) = contributions_of(value);
    p.keys().chain(n.keys()).any(|key| key.starts_with(&prefix))
}

/// Remove every change of this write and restore the latest surviving stamp.
pub fn without_increment(cell: &Cell, stamp: &Stamp, id: Option<&str>) -> Option<Cell> {
    let prefix = write_key(stamp, id);
    let (mut p, mut n) = contributions_of(&cell.value);
    p.retain(|key, _| !key.starts_with(&prefix));
    n.retain(|key, _| !key.starts_with(&prefix));
    let latest = if &cell.stamp == stamp {
        if p.is_empty() && n.is_empty() {
            return None;
        }
        p.keys()
            .chain(n.keys())
            .filter_map(|key| read_stamp(key))
            .max()
    } else {
        None
    };
    Some(Cell {
        value: normal_form(p, n),
        stamp: latest.unwrap_or_else(|| cell.stamp.clone()),
    })
}

pub fn counter_value(value: &CellValue) -> f64 {
    let (p, n) = contributions_of(value);
    p.values().sum::<f64>() - n.values().sum::<f64>()
}

/// The join for one column: `lww` picks the newer stamp; `max`/`min` pick by value and fall back to
/// the stamp on an exact tie; `counter` accumulates.
pub fn join(strategy: StrategyName, incoming: Cell, current: Option<Cell>) -> Cell {
    join_at(strategy, incoming, current, None)
}

pub(crate) fn join_at(
    strategy: StrategyName,
    incoming: Cell,
    current: Option<Cell>,
    position: Option<ChangePosition<'_>>,
) -> Cell {
    match strategy {
        StrategyName::Lww => lww(incoming, current),
        StrategyName::Max => by_value(Ordering::Greater, incoming, current),
        StrategyName::Min => by_value(Ordering::Less, incoming, current),
        StrategyName::Counter => counter(incoming, current, position),
        StrategyName::Lineage => crate::doc::lineage_rule(incoming, current),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::PeerId;
    use crate::hlc::Hlc;
    use crate::stamp::Stamp;

    fn peer(c: char) -> PeerId {
        PeerId::parse(&c.to_string().repeat(64)).unwrap()
    }

    fn cell(v: CellValue, ms: i64, p: char) -> Cell {
        Cell {
            value: v,
            stamp: Stamp::new(Hlc::new(ms, 0), peer(p)),
        }
    }

    fn inc(n: f64) -> CellValue {
        let mut o = BTreeMap::new();
        o.insert("+".to_owned(), JsonValue::Number(n));
        CellValue::Object(o)
    }

    #[test]
    fn value_order_is_total_across_kinds() {
        let order = [
            CellValue::Null,
            CellValue::Bool(false),
            CellValue::Bool(true),
            CellValue::Number(-1.0),
            CellValue::Number(2.5),
            CellValue::text("a"),
            CellValue::text("b"),
            CellValue::Bytes(vec![1]),
            CellValue::Bytes(vec![1, 0]),
            CellValue::Array(vec![]),
            CellValue::Object(BTreeMap::new()),
        ];
        for w in order.windows(2) {
            assert_eq!(
                compare_value(&w[0], &w[1]),
                Ordering::Less,
                "{:?} < {:?}",
                w[0],
                w[1]
            );
        }
    }

    #[test]
    fn max_and_min_fall_back_to_the_stamp_on_a_tie() {
        let a = cell(CellValue::Number(3.0), 10, 'a');
        let b = cell(CellValue::Number(3.0), 20, 'b');
        assert_eq!(join(StrategyName::Max, a.clone(), Some(b.clone())), b);
        assert_eq!(join(StrategyName::Min, b.clone(), Some(a.clone())), b);
        let small = cell(CellValue::Number(1.0), 99, 'c');
        assert_eq!(join(StrategyName::Max, small.clone(), Some(a.clone())), a);
        assert_eq!(join(StrategyName::Min, small.clone(), Some(a)), small);
    }

    #[test]
    fn counter_accumulates_increments_and_joins_normal_forms_by_max() {
        let one = join(StrategyName::Counter, cell(inc(3.0), 1, 'a'), None);
        let two = join(
            StrategyName::Counter,
            cell(inc(-1.0), 2, 'b'),
            Some(one.clone()),
        );
        assert_eq!(counter_value(&two.value), 2.0);
        // the same author's normal form arriving twice does not double
        let again = join(StrategyName::Counter, two.clone(), Some(two.clone()));
        assert_eq!(counter_value(&again.value), 2.0);
        // an increment landing on nothing reads as itself
        assert_eq!(counter_value(&one.value), 3.0);
        // garbage in normal-form position reads as the empty counter
        assert_eq!(counter_value(&CellValue::text("x")), 0.0);
    }
}
