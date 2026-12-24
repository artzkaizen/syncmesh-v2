//! Rules and published policies from data (`@syncmesh/policy`'s `doc.ts` and `operand-doc.ts`).

use std::collections::BTreeMap;

use crate::record::{CellValue, JsonValue};

use super::{AllowBlock, ArithmeticOp, DEFAULT, Operand, PolicyNode, TestOp};

/// How many operators a rule may be made of: enough for any rule a person reads, and a bound on
/// judging one.
pub const MAX_OPERATORS: usize = 256;

/// One partition instance's rules: table name → its allow block. What a `_policy` row carries.
pub type PolicyDoc = BTreeMap<String, AllowBlock>;

/// A rule that does not parse, and where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MalformedPolicy {
    pub path: String,
    pub message: &'static str,
}

impl std::fmt::Display for MalformedPolicy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.path, self.message)
    }
}

impl std::error::Error for MalformedPolicy {}

fn malformed<T>(path: &str, message: &'static str) -> Result<T, MalformedPolicy> {
    Err(MalformedPolicy {
        path: path.to_owned(),
        message,
    })
}

/// Parses a synced policy doc. A rule that does not parse is a value; nothing partial is applied.
pub fn parse_policy_doc(json: &JsonValue) -> Result<PolicyDoc, MalformedPolicy> {
    let JsonValue::Object(tables) = json else {
        return malformed("", "expected an object of tables");
    };
    tables
        .iter()
        .map(|(table, block)| Ok((table.clone(), parse_allow_block(block, table)?)))
        .collect()
}

/// Parses one allow block: an object of operations to rules, `$default` among them.
pub fn parse_allow_block(json: &JsonValue, path: &str) -> Result<AllowBlock, MalformedPolicy> {
    let JsonValue::Object(ops) = json else {
        return malformed(path, "an allow block needs $default");
    };
    if !ops.contains_key(DEFAULT) {
        return malformed(path, "an allow block needs $default");
    }
    let rules = ops
        .iter()
        .map(|(op, node)| Ok((op.clone(), parse_rule(node, &format!("{path}.{op}"))?)))
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    Ok(AllowBlock { rules })
}

fn text<'a>(object: &'a BTreeMap<String, JsonValue>, field: &str) -> Option<&'a str> {
    match object.get(field) {
        Some(JsonValue::Text(s)) => Some(s),
        _ => None,
    }
}

/// A JSON scalar as a cell; `None` for an array or an object.
fn scalar(value: &JsonValue) -> Option<CellValue> {
    match value {
        JsonValue::Array(_) | JsonValue::Object(_) => None,
        other => Some(CellValue::from(other.clone())),
    }
}

/// A list of names, or nothing where one is no text.
fn names(value: Option<&JsonValue>) -> Option<Vec<String>> {
    let Some(JsonValue::Array(list)) = value else {
        return None;
    };
    list.iter()
        .map(|name| match name {
            JsonValue::Text(name) => Some(name.clone()),
            _ => None,
        })
        .collect()
}

/// One rule from data, refused where it is not one or has more operators than a rule may.
pub fn parse_rule(json: &JsonValue, path: &str) -> Result<PolicyNode, MalformedPolicy> {
    let node = parse_node(json, path)?;
    if operator_count(&node) > MAX_OPERATORS {
        return malformed(path, "a rule has at most 256 operators");
    }
    Ok(node)
}

/// How many operators a rule is made of.
fn operator_count(node: &PolicyNode) -> usize {
    let within =
        |operands: &[&Operand]| -> usize { operands.iter().map(|o| o.parts().len()).sum() };
    1 + match node {
        PolicyNode::Any(of) | PolicyNode::All(of) => of.iter().map(operator_count).sum(),
        PolicyNode::Not(of) => operator_count(of),
        PolicyNode::Some { list, of } | PolicyNode::Every { list, of } => {
            within(&[list]) + operator_count(of)
        }
        PolicyNode::Is { left, right, .. } => {
            within(&[left]) + right.as_ref().map_or(0, |right| within(&[right]))
        }
        _ => 0,
    }
}

/// Parses one rule node.
fn parse_node(json: &JsonValue, path: &str) -> Result<PolicyNode, MalformedPolicy> {
    let JsonValue::Object(j) = json else {
        return malformed(path, "a rule needs a kind");
    };
    let Some(kind) = text(j, "kind") else {
        return malformed(path, "a rule needs a kind");
    };
    let named = |field: &str, message| text(j, field).map(str::to_owned).ok_or(message);
    let node = match kind {
        "allow" => Ok(PolicyNode::Allow),
        "deny" => Ok(PolicyNode::Deny),
        "role" => named("role", "role needs a name").map(PolicyNode::Role),
        "owner" => named("column", "owner needs a column").map(PolicyNode::Owner),
        "compare" => {
            let op = text(j, "op").and_then(compare_op);
            let value = j.get("value").and_then(scalar);
            match (text(j, "column"), op, value) {
                (Some(column), Some(op), Some(value)) => Ok(PolicyNode::Compare {
                    column: column.to_owned(),
                    op,
                    value,
                }),
                _ => Err("compare needs a column, one of ne/lt/lte/gt/gte, and a scalar"),
            }
        }
        "isIn" => {
            let values = match j.get("values") {
                Some(JsonValue::Array(list)) => list.iter().map(scalar).collect::<Option<Vec<_>>>(),
                _ => None,
            };
            match (text(j, "column"), values) {
                (Some(column), Some(values)) => Ok(PolicyNode::IsIn {
                    column: column.to_owned(),
                    values,
                }),
                _ => Err("isIn needs a column and a list of scalars"),
            }
        }
        "claimHas" | "claimEquals" => match (text(j, "claim"), text(j, "column")) {
            (Some(claim), Some(column)) => {
                let (claim, column) = (claim.to_owned(), column.to_owned());
                Ok(if kind == "claimHas" {
                    PolicyNode::ClaimHas { claim, column }
                } else {
                    PolicyNode::ClaimEquals { claim, column }
                })
            }
            _ if kind == "claimHas" => Err("claimHas needs a claim and a column"),
            _ => Err("claimEquals needs a claim and a column"),
        },
        "claimIncludes" => match (text(j, "claim"), text(j, "value")) {
            (Some(claim), Some(value)) => Ok(PolicyNode::ClaimIncludes {
                claim: claim.to_owned(),
                value: value.to_owned(),
            }),
            _ => Err("claimIncludes needs a claim and a value"),
        },
        "rowIs" => match j.get("where") {
            Some(JsonValue::Object(want)) => want
                .iter()
                .map(|(c, v)| scalar(v).map(|v| (c.clone(), v)))
                .collect::<Option<BTreeMap<_, _>>>()
                .map(PolicyNode::RowIs)
                .ok_or("rowIs needs scalar values"),
            _ => Err("rowIs needs scalar values"),
        },
        "patchOnly" => names(j.get("columns"))
            .map(PolicyNode::PatchOnly)
            .ok_or("patchOnly needs column names"),
        "changed" => names(j.get("columns"))
            .map(PolicyNode::Changed)
            .ok_or("changed needs column names"),
        "outerRole" => match (text(j, "partition"), names(j.get("admits"))) {
            (Some(partition), Some(admits)) => Ok(PolicyNode::OuterRole {
                partition: partition.to_owned(),
                admits,
            }),
            _ => Err("outerRole needs a partition and the roles that will do"),
        },
        "roleAt" => named("role", "roleAt needs a name").map(PolicyNode::RoleAt),
        "granted" => named("ability", "granted needs an ability").map(PolicyNode::Granted),
        "is" => return parse_is(j, path),
        "some" | "every" => {
            let list = parse_operand(j.get("list"), &format!("{path}.list"))?;
            let of = j.get("of").unwrap_or(&JsonValue::Null);
            let of = Box::new(parse_node(of, &format!("{path}.of"))?);
            return Ok(if kind == "some" {
                PolicyNode::Some { list, of }
            } else {
                PolicyNode::Every { list, of }
            });
        }
        "any" | "all" => {
            let Some(JsonValue::Array(list)) = j.get("of") else {
                return malformed(path, "expected a list of rules");
            };
            let of = list
                .iter()
                .enumerate()
                .map(|(i, item)| parse_node(item, &format!("{path}.of[{i}]")))
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(if kind == "any" {
                PolicyNode::Any(of)
            } else {
                PolicyNode::All(of)
            });
        }
        "not" => {
            let of = j.get("of").unwrap_or(&JsonValue::Null);
            return Ok(PolicyNode::Not(Box::new(parse_node(
                of,
                &format!("{path}.of"),
            )?)));
        }
        _ => Err("unknown rule kind"),
    };
    node.or_else(|message| malformed(path, message))
}

/// The questions the older `compare` rule asks.
fn compare_op(op: &str) -> Option<TestOp> {
    TestOp::parse(op).filter(|op| {
        matches!(
            op,
            TestOp::Ne | TestOp::Lt | TestOp::Lte | TestOp::Gt | TestOp::Gte
        )
    })
}

type Object = BTreeMap<String, JsonValue>;

fn parse_is(json: &Object, path: &str) -> Result<PolicyNode, MalformedPolicy> {
    let Some(op) = text(json, "op").and_then(TestOp::parse) else {
        return malformed(path, "unknown question");
    };
    let left = parse_operand(json.get("left"), &format!("{path}.left"))?;
    let right = if op.of_one() {
        None
    } else {
        Some(parse_operand(json.get("right"), &format!("{path}.right"))?)
    };
    Ok(PolicyNode::Is { op, left, right })
}

/// One value of a rule from data.
fn parse_operand(json: Option<&JsonValue>, path: &str) -> Result<Operand, MalformedPolicy> {
    let Some(JsonValue::Object(j)) = json else {
        return malformed(path, "a value says what it is of");
    };
    let named = |key: &str, built: fn(String) -> Operand| match text(j, key) {
        Some(name) => Ok(built(name.to_owned())),
        None => malformed(path, "the value needs a name"),
    };
    let inside = |key: &str| parse_operand(j.get(key), &format!("{path}.{key}")).map(Box::new);
    match text(j, "of") {
        Some("const") => {
            let written = match j.get("value") {
                Some(JsonValue::Array(list)) => list.iter().all(|v| scalar(v).is_some()),
                Some(value) => scalar(value).is_some(),
                None => false,
            };
            match j.get("value") {
                Some(value) if written => Ok(Operand::Const(value.clone())),
                _ => malformed(path, "a constant is a scalar or a list of them"),
            }
        }
        Some("user") => named("name", Operand::User),
        Some("row") => named("column", Operand::Row),
        Some("next") => named("column", Operand::Next),
        Some("input") => named("field", Operand::Input),
        Some("at") => Ok(Operand::At),
        Some("item") => match j.get("depth") {
            Some(JsonValue::Number(depth)) if depth.fract() == 0.0 && *depth >= 0.0 => {
                Ok(Operand::Item(*depth as usize))
            }
            _ => malformed(path, "an item needs its depth"),
        },
        Some("math") => {
            let Some(op) = text(j, "op").and_then(ArithmeticOp::parse) else {
                return malformed(path, "unknown arithmetic");
            };
            Ok(Operand::Math {
                op,
                left: inside("left")?,
                right: inside("right")?,
            })
        }
        Some("length") => inside("text").map(Operand::Length),
        Some("size") => inside("list").map(Operand::Size),
        Some("coalesce") => {
            let Some(JsonValue::Array(values)) = j.get("values") else {
                return malformed(path, "coalesce needs a list of values");
            };
            values
                .iter()
                .enumerate()
                .map(|(i, value)| parse_operand(Some(value), &format!("{path}.values[{i}]")))
                .collect::<Result<_, _>>()
                .map(Operand::Coalesce)
        }
        _ => malformed(path, "unknown value"),
    }
}
