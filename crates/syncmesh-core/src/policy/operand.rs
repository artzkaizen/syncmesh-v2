//! The values a rule reads or works out (`@syncmesh/policy`'s `value.ts`).

use std::collections::BTreeMap;

use crate::record::{CellValue, JsonValue, Row};

use super::{PolicyContext, stored_cell, written_cell};

/// Arithmetic a rule may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArithmeticOp {
    Add,
    Sub,
    Mul,
    Div,
    Mod,
}

impl ArithmeticOp {
    pub fn parse(s: &str) -> Option<ArithmeticOp> {
        Some(match s {
            "add" => ArithmeticOp::Add,
            "sub" => ArithmeticOp::Sub,
            "mul" => ArithmeticOp::Mul,
            "div" => ArithmeticOp::Div,
            "mod" => ArithmeticOp::Mod,
            _ => return None,
        })
    }

    fn apply(self, a: f64, b: f64) -> f64 {
        match self {
            ArithmeticOp::Add => a + b,
            ArithmeticOp::Sub => a - b,
            ArithmeticOp::Mul => a * b,
            ArithmeticOp::Div => a / b,
            // Rust's remainder takes the dividend's sign, as JavaScript's does
            ArithmeticOp::Mod => a % b,
        }
    }
}

/// One value a rule reads or works out, as data.
#[derive(Debug, Clone, PartialEq)]
pub enum Operand {
    /// A scalar, `null`, or a list of those.
    Const(JsonValue),
    /// What is vouched for about whoever is acting; `id` is their account.
    User(String),
    /// A column as it is stored, and as it is written where no row holds it yet.
    Row(String),
    /// A column as the write leaves it.
    Next(String),
    /// A field of what the caller of an action passed. No device judges one: it fails here.
    Input(String),
    /// When the write was made, in epoch milliseconds.
    At,
    /// The item `some` or `every` is at; the depth counts the lists around it, from the outermost.
    Item(usize),
    Math {
        op: ArithmeticOp,
        left: Box<Operand>,
        right: Box<Operand>,
    },
    /// A text's length in code points.
    Length(Box<Operand>),
    /// How many items a list has.
    Size(Box<Operand>),
    /// The first of these that is not missing.
    Coalesce(Vec<Operand>),
}

impl Operand {
    /// The operands this one is made of.
    fn inner(&self) -> Vec<&Operand> {
        match self {
            Operand::Math { left, right, .. } => vec![left, right],
            Operand::Length(of) | Operand::Size(of) => vec![of],
            Operand::Coalesce(values) => values.iter().collect(),
            _ => Vec::new(),
        }
    }

    /// This operand and every operand inside it.
    pub fn parts(&self) -> Vec<&Operand> {
        let mut parts = vec![self];
        for inner in self.inner() {
            parts.extend(inner.parts());
        }
        parts
    }
}

/// What an operand is worth: `null` where it is missing, and `Failed` where it makes no sense.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Worth {
    Failed,
    Value(JsonValue),
}

impl Worth {
    pub(super) const MISSING: Worth = Worth::Value(JsonValue::Null);
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A number a rule can go on with: finite, and exact where it is whole.
fn exact(value: f64) -> Worth {
    let whole = value.fract() == 0.0;
    if value.is_finite() && (!whole || value.abs() <= MAX_SAFE_INTEGER) {
        Worth::Value(JsonValue::Number(value))
    } else {
        Worth::Failed
    }
}

/// A cell as a rule's value; `None` for bytes, which are worth nothing a rule can read.
pub(super) fn cell_json(cell: &CellValue) -> Option<JsonValue> {
    cell.as_json()
}

fn cell_worth(cell: Option<&CellValue>) -> Worth {
    match cell {
        None => Worth::MISSING,
        Some(cell) => cell_json(cell).map_or(Worth::Failed, Worth::Value),
    }
}

/// The value under a dotted path in a grant's claims; `None` when the path leaves the object.
pub fn claim_at<'a>(claims: &'a BTreeMap<String, JsonValue>, path: &str) -> Option<&'a JsonValue> {
    let mut parts = path.split('.');
    let mut current = claims.get(parts.next()?)?;
    for part in parts {
        let JsonValue::Object(object) = current else {
            return None;
        };
        current = object.get(part)?;
    }
    Some(current)
}

/// What an operand is worth here. Pure and total: a missing value is `null`, and what makes no
/// sense (arithmetic on a text, a division by zero, a whole number past 2^53) is `Failed`.
pub(super) fn worth(operand: &Operand, ctx: &PolicyContext<'_>, items: &[JsonValue]) -> Worth {
    match operand {
        Operand::Const(value) => Worth::Value(value.clone()),
        Operand::User(name) if name == "id" => {
            Worth::Value(JsonValue::Text(ctx.grant.account.to_owned()))
        }
        Operand::User(name) => Worth::Value(
            claim_at(ctx.grant.claims, name)
                .cloned()
                .unwrap_or(JsonValue::Null),
        ),
        Operand::Row(column) => cell_worth(stored_cell(ctx, column)),
        Operand::Next(column) => cell_worth(written_cell(ctx, column)),
        Operand::Input(_) => Worth::Failed,
        Operand::At => ctx
            .at
            .map_or(Worth::Failed, |at| Worth::Value(JsonValue::Number(at))),
        Operand::Item(depth) => Worth::Value(items.get(*depth).cloned().unwrap_or(JsonValue::Null)),
        Operand::Math { op, left, right } => {
            match (worth(left, ctx, items), worth(right, ctx, items)) {
                (Worth::Value(JsonValue::Number(a)), Worth::Value(JsonValue::Number(b))) => {
                    exact(op.apply(a, b))
                }
                _ => Worth::Failed,
            }
        }
        Operand::Length(text) => match worth(text, ctx, items) {
            Worth::Value(JsonValue::Text(text)) => {
                Worth::Value(JsonValue::Number(text.chars().count() as f64))
            }
            _ => Worth::Failed,
        },
        Operand::Size(list) => match worth(list, ctx, items) {
            Worth::Value(JsonValue::Array(list)) => {
                Worth::Value(JsonValue::Number(list.len() as f64))
            }
            _ => Worth::Failed,
        },
        Operand::Coalesce(values) => values
            .iter()
            .map(|value| worth(value, ctx, items))
            .find(|found| *found != Worth::MISSING)
            .unwrap_or(Worth::MISSING),
    }
}

/// Every column of the stored row an operand reads, for the write `patch` is.
pub(super) fn columns_read<'a>(operand: &'a Operand, patch: Option<&Row>) -> Vec<&'a str> {
    operand
        .parts()
        .into_iter()
        .filter_map(|part| match part {
            Operand::Row(column) => Some(column.as_str()),
            Operand::Next(column) if !patch.is_some_and(|p| p.contains_key(column)) => {
                Some(column.as_str())
            }
            _ => None,
        })
        .collect()
}
