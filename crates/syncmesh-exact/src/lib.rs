//! Storage for a syncmesh device inside an Exact Rust data module.
//!
//! Exact gives a data module no database connection. The module asks the host to run SQL
//! (`exact_data::storage::request(op, args)` as an `Answer::Later`) and reads the reply on a
//! later turn (`storage::response(outcome)` in `parse`). So this crate holds no connection and
//! does no I/O: it writes the requests and reads the replies, and the app only carries them
//! between here and Exact. The app holds no SQL.
//!
//! ```text
//! let mut storage = Storage::new("app:/data/syncmesh.db");
//! storage.open()                      → Request: hand to storage::request(op, args)
//! storage.reply(storage::response(…)) → Opened::Ask(next request) … Opened::Ready(rows)
//! Device::open(rows, options)
//! storage.save(&batch.rows)           → Request (one transaction), then Device::persisted(ticket)
//! ```
//!
//! **Tables.** The device's own, declared once in `syncmesh_client::schema` and shared with the
//! rusqlite stores: events go to `sm_events`, the identity seed and the writer incarnation to
//! `sm_meta`. [`MIGRATIONS`] is the ordered list of steps; `sm_migrations` records the ones a
//! database has had, and `open` runs the missing ones in one transaction before it reads.
//!
//! **Bytes are base64 text here.** Exact's storage requests are JSON, which has no byte value,
//! so `core`, `sig` and the meta values are stored as base64 text. A database written through
//! this crate is read through this crate, not by the rusqlite stores.
//!
//! **Replies are bounded.** Exact refuses a reply over 16 MiB, so the log is read in pages of at
//! most [`PAGE_ROWS`] events and about [`PAGE_BYTES`] of text, always at least one event.

use std::fmt;

use serde_json::{Value, json};
use syncmesh_client::core::envelope::{decode_and_verify, envelope};
use syncmesh_client::host::{META_INCARNATION, META_SEED, Row, base64_decode, base64_encode};
use syncmesh_client::schema::{EVENTS_DDL, STATE_DDL, statements};

/// One storage request: `exact_data::storage::request(op, args)`.
#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    /// `"sqlite"` or `"sqlite.transaction"`.
    pub op: &'static str,
    pub args: Value,
}

/// One schema step. Steps only ever get added; a released step never changes.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub step: u32,
    pub name: &'static str,
    /// DDL texts, each one or more statements.
    pub ddl: &'static [&'static str],
}

/// Every step, in order.
pub const MIGRATIONS: &[Migration] = &[Migration {
    step: 1,
    name: "events_state_meta",
    ddl: &[EVENTS_DDL, STATE_DDL],
}];

/// At most this many events per read.
pub const PAGE_ROWS: u32 = 512;
/// A read stops adding events once their stored text passes this (a quarter of Exact's bound).
pub const PAGE_BYTES: u64 = 4 << 20;

const LEDGER_DDL: &str =
    "CREATE TABLE IF NOT EXISTS sm_migrations (step INTEGER PRIMARY KEY, name TEXT NOT NULL)";
const LEDGER_READ: &str = "SELECT step FROM sm_migrations ORDER BY step";
const LEDGER_ADD: &str = "INSERT INTO sm_migrations (step, name) VALUES (?, ?)";

/// A page of the log after a row id: up to `LIMIT` events, cut where their text passes the byte
/// budget, but never fewer than one. Parameters: after, limit, budget, after.
const EVENTS_PAGE: &str = "SELECT n, id, core, sig FROM (\
     SELECT n, id, core, sig, \
     SUM(COALESCE(length(core), 0) + COALESCE(length(sig), 0)) OVER (ORDER BY n) AS total \
     FROM (SELECT rowid AS n, id, core, sig FROM sm_events WHERE rowid > ? ORDER BY rowid LIMIT ?)\
     ) WHERE total <= ? OR n = (SELECT MIN(rowid) FROM sm_events WHERE rowid > ?) ORDER BY n";
const EVENTS_LAST: &str = "SELECT MAX(rowid) FROM sm_events";
const EVENT_ADD: &str = "INSERT OR IGNORE INTO sm_events \
     (id, peer, seq, hlc_ms, hlc_logical, partition, core, sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const META_READ: &str = "SELECT key, value FROM sm_meta WHERE key IN (?, ?)";
const META_PUT: &str = "INSERT INTO sm_meta (key, value) VALUES (?, ?) \
     ON CONFLICT(key) DO UPDATE SET value = excluded.value";

/// What went wrong. The database is left as it was: migrations and saves are transactions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageError {
    /// The host could not run the request; its message.
    Host(String),
    /// The reply is not the shape Exact documents.
    Reply(String),
    /// The database has had a step this build does not know: a newer build wrote it.
    Newer { found: u32, known: u32 },
    /// A stored row does not decode. The log is not skipped past: a missing event would move
    /// every cursor beyond something nobody folded.
    Corrupt(String),
    /// A row the device handed over is not one this storage keeps.
    BadRow(String),
    /// `reply` without an `open` in progress.
    NotOpening,
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StorageError::Host(m) => write!(f, "storage: {m}"),
            StorageError::Reply(m) => write!(f, "storage reply: {m}"),
            StorageError::Newer { found, known } => write!(
                f,
                "the database is at schema step {found}; this build knows up to {known}"
            ),
            StorageError::Corrupt(m) => write!(f, "stored row: {m}"),
            StorageError::BadRow(m) => write!(f, "row to save: {m}"),
            StorageError::NotOpening => write!(f, "no open is in progress"),
        }
    }
}

impl std::error::Error for StorageError {}

/// The next thing an open needs.
#[derive(Debug, Clone, PartialEq)]
pub enum Opened {
    /// Send this, then call [`Storage::reply`] with its reply.
    Ask(Request),
    /// Everything the database holds, for `Device::open`.
    Ready(Vec<Row>),
}

#[derive(Debug)]
enum Phase {
    Closed,
    /// Asked which steps the database has had.
    Ledger,
    /// Running the missing steps.
    Migrating,
    /// Reading the log, a page at a time.
    Reading {
        after: i64,
        rows: Vec<Row>,
    },
    Open,
}

/// The device's database in an Exact app.
#[derive(Debug)]
pub struct Storage {
    path: String,
    phase: Phase,
    page_rows: u32,
    page_bytes: u64,
}

impl Storage {
    /// `path` is an Exact app path, such as `app:/data/syncmesh.db`.
    pub fn new(path: impl Into<String>) -> Storage {
        Storage {
            path: path.into(),
            phase: Phase::Closed,
            page_rows: PAGE_ROWS,
            page_bytes: PAGE_BYTES,
        }
    }

    /// Smaller pages, for tests and for hosts with a tighter bound.
    pub fn with_page(mut self, rows: u32, bytes: u64) -> Storage {
        self.page_rows = rows.max(1);
        // a JSON number: kept well inside what every host reads as an integer
        self.page_bytes = bytes.min(1 << 50);
        self
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    /// The line the data source's `grants()` needs for this database.
    pub fn grant(&self) -> String {
        format!("sqlite.open {}", self.path)
    }

    /// The database was read and the device may be opened and saved.
    pub fn is_open(&self) -> bool {
        matches!(self.phase, Phase::Open)
    }

    /// Starts an open: the first request. Its reply, and each later one, goes to [`Storage::reply`].
    pub fn open(&mut self) -> Request {
        self.phase = Phase::Ledger;
        self.request(
            "sqlite",
            vec![
                execute(LEDGER_DDL, json!([])),
                query(LEDGER_READ, json!([])),
            ],
        )
    }

    /// Takes the reply to the last request of an open (`storage::response(outcome)`).
    pub fn reply(&mut self, reply: Result<Value, String>) -> Result<Opened, StorageError> {
        let phase = std::mem::replace(&mut self.phase, Phase::Closed);
        let reply = reply.map_err(StorageError::Host)?;
        match phase {
            Phase::Ledger => {
                let had = applied(&reply)?;
                let known = MIGRATIONS.last().map(|m| m.step).unwrap_or(0);
                if let Some(found) = had.iter().copied().find(|s| *s > known) {
                    return Err(StorageError::Newer { found, known });
                }
                let missing: Vec<&Migration> = MIGRATIONS
                    .iter()
                    .filter(|m| !had.contains(&m.step))
                    .collect();
                if missing.is_empty() {
                    return Ok(Opened::Ask(self.read(0, Vec::new())));
                }
                let mut commands = Vec::new();
                for m in missing {
                    for ddl in m.ddl {
                        commands.extend(statements(ddl).map(|s| execute(s, json!([]))));
                    }
                    commands.push(execute(LEDGER_ADD, json!([m.step, m.name])));
                }
                self.phase = Phase::Migrating;
                Ok(Opened::Ask(self.request("sqlite.transaction", commands)))
            }
            Phase::Migrating => Ok(Opened::Ask(self.read(0, Vec::new()))),
            Phase::Reading { after, mut rows } => {
                let page = result_rows(&reply, 0)?;
                let mut last = after;
                for r in page {
                    last = integer(cell(r, 0)?)?
                        .ok_or_else(|| StorageError::Reply("an event has no row id".into()))?;
                    rows.push(event_row(r)?);
                }
                let end = integer(cell(first(result_rows(&reply, 1)?)?, 0)?)?.unwrap_or(0);
                if after == 0 {
                    for r in result_rows(&reply, 2)? {
                        let key = text(cell(r, 0)?)?;
                        let bytes = base64_decode(text(cell(r, 1)?)?).ok_or_else(|| {
                            StorageError::Corrupt(format!("meta `{key}` is not base64"))
                        })?;
                        rows.push(Row::meta(key, &bytes));
                    }
                }
                if page.is_empty() || last >= end {
                    self.phase = Phase::Open;
                    return Ok(Opened::Ready(rows));
                }
                Ok(Opened::Ask(self.read(last, rows)))
            }
            Phase::Closed | Phase::Open => Err(StorageError::NotOpening),
        }
    }

    /// One transaction that keeps `rows`: what `Output.persist` holds. When its reply is not an
    /// error, tell the device with `Device::persisted(ticket)`.
    pub fn save(&self, rows: &[Row]) -> Result<Request, StorageError> {
        let mut commands = Vec::with_capacity(rows.len());
        for row in rows {
            match row.kind.as_str() {
                "event" => {
                    let v = decode_and_verify(&row.bytes)
                        .map_err(|e| StorageError::BadRow(format!("event `{}`: {e:?}", row.key)))?;
                    let e = &v.event;
                    commands.push(execute(
                        EVENT_ADD,
                        json!([
                            e.id(),
                            e.peer_id.as_str(),
                            e.seq_num.get(),
                            e.hlc.ms,
                            e.hlc.logical,
                            e.partition.as_ref().map(|p| p.as_str()),
                            base64_encode(&v.core),
                            base64_encode(&v.sig),
                        ]),
                    ));
                }
                "meta" => commands.push(execute(
                    META_PUT,
                    json!([row.key, base64_encode(&row.bytes)]),
                )),
                other => {
                    return Err(StorageError::BadRow(format!("unknown kind `{other}`")));
                }
            }
        }
        Ok(self.request("sqlite.transaction", commands))
    }

    fn read(&mut self, after: i64, rows: Vec<Row>) -> Request {
        let mut commands = vec![
            query(
                EVENTS_PAGE,
                json!([after, self.page_rows, self.page_bytes, after]),
            ),
            query(EVENTS_LAST, json!([])),
        ];
        if after == 0 {
            commands.push(query(META_READ, json!([META_SEED, META_INCARNATION])));
        }
        self.phase = Phase::Reading { after, rows };
        self.request("sqlite", commands)
    }

    fn request(&self, op: &'static str, commands: Vec<Value>) -> Request {
        Request {
            op,
            args: json!({ "path": self.path, "commands": commands }),
        }
    }
}

fn execute(sql: &str, params: Value) -> Value {
    json!({ "kind": "execute", "sql": sql, "params": params })
}

fn query(sql: &str, params: Value) -> Value {
    json!({ "kind": "query", "sql": sql, "params": params })
}

/// The steps `sm_migrations` lists.
fn applied(reply: &Value) -> Result<Vec<u32>, StorageError> {
    result_rows(reply, 1)?
        .iter()
        .map(|r| {
            integer(cell(r, 0)?)?
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| StorageError::Reply("a migration step is not a number".into()))
        })
        .collect()
}

/// `(n, id, core, sig)` back to the row the device takes.
fn event_row(r: &Value) -> Result<Row, StorageError> {
    let id = text(cell(r, 1)?)?;
    let bytes = |i: usize, what: &str| {
        base64_decode(text(cell(r, i)?)?)
            .ok_or_else(|| StorageError::Corrupt(format!("event `{id}`: {what} is not base64")))
    };
    Ok(Row {
        kind: "event".into(),
        key: id.to_owned(),
        bytes: envelope(&bytes(2, "core")?, &bytes(3, "sig")?),
    })
}

/// The rows of the `index`th result, which must be a query's.
fn result_rows(reply: &Value, index: usize) -> Result<&[Value], StorageError> {
    reply
        .get(index)
        .and_then(|r| r.get("rows"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| StorageError::Reply(format!("result {index} has no rows")))
}

fn first(rows: &[Value]) -> Result<&Value, StorageError> {
    rows.first()
        .ok_or_else(|| StorageError::Reply("a one-row query answered no row".into()))
}

fn cell(row: &Value, index: usize) -> Result<&Value, StorageError> {
    row.get(index)
        .ok_or_else(|| StorageError::Reply(format!("a row has no column {index}")))
}

/// Text is a string; a host may also wrap it as `{"text": "…"}`.
fn text(v: &Value) -> Result<&str, StorageError> {
    v.as_str()
        .or_else(|| v.get("text").and_then(Value::as_str))
        .ok_or_else(|| StorageError::Reply(format!("expected text, got {v}")))
}

/// An integer is `{"integer": "7"}` (Exact answers them as text, they may pass 2^53), a plain
/// number from a host that sends one, or null.
fn integer(v: &Value) -> Result<Option<i64>, StorageError> {
    if v.is_null() {
        return Ok(None);
    }
    v.get("integer")
        .and_then(Value::as_str)
        .and_then(|s| s.parse().ok())
        .or_else(|| v.as_i64())
        .map(Some)
        .ok_or_else(|| StorageError::Reply(format!("expected an integer, got {v}")))
}
