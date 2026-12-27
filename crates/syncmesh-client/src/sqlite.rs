//! The stores an app ships (`storage/src/event-store.ts`, `state-store.ts`): the log, the folded
//! rows and a blob shelf, each over one `rusqlite` connection. A port of the *contract* in
//! [`crate::store`], not of the SQL — the TypeScript's tables carry an attached-database dialect
//! and a compaction this crate has no writes for, so the shape here is the smaller one a Rust
//! device needs today (its `local` scope a column of the log, its floor a field of the stored
//! coverage), namespaced `sm_` so it can share a file with an app's own tables.
//!
//! One connection per store, and two connections when the two stores share a file: SQLite's
//! writer lock serialises them and WAL lets a read run under a write. A host that wants the log
//! and the rows to land in one transaction puts both behind one connection later; for now the
//! engine appends first and commits state second, so a crash between the two costs a replay of
//! the log above the coverage, never a row (see `Engine::open`).
//!
//! Every `rusqlite::Error` becomes a [`StoreError`] with the statement's name in it. Nothing here
//! unwraps I/O; what the database holds is foreign bytes as far as the decoders are concerned.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use syncmesh_core::event::{PeerId, RowKey, SeqNum, TableName};
use syncmesh_core::hlc::Hlc;
use syncmesh_core::record_codec::{decode_record, encode_record};
use syncmesh_core::stamp::Stamp;
use syncmesh_core::state::State;
use syncmesh_core::{decode_event_core, encode_event_core};

use std::collections::BTreeMap;

use syncmesh_core::doc::Id16;

use crate::coverage::higher_floor;
use crate::doc_log::{
    DocAddress, DocEntryState, DocHead, DocHeadMode, DocLogEntry, DocSnapshot, DocStore,
};
use crate::schema::{EVENTS_DDL, STATE_DDL};
use crate::store::{Coverage, Cursors, EventStore, RowWrite, StateStore, StoreError, StoredEvent};

/// The one key `sm_meta` holds today.
const COVERAGE_KEY: &str = "coverage";

/// A five-second wait on the writer lock, because two connections to one file is the normal case
/// here and a `SQLITE_BUSY` surfacing as a failed commit would make the engine report a store
/// fault for what is only the other store finishing its transaction.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

fn failed(what: &'static str) -> impl Fn(rusqlite::Error) -> StoreError {
    move |e| StoreError::new(format!("{what} failed: {e}"))
}

/// Opens a file database in WAL mode, creating it when absent.
fn open_file(path: &Path) -> Result<Connection, StoreError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).map_err(failed("open"))?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(failed("busy_timeout"))?;
    // WAL is a property of the file and persists; setting it again on an open is a no-op
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(failed("journal_mode"))?;
    Ok(conn)
}

fn open_memory() -> Result<Connection, StoreError> {
    Connection::open_in_memory().map_err(failed("open"))
}

/// The log and the rows over two connections to one file: what an app opens at boot.
pub fn open_stores(path: &Path) -> Result<(SqliteEventStore, SqliteStateStore), StoreError> {
    Ok((SqliteEventStore::open(path)?, SqliteStateStore::open(path)?))
}

/// Both stores in memory, each its own database: what a test opens.
pub fn open_in_memory() -> Result<(SqliteEventStore, SqliteStateStore), StoreError> {
    Ok((
        SqliteEventStore::open_in_memory()?,
        SqliteStateStore::open_in_memory()?,
    ))
}

// --- the log ---------------------------------------------------------------------------------

/// The key `sm_log_meta` keeps the installed floor under (`EventStore::installed_below`), as a JSON
/// list of `[peer, seq]` pairs — the TypeScript logs' `installed` value. No row is no floor.
const INSTALLED_KEY: &str = "installed";

/// The installed floor as `sm_log_meta` holds it.
fn installed_json(floor: &Cursors) -> String {
    serde_json::Value::Array(
        floor
            .iter()
            .map(|(peer, seq)| serde_json::json!([peer.as_str(), seq.get()]))
            .collect(),
    )
    .to_string()
}

/// Reads [`installed_json`] back; anything else is a store fault, never an empty floor.
fn installed_from_json(text: &str) -> Result<Cursors, StoreError> {
    let unreadable = || StoreError::new("the installed floor is not a list of (peer, seq)");
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| unreadable())?;
    let entries = value.as_array().ok_or_else(unreadable)?;
    entries
        .iter()
        .map(|entry| {
            let (Some(peer), Some(seq)) = (
                entry.get(0).and_then(serde_json::Value::as_str),
                entry.get(1).and_then(serde_json::Value::as_u64),
            ) else {
                return Err(unreadable());
            };
            let peer = PeerId::parse(peer).map_err(|_| unreadable())?;
            let seq = SeqNum::parse(seq).ok_or_else(unreadable)?;
            Ok((peer, seq))
        })
        .collect()
}

/// The installed floor inside whatever transaction `conn` is in.
fn read_installed(conn: &Connection) -> Result<Cursors, StoreError> {
    let text: Option<String> = conn
        .query_row(
            "SELECT value FROM sm_log_meta WHERE key = ?1",
            params![INSTALLED_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(failed("installed_below"))?;
    text.map_or_else(|| Ok(Cursors::new()), |text| installed_from_json(&text))
}

/// A log written before local-only writes existed has no `local` column; every row in it is
/// synced, which is what the column's default says.
fn add_local_column(conn: &Connection) -> Result<(), StoreError> {
    let has: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('sm_events') WHERE name = 'local'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .map_err(failed("migrate"))?;
    if has {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE sm_events ADD COLUMN local INTEGER NOT NULL DEFAULT 0")
        .map_err(failed("migrate"))
}

/// The append-only log in SQLite. Idempotent by event id at the statement (`INSERT OR IGNORE`),
/// so a re-arrival that slipped past the engine's `has` still lands once.
///
/// `core` holds the bytes the author's signature covers, never a re-encode of what this build
/// could read: the decoder drops keys it has no name for, and forwarding a re-encode would send
/// bytes the signature does not cover. An entry that arrives with no core — the type allows it,
/// though every write this crate makes carries one — is stored as `encode_event_core` of the
/// event with `sig` NULL, and such a row can never be forwarded: `StoredEvent::envelope` answers
/// `None` without a signature, and nobody but the author can mint one.
pub struct SqliteEventStore {
    conn: Connection,
    event_keys: Option<syncmesh_core::sealing::EventKeys>,
}

impl std::fmt::Debug for SqliteEventStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteEventStore").finish_non_exhaustive()
    }
}

impl SqliteEventStore {
    pub fn open(path: &Path) -> Result<SqliteEventStore, StoreError> {
        SqliteEventStore::over(open_file(path)?)
    }

    pub fn open_in_memory() -> Result<SqliteEventStore, StoreError> {
        SqliteEventStore::over(open_memory()?)
    }

    fn over(conn: Connection) -> Result<SqliteEventStore, StoreError> {
        conn.execute_batch(EVENTS_DDL).map_err(failed("migrate"))?;
        add_local_column(&conn)?;
        Ok(SqliteEventStore {
            conn,
            event_keys: None,
        })
    }

    /// Restore the authorized epoch history before replaying a sealed device log.
    pub fn with_event_keys(mut self, keys: syncmesh_core::sealing::EventKeys) -> Self {
        self.event_keys = Some(keys);
        self
    }

    /// How many events the log holds.
    pub fn len(&self) -> Result<usize, StoreError> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM sm_events", [], |r| r.get(0))
            .map_err(failed("count"))?;
        Ok(usize::try_from(n).unwrap_or(0))
    }

    pub fn is_empty(&self) -> Result<bool, StoreError> {
        Ok(self.len()? == 0)
    }

    fn last(&self, peer: &PeerId, local: bool) -> Result<Option<SeqNum>, StoreError> {
        let max: Option<i64> = self
            .conn
            .query_row(
                "SELECT MAX(seq) FROM sm_events WHERE peer = ?1 AND local = ?2",
                params![peer.as_str(), i64::from(local)],
                |r| r.get(0),
            )
            .map_err(failed("last_seq"))?;
        max.map(seq_from_sql).transpose()
    }

    fn select(&self, sql: &str, floor: Option<&str>) -> Result<Vec<StoredEvent>, StoreError> {
        let mut statement = self.conn.prepare_cached(sql).map_err(failed("prepare"))?;
        let rows = match floor {
            Some(floor) => statement.query(params![floor]),
            None => statement.query([]),
        }
        .map_err(failed("query"))?;
        rows.and_then(|row| {
            Ok((
                row.get::<_, Vec<u8>>(0)?,
                row.get::<_, Option<Vec<u8>>>(1)?,
                row.get::<_, i64>(2)? != 0,
            ))
        })
        .map(|row| {
            row.map_err(failed("read"))
                .and_then(|(c, s, local)| decode_stored(c, s, local, self.event_keys.as_ref()))
        })
        .collect()
    }
}

/// Appends one entry inside whatever transaction `conn` is in.
fn insert_event(conn: &Connection, entry: &StoredEvent) -> Result<(), StoreError> {
    let event = &entry.event;
    let core = match &entry.core {
        Some(core) => core.clone(),
        None => encode_event_core(event),
    };
    conn.execute(
        "INSERT OR IGNORE INTO sm_events
             (id, peer, seq, hlc_ms, hlc_logical, partition, core, sig, local)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            entry.id(),
            event.peer_id.as_str(),
            seq_to_sql(event.seq_num),
            event.hlc.ms,
            i64::from(event.hlc.logical),
            event.partition.as_ref().map(|p| p.as_str()),
            core,
            entry.sig.as_deref(),
            i64::from(entry.local),
        ],
    )
    .map_err(failed("append"))?;
    Ok(())
}

/// A `(core, sig)` row back to the entry that was stored. The core comes back as the entry's
/// `core`, which is what a relay forwards; a row that decodes no longer is a store fault, because
/// a log that skips rows would move every cursor past events nobody folded.
fn decode_stored(
    core: Vec<u8>,
    sig: Option<Vec<u8>>,
    local: bool,
    keys: Option<&syncmesh_core::sealing::EventKeys>,
) -> Result<StoredEvent, StoreError> {
    let event = decode_event_core(&core)
        .map_err(|e| StoreError::new(format!("stored event does not decode: {e}")))?;
    let event = match keys {
        Some(keys) if event.sealed => {
            let signature = sig
                .as_deref()
                .ok_or_else(|| StoreError::new("unsigned sealed core"))?;
            if !syncmesh_core::identity::verify(&core, signature, &event.peer_id.key_bytes()) {
                return Err(StoreError::new("invalid sealed core signature"));
            }
            keys.open(&event, &core)
                .map_err(|e| StoreError::new(e.to_string()))?
        }
        _ => event,
    };
    // a local-only write was never signed, and its core is kept only so the log can read it back
    Ok(StoredEvent {
        event,
        core: (!local).then_some(core),
        sig,
        local,
    })
}

/// A `SeqNum` is at most `MAX_SAFE_INTEGER`, which is well inside an `i64` column.
fn seq_to_sql(seq: SeqNum) -> i64 {
    i64::try_from(seq.get()).unwrap_or(i64::MAX)
}

fn seq_from_sql(n: i64) -> Result<SeqNum, StoreError> {
    u64::try_from(n)
        .ok()
        .and_then(SeqNum::parse)
        .ok_or_else(|| StoreError::new(format!("stored sequence {n} is not a sequence number")))
}

/// The cursors as the JSON object `json_each` walks: `{"<peer>": seq}`, so one statement answers
/// `all_since` for any number of authors without a query built from string parts.
fn floor_json(cursors: &Cursors) -> String {
    let object: serde_json::Map<String, serde_json::Value> = cursors
        .iter()
        .map(|(peer, seq)| (peer.as_str().to_owned(), serde_json::Value::from(seq.get())))
        .collect();
    serde_json::Value::Object(object).to_string()
}

impl EventStore for SqliteEventStore {
    fn append(&mut self, entry: &StoredEvent) -> Result<(), StoreError> {
        insert_event(&self.conn, entry)
    }

    fn append_batch(&mut self, entries: &[StoredEvent]) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        for entry in entries {
            insert_event(&tx, entry)?;
        }
        tx.commit().map_err(failed("commit"))
    }

    fn replace(&mut self, entry: &StoredEvent) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        tx.execute("DELETE FROM sm_events WHERE id = ?1", params![entry.id()])
            .map_err(failed("replace"))?;
        insert_event(&tx, entry)?;
        tx.commit().map_err(failed("commit"))
    }

    fn has(&self, id: &str) -> Result<bool, StoreError> {
        self.conn
            .query_row("SELECT 1 FROM sm_events WHERE id = ?1", params![id], |_| {
                Ok(())
            })
            .optional()
            .map(|found| found.is_some())
            .map_err(failed("has"))
    }

    fn all(&self) -> Result<Vec<StoredEvent>, StoreError> {
        self.select(
            "SELECT core, sig, local FROM sm_events ORDER BY peer, local, seq",
            None,
        )
    }

    fn stamped(&self, stamps: &[Stamp]) -> Result<Vec<StoredEvent>, StoreError> {
        let named = serde_json::Value::Array(
            stamps
                .iter()
                .map(|s| serde_json::json!([s.hlc.ms, s.hlc.logical, s.peer.as_str()]))
                .collect(),
        );
        self.select(
            "SELECT e.core, e.sig, e.local FROM json_each(?1) AS h
             JOIN sm_events AS e ON e.hlc_ms = json_extract(h.value, '$[0]')
               AND e.hlc_logical = json_extract(h.value, '$[1]')
               AND e.peer = json_extract(h.value, '$[2]') AND e.local = 0",
            Some(&named.to_string()),
        )
    }

    fn all_since(&self, cursors: &Cursors) -> Result<Vec<StoredEvent>, StoreError> {
        self.select(
            "SELECT core, sig, local FROM sm_events
             WHERE local = 0
               AND seq > COALESCE((SELECT value FROM json_each(?1) WHERE key = sm_events.peer), 0)
             ORDER BY peer, seq",
            Some(&floor_json(cursors)),
        )
    }

    fn local_since(&self, cursors: &Cursors) -> Result<Vec<StoredEvent>, StoreError> {
        self.select(
            "SELECT core, sig, local FROM sm_events
             WHERE local = 1
               AND seq > COALESCE((SELECT value FROM json_each(?1) WHERE key = sm_events.peer), 0)
             ORDER BY peer, seq",
            Some(&floor_json(cursors)),
        )
    }

    fn last_seq(&self, peer: &PeerId) -> Result<Option<SeqNum>, StoreError> {
        self.last(peer, false)
    }

    fn last_local_seq(&self, peer: &PeerId) -> Result<Option<SeqNum>, StoreError> {
        self.last(peer, true)
    }

    fn max_hlc(&self) -> Result<Option<Hlc>, StoreError> {
        let top: Option<(i64, i64)> = self
            .conn
            .query_row(
                "SELECT hlc_ms, hlc_logical FROM sm_events
                 ORDER BY hlc_ms DESC, hlc_logical DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(failed("max_hlc"))?;
        top.map(|(ms, logical)| {
            let logical = u32::try_from(logical).map_err(|_| {
                StoreError::new(format!("stored logical counter {logical} is not a counter"))
            })?;
            Ok(Hlc::new(ms, logical))
        })
        .transpose()
    }

    fn installed_below(&self) -> Result<Cursors, StoreError> {
        read_installed(&self.conn)
    }

    /// Reads, raises and writes the floor in one immediate transaction, so two installs at once
    /// both land.
    fn record_installed(&mut self, floor: &Cursors) -> Result<(), StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(failed("begin"))?;
        let raised = higher_floor(&read_installed(&tx)?, floor);
        tx.execute(
            "INSERT OR REPLACE INTO sm_log_meta (key, value) VALUES (?1, ?2)",
            params![INSTALLED_KEY, installed_json(&raised)],
        )
        .map_err(failed("record_installed"))?;
        tx.commit().map_err(failed("commit"))
    }
}

// --- the rows --------------------------------------------------------------------------------

/// The folded rows in SQLite: one record blob per `(table, key)` in the record codec's shape, and
/// the coverage they reflect as one JSON value in `sm_meta` —
/// `{"synced":{"<peer>":seq,…},"local":{…},"scope":"…"|null,"floor":{…}}` (a coverage written
/// before the floor existed reads as having none). Rows and coverage land in one
/// transaction, because a coverage that survived a commit its rows did not (or the other way
/// round) is the mismatch D23 exists to prevent.
pub struct SqliteStateStore {
    conn: Connection,
}

impl std::fmt::Debug for SqliteStateStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteStateStore").finish_non_exhaustive()
    }
}

impl SqliteStateStore {
    pub fn open(path: &Path) -> Result<SqliteStateStore, StoreError> {
        SqliteStateStore::over(open_file(path)?)
    }

    pub fn open_in_memory() -> Result<SqliteStateStore, StoreError> {
        SqliteStateStore::over(open_memory()?)
    }

    fn over(conn: Connection) -> Result<SqliteStateStore, StoreError> {
        conn.execute_batch(STATE_DDL).map_err(failed("migrate"))?;
        Ok(SqliteStateStore { conn })
    }
}

/// The coverage as `sm_meta` holds it.
fn coverage_json(coverage: &Coverage) -> String {
    let cursors = |c: &Cursors| -> serde_json::Value {
        serde_json::Value::Object(
            c.iter()
                .map(|(peer, seq)| (peer.as_str().to_owned(), serde_json::Value::from(seq.get())))
                .collect(),
        )
    };
    serde_json::json!({
        "synced": cursors(&coverage.synced),
        "local": cursors(&coverage.local),
        "scope": coverage.scope,
        "floor": cursors(&coverage.floor),
    })
    .to_string()
}

/// A coverage back from its JSON; a peer or a sequence that is not one is a store fault, because
/// a cursor this build cannot read is a cursor it cannot ask a question with.
fn coverage_from_json(text: &str) -> Result<Coverage, StoreError> {
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| StoreError::new(format!("stored coverage is not JSON: {e}")))?;
    let cursors = |name: &str| -> Result<Cursors, StoreError> {
        let mut out = Cursors::new();
        let Some(object) = value.get(name) else {
            return Ok(out);
        };
        let Some(object) = object.as_object() else {
            return Err(StoreError::new(format!(
                "stored coverage `{name}` is not an object"
            )));
        };
        for (peer, seq) in object {
            let peer = PeerId::parse(peer)
                .map_err(|e| StoreError::new(format!("stored coverage names a bad peer: {e}")))?;
            let seq = seq.as_u64().and_then(SeqNum::parse).ok_or_else(|| {
                StoreError::new(format!("stored coverage holds a bad sequence: {seq}"))
            })?;
            out.insert(peer, seq);
        }
        Ok(out)
    };
    let scope = match value.get("scope") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        Some(other) => {
            return Err(StoreError::new(format!(
                "stored coverage scope is not text: {other}"
            )));
        }
    };
    Ok(Coverage {
        synced: cursors("synced")?,
        local: cursors("local")?,
        scope,
        floor: cursors("floor")?,
    })
}

impl StateStore for SqliteStateStore {
    fn is_empty(&self) -> Result<bool, StoreError> {
        let coverage = self.load_coverage()?;
        Ok(coverage.synced.is_empty() && coverage.local.is_empty())
    }

    fn load_all(&self) -> Result<State, StoreError> {
        let mut statement = self
            .conn
            .prepare_cached("SELECT tbl, key, record FROM sm_state ORDER BY tbl, key")
            .map_err(failed("prepare"))?;
        let rows = statement.query([]).map_err(failed("load_all"))?;
        let mut state = State::new();
        let rows = rows.and_then(|row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        });
        for row in rows {
            let (table, key, bytes) = row.map_err(failed("read"))?;
            let record = decode_record(&bytes).map_err(|e| {
                StoreError::new(format!("stored row {table}/{key} does not decode: {e}"))
            })?;
            state.tables.entry(table).or_default().insert(key, record);
        }
        Ok(state)
    }

    fn load_coverage(&self) -> Result<Coverage, StoreError> {
        let text: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM sm_meta WHERE key = ?1",
                params![COVERAGE_KEY],
                |r| r.get(0),
            )
            .optional()
            .map_err(failed("load_coverage"))?;
        text.as_deref()
            .map_or(Ok(Coverage::default()), coverage_from_json)
    }

    fn commit(&mut self, rows: &[RowWrite], coverage: &Coverage) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        for row in rows {
            tx.execute(
                "INSERT INTO sm_state (tbl, key, record) VALUES (?1, ?2, ?3)
                 ON CONFLICT (tbl, key) DO UPDATE SET record = excluded.record",
                params![row.table, row.key, encode_record(&row.record)],
            )
            .map_err(failed("commit row"))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO sm_meta (key, value) VALUES (?1, ?2)",
            params![COVERAGE_KEY, coverage_json(coverage)],
        )
        .map_err(failed("commit coverage"))?;
        tx.commit().map_err(failed("commit"))
    }

    fn remove(&mut self, rows: &[(TableName, RowKey)]) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        for (table, key) in rows {
            tx.execute(
                "DELETE FROM sm_state WHERE tbl = ?1 AND key = ?2",
                params![table, key],
            )
            .map_err(failed("remove row"))?;
        }
        tx.commit().map_err(failed("commit"))
    }

    fn clear(&mut self) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        tx.execute("DELETE FROM sm_state", [])
            .map_err(failed("clear rows"))?;
        tx.execute("DELETE FROM sm_meta WHERE key = ?1", params![COVERAGE_KEY])
            .map_err(failed("clear coverage"))?;
        tx.commit().map_err(failed("commit"))
    }
}

// --- the blobs -------------------------------------------------------------------------------

const BLOBS_DDL: &str = "
CREATE TABLE IF NOT EXISTS sm_blobs (
    hash  TEXT PRIMARY KEY,
    bytes BLOB NOT NULL
);
";

/// Content-addressed bytes by their hash (D18), the shelf the blobs module will stand on. Plain
/// methods and no trait on purpose: the blob module owns its trait and wraps this, so the shape
/// of what is persisted is decided once, here, and the contract once, there.
pub struct SqliteBlobStore {
    conn: Connection,
}

impl std::fmt::Debug for SqliteBlobStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteBlobStore").finish_non_exhaustive()
    }
}

impl SqliteBlobStore {
    pub fn open(path: &Path) -> Result<SqliteBlobStore, StoreError> {
        SqliteBlobStore::over(open_file(path)?)
    }

    pub fn open_in_memory() -> Result<SqliteBlobStore, StoreError> {
        SqliteBlobStore::over(open_memory()?)
    }

    fn over(conn: Connection) -> Result<SqliteBlobStore, StoreError> {
        conn.execute_batch(BLOBS_DDL).map_err(failed("migrate"))?;
        Ok(SqliteBlobStore { conn })
    }

    /// Idempotent: the same hash names the same bytes, so a second put of a hash is a no-op.
    pub fn put(&mut self, hash: &str, bytes: &[u8]) -> Result<(), StoreError> {
        self.conn
            .execute(
                "INSERT OR IGNORE INTO sm_blobs (hash, bytes) VALUES (?1, ?2)",
                params![hash, bytes],
            )
            .map_err(failed("put"))?;
        Ok(())
    }

    pub fn get(&self, hash: &str) -> Result<Option<Vec<u8>>, StoreError> {
        self.conn
            .query_row(
                "SELECT bytes FROM sm_blobs WHERE hash = ?1",
                params![hash],
                |r| r.get(0),
            )
            .optional()
            .map_err(failed("get"))
    }

    pub fn has(&self, hash: &str) -> Result<bool, StoreError> {
        self.conn
            .query_row(
                "SELECT 1 FROM sm_blobs WHERE hash = ?1",
                params![hash],
                |_| Ok(()),
            )
            .optional()
            .map(|found| found.is_some())
            .map_err(failed("has"))
    }

    /// Whether a blob was there to remove.
    pub fn delete(&mut self, hash: &str) -> Result<bool, StoreError> {
        self.conn
            .execute("DELETE FROM sm_blobs WHERE hash = ?1", params![hash])
            .map(|removed| removed > 0)
            .map_err(failed("delete"))
    }
}

// --- the answers carried for other devices ---------------------------------------------------

/// The TypeScript's `carried_answers` (`storage/src/carried-answers.ts`), under this crate's
/// `sm_` prefix: one row per author and run, the answer as it was signed.
const CARRIED_DDL: &str = "
CREATE TABLE IF NOT EXISTS sm_carried_answers (
    peer      TEXT NOT NULL,
    seq       INTEGER NOT NULL,
    through   INTEGER NOT NULL,
    wire      BLOB NOT NULL,
    issued_ms INTEGER NOT NULL,
    PRIMARY KEY (peer, seq, through)
) WITHOUT ROWID;
";

/// The key holder's answers a device carries for others, in SQLite: what [`Answers::over`] takes
/// on a device that persists (plan/api-redesign.md, 15.0 part 3).
///
/// [`Answers::over`]: crate::Answers::over
pub struct SqliteCarriedAnswers {
    conn: Connection,
    most: usize,
    keep_for_ms: i64,
}

impl std::fmt::Debug for SqliteCarriedAnswers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteCarriedAnswers")
            .finish_non_exhaustive()
    }
}

impl SqliteCarriedAnswers {
    pub fn open(path: &Path) -> Result<SqliteCarriedAnswers, StoreError> {
        SqliteCarriedAnswers::over(open_file(path)?)
    }

    pub fn open_in_memory() -> Result<SqliteCarriedAnswers, StoreError> {
        SqliteCarriedAnswers::over(open_memory()?)
    }

    fn over(conn: Connection) -> Result<SqliteCarriedAnswers, StoreError> {
        conn.execute_batch(CARRIED_DDL).map_err(failed("migrate"))?;
        Ok(SqliteCarriedAnswers {
            conn,
            most: crate::answers::MOST_CARRIED,
            keep_for_ms: crate::answers::CARRIED_FOR_MS,
        })
    }

    /// Carries at most `most` answers, each for `keep_for_ms` behind the newest one kept.
    pub fn bounded(mut self, most: usize, keep_for_ms: i64) -> SqliteCarriedAnswers {
        self.most = most;
        self.keep_for_ms = keep_for_ms;
        self
    }
}

impl crate::answers::CarriedAnswerStore for SqliteCarriedAnswers {
    fn keep(
        &mut self,
        answer: &syncmesh_core::answer::Answer,
        wire: &[u8],
    ) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        tx.execute(
            "INSERT INTO sm_carried_answers (peer, seq, through, wire, issued_ms)
               VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (peer, seq, through) DO UPDATE SET wire = excluded.wire,
               issued_ms = excluded.issued_ms
               WHERE excluded.issued_ms > sm_carried_answers.issued_ms",
            params![
                answer.author.as_str(),
                answer.seq.get() as i64,
                answer.through.get() as i64,
                wire,
                answer.issued_at_ms
            ],
        )
        .map_err(failed("keep a carried answer"))?;
        // with the history it answers for, and then by count: the oldest goes first
        tx.execute(
            "DELETE FROM sm_carried_answers WHERE issued_ms < ?1",
            params![answer.issued_at_ms.saturating_sub(self.keep_for_ms)],
        )
        .map_err(failed("trim carried answers"))?;
        tx.execute(
            "DELETE FROM sm_carried_answers WHERE (issued_ms, peer, seq, through) IN (
               SELECT issued_ms, peer, seq, through FROM sm_carried_answers
                 ORDER BY issued_ms DESC, peer, seq, through LIMIT -1 OFFSET ?1)",
            params![self.most as i64],
        )
        .map_err(failed("bound carried answers"))?;
        tx.commit().map_err(failed("commit"))
    }

    fn all(&self) -> Result<Vec<Vec<u8>>, StoreError> {
        let mut read = self
            .conn
            .prepare("SELECT wire FROM sm_carried_answers ORDER BY issued_ms, peer, seq, through")
            .map_err(failed("read carried answers"))?;
        let rows = read
            .query_map([], |row| row.get::<_, Vec<u8>>(0))
            .map_err(failed("read carried answers"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(failed("read carried answers"))
    }
}

// --- the doc log ------------------------------------------------------------------------------

/// RFC-0023 §6.2 in a device's SQLite: the same columns, types, keys and index as the TypeScript's
/// `doc_log`/`doc_heads` (`storage/src/doc-tables.ts`), under this crate's `sm_` prefix.
const DOCS_DDL: &str = "
CREATE TABLE IF NOT EXISTS sm_doc_log (
    author      TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    idx         INTEGER NOT NULL,
    tbl         TEXT NOT NULL,
    key         TEXT NOT NULL,
    col         TEXT NOT NULL,
    lineage     BLOB,
    hlc_ms      INTEGER NOT NULL,
    hlc_logical INTEGER NOT NULL,
    action      BLOB,
    undo_of     BLOB,
    blob        TEXT,
    size        INTEGER NOT NULL,
    state       TEXT NOT NULL,
    PRIMARY KEY (author, seq, idx)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sm_doc_log_doc ON sm_doc_log (tbl, key, col, state);
CREATE TABLE IF NOT EXISTS sm_doc_heads (
    tbl             TEXT NOT NULL,
    key             TEXT NOT NULL,
    col             TEXT NOT NULL,
    adapter         TEXT NOT NULL,
    lineage         BLOB,
    covers          TEXT NOT NULL,
    version         BLOB,
    tail_count      INTEGER NOT NULL,
    tail_bytes      INTEGER NOT NULL,
    mode            TEXT NOT NULL,
    materialised_at INTEGER,
    PRIMARY KEY (tbl, key, col)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sm_doc_snapshots (
    tbl     TEXT NOT NULL,
    key     TEXT NOT NULL,
    col     TEXT NOT NULL,
    lineage BLOB,
    bytes   BLOB NOT NULL,
    PRIMARY KEY (tbl, key, col)
) WITHOUT ROWID;
";

const ENTRY_COLUMNS: &str = "author, seq, idx, tbl, key, col, lineage, hlc_ms, hlc_logical, \
                             action, undo_of, blob, size, state";

/// The doc log and heads in SQLite: what an engine's `doc_store` takes on a device that persists.
pub struct SqliteDocStore {
    conn: Connection,
}

impl std::fmt::Debug for SqliteDocStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteDocStore").finish_non_exhaustive()
    }
}

impl SqliteDocStore {
    pub fn open(path: &Path) -> Result<SqliteDocStore, StoreError> {
        SqliteDocStore::over(open_file(path)?)
    }

    pub fn open_in_memory() -> Result<SqliteDocStore, StoreError> {
        SqliteDocStore::over(open_memory()?)
    }

    fn over(conn: Connection) -> Result<SqliteDocStore, StoreError> {
        conn.execute_batch(DOCS_DDL).map_err(failed("migrate"))?;
        Ok(SqliteDocStore { conn })
    }

    fn select_entries(
        &self,
        filter: &str,
        binds: &[&dyn rusqlite::ToSql],
    ) -> Result<Vec<DocLogEntry>, StoreError> {
        let sql =
            format!("SELECT {ENTRY_COLUMNS} FROM sm_doc_log {filter} ORDER BY author, seq, idx");
        let mut statement = self.conn.prepare_cached(&sql).map_err(failed("prepare"))?;
        let rows = statement
            .query_map(binds, |r| {
                Ok((
                    (
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                    ),
                    (
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                    ),
                    (
                        r.get::<_, Option<Vec<u8>>>(6)?,
                        r.get::<_, i64>(7)?,
                        r.get::<_, i64>(8)?,
                    ),
                    (
                        r.get::<_, Option<Vec<u8>>>(9)?,
                        r.get::<_, Option<Vec<u8>>>(10)?,
                    ),
                    (
                        r.get::<_, Option<String>>(11)?,
                        r.get::<_, i64>(12)?,
                        r.get::<_, String>(13)?,
                    ),
                ))
            })
            .map_err(failed("doc entries"))?;
        rows.map(|row| {
            let (
                (author, seq, idx),
                (table, key, column),
                (lineage, ms, logical),
                (action, undo),
                (blob, size, state),
            ) = row.map_err(failed("read"))?;
            Ok(DocLogEntry {
                doc: DocAddress { table, key, column },
                author: PeerId::parse(&author)
                    .map_err(|e| StoreError::new(format!("stored doc author: {e}")))?,
                seq: seq_from_sql(seq)?,
                index: u32::try_from(idx).map_err(|_| StoreError::new("stored doc index"))?,
                lineage: id_from_sql(lineage)?,
                hlc: Hlc::new(
                    ms,
                    u32::try_from(logical).map_err(|_| StoreError::new("stored doc logical"))?,
                ),
                action: id_from_sql(action)?,
                undo_of: id_from_sql(undo)?,
                blob,
                size: u64::try_from(size).map_err(|_| StoreError::new("stored doc size"))?,
                state: DocEntryState::parse(&state)
                    .ok_or_else(|| StoreError::new(format!("stored doc state {state:?}")))?,
            })
        })
        .collect()
    }
}

fn id_from_sql(bytes: Option<Vec<u8>>) -> Result<Option<Id16>, StoreError> {
    bytes
        .map(|b| {
            Id16::try_from(b.as_slice()).map_err(|_| StoreError::new("a stored id is not 16 bytes"))
        })
        .transpose()
}

impl DocStore for SqliteDocStore {
    fn append(&mut self, entries: &[DocLogEntry]) -> Result<(), StoreError> {
        let tx = self.conn.transaction().map_err(failed("begin"))?;
        for e in entries {
            tx.execute(
                &format!(
                    "INSERT OR IGNORE INTO sm_doc_log ({ENTRY_COLUMNS})
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"
                ),
                params![
                    e.author.as_str(),
                    seq_to_sql(e.seq),
                    i64::from(e.index),
                    e.doc.table,
                    e.doc.key,
                    e.doc.column,
                    e.lineage.map(|l| l.to_vec()),
                    e.hlc.ms,
                    i64::from(e.hlc.logical),
                    e.action.map(|a| a.to_vec()),
                    e.undo_of.map(|a| a.to_vec()),
                    e.blob,
                    i64::try_from(e.size).unwrap_or(i64::MAX),
                    e.state.as_str(),
                ],
            )
            .map_err(failed("doc append"))?;
        }
        tx.commit().map_err(failed("commit"))
    }

    fn entries(&self) -> Result<Vec<DocLogEntry>, StoreError> {
        self.select_entries("", &[])
    }

    fn entries_of(&self, doc: &DocAddress) -> Result<Vec<DocLogEntry>, StoreError> {
        self.select_entries(
            "WHERE tbl = ?1 AND key = ?2 AND col = ?3",
            &[&doc.table, &doc.key, &doc.column],
        )
    }

    fn set_state(
        &mut self,
        author: &PeerId,
        seq: SeqNum,
        index: u32,
        state: DocEntryState,
    ) -> Result<(), StoreError> {
        self.conn
            .execute(
                "UPDATE sm_doc_log SET state = ?1 WHERE author = ?2 AND seq = ?3 AND idx = ?4",
                params![
                    state.as_str(),
                    author.as_str(),
                    seq_to_sql(seq),
                    i64::from(index)
                ],
            )
            .map_err(failed("doc state"))?;
        Ok(())
    }

    fn upsert_head(
        &mut self,
        doc: &DocAddress,
        adapter: &str,
        lineage: Option<Id16>,
        tail_count: u64,
        tail_bytes: u64,
    ) -> Result<(), StoreError> {
        self.conn
            .execute(
                "INSERT INTO sm_doc_heads (tbl, key, col, adapter, lineage, covers, version,
                     tail_count, tail_bytes, mode, materialised_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, '{}', NULL, ?6, ?7, 'none', NULL)
                 ON CONFLICT (tbl, key, col) DO UPDATE SET adapter = excluded.adapter,
                     lineage = excluded.lineage, tail_count = excluded.tail_count,
                     tail_bytes = excluded.tail_bytes",
                params![
                    doc.table,
                    doc.key,
                    doc.column,
                    adapter,
                    lineage.map(|l| l.to_vec()),
                    i64::try_from(tail_count).unwrap_or(i64::MAX),
                    i64::try_from(tail_bytes).unwrap_or(i64::MAX),
                ],
            )
            .map_err(failed("doc head"))?;
        Ok(())
    }

    fn heads(&self) -> Result<Vec<DocHead>, StoreError> {
        let mut statement = self
            .conn
            .prepare_cached(
                "SELECT tbl, key, col, adapter, lineage, covers, version, tail_count, tail_bytes,
                        mode, materialised_at
                 FROM sm_doc_heads ORDER BY tbl, key, col",
            )
            .map_err(failed("prepare"))?;
        let rows = statement
            .query_map([], |r| {
                Ok((
                    (
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ),
                    (
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<Vec<u8>>>(4)?,
                        r.get::<_, String>(5)?,
                    ),
                    (
                        r.get::<_, Option<Vec<u8>>>(6)?,
                        r.get::<_, i64>(7)?,
                        r.get::<_, i64>(8)?,
                    ),
                    (r.get::<_, String>(9)?, r.get::<_, Option<i64>>(10)?),
                ))
            })
            .map_err(failed("doc heads"))?;
        rows.map(|row| {
            let (
                (table, key, column),
                (adapter, lineage, covers),
                (version, count, bytes),
                (mode, at),
            ) = row.map_err(failed("read"))?;
            let covers = coverage_from_json(&format!(r#"{{"synced":{covers}}}"#))?.synced;
            Ok(DocHead {
                doc: DocAddress { table, key, column },
                adapter,
                lineage: id_from_sql(lineage)?,
                covers,
                version,
                tail_count: u64::try_from(count)
                    .map_err(|_| StoreError::new("stored tail count"))?,
                tail_bytes: u64::try_from(bytes)
                    .map_err(|_| StoreError::new("stored tail bytes"))?,
                mode: DocHeadMode::parse(&mode)
                    .ok_or_else(|| StoreError::new(format!("stored doc mode {mode:?}")))?,
                materialised_at: at,
            })
        })
        .collect()
    }

    fn uncovered_floor(&self) -> Result<BTreeMap<PeerId, u64>, StoreError> {
        let mut statement = self
            .conn
            .prepare_cached(
                "SELECT author, MIN(seq) FROM sm_doc_log WHERE state <> 'covered' GROUP BY author",
            )
            .map_err(failed("prepare"))?;
        let rows = statement
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(failed("doc floor"))?;
        rows.map(|row| {
            let (author, min) = row.map_err(failed("read"))?;
            let peer = PeerId::parse(&author)
                .map_err(|e| StoreError::new(format!("stored doc author: {e}")))?;
            Ok((peer, seq_from_sql(min)?.get() - 1))
        })
        .collect()
    }

    fn keep_snapshot(
        &mut self,
        doc: &DocAddress,
        snapshot: &DocSnapshot,
    ) -> Result<(), StoreError> {
        let lineage = snapshot.lineage.map(|l| l.to_vec());
        self.conn
            .execute(
                "INSERT INTO sm_doc_heads (tbl, key, col, adapter, lineage, covers, version,
                     tail_count, tail_bytes, mode, materialised_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 'checkpoint', ?8)
                 ON CONFLICT (tbl, key, col) DO UPDATE SET adapter = excluded.adapter,
                     lineage = excluded.lineage, covers = excluded.covers,
                     version = excluded.version, mode = excluded.mode,
                     materialised_at = excluded.materialised_at",
                params![
                    doc.table,
                    doc.key,
                    doc.column,
                    snapshot.adapter,
                    lineage,
                    floor_json(&snapshot.covers),
                    snapshot.version,
                    snapshot.at,
                ],
            )
            .map_err(failed("doc head"))?;
        self.conn
            .execute(
                "INSERT INTO sm_doc_snapshots (tbl, key, col, lineage, bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (tbl, key, col) DO UPDATE SET lineage = excluded.lineage,
                     bytes = excluded.bytes",
                params![doc.table, doc.key, doc.column, lineage, snapshot.bytes],
            )
            .map_err(failed("doc snapshot"))?;
        Ok(())
    }

    fn snapshot(&self, doc: &DocAddress) -> Result<Option<DocSnapshot>, StoreError> {
        let bytes: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT bytes FROM sm_doc_snapshots WHERE tbl = ?1 AND key = ?2 AND col = ?3",
                params![doc.table, doc.key, doc.column],
                |r| r.get(0),
            )
            .optional()
            .map_err(failed("doc snapshot"))?;
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        let head = self.heads()?.into_iter().find(|h| &h.doc == doc);
        Ok(head.and_then(|head| {
            Some(DocSnapshot {
                adapter: head.adapter,
                lineage: head.lineage,
                covers: head.covers,
                version: head.version?,
                bytes,
                at: head.materialised_at.unwrap_or_default(),
            })
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use syncmesh_core::event::SyncEvent;

    fn peer(n: u8) -> PeerId {
        PeerId::parse(&syncmesh_core::to_hex(&[n; 32])).unwrap()
    }

    #[test]
    fn a_snapshot_kept_under_a_checkpoint_is_read_back_with_its_floor_and_replaced_by_the_next() {
        let mut store = SqliteDocStore::open_in_memory().unwrap();
        let doc = DocAddress {
            table: "notes".into(),
            key: "n1".into(),
            column: "content".into(),
        };
        assert_eq!(store.snapshot(&doc).unwrap(), None);
        let kept = DocSnapshot {
            adapter: "loro@1".into(),
            lineage: None,
            covers: Cursors::from([(peer(7), SeqNum::parse(4).unwrap())]),
            version: vec![1, 2],
            bytes: vec![9, 9, 9],
            at: 1_000,
        };
        store.keep_snapshot(&doc, &kept).unwrap();
        assert_eq!(store.snapshot(&doc).unwrap(), Some(kept.clone()));
        let [head] = store.heads().unwrap().try_into().unwrap();
        assert_eq!(head.mode, DocHeadMode::Checkpoint);
        assert_eq!(head.covers, kept.covers);
        let next = DocSnapshot {
            lineage: Some([3; 16]),
            bytes: vec![8],
            ..kept
        };
        store.keep_snapshot(&doc, &next).unwrap();
        assert_eq!(store.snapshot(&doc).unwrap(), Some(next));
    }

    fn unsigned(p: u8, seq: u64) -> StoredEvent {
        StoredEvent {
            event: SyncEvent {
                peer_id: peer(p),
                seq_num: SeqNum::parse(seq).unwrap(),
                hlc: Hlc::new(1_000 + seq as i64, 0),
                procedure: "t".into(),
                partition: None,
                changes: vec![],
                sealed: false,
                action: None,
                undo_of: None,
                schema_version: None,
                blank: None,
                basis: Vec::new(),
                user: None,
            },
            core: None,
            sig: None,
            local: false,
        }
    }

    #[test]
    fn a_local_only_write_is_kept_apart_and_an_older_log_gains_the_column() {
        let conn = Connection::open_in_memory().unwrap();
        // the log as it was before local-only writes: no `local` column
        conn.execute_batch(
            "CREATE TABLE sm_events (id TEXT PRIMARY KEY, peer TEXT NOT NULL, seq INTEGER NOT NULL,
             hlc_ms INTEGER, hlc_logical INTEGER, partition TEXT, core BLOB, sig BLOB);",
        )
        .unwrap();
        let mut log = SqliteEventStore::over(conn).unwrap();
        log.append(&unsigned(1, 1)).unwrap();
        let mut local = unsigned(1, 1);
        local.local = true;
        log.append(&local).unwrap();
        assert_eq!(log.len().unwrap(), 2);
        assert!(
            log.has("0101010101010101010101010101010101010101010101010101010101010101-L1")
                .unwrap()
        );
        let synced = log.all_since(&Cursors::new()).unwrap();
        assert_eq!(synced.len(), 1);
        assert!(!synced[0].local);
        let kept = log.local_since(&Cursors::new()).unwrap();
        assert_eq!(kept.len(), 1);
        assert!(kept[0].local);
        assert_eq!(kept[0].envelope(), None);
        assert_eq!(log.last_local_seq(&peer(1)).unwrap(), SeqNum::parse(1));
        assert_eq!(log.last_seq(&peer(2)).unwrap(), None);
    }

    #[test]
    fn an_entry_without_a_core_is_kept_as_a_re_encode_and_can_never_be_forwarded() {
        let mut log = SqliteEventStore::open_in_memory().unwrap();
        let entry = unsigned(1, 1);
        log.append(&entry).unwrap();
        let back = log.all().unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].event, entry.event);
        assert_eq!(
            back[0].core.as_deref(),
            Some(&encode_event_core(&entry.event)[..])
        );
        assert_eq!(back[0].sig, None);
        assert_eq!(back[0].envelope(), None);
        assert_eq!(log.last_seq(&peer(1)).unwrap(), SeqNum::parse(1));
        assert_eq!(log.max_hlc().unwrap(), Some(Hlc::new(1_001, 0)));
    }

    #[test]
    fn coverage_json_round_trips_and_refuses_what_it_cannot_read() {
        let mut coverage = Coverage::default();
        coverage.synced.insert(peer(1), SeqNum::parse(7).unwrap());
        coverage.floor.insert(peer(1), SeqNum::parse(3).unwrap());
        coverage.synced.insert(peer(2), SeqNum::parse(1).unwrap());
        coverage.scope = Some(r#"{"partitions":["org:a"]}"#.into());
        let text = coverage_json(&coverage);
        assert_eq!(coverage_from_json(&text).unwrap(), coverage);
        assert_eq!(
            coverage_from_json(r#"{"synced":{},"local":{},"scope":null}"#).unwrap(),
            Coverage::default()
        );
        assert!(coverage_from_json("not json").is_err());
        assert!(coverage_from_json(r#"{"synced":{"zz":1}}"#).is_err());
        assert!(coverage_from_json(&format!(r#"{{"synced":{{"{}":0}}}}"#, peer(1))).is_err());
        assert!(coverage_from_json(r#"{"synced":{},"scope":3}"#).is_err());
    }

    #[test]
    fn blobs_put_get_has_delete() {
        let mut blobs = SqliteBlobStore::open_in_memory().unwrap();
        assert!(!blobs.has("h1").unwrap());
        blobs.put("h1", b"hello").unwrap();
        blobs.put("h1", b"ignored").unwrap();
        assert!(blobs.has("h1").unwrap());
        assert_eq!(blobs.get("h1").unwrap().as_deref(), Some(&b"hello"[..]));
        assert_eq!(blobs.get("h2").unwrap(), None);
        assert!(blobs.delete("h1").unwrap());
        assert!(!blobs.delete("h1").unwrap());
        assert!(!blobs.has("h1").unwrap());
    }
}
