//! Rules as data (`@syncmesh/policy`): the AST every peer evaluates, the `allow` ladder a block
//! resolves through, and the parser for a synced `_policy` row (RFC-0008).
//!
//! Pure: two devices with the same node and context reach the same verdict. No clock, no
//! lookups. A rule holds, does not hold, or **fails**, where a value is missing or two are of
//! different kinds; a failure refuses, and `not` does not turn it into a yes.

mod operand;
mod parse;

use std::cmp::Ordering;
use std::collections::BTreeMap;

pub use operand::{ArithmeticOp, Operand, claim_at};
pub use parse::{
    MAX_OPERATORS, MalformedPolicy, PolicyDoc, parse_allow_block, parse_policy_doc, parse_rule,
};

use crate::record::{CellValue, JsonValue, Row};
use operand::{Worth, cell_json, columns_read, worth};

/// The vouched field that carries the abilities somebody holds in one partition.
pub const ABILITIES: &str = "~abilities";
/// The vouched field that carries the role somebody holds in each partition around one, by kind.
pub const OUTER_ROLES: &str = "~outer";

/// The questions a rule may ask of values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TestOp {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
    IsNull,
    IsNotNull,
    In,
    StartsWith,
    EndsWith,
    Contains,
}

/// How a column stands to a constant, in the older `compare` rule.
pub type CompareOp = TestOp;

impl TestOp {
    /// The question as the AST spells it, or `None` for anything else.
    pub fn parse(s: &str) -> Option<TestOp> {
        Some(match s {
            "eq" => TestOp::Eq,
            "ne" => TestOp::Ne,
            "lt" => TestOp::Lt,
            "lte" => TestOp::Lte,
            "gt" => TestOp::Gt,
            "gte" => TestOp::Gte,
            "isNull" => TestOp::IsNull,
            "isNotNull" => TestOp::IsNotNull,
            "in" => TestOp::In,
            "startsWith" => TestOp::StartsWith,
            "endsWith" => TestOp::EndsWith,
            "contains" => TestOp::Contains,
            _ => return None,
        })
    }

    /// Whether it asks about one value alone.
    pub fn of_one(self) -> bool {
        matches!(self, TestOp::IsNull | TestOp::IsNotNull)
    }
}

/// A rule as data: no closures, so every device evaluates the same one and it can sync as the
/// `_policy` row.
#[derive(Debug, Clone, PartialEq)]
pub enum PolicyNode {
    Allow,
    Deny,
    /// The grant's role is this one, or more senior on the kind's ladder.
    Role(String),
    /// The row's column equals the grant's account.
    Owner(String),
    /// The row's column value is in the list the grant carries under `claim` (dotted path).
    ClaimHas {
        claim: String,
        column: String,
    },
    ClaimEquals {
        claim: String,
        column: String,
    },
    /// A constant is in the list the grant carries under `claim` — `can(module, action)`.
    ClaimIncludes {
        claim: String,
        value: String,
    },
    RowIs(BTreeMap<String, CellValue>),
    /// The row's column stands in this relation to a constant.
    Compare {
        column: String,
        op: CompareOp,
        value: CellValue,
    },
    /// The row's column is one of these constants.
    IsIn {
        column: String,
        values: Vec<CellValue>,
    },
    /// Every column the write touches is one of these.
    PatchOnly(Vec<String>),
    /// A question asked of one value, or of two.
    Is {
        op: TestOp,
        left: Operand,
        right: Option<Operand>,
    },
    /// The rule holds for at least one item of a list.
    Some {
        list: Operand,
        of: Box<PolicyNode>,
    },
    /// The rule holds for every item of a list, and for an empty one.
    Every {
        list: Operand,
        of: Box<PolicyNode>,
    },
    /// The write gives at least one of these columns another value than it has.
    Changed(Vec<String>),
    /// The user's role in the partition of this kind around the row's is one of these.
    OuterRole {
        partition: String,
        admits: Vec<String>,
    },
    /// The user's role where the row is being moved to is this one, or more senior.
    RoleAt(String),
    /// The user holds this ability in the row's partition.
    Granted(String),
    Any(Vec<PolicyNode>),
    All(Vec<PolicyNode>),
    Not(Box<PolicyNode>),
}

/// Rules per operation, `$default` included. `write` covers insert, update and delete;
/// `$default` covers everything else.
#[derive(Debug, Clone, PartialEq)]
pub struct AllowBlock {
    rules: BTreeMap<String, PolicyNode>,
}

const DEFAULT: &str = "$default";
const NOBODY: &PolicyNode = &PolicyNode::Deny;

impl AllowBlock {
    /// A block from its rules; `None` without a `$default`, which every block needs.
    pub fn new(rules: BTreeMap<String, PolicyNode>) -> Option<AllowBlock> {
        rules.contains_key(DEFAULT).then_some(AllowBlock { rules })
    }

    /// The rule a block names for `op` itself, before any fallback.
    pub fn get(&self, op: &str) -> Option<&PolicyNode> {
        self.rules.get(op)
    }

    /// `block[op] ?? block.write (for writes) ?? block.$default` — a `replace` with no rule of its
    /// own resolves exactly as `update` does (RFC-0023 §16.2), and a `move` with none is nobody's.
    pub fn resolve(&self, op: &str) -> &PolicyNode {
        if op == "replace" {
            return match self.rules.get("replace") {
                Some(rule) => rule,
                None => self.resolve("update"),
            };
        }
        if op == "move" {
            return self.rules.get("move").unwrap_or(NOBODY);
        }
        let write = matches!(op, "insert" | "update" | "delete");
        self.rules
            .get(op)
            .or_else(|| write.then(|| self.rules.get("write")).flatten())
            .or_else(|| self.rules.get(DEFAULT))
            .expect("an allow block always holds $default: `new` and the parser refuse one without")
    }
}

/// The roles a partition kind names, and whether their order is seniority (a ladder, most
/// senior first) or nothing at all (a flat set).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RoleSet {
    pub names: Vec<String>,
    pub ordered: bool,
}

/// What a rule may read about the caller: the account, role and claims whatever vouched for it
/// signed. Nothing else.
#[derive(Debug, Clone, Copy)]
pub struct PolicyGrant<'a> {
    pub account: &'a str,
    pub role: Option<&'a str>,
    pub claims: &'a BTreeMap<String, JsonValue>,
}

#[derive(Debug, Clone, Copy)]
pub struct PolicyContext<'a> {
    pub grant: PolicyGrant<'a>,
    pub roles: &'a RoleSet,
    /// The row before the write; `None` for an insert or a row the device does not hold.
    pub row: Option<&'a Row>,
    /// The columns the write sets; `None` for a read or a delete.
    pub patch: Option<&'a Row>,
    /// When the write was made, in epoch milliseconds; `None` where nothing is being written.
    pub at: Option<f64>,
    /// Of a move: the role held where the row is going; the outer `None` where nothing here says
    /// who the user is there.
    pub to: Option<Option<&'a str>>,
}

/// Whether a rule holds: yes, no, or `None` where it failed, which refuses either way round.
pub type Truth = Option<bool>;

/// Whether `node` admits the context.
pub fn evaluate(node: &PolicyNode, ctx: &PolicyContext<'_>) -> bool {
    truth(node, ctx) == Some(true)
}

/// Whether a rule holds, where it can be said at all.
pub fn truth(node: &PolicyNode, ctx: &PolicyContext<'_>) -> Truth {
    truth_at(node, ctx, &[])
}

/// Yes to every one, no to any, and otherwise a failure: the order they are asked in is nothing.
fn every_truth(truths: impl IntoIterator<Item = Truth>) -> Truth {
    let mut held = Some(true);
    for next in truths {
        match next {
            Some(false) => return next,
            None => held = None,
            Some(true) => {}
        }
    }
    held
}

fn some_truth(truths: impl IntoIterator<Item = Truth>) -> Truth {
    every_truth(truths.into_iter().map(flip)).map(|none| !none)
}

fn flip(truth: Truth) -> Truth {
    truth.map(|held| !held)
}

/// `items` are the ones `some` and `every` are at, outermost first.
fn truth_at(node: &PolicyNode, ctx: &PolicyContext<'_>, items: &[JsonValue]) -> Truth {
    let role = |have, wanted: &str| Some(role_at_least(ctx.roles, have, wanted));
    match node {
        PolicyNode::Allow => Some(true),
        PolicyNode::Deny => Some(false),
        PolicyNode::Role(wanted) => role(ctx.grant.role, wanted),
        PolicyNode::Owner(column) => match stored_cell(ctx, column) {
            Some(CellValue::Text(s)) => Some(s == ctx.grant.account),
            _ => None,
        },
        PolicyNode::ClaimHas { claim, column } => {
            listed(claim_at(ctx.grant.claims, claim), stored_cell(ctx, column))
        }
        PolicyNode::ClaimIncludes { claim, value } => {
            let wanted = CellValue::Text(value.clone());
            listed(claim_at(ctx.grant.claims, claim), Some(&wanted))
        }
        PolicyNode::ClaimEquals { claim, column } => same(
            &worth_of(claim_at(ctx.grant.claims, claim).cloned()),
            &worth_of(stored_cell(ctx, column).and_then(cell_json)),
        ),
        PolicyNode::RowIs(want) => every_truth(want.iter().map(|(column, expected)| {
            let cell = stored_cell(ctx, column).and_then(cell_json);
            if *expected == CellValue::Null {
                return Some(cell.is_none_or(|held| held == JsonValue::Null));
            }
            same(&worth_of(cell), &worth_of(cell_json(expected)))
        })),
        PolicyNode::Compare { column, op, value } => test(
            *op,
            &worth_of(written_cell(ctx, column).and_then(cell_json)),
            &worth_of(cell_json(value)),
        ),
        PolicyNode::IsIn { column, values } => {
            let cell = written_cell(ctx, column).filter(|cell| is_scalar(cell))?;
            Some(values.iter().any(|item| item == cell))
        }
        PolicyNode::PatchOnly(columns) => Some(
            ctx.patch
                .is_none_or(|patch| patch.keys().all(|c| columns.contains(c))),
        ),
        PolicyNode::Is { op, left, right } => {
            let asked = right
                .as_ref()
                .map_or(Worth::MISSING, |right| worth(right, ctx, items));
            test(*op, &worth(left, ctx, items), &asked)
        }
        PolicyNode::Some { list, of } => some_truth(over(list, of, ctx, items)?),
        PolicyNode::Every { list, of } => every_truth(over(list, of, ctx, items)?),
        PolicyNode::Changed(columns) => Some(columns.iter().any(|column| changes(ctx, column))),
        PolicyNode::OuterRole { partition, admits } => {
            let held = match ctx.grant.claims.get(OUTER_ROLES) {
                Some(JsonValue::Object(roles)) => roles.get(partition),
                _ => None,
            };
            Some(matches!(held, Some(JsonValue::Text(held)) if admits.contains(held)))
        }
        PolicyNode::RoleAt(wanted) => role(ctx.to?, wanted),
        PolicyNode::Granted(ability) => {
            let held = match ctx.grant.claims.get(ABILITIES) {
                Some(JsonValue::Array(held)) => held.as_slice(),
                _ => &[],
            };
            Some(held.contains(&JsonValue::Text(ability.clone())))
        }
        PolicyNode::Any(of) => some_truth(of.iter().map(|n| truth_at(n, ctx, items))),
        PolicyNode::All(of) => every_truth(of.iter().map(|n| truth_at(n, ctx, items))),
        PolicyNode::Not(of) => flip(truth_at(of, ctx, items)),
    }
}

/// What a rule says of each item of a list; `None` where there is no list.
fn over(
    list: &Operand,
    of: &PolicyNode,
    ctx: &PolicyContext<'_>,
    items: &[JsonValue],
) -> Option<Vec<Truth>> {
    let Worth::Value(JsonValue::Array(found)) = worth(list, ctx, items) else {
        return None;
    };
    Some(
        found
            .into_iter()
            .map(|item| truth_at(of, ctx, &[items, &[item]].concat()))
            .collect(),
    )
}

/// Whether the write gives a column another value than the stored row has.
fn changes(ctx: &PolicyContext<'_>, column: &str) -> bool {
    let Some(written) = ctx.patch.and_then(|patch| patch.get(column)) else {
        return false;
    };
    let stored = ctx.row.and_then(|row| row.get(column));
    stored.unwrap_or(&CellValue::Null) != written
}

/// Whether a value is one of a list's; a missing value, or no list at all, is a failure.
fn listed(list: Option<&JsonValue>, value: Option<&CellValue>) -> Truth {
    let (Some(JsonValue::Array(list)), Some(value)) = (list, value.filter(|v| is_scalar(v))) else {
        return None;
    };
    let value = cell_json(value)?;
    Some(list.contains(&value))
}

/// Whether a cell is one a rule may look for among others: a scalar, and there.
fn is_scalar(value: &CellValue) -> bool {
    matches!(
        value,
        CellValue::Bool(_) | CellValue::Number(_) | CellValue::Text(_)
    )
}

fn worth_of(value: Option<JsonValue>) -> Worth {
    Worth::Value(value.unwrap_or(JsonValue::Null))
}

/// Whether two scalars of one kind are equal; `None` where either is missing or they differ in kind.
fn same(a: &Worth, b: &Worth) -> Truth {
    match (a, b) {
        (Worth::Value(JsonValue::Bool(a)), Worth::Value(JsonValue::Bool(b))) => Some(a == b),
        (Worth::Value(JsonValue::Number(a)), Worth::Value(JsonValue::Number(b))) => Some(a == b),
        (Worth::Value(JsonValue::Text(a)), Worth::Value(JsonValue::Text(b))) => Some(a == b),
        _ => None,
    }
}

/// How two scalars of one orderable kind stand; text stands by code point, as UTF-8 bytes do.
fn order(a: &Worth, b: &Worth) -> Option<Ordering> {
    match (a, b) {
        (Worth::Value(JsonValue::Number(a)), Worth::Value(JsonValue::Number(b))) => {
            a.partial_cmp(b)
        }
        (Worth::Value(JsonValue::Text(a)), Worth::Value(JsonValue::Text(b))) => Some(a.cmp(b)),
        _ => None,
    }
}

/// One question asked of the worths of its operands.
fn test(op: TestOp, left: &Worth, right: &Worth) -> Truth {
    let missing = |value: &Worth| match value {
        Worth::Failed => None,
        Worth::Value(value) => Some(*value == JsonValue::Null),
    };
    let on_text = |ask: fn(&str, &str) -> bool| match (left, right) {
        (Worth::Value(JsonValue::Text(text)), Worth::Value(JsonValue::Text(part))) => {
            Some(ask(text, part))
        }
        _ => None,
    };
    match op {
        TestOp::Eq => same(left, right),
        TestOp::Ne => flip(same(left, right)),
        TestOp::Lt => order(left, right).map(|o| o == Ordering::Less),
        TestOp::Lte => order(left, right).map(|o| o != Ordering::Greater),
        TestOp::Gt => order(left, right).map(|o| o == Ordering::Greater),
        TestOp::Gte => order(left, right).map(|o| o != Ordering::Less),
        TestOp::IsNull => missing(left),
        TestOp::IsNotNull => flip(missing(left)),
        TestOp::In => match (left, right) {
            (
                Worth::Value(
                    value @ (JsonValue::Bool(_) | JsonValue::Number(_) | JsonValue::Text(_)),
                ),
                Worth::Value(JsonValue::Array(list)),
            ) => Some(list.contains(value)),
            _ => None,
        },
        TestOp::StartsWith => on_text(|text, part| text.starts_with(part)),
        TestOp::EndsWith => on_text(|text, part| text.ends_with(part)),
        TestOp::Contains => on_text(|text, part| text.contains(part)),
    }
}

/// [`evaluate`], with the columns of the stored row its verdict was read from: the ones of the
/// leaves that decided it, and none of a leaf that was not needed (`explain` with
/// `storedColumns`).
pub fn evaluate_relied<'a>(node: &'a PolicyNode, ctx: &PolicyContext<'_>) -> (bool, Vec<&'a str>) {
    let (said, columns) = relied(node, ctx);
    (said == Some(true), columns)
}

fn relied<'a>(node: &'a PolicyNode, ctx: &PolicyContext<'_>) -> (Truth, Vec<&'a str>) {
    match node {
        PolicyNode::Not(of) => {
            let (said, columns) = relied(of, ctx);
            (flip(said), columns)
        }
        PolicyNode::Any(of) | PolicyNode::All(of) => {
            let parts: Vec<_> = of.iter().map(|child| relied(child, ctx)).collect();
            let truths = parts.iter().map(|(said, _)| *said);
            // one part settles an `any` that holds and an `all` that does not; otherwise every one did
            let (said, settled) = match node {
                PolicyNode::Any(_) => {
                    let said = some_truth(truths);
                    (said, said == Some(true))
                }
                _ => {
                    let said = every_truth(truths);
                    (said, said != Some(true))
                }
            };
            let columns = if settled {
                parts
                    .into_iter()
                    .find(|(part, _)| *part == said)
                    .map(|(_, columns)| columns)
                    .unwrap_or_default()
            } else {
                parts.into_iter().flat_map(|(_, columns)| columns).collect()
            };
            (said, columns)
        }
        leaf => (truth(leaf, ctx), stored_columns(leaf, ctx.patch)),
    }
}

/// The columns of the stored row a rule reads, for the write `patch` is. A rule that reads the
/// incoming write first reads the row only where the write does not set the column.
pub fn stored_columns<'a>(node: &'a PolicyNode, patch: Option<&Row>) -> Vec<&'a str> {
    let written = |column: &str| patch.is_some_and(|patch| patch.contains_key(column));
    match node {
        PolicyNode::Owner(column)
        | PolicyNode::ClaimHas { column, .. }
        | PolicyNode::ClaimEquals { column, .. } => vec![column.as_str()],
        PolicyNode::Compare { column, .. } | PolicyNode::IsIn { column, .. } => {
            if written(column) {
                Vec::new()
            } else {
                vec![column.as_str()]
            }
        }
        PolicyNode::RowIs(want) => want.keys().map(String::as_str).collect(),
        PolicyNode::Is { left, right, .. } => [Some(left), right.as_ref()]
            .into_iter()
            .flatten()
            .flat_map(|operand| columns_read(operand, patch))
            .collect(),
        PolicyNode::Changed(columns) => columns
            .iter()
            .map(String::as_str)
            .filter(|column| written(column))
            .collect(),
        PolicyNode::Some { list, of } | PolicyNode::Every { list, of } => {
            let mut read = columns_read(list, patch);
            read.extend(stored_columns(of, patch));
            read
        }
        PolicyNode::Any(of) | PolicyNode::All(of) => of
            .iter()
            .flat_map(|each| stored_columns(each, patch))
            .collect(),
        PolicyNode::Not(of) => stored_columns(of, patch),
        PolicyNode::Allow
        | PolicyNode::Deny
        | PolicyNode::Role(_)
        | PolicyNode::ClaimIncludes { .. }
        | PolicyNode::PatchOnly(_)
        | PolicyNode::OuterRole { .. }
        | PolicyNode::RoleAt(_)
        | PolicyNode::Granted(_) => Vec::new(),
    }
}

/// The value a rule sees for a column that says whose a row is or what state it is in: the
/// stored row, and the incoming write only where no stored row has the column. A writer who puts
/// their own account in the column an `owner` rule reads is still judged against the account
/// that was there.
fn stored_cell<'a>(ctx: &PolicyContext<'a>, column: &str) -> Option<&'a CellValue> {
    // a stored null is no answer, and neither is it one to a write that has one (`??`)
    let held = ctx.row.and_then(|r| r.get(column));
    match held {
        None | Some(CellValue::Null) => ctx.patch.and_then(|p| p.get(column)).or(held),
        held => held,
    }
}

/// The value a rule sees for a column whose new value it checks: the incoming write first, then
/// the stored row.
fn written_cell<'a>(ctx: &PolicyContext<'a>, column: &str) -> Option<&'a CellValue> {
    ctx.patch
        .and_then(|p| p.get(column))
        .or_else(|| ctx.row.and_then(|r| r.get(column)))
}

/// Whether `have` satisfies `role(wanted)`: on a ladder, `wanted` or anyone above it; in a flat
/// set, exactly `wanted`. An unknown role on either side is never enough.
pub fn role_at_least(roles: &RoleSet, have: Option<&str>, wanted: &str) -> bool {
    let Some(have) = have else { return false };
    let position = |name: &str| roles.names.iter().position(|n| n == name);
    match (position(have), position(wanted)) {
        (Some(mine), Some(needed)) if roles.ordered => mine <= needed,
        (Some(mine), Some(needed)) => mine == needed,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ladder(names: &[&str]) -> RoleSet {
        RoleSet {
            names: names.iter().map(|s| (*s).to_owned()).collect(),
            ordered: true,
        }
    }

    #[test]
    fn a_replace_with_no_rule_of_its_own_resolves_as_update() {
        let mut rules = BTreeMap::new();
        rules.insert("$default".to_owned(), PolicyNode::Deny);
        rules.insert("write".to_owned(), PolicyNode::Role("member".into()));
        let block = AllowBlock::new(rules.clone()).unwrap();
        assert_eq!(block.resolve("replace"), &PolicyNode::Role("member".into()));
        assert_eq!(block.resolve("read"), &PolicyNode::Deny);
        rules.insert("replace".to_owned(), PolicyNode::Role("admin".into()));
        let block = AllowBlock::new(rules).unwrap();
        assert_eq!(block.resolve("replace"), &PolicyNode::Role("admin".into()));
        assert_eq!(block.resolve("update"), &PolicyNode::Role("member".into()));
        assert!(AllowBlock::new(BTreeMap::new()).is_none());
    }

    #[test]
    fn a_ladder_admits_seniors_and_a_flat_set_only_the_role() {
        let roles = ladder(&["admin", "member"]);
        assert!(role_at_least(&roles, Some("admin"), "member"));
        assert!(!role_at_least(&roles, Some("member"), "admin"));
        assert!(!role_at_least(&roles, Some("guest"), "member"));
        assert!(!role_at_least(&roles, None, "member"));
        let flat = RoleSet {
            ordered: false,
            ..roles
        };
        assert!(!role_at_least(&flat, Some("admin"), "member"));
        assert!(role_at_least(&flat, Some("member"), "member"));
    }

    fn asked<'a>(
        claims: &'a BTreeMap<String, JsonValue>,
        roles: &'a RoleSet,
        row: Option<&'a Row>,
        patch: Option<&'a Row>,
    ) -> PolicyContext<'a> {
        PolicyContext {
            grant: PolicyGrant {
                account: "ada",
                role: None,
                claims,
            },
            roles,
            row,
            patch,
            at: Some(1_000.0),
            to: None,
        }
    }

    fn rule(json: &str) -> PolicyNode {
        let value: serde_json::Value = serde_json::from_str(json).unwrap();
        fn core(value: &serde_json::Value) -> JsonValue {
            match value {
                serde_json::Value::Null => JsonValue::Null,
                serde_json::Value::Bool(b) => JsonValue::Bool(*b),
                serde_json::Value::Number(n) => JsonValue::Number(n.as_f64().unwrap()),
                serde_json::Value::String(s) => JsonValue::Text(s.clone()),
                serde_json::Value::Array(a) => JsonValue::Array(a.iter().map(core).collect()),
                serde_json::Value::Object(o) => {
                    JsonValue::Object(o.iter().map(|(k, v)| (k.clone(), core(v))).collect())
                }
            }
        }
        parse_rule(&core(&value), "").unwrap()
    }

    #[test]
    fn text_orders_by_code_point_and_not_by_utf16_unit() {
        // U+1F600 is the surrogate pair D83D DE00, which JavaScript's own `<` sorts below U+FF00
        let row: Row = [("t".to_owned(), CellValue::text("\u{1F600}"))].into();
        let (claims, roles) = (BTreeMap::new(), RoleSet::default());
        let ctx = asked(&claims, &roles, Some(&row), None);
        let above = PolicyNode::Compare {
            column: "t".into(),
            op: TestOp::Gt,
            value: CellValue::text("\u{FF00}"),
        };
        assert!(evaluate(&above, &ctx));
    }

    #[test]
    fn a_rule_that_fails_refuses_either_way_round() {
        let (claims, roles) = (BTreeMap::new(), RoleSet::default());
        let ctx = asked(&claims, &roles, None, None);
        // no row says who wrote it: neither "it is mine" nor "it is not mine"
        let mine = rule(
            r#"{"kind":"is","op":"eq","left":{"of":"row","column":"by"},"right":{"of":"user","name":"id"}}"#,
        );
        assert_eq!(truth(&mine, &ctx), None);
        assert!(!evaluate(&PolicyNode::Not(Box::new(mine.clone())), &ctx));
        // but a part that holds is enough for `any`, and one that does not is enough for `all`
        assert!(evaluate(
            &PolicyNode::Any(vec![mine.clone(), PolicyNode::Allow]),
            &ctx
        ));
        assert_eq!(
            truth(&PolicyNode::All(vec![mine, PolicyNode::Deny]), &ctx),
            Some(false)
        );
    }

    #[test]
    fn values_are_worked_out_as_the_typescript_works_them_out() {
        let row: Row = [
            ("net".to_owned(), CellValue::Number(3.0)),
            (
                "tags".to_owned(),
                CellValue::Array(vec![JsonValue::Text("a".into())]),
            ),
        ]
        .into();
        let patch: Row = [("net".to_owned(), CellValue::Number(4.0))].into();
        let (claims, roles) = (BTreeMap::new(), RoleSet::default());
        let ctx = asked(&claims, &roles, Some(&row), Some(&patch));
        for (json, said) in [
            (
                r#"{"kind":"is","op":"eq","left":{"of":"math","op":"add","left":{"of":"row","column":"net"},"right":{"of":"next","column":"net"}},"right":{"of":"const","value":7}}"#,
                Some(true),
            ),
            (
                r#"{"kind":"is","op":"gt","left":{"of":"math","op":"div","left":{"of":"const","value":1},"right":{"of":"const","value":0}},"right":{"of":"const","value":0}}"#,
                None,
            ),
            (
                r#"{"kind":"is","op":"isNull","left":{"of":"row","column":"gone"}}"#,
                Some(true),
            ),
            (
                r#"{"kind":"some","list":{"of":"row","column":"tags"},"of":{"kind":"is","op":"eq","left":{"of":"item","depth":0},"right":{"of":"const","value":"a"}}}"#,
                Some(true),
            ),
            (
                r#"{"kind":"every","list":{"of":"row","column":"net"},"of":{"kind":"allow"}}"#,
                None,
            ),
            (r#"{"kind":"changed","columns":["net"]}"#, Some(true)),
            (
                r#"{"kind":"is","op":"eq","left":{"of":"at"},"right":{"of":"const","value":1000}}"#,
                Some(true),
            ),
            (r#"{"kind":"roleAt","role":"admin"}"#, None),
        ] {
            assert_eq!(truth(&rule(json), &ctx), said, "{json}");
        }
    }

    #[test]
    fn a_policy_doc_parses_whole_or_not_at_all() {
        let rule = |kind: &str| {
            JsonValue::Object([("kind".to_owned(), JsonValue::Text(kind.to_owned()))].into())
        };
        let block = JsonValue::Object([("$default".to_owned(), rule("allow"))].into());
        let doc = JsonValue::Object([("notes".to_owned(), block.clone())].into());
        assert!(
            parse_policy_doc(&doc).unwrap()["notes"]
                .get("$default")
                .is_some()
        );
        let bad = JsonValue::Object(
            [(
                "notes".to_owned(),
                JsonValue::Object(
                    [
                        ("$default".to_owned(), rule("allow")),
                        ("insert".to_owned(), rule("teleport")),
                    ]
                    .into(),
                ),
            )]
            .into(),
        );
        assert_eq!(
            parse_policy_doc(&bad).unwrap_err().path,
            "notes.insert".to_owned()
        );
        let empty = JsonValue::Object([("notes".to_owned(), JsonValue::Object([].into()))].into());
        assert!(parse_policy_doc(&empty).is_err());
    }
}
