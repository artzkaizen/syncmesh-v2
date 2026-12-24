//! What is true of every row, whoever writes it (`engine/src/row-check.ts`): a table's `check`,
//! what its file columns take, and which deletes go with another row's.

use std::collections::BTreeMap;

use syncmesh_core::event::Change;
use syncmesh_core::policy::{PolicyContext, PolicyGrant, RoleSet, evaluate, stored_columns};
use syncmesh_core::record::{CellValue, JsonValue, Row, js_number};

use crate::manifest::{FileRules, TableDef};

/// The cells a change writes; `None` for one that sets none.
fn written(change: &Change) -> Option<&Row> {
    match change {
        Change::Insert { row, .. } => Some(row),
        Change::Update { patch, .. } => Some(patch),
        _ => None,
    }
}

/// A file as a row holds it, as far as a rule reads it.
struct FileRef<'a> {
    size: f64,
    media: &'a str,
}

/// What a cell holds, where it is a file (`readFileRef`).
fn read_file(value: &CellValue) -> Option<FileRef<'_>> {
    let cell = value.as_object()?;
    let text = |name: &str| match cell.get(name) {
        Some(JsonValue::Text(text)) => Some(text.as_str()),
        _ => None,
    };
    let hash = text("hash")?;
    let hashed = hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let size = match cell.get("size") {
        Some(JsonValue::Number(n)) => *n,
        _ => return None,
    };
    let counted = size >= 0.0 && size.fract() == 0.0 && size <= 9_007_199_254_740_991.0;
    (hashed && counted).then_some(FileRef {
        size,
        media: text("type")?,
    })
}

/// Whether a list of media types takes one: `image/*` takes `image/png`.
fn accepts_type(accept: &[String], media: &str) -> bool {
    let media = media.to_lowercase();
    let bare = media.split(';').next().unwrap_or("");
    accept.iter().any(|each| {
        let wanted = each.to_lowercase();
        match wanted.strip_suffix('*').filter(|_| wanted.ends_with("/*")) {
            Some(family) => bare.starts_with(family),
            None => bare == wanted,
        }
    })
}

fn takes_file(rules: &FileRules, value: &CellValue) -> bool {
    read_file(value).is_some_and(|file| {
        rules.max_bytes.is_none_or(|max| file.size <= max)
            && rules
                .accept
                .as_ref()
                .is_none_or(|accept| accepts_type(accept, file.media))
    })
}

const NO_ROLES: &RoleSet = &RoleSet {
    names: Vec::new(),
    ordered: true,
};

/// Whether a row still satisfies its table's `check`, and its file columns hold what they take,
/// once a change is in it. A delete leaves no row to be true of, and what a document says is not
/// a rule's to read.
pub(crate) fn satisfies_check(
    entry: &TableDef,
    change: &Change,
    row: Option<&Row>,
    at_ms: Option<i64>,
) -> bool {
    let Some(patch) = written(change) else {
        return true;
    };
    let fits = entry.files.iter().all(|(column, rules)| {
        patch
            .get(column)
            .filter(|value| **value != CellValue::Null)
            .is_none_or(|value| takes_file(rules, value))
    });
    let Some(check) = entry.check.as_ref().filter(|_| fits) else {
        return fits;
    };
    // a check is about the row alone: it is handed nobody
    let claims = BTreeMap::new();
    let ctx = PolicyContext {
        grant: PolicyGrant {
            account: "",
            role: None,
            claims: &claims,
        },
        roles: NO_ROLES,
        row,
        patch: Some(patch),
        at: at_ms.map(|ms| ms as f64),
        to: None,
    };
    evaluate(check, &ctx)
}

/// The stored columns a table's check reads beside the ones a change writes.
pub(crate) fn checked_columns<'a>(entry: &'a TableDef, change: &Change) -> Vec<&'a str> {
    match (&entry.check, written(change)) {
        (Some(check), Some(patch)) => stored_columns(check, Some(patch)),
        _ => Vec::new(),
    }
}

/// Whether a change deletes a row because the row it belongs with goes in the same write
/// (`engine/src/follows.ts`): whoever may delete a page deletes its blocks with it, whoever
/// wrote them. A row this device does not hold is believed of a write that takes such a parent
/// away: there is nothing here for it to remove.
pub(crate) fn goes_with_parent(
    entry: &TableDef,
    change: &Change,
    changes: &[Change],
    row: Option<&Row>,
) -> bool {
    let (Some(follows), Change::Delete { .. }) = (&entry.follows, change) else {
        return false;
    };
    let parent = match row.map(|row| row.get(&follows.column)) {
        None => None,
        Some(Some(CellValue::Text(parent))) => Some(parent.clone()),
        Some(Some(CellValue::Number(parent))) => Some(js_number(*parent)),
        // it belongs with no row, so none takes it away
        Some(_) => return false,
    };
    changes.iter().any(|each| {
        matches!(each, Change::Delete { table, key }
            if *table == follows.table && parent.as_ref().is_none_or(|parent| parent == key))
    })
}
