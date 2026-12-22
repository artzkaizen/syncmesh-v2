//! The device's tables, declared once. The rusqlite stores (`sqlite`) run these as they open; a
//! host that owns the database and runs SQL on the device's behalf (`syncmesh-exact`) runs the
//! same text as its first migration step, so both kinds of host keep one schema.

/// The append-only log: one row per event, `core` the bytes the author signed, `sig` the
/// signature over them, `local` whether this device wrote it; and `sm_log_meta` for what belongs
/// to the log and not to an event (the installed floor).
pub const EVENTS_DDL: &str = "
CREATE TABLE IF NOT EXISTS sm_events (
    id          TEXT PRIMARY KEY,
    peer        TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    hlc_ms      INTEGER,
    hlc_logical INTEGER,
    partition   TEXT,
    core        BLOB,
    sig         BLOB,
    local       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sm_events_peer_seq ON sm_events (peer, seq);
CREATE INDEX IF NOT EXISTS sm_events_hlc ON sm_events (hlc_ms, hlc_logical);
CREATE TABLE IF NOT EXISTS sm_log_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// The folded rows, and `sm_meta` for what belongs to the device and not to a row (coverage, the
/// identity seed, the writer incarnation).
pub const STATE_DDL: &str = "
CREATE TABLE IF NOT EXISTS sm_state (
    tbl    TEXT NOT NULL,
    key    TEXT NOT NULL,
    record BLOB NOT NULL,
    PRIMARY KEY (tbl, key)
);
CREATE TABLE IF NOT EXISTS sm_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// A DDL text as single statements, for hosts that run one statement per command.
pub fn statements(ddl: &str) -> impl Iterator<Item = &str> {
    ddl.split(';').map(str::trim).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ddl_splits_into_its_statements() {
        let events: Vec<&str> = statements(EVENTS_DDL).collect();
        assert_eq!(events.len(), 4);
        assert!(events[0].starts_with("CREATE TABLE IF NOT EXISTS sm_events"));
        assert!(events[1].starts_with("CREATE INDEX IF NOT EXISTS sm_events_peer_seq"));
        assert!(events[2].starts_with("CREATE INDEX IF NOT EXISTS sm_events_hlc"));
        assert!(events[3].starts_with("CREATE TABLE IF NOT EXISTS sm_log_meta"));
        assert_eq!(statements(STATE_DDL).count(), 2);
    }
}
