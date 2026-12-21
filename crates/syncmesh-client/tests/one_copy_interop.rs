//! A Rust device against a TypeScript server that keeps one copy (plan/api-redesign.md, 15.1),
//! over a real WebSocket: the key holder's signed answer to each write, a refused write become a
//! blank, the next write accepted behind it, rows as they stand for a device with nothing, and
//! the same write status on both sides.
//!
//! `conformance/src/interop/one-copy-server.ts` starts the server, its room and one TypeScript
//! device under Bun and takes commands on stdin; this test drives the `tokio` driver against it.
//! Skipped, with a note, where `bun` is not installed.

#![cfg(feature = "tokio")]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use syncmesh_client::driver::{LinkCommand, LinkEvent, run_link};
use syncmesh_client::relay::{RelayLink, RelayOptions};
use syncmesh_client::{Answers, Engine, EngineOptions, MemoryEventStore, WriteStatus};
use syncmesh_core::event::{Change, PartitionKey, PeerId, SeqNum};
use syncmesh_core::identity::Identity;
use syncmesh_core::record::CellValue;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tokio::time::timeout;

const STEP: Duration = Duration::from_secs(60);

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("the crate sits two levels below the repo root")
}

/// `which bun`, then the place Bun's own installer puts it.
fn find_bun() -> Option<PathBuf> {
    let on_path = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join("bun"))
            .find(|candidate| candidate.is_file())
    });
    on_path.or_else(|| {
        let home = std::env::var_os("HOME")?;
        let candidate = Path::new(&home).join(".bun/bin/bun");
        candidate.is_file().then_some(candidate)
    })
}

/// The next stdout line that is JSON and satisfies `want`; anything else is skipped.
async fn next_json(
    lines: &mut Lines<BufReader<ChildStdout>>,
    want: impl Fn(&serde_json::Value) -> bool,
) -> serde_json::Value {
    loop {
        let line = timeout(STEP, lines.next_line())
            .await
            .expect("the TypeScript server went quiet")
            .expect("reading the TypeScript server's stdout")
            .expect("the TypeScript server ended early (is the workspace installed? `vp install`)");
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line)
            && want(&value)
        {
            return value;
        }
    }
}

async fn next_event(
    events: &mut mpsc::Receiver<LinkEvent>,
    want: impl Fn(&LinkEvent) -> bool,
) -> LinkEvent {
    loop {
        let event = timeout(STEP, events.recv())
            .await
            .expect("the link went quiet")
            .expect("the driver ended early");
        if std::env::var_os("SYNCMESH_INTEROP_TRACE").is_some() {
            eprintln!("link: {event:?}");
        }
        if want(&event) {
            return event;
        }
    }
}

fn cells(body: &str) -> BTreeMap<String, CellValue> {
    BTreeMap::from([("body".to_owned(), CellValue::text(body))])
}

fn insert(key: &str, body: &str) -> Change {
    Change::Insert {
        table: "notes".into(),
        key: key.into(),
        row: cells(body),
    }
}

fn acme() -> Option<PartitionKey> {
    Some(PartitionKey::parse("org:acme").unwrap())
}

fn seq(n: u64) -> SeqNum {
    SeqNum::parse(n).unwrap()
}

/// One Rust device on the server's room: its engine, its link's commands and facts, and the
/// answers the link keeps.
struct Device {
    engine: Arc<Mutex<Engine>>,
    commands: mpsc::Sender<LinkCommand>,
    events: mpsc::Receiver<LinkEvent>,
    answers: Arc<Mutex<Answers>>,
    driver: tokio::task::JoinHandle<()>,
}

impl Device {
    /// Opens a device that believes `server` as its key holder, seated by `grant`.
    async fn join(seed: [u8; 32], ready: &serde_json::Value, grant: &str) -> Device {
        let server = PeerId::parse(ready["server"].as_str().unwrap()).unwrap();
        let relay_key = PeerId::parse(ready["peerId"].as_str().unwrap()).unwrap();
        let engine = Arc::new(Mutex::new(
            Engine::open(
                Identity::from_seed(&seed),
                Box::new(MemoryEventStore::new()),
                None,
                EngineOptions {
                    key_holder: Some(server),
                    ..EngineOptions::default()
                },
            )
            .unwrap(),
        ));
        let mut link = RelayLink::new(
            Identity::from_seed(&seed),
            RelayOptions {
                relay_key: Some(relay_key),
                reconnect_ms: 50,
                ..RelayOptions::default()
            },
        );
        // the room seats a device its issuer granted: the grant the server signed for this one
        // goes with every join
        let wire = syncmesh_core::hex::from_hex(ready[grant].as_str().unwrap()).unwrap();
        let _ = link.send_grants(vec![wire]);
        let answers = link.answers();
        let (commands, command_rx) = mpsc::channel(16);
        let (event_tx, mut events) = mpsc::channel(256);
        let url = format!("{}/acme", ready["url"].as_str().unwrap());
        let driver = tokio::spawn(run_link(
            link,
            Arc::clone(&engine),
            url,
            command_rx,
            event_tx,
        ));
        next_event(&mut events, |e| *e == LinkEvent::Online(true)).await;
        // the room seats a device its issuer granted: the grant the server signed for this one
        let wire = syncmesh_core::hex::from_hex(ready[grant].as_str().unwrap()).unwrap();
        commands
            .send(LinkCommand::Grants(vec![wire]))
            .await
            .unwrap();
        next_event(&mut events, |e| *e == LinkEvent::CaughtUp).await;
        Device {
            engine,
            commands,
            events,
            answers,
            driver,
        }
    }

    /// One insert by this device, sent; answers the sequence it took.
    async fn write(&mut self, key: &str, body: &str) -> SeqNum {
        let entry = self
            .engine
            .lock()
            .unwrap()
            .mutate("notes.create", vec![insert(key, body)], acme())
            .unwrap()
            .entry;
        let at = entry.event.seq_num;
        self.commands.send(LinkCommand::Write(entry)).await.unwrap();
        at
    }

    /// Waits for the key holder's answer to this device's write `at`, and reads its status.
    async fn answered(&mut self, at: SeqNum) -> WriteStatus {
        next_event(
            &mut self.events,
            |e| matches!(e, LinkEvent::Answered(answer) if answer.covers(at)),
        )
        .await;
        self.answers.lock().unwrap().status(at)
    }

    fn body(&self, key: &str) -> Option<CellValue> {
        let engine = self.engine.lock().unwrap();
        engine
            .state()
            .read_row("notes", key)
            .and_then(|row| row.get("body").cloned())
    }

    async fn stop(self) {
        self.commands.send(LinkCommand::Stop).await.unwrap();
        timeout(STEP, self.driver)
            .await
            .expect("the driver did not stop")
            .unwrap();
    }
}

/// Polls until the condition holds, for at most [`STEP`].
async fn until(holds: impl Fn() -> bool) {
    let waited = timeout(STEP, async {
        while !holds() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(waited.is_ok(), "the condition never held");
}

async fn say(stdin: &mut ChildStdin, line: &str) {
    stdin
        .write_all(format!("{line}\n").as_bytes())
        .await
        .unwrap();
}

#[tokio::test]
async fn a_rust_device_reads_the_one_copy_servers_answers_blanks_and_rows_as_a_typescript_one_does()
{
    let Some(bun) = find_bun().filter(|_| repo_root().join("node_modules").is_dir()) else {
        eprintln!(
            "skipping: the TypeScript reference needs `bun` on PATH and an installed workspace \
             (`vp install`)"
        );
        return;
    };
    let mut child = Command::new(bun)
        .args([
            "--conditions=@syncmesh/source",
            "run",
            "conformance/src/interop/one-copy-server.ts",
        ])
        .current_dir(repo_root())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("spawning bun");
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stdin = child.stdin.take().unwrap();
    let ready = next_json(&mut lines, |v| v["ready"] == true).await;
    let ts_peer = PeerId::parse(ready["tsPeer"].as_str().unwrap()).unwrap();
    let server = PeerId::parse(ready["server"].as_str().unwrap()).unwrap();

    let mut rust = Device::join([42u8; 32], &ready, "grant").await;
    let me = rust.engine.lock().unwrap().peer_id().clone();

    // an accepted write: answered under the server's key, and sent on to the TypeScript device
    let first = rust.write("n1", "from rust").await;
    assert_eq!(rust.answered(first).await, WriteStatus::Accepted);
    let folded = next_json(&mut lines, |v| v["folded"].is_array()).await;
    assert!(folded.to_string().contains("from rust"), "{folded}");

    // a refused write: the answer says so and why, and its blank takes the write back out
    say(&mut stdin, r#"{"forbid":"forbidden"}"#).await;
    let refused = rust.write("n2", "forbidden").await;
    assert_eq!(
        rust.body("n2"),
        Some(CellValue::text("forbidden")),
        "the write is true here until the server says otherwise"
    );
    assert_eq!(
        rust.answered(refused).await,
        WriteStatus::Refused {
            tag: "NotAllowed".to_owned()
        }
    );
    // the blank travels beside the answer, in either order
    until(|| rust.body("n2").is_none()).await;
    assert_eq!(rust.body("n2"), None, "the blank took the refused row out");
    {
        let engine = rust.engine.lock().unwrap();
        let blanks = engine.blanks_by(&me).unwrap();
        assert_eq!(blanks.len(), 1);
        let blank = blanks[0].event.blank.as_ref().unwrap();
        assert_eq!((&blank.signer, blank.tag.as_str()), (&server, "NotAllowed"));
        assert_eq!(blanks[0].event.seq_num, refused);
    }

    // the same device's next write is accepted, and reaches the other device past the blank
    let next = rust.write("n3", "after the refusal").await;
    assert_eq!(rust.answered(next).await, WriteStatus::Accepted);
    let folded = next_json(&mut lines, |v| v.to_string().contains("after the refusal")).await;
    assert!(folded["folded"].is_array());
    say(&mut stdin, r#"{"read":"n2"}"#).await;
    let never = next_json(&mut lines, |v| v["row"].is_array()).await;
    assert!(
        never["row"][1].is_null(),
        "the refused write was never sent on: {never}"
    );

    // the TypeScript device reads the same statuses for the same two writes, and the Rust
    // device holds the blank for its refused one: its position passes it
    say(&mut stdin, r#"{"write":{"key":"t1","body":"forbidden"}}"#).await;
    let theirs = next_json(&mut lines, |v| v["answered"]["verdict"] == "refused").await;
    assert_eq!(theirs["answered"]["tag"], "NotAllowed");
    say(
        &mut stdin,
        r#"{"write":{"key":"t2","body":"from typescript"}}"#,
    )
    .await;
    let theirs = next_json(&mut lines, |v| v["answered"]["verdict"] == "accepted").await;
    assert_eq!(theirs["answered"]["seq"], 2);
    until(|| rust.body("t2").is_some()).await;
    {
        let engine = rust.engine.lock().unwrap();
        assert_eq!(engine.cursors()[&ts_peer].get(), 2);
        assert_eq!(engine.blanks_by(&ts_peer).unwrap().len(), 1);
        assert!(engine.state().read_row("notes", "t1").is_none());
    }

    // a device with nothing is sent the rows as they stand under the server's signed statement
    let late = Device::join([43u8; 32], &ready, "late").await;
    assert_eq!(late.body("n1"), Some(CellValue::text("from rust")));
    assert_eq!(late.body("n3"), Some(CellValue::text("after the refusal")));
    assert_eq!(late.body("t2"), Some(CellValue::text("from typescript")));
    assert_eq!(late.body("n2"), None);
    {
        let engine = late.engine.lock().unwrap();
        // the rows came as rows: positions adopted, and no event behind them in this log
        assert_eq!(engine.cursors()[&ts_peer].get(), 2);
        assert_eq!(engine.cursors()[&me].get(), 3);
        assert!(engine.all_events().unwrap().is_empty());
    }
    // and it is live after them: a write made now reaches it as an event
    say(
        &mut stdin,
        r#"{"write":{"key":"t3","body":"after the rows"}}"#,
    )
    .await;
    until(|| late.body("t3").is_some()).await;
    assert_eq!(late.body("t3"), Some(CellValue::text("after the rows")));
    assert_eq!(late.engine.lock().unwrap().all_events().unwrap().len(), 1);

    // an edit of a row the server has not been sent waits, and says what for; a write behind it
    // is judged all the same
    let ghost = {
        let mut engine = rust.engine.lock().unwrap();
        engine
            .mutate(
                "notes.edit",
                vec![Change::Update {
                    table: "notes".into(),
                    key: "ghost".into(),
                    patch: cells("an edit before its insert"),
                }],
                acme(),
            )
            .unwrap()
            .entry
    };
    let at = ghost.event.seq_num;
    rust.commands.send(LinkCommand::Write(ghost)).await.unwrap();
    assert_eq!(
        rust.answered(at).await,
        WriteStatus::Waiting {
            tag: "row-not-arrived".to_owned()
        }
    );
    let behind = rust.write("n4", "behind the waiting one").await;
    assert_eq!(rust.answered(behind).await, WriteStatus::Accepted);
    assert_eq!(
        rust.answers.lock().unwrap().status(seq(99)),
        WriteStatus::NotReached
    );

    say(&mut stdin, r#"{"quit":true}"#).await;
    let status = timeout(STEP, child.wait())
        .await
        .expect("bun did not exit")
        .unwrap();
    assert!(
        status.success(),
        "the TypeScript server exited with {status}"
    );
    rust.stop().await;
    late.stop().await;
}
