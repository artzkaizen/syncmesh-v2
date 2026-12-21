//! A Rust device against a TypeScript one-copy server that writes into a sealed partition
//! (plan/api-redesign.md, 15.1 part 1), over a real WebSocket: the server's own event is sealed
//! and signed as it is written, so a device holding the partition's key reads it, live and at
//! catch-up, and a device outside the partition reads nothing.
//!
//! `conformance/src/interop/one-copy-sealed-server.ts` starts the server under Bun and takes
//! commands on stdin; this test drives the `tokio` driver against it. Skipped, with a note,
//! where `bun` is not installed.

#![cfg(feature = "tokio")]

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use syncmesh_client::driver::{LinkCommand, LinkEvent, run_link};
use syncmesh_client::relay::{RelayLink, RelayOptions};
use syncmesh_client::{Engine, EngineOptions, MemoryEventStore};
use syncmesh_core::event::PeerId;
use syncmesh_core::identity::Identity;
use syncmesh_core::record::CellValue;
use syncmesh_core::sealing::EventKeys;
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

fn now_ms() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("the clock is past the epoch");
    i64::try_from(since.as_millis()).expect("the time fits")
}

/// One Rust device on the server's room, seated by the access the server issued it.
struct Device {
    engine: Arc<Mutex<Engine>>,
    commands: mpsc::Sender<LinkCommand>,
    driver: tokio::task::JoinHandle<()>,
}

impl Device {
    /// Dials the room with the access under `grant`; `seated` says whether the room is to take it.
    async fn join(seed: [u8; 32], ready: &serde_json::Value, grant: &str, seated: bool) -> Device {
        let server = PeerId::parse(ready["server"].as_str().unwrap()).unwrap();
        let relay_key = PeerId::parse(ready["peerId"].as_str().unwrap()).unwrap();
        let identity = Identity::from_seed(&seed);
        let wire = syncmesh_core::hex::from_hex(ready[grant].as_str().unwrap()).unwrap();
        // the keys this device's access wraps for it: none for a device outside the partition
        let keys = EventKeys::from_grant(&identity, &server, &wire, now_ms()).unwrap();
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
            identity,
            RelayOptions {
                relay_key: Some(relay_key),
                reconnect_ms: 50,
                ..RelayOptions::default()
            },
        )
        .with_event_keys(keys);
        let _ = link.send_grants(vec![wire.clone()]);
        let (commands, command_rx) = mpsc::channel(16);
        let (event_tx, mut events) = mpsc::channel(256);
        let url = format!("{}/sealed", ready["url"].as_str().unwrap());
        let driver = tokio::spawn(run_link(
            link,
            Arc::clone(&engine),
            url,
            command_rx,
            event_tx,
        ));
        if seated {
            next_event(&mut events, |e| *e == LinkEvent::Online(true)).await;
            commands
                .send(LinkCommand::Grants(vec![wire]))
                .await
                .unwrap();
            next_event(&mut events, |e| *e == LinkEvent::CaughtUp).await;
        } else {
            // the room seats nobody whose access does not name its partition
            next_event(
                &mut events,
                |e| matches!(e, LinkEvent::Closed(why) if why.contains("ungranted")),
            )
            .await;
        }
        // nobody reads the link's facts from here on: drained, so the driver never waits on them
        tokio::spawn(async move { while events.recv().await.is_some() {} });
        Device {
            engine,
            commands,
            driver,
        }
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
async fn a_rust_device_reads_what_a_one_copy_server_wrote_in_a_sealed_partition() {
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
            "conformance/src/interop/one-copy-sealed-server.ts",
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

    // a write made before anyone joined: served at catch-up
    say(
        &mut stdin,
        r#"{"write":{"key":"n1","body":"before the join"}}"#,
    )
    .await;
    next_json(&mut lines, |v| v["wrote"].is_string()).await;

    let inside = Device::join([42u8; 32], &ready, "grant", true).await;
    let outside = Device::join([43u8; 32], &ready, "outside", false).await;
    until(|| inside.body("n1") == Some(CellValue::text("before the join"))).await;

    // and two made while it is seated: the second arrives, so the first did not pass unseen
    say(
        &mut stdin,
        r#"{"write":{"key":"n2","body":"while seated"}}"#,
    )
    .await;
    next_json(&mut lines, |v| v["wrote"].is_string()).await;
    say(&mut stdin, r#"{"write":{"key":"n3","body":"and again"}}"#).await;
    next_json(&mut lines, |v| v["wrote"].is_string()).await;
    until(|| inside.body("n3") == Some(CellValue::text("and again"))).await;
    assert_eq!(inside.body("n2"), Some(CellValue::text("while seated")));

    // a device outside the partition is not seated and holds no key: it reads none of the three
    for key in ["n1", "n2", "n3"] {
        assert_eq!(outside.body(key), None);
    }

    say(&mut stdin, r#"{"quit":true}"#).await;
    let status = timeout(STEP, child.wait())
        .await
        .expect("the TypeScript server did not stop")
        .unwrap();
    assert!(status.success());
    inside.stop().await;
    outside.stop().await;
}
