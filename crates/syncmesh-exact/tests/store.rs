//! The storage against a host that answers the way Exact's does: one result per command, a
//! query's `{"columns", "rows"}` with integers as `{"integer": "7"}`, an execute's
//! `{"changes", "lastInsertRowid"}`, and a transaction that lands whole or not at all.

use std::collections::BTreeMap;

use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};
use syncmesh_blocks::{Kind, Page};
use syncmesh_client::core::event::PartitionKey;
use syncmesh_client::doc_log::DocAddress;
use syncmesh_client::doc_set::DocColumn;
use syncmesh_client::docs::Adapters;
use syncmesh_client::host::{Device, DeviceOptions, Output, Row};
use syncmesh_exact::{MIGRATIONS, Opened, Request, Storage, StorageError};
use syncmesh_loro::LoroAdapter;
use syncmesh_loro::loro::LoroDoc;

const NOW: i64 = 1_767_225_600_000;

/// Exact's storage host, over one in-memory database.
struct Host {
    conn: Connection,
    /// The ops asked, in order.
    asked: Vec<&'static str>,
}

impl Host {
    fn new() -> Host {
        Host {
            conn: Connection::open_in_memory().unwrap(),
            asked: Vec::new(),
        }
    }

    fn run(&mut self, request: &Request) -> Result<Value, String> {
        self.asked.push(request.op);
        let commands = request.args["commands"].as_array().unwrap().clone();
        let transaction = request.op == "sqlite.transaction";
        if transaction {
            assert!(
                commands.iter().all(|c| c["kind"] == "execute"),
                "a transaction takes execute commands only"
            );
            self.conn.execute_batch("BEGIN").unwrap();
        }
        let mut results = Vec::new();
        for c in &commands {
            match self.command(c) {
                Ok(v) => results.push(v),
                Err(e) => {
                    if transaction {
                        self.conn.execute_batch("ROLLBACK").unwrap();
                    }
                    return Err(e);
                }
            }
        }
        if transaction {
            self.conn.execute_batch("COMMIT").unwrap();
        }
        Ok(Value::Array(results))
    }

    fn command(&self, c: &Value) -> Result<Value, String> {
        let params: Vec<Sql> = c["params"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| match p {
                Value::Null => Sql::Null,
                Value::String(s) => Sql::Text(s.clone()),
                Value::Number(n) => Sql::Integer(n.as_i64().expect("an integer parameter")),
                other => panic!("a parameter Exact does not take: {other}"),
            })
            .collect();
        let mut statement = self
            .conn
            .prepare(c["sql"].as_str().unwrap())
            .map_err(|e| e.to_string())?;
        if c["kind"] == "execute" {
            let changes = statement
                .execute(params_from_iter(params))
                .map_err(|e| e.to_string())?;
            return Ok(
                json!({ "changes": changes, "lastInsertRowid": self.conn.last_insert_rowid() }),
            );
        }
        let columns: Vec<String> = statement
            .column_names()
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut rows = statement
            .query(params_from_iter(params))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let cells: Vec<Value> = (0..columns.len())
                .map(|i| match row.get_ref(i).unwrap() {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!({ "integer": n.to_string() }),
                    ValueRef::Text(t) => Value::String(String::from_utf8(t.to_vec()).unwrap()),
                    other => panic!("a cell this storage never writes: {other:?}"),
                })
                .collect();
            out.push(Value::Array(cells));
        }
        Ok(json!({ "columns": columns, "rows": out }))
    }

    /// Runs an open to its end.
    fn open(&mut self, storage: &mut Storage) -> Result<Vec<Row>, StorageError> {
        let mut request = storage.open();
        loop {
            let reply = self.run(&request);
            match storage.reply(reply)? {
                Opened::Ask(next) => request = next,
                Opened::Ready(rows) => return Ok(rows),
            }
        }
    }

    /// Saves every batch the outputs hold, then tells the device.
    fn settle(&mut self, storage: &Storage, device: &mut Device, outs: Vec<Output>) {
        let mut outs = outs;
        while let Some(out) = outs.pop() {
            if let Some(batch) = out.persist {
                self.run(&storage.save(&batch.rows).unwrap()).unwrap();
                outs.push(device.persisted(batch.ticket, NOW));
            }
        }
    }

    fn count(&self, table: &str) -> i64 {
        self.conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    }
}

fn device(rows: Vec<Row>) -> (Device, DocAddress) {
    let mut device = Device::open(
        rows,
        DeviceOptions {
            docs: Some(BTreeMap::from([(
                "docs".to_owned(),
                BTreeMap::from([("body".to_owned(), "loro@1".to_owned())]),
            )])),
            adapters: Adapters::new().with(LoroAdapter::default()),
            ..DeviceOptions::default()
        },
    )
    .unwrap();
    let page = device
        .open_doc(
            &DocColumn::new("docs", "body", &LoroAdapter::default()),
            PartitionKey::parse("workspace:kaitosec").ok(),
            "DOC-7",
        )
        .unwrap();
    (device, page)
}

/// One block appended as one action, with everything the device then asks to keep.
fn write(device: &mut Device, page: &DocAddress, md: &str) -> Vec<Output> {
    let mut outs = vec![device.begin_action(NOW).unwrap().1];
    {
        let doc = device.doc::<LoroDoc>(page).unwrap();
        Page::new(&doc).append(Kind::Paragraph, md).unwrap();
        doc.commit();
    }
    outs.push(device.end_action(NOW).unwrap().1);
    outs.push(device.flush(NOW).unwrap());
    outs
}

fn texts(device: &Device, page: &DocAddress) -> Vec<String> {
    let doc = device.doc::<LoroDoc>(page).unwrap();
    Page::new(&doc).blocks().into_iter().map(|b| b.md).collect()
}

#[test]
fn a_new_database_gets_the_tables_and_reads_empty() {
    let mut host = Host::new();
    let mut storage = Storage::new("app:/data/syncmesh.db");
    let rows = host.open(&mut storage).unwrap();
    assert!(rows.is_empty());
    assert!(storage.is_open());
    assert_eq!(host.asked, ["sqlite", "sqlite.transaction", "sqlite"]);
    assert_eq!(host.count("sm_migrations"), MIGRATIONS.len() as i64);
    assert_eq!(host.count("sm_events"), 0);
    assert_eq!(host.count("sm_state"), 0);
    assert_eq!(host.count("sm_meta"), 0);
}

#[test]
fn a_migrated_database_is_not_migrated_again() {
    let mut host = Host::new();
    host.open(&mut Storage::new("app:/data/syncmesh.db"))
        .unwrap();
    host.asked.clear();
    host.open(&mut Storage::new("app:/data/syncmesh.db"))
        .unwrap();
    assert_eq!(host.asked, ["sqlite", "sqlite"]);
    assert_eq!(host.count("sm_migrations"), MIGRATIONS.len() as i64);
}

#[test]
fn a_page_saved_through_the_storage_is_there_after_a_reopen() {
    let mut host = Host::new();
    let mut storage = Storage::new("app:/data/syncmesh.db");
    let rows = host.open(&mut storage).unwrap();
    let (mut first, page) = device(rows);
    let boot = first.poll(NOW);
    host.settle(&storage, &mut first, vec![boot]);
    for md in ["Before kickoff", "Signed AV contract", "Network check"] {
        let outs = write(&mut first, &page, md);
        host.settle(&storage, &mut first, outs);
    }
    // the identity and the incarnation, and one event per action
    assert_eq!(host.count("sm_meta"), 2);
    assert_eq!(host.count("sm_events"), 3);

    let mut reopened = Storage::new("app:/data/syncmesh.db");
    let rows = host.open(&mut reopened).unwrap();
    assert_eq!(rows.iter().filter(|r| r.kind == "event").count(), 3);
    assert_eq!(rows.iter().filter(|r| r.kind == "meta").count(), 2);
    let (second, page) = device(rows);
    assert_eq!(second.boot_report().events, 3);
    assert_eq!(second.boot_report().bad_rows, 0);
    assert_eq!(
        second.peer_id(),
        first.peer_id(),
        "the same identity after a reopen"
    );
    assert_eq!(
        texts(&second, &page),
        ["Before kickoff", "Signed AV contract", "Network check"]
    );
}

#[test]
fn the_log_is_read_in_pages_and_nothing_is_lost() {
    let mut host = Host::new();
    let mut storage = Storage::new("app:/data/syncmesh.db");
    let rows = host.open(&mut storage).unwrap();
    let (mut first, page) = device(rows);
    let boot = first.poll(NOW);
    host.settle(&storage, &mut first, vec![boot]);
    for n in 0..7 {
        let outs = write(&mut first, &page, &format!("line {n}"));
        host.settle(&storage, &mut first, outs);
    }

    // two events a page
    host.asked.clear();
    let mut paged = Storage::new("app:/data/syncmesh.db").with_page(2, u64::MAX);
    let rows = host.open(&mut paged).unwrap();
    assert_eq!(
        host.asked, ["sqlite"; 5],
        "the ledger, then four pages of at most two"
    );
    assert_eq!(rows.iter().filter(|r| r.kind == "event").count(), 7);

    // a byte budget smaller than any event still moves one event a page
    host.asked.clear();
    let mut tight = Storage::new("app:/data/syncmesh.db").with_page(512, 1);
    let rows = host.open(&mut tight).unwrap();
    assert_eq!(host.asked.len(), 8, "the ledger, then seven pages of one");
    let (second, page) = device(rows);
    assert_eq!(texts(&second, &page).len(), 7);
    assert_eq!(texts(&second, &page)[6], "line 6");
}

#[test]
fn a_database_from_a_newer_build_is_refused() {
    let mut host = Host::new();
    host.open(&mut Storage::new("app:/data/syncmesh.db"))
        .unwrap();
    host.conn
        .execute(
            "INSERT INTO sm_migrations (step, name) VALUES (99, 'later')",
            [],
        )
        .unwrap();
    let known = MIGRATIONS.last().unwrap().step;
    assert_eq!(
        host.open(&mut Storage::new("app:/data/syncmesh.db")),
        Err(StorageError::Newer { found: 99, known })
    );
}

#[test]
fn a_host_failure_is_reported_and_a_bad_row_is_not_saved() {
    let mut storage = Storage::new("app:/data/syncmesh.db");
    let _ = storage.open();
    assert_eq!(
        storage.reply(Err("disk full".into())),
        Err(StorageError::Host("disk full".into()))
    );
    assert_eq!(storage.reply(Ok(json!([]))), Err(StorageError::NotOpening));
    let bad = Row {
        kind: "event".into(),
        key: "x-1".into(),
        bytes: vec![1, 2, 3],
    };
    assert!(matches!(storage.save(&[bad]), Err(StorageError::BadRow(_))));
    let odd = Row {
        kind: "blob".into(),
        key: "k".into(),
        bytes: Vec::new(),
    };
    assert!(matches!(storage.save(&[odd]), Err(StorageError::BadRow(_))));
}
