//! The host facade end to end with Loro: two devices and a relay room in one process, frame for
//! frame. Open → edit → paced flush → persist before send → the other device applies → undo
//! across devices keeps the other device's concurrent edit → reload from the persisted rows.

use std::collections::BTreeMap;

use syncmesh_client::core::doc::DocColumns;
use syncmesh_client::core::event::PartitionKey;
use syncmesh_client::doc_log::DocAddress;
use syncmesh_client::doc_set::{DocColumn, DocStatus};
use syncmesh_client::docs::Adapters;
use syncmesh_client::host::local::LocalNet;
use syncmesh_client::host::{Device, DeviceOptions, META_INCARNATION, Row};
use syncmesh_client::platform;
use syncmesh_loro::LoroAdapter;
use syncmesh_loro::loro::LoroDoc;

fn options() -> DeviceOptions {
    let docs: DocColumns = BTreeMap::from([(
        "notes".to_owned(),
        BTreeMap::from([("content".to_owned(), "loro@1".to_owned())]),
    )]);
    DeviceOptions {
        docs: Some(docs),
        adapters: Adapters::new().with(LoroAdapter::default()),
        ..DeviceOptions::default()
    }
}

fn column() -> DocColumn {
    DocColumn::new("notes", "content", &LoroAdapter::default())
}

fn partition() -> Option<PartitionKey> {
    Some(PartitionKey::parse("workspace:w1").unwrap())
}

fn text(device: &Device, doc: &DocAddress) -> String {
    device
        .doc::<LoroDoc>(doc)
        .unwrap()
        .get_text("body")
        .to_string()
}

fn edit(device: &Device, doc: &DocAddress, f: impl FnOnce(&LoroDoc)) {
    let d = device.doc::<LoroDoc>(doc).unwrap();
    f(&d);
    d.commit();
}

fn append(device: &Device, doc: &DocAddress, s: &str) {
    edit(device, doc, |d| {
        let t = d.get_text("body");
        t.insert(t.len_unicode(), s).unwrap();
    });
}

/// Two connected devices, both caught up.
fn pair(now: i64) -> LocalNet {
    let mut net = LocalNet::new();
    for _ in 0..2 {
        let i = net.add(Device::open(Vec::new(), options()).unwrap());
        net.connect(i, now);
    }
    assert!(net.slots.iter().all(|s| s.device.is_online()));
    net
}

/// Edits on `i`, then lets the pacing flush them and the room carry them.
fn flush(net: &mut LocalNet, i: usize, now: &mut i64) {
    let out = net.device(i).poll(*now);
    net.handle(i, out, *now);
    *now += 300;
    net.tick(i, *now);
}

#[test]
fn an_edit_flushes_on_the_pacing_reaches_the_other_device_and_waits_for_persistence() {
    let mut now = platform::now_ms();
    let mut net = pair(now);
    let a = net
        .device(0)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    let b = net
        .device(1)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    assert_eq!(a, b);
    // a second open shares the document
    assert_eq!(
        net.device(0)
            .open_doc(&column(), partition(), "n1")
            .unwrap(),
        a
    );

    append(&net.slots[0].device, &a, "Hello");
    // a commit alone is not a flush: the burst waits for 300 ms of quiet
    let out = net.device(0).poll(now);
    assert!(out.persist.is_none());
    assert!(out.next_deadline_ms.is_some_and(|t| t <= now + 300));
    net.handle(0, out, now);

    // the flush is due; its batch is held, and nothing that could carry it leaves
    now += 300;
    net.slots[0].hold_persist = true;
    let out = net.device(0).on_tick(now);
    let batch = out.persist.clone().expect("the flush is persisted");
    assert!(batch.rows.iter().any(|r| r.kind == "event"));
    assert!(
        out.send.is_empty(),
        "nothing is sent before its event is durable"
    );
    net.handle(0, out, now);
    net.settle(now);
    assert_eq!(text(&net.slots[1].device, &b), "");

    // the host says it landed: the frame goes, and b applies it
    net.release(0, now);
    assert_eq!(text(&net.slots[1].device, &b), "Hello");
    assert!(net.slots[1].docs_changed.contains(&b));
    assert_eq!(net.slots[1].device.doc_status(&b), Some(DocStatus::Current));
    // a's own update came back to nobody as a remote apply
    assert!(net.slots[0].docs_changed.is_empty());
}

#[test]
fn continuous_typing_flushes_at_the_max_and_a_burst_is_one_undo_step() {
    let mut now = platform::now_ms();
    let mut net = pair(now);
    let a = net
        .device(0)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    let mut flushes = 0;
    for _ in 0..15 {
        append(&net.slots[0].device, &a, "x");
        let out = net.device(0).poll(now);
        flushes += out
            .persist
            .as_ref()
            .is_some_and(|b| b.rows.iter().any(|r| r.kind == "event")) as usize;
        net.handle(0, out, now);
        net.settle(now);
        now += 100;
    }
    // 1.5 s of typing every 100 ms: the 1000 ms max fired once, the idle never did
    assert_eq!(flushes, 1);
    now += 300;
    net.tick(0, now);
    assert_eq!(net.device(0).engine().all_events().unwrap().len(), 2);
    // the two flushes are one typing burst: one action, one undo step
    assert_eq!(net.device(0).docs().stacks().undo.len(), 1);
    net.act(0, now, |d| d.undo(now));
    assert_eq!(text(&net.slots[0].device, &a), "");
    let b = net
        .device(1)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    assert_eq!(
        text(&net.slots[1].device, &b),
        "",
        "b opens to the undone doc"
    );
}

#[test]
fn undo_across_devices_keeps_the_other_devices_concurrent_edit_and_redo_restores() {
    let mut now = platform::now_ms();
    let mut net = pair(now);
    let a = net
        .device(0)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    let b = net
        .device(1)
        .open_doc(&column(), partition(), "n1")
        .unwrap();

    append(&net.slots[0].device, &a, "Hello");
    flush(&mut net, 0, &mut now);
    assert_eq!(text(&net.slots[1].device, &b), "Hello");

    // b appends while a is offline; a has its own unflushed edit when b's arrives
    net.disconnect(0, now);
    now += 2_000;
    append(&net.slots[1].device, &b, " world");
    flush(&mut net, 1, &mut now);
    edit(&net.slots[0].device, &a, |d| {
        d.get_text("body").insert(0, ">").unwrap();
    });
    let out = net.device(0).poll(now);
    net.handle(0, out, now);
    net.connect(0, now);
    net.settle(now);
    // the pending edit was flushed before b's update went in, so it still leaves, and once
    let both = ">Hello world";
    assert_eq!(text(&net.slots[0].device, &a), both);
    assert_eq!(text(&net.slots[1].device, &b), both);

    // a undoes its latest action (">"), then the one before ("Hello"); b's " world" stays
    now += 2_000;
    net.act(0, now, |d| d.undo(now));
    assert_eq!(text(&net.slots[0].device, &a), "Hello world");
    net.act(0, now, |d| d.undo(now));
    assert_eq!(text(&net.slots[0].device, &a), " world");
    assert_eq!(text(&net.slots[1].device, &b), " world");
    assert!(!net.device(0).can_undo());
    // b's own history is untouched by a's undo
    assert_eq!(net.device(1).docs().stacks().undo.len(), 1);

    // redo is the undo of the undo
    net.act(0, now, |d| d.redo(now));
    assert_eq!(text(&net.slots[0].device, &a), "Hello world");
    assert_eq!(text(&net.slots[1].device, &b), "Hello world");
    assert!(net.device(0).can_redo());
    // a new edit clears redo
    append(&net.slots[0].device, &a, "!");
    flush(&mut net, 0, &mut now);
    assert!(!net.device(0).can_redo());
    assert_eq!(text(&net.slots[1].device, &b), "Hello world!");
}

#[test]
fn an_explicit_action_spans_documents_and_undoes_as_one() {
    let mut now = platform::now_ms();
    let mut net = pair(now);
    let one = net
        .device(0)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    let two = net
        .device(0)
        .open_doc(&column(), partition(), "n2")
        .unwrap();
    append(&net.slots[0].device, &one, "before");
    flush(&mut net, 0, &mut now);

    let (action, out) = net.device(0).begin_action(now).unwrap();
    net.handle(0, out, now);
    append(&net.slots[0].device, &one, " agent");
    append(&net.slots[0].device, &two, "agent wrote this");
    let (ended, out) = net.device(0).end_action(now).unwrap();
    assert_eq!(action, ended);
    net.handle(0, out, now);
    net.settle(now);
    let events = net.device(0).engine().all_events().unwrap();
    let in_action = events
        .iter()
        .filter(|e| e.event.action == Some(action.0))
        .count();
    assert_eq!(in_action, 2, "one flush per document, both in the action");

    net.act(0, now, |d| d.undo(now));
    assert_eq!(text(&net.slots[0].device, &one), "before");
    assert_eq!(text(&net.slots[0].device, &two), "");
    let b1 = net
        .device(1)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    let b2 = net
        .device(1)
        .open_doc(&column(), partition(), "n2")
        .unwrap();
    assert_eq!(text(&net.slots[1].device, &b1), "before");
    assert_eq!(text(&net.slots[1].device, &b2), "");
    // the compensation names what it undoes
    let undo = net
        .device(1)
        .engine()
        .all_events()
        .unwrap()
        .into_iter()
        .find(|e| e.event.undo_of == Some(action.0))
        .expect("b holds the compensation");
    assert_eq!(undo.event.procedure, "syncmesh.undo");
}

#[test]
fn a_reload_from_the_persisted_rows_restores_the_doc_the_numbering_and_the_undo_stack() {
    let mut now = platform::now_ms();
    let mut net = pair(now);
    let a = net
        .device(0)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    append(&net.slots[0].device, &a, "first");
    flush(&mut net, 0, &mut now);
    now += 2_000;
    append(&net.slots[0].device, &a, " second");
    flush(&mut net, 0, &mut now);
    // b writes too, so the reload has a peer's event to replay
    let b = net
        .device(1)
        .open_doc(&column(), partition(), "n1")
        .unwrap();
    now += 2_000;
    append(&net.slots[1].device, &b, " third");
    flush(&mut net, 1, &mut now);

    let rows: Vec<Row> = net.rows(0);
    assert!(rows.iter().any(|r| r.key == META_INCARNATION));
    // through JSON, as a host would store and read them
    let json = Device::rows_to_json(&rows);
    let rows = Device::rows_from_json(&json).unwrap();
    let before = net.device(0).peer_id().clone();
    let replica = net.device(0).docs().replica();
    let stacks = net.device(0).docs().stacks().clone();

    let mut reopened = Device::open(rows, options()).unwrap();
    assert_eq!(reopened.boot_report().bad_rows, 0);
    assert_eq!(reopened.peer_id(), &before);
    assert_eq!(
        reopened.docs().replica(),
        replica,
        "same incarnation, same replica"
    );
    assert_eq!(reopened.docs().stacks(), &stacks);
    let doc = reopened.open_doc(&column(), partition(), "n1").unwrap();
    assert_eq!(text(&reopened, &doc), "first second third");

    // the next write continues the numbering
    append(&reopened, &doc, "!");
    now += 300;
    reopened.poll(now - 300);
    let out = reopened.on_tick(now);
    let batch = out.persist.expect("the flush persists");
    let mine: Vec<&Row> = batch.rows.iter().filter(|r| r.kind == "event").collect();
    assert_eq!(mine.len(), 1);
    assert_eq!(mine[0].key, format!("{before}-3"));
    // and undo works on history from before the reload
    let out = reopened.undo(now).unwrap();
    assert!(out.persist.is_some(), "the compensation is persisted");
    assert!(reopened.can_redo());
    assert_eq!(text(&reopened, &doc), "first second third");
    reopened.undo(now).unwrap();
    assert_eq!(text(&reopened, &doc), "first third");
}

#[test]
fn a_fresh_device_queues_its_identity_and_incarnation_once() {
    let mut d = Device::open(Vec::new(), options()).unwrap();
    let out = d.poll(platform::now_ms());
    let rows = out.persist.expect("meta rows").rows;
    let keys: Vec<&str> = rows.iter().map(|r| r.key.as_str()).collect();
    assert_eq!(keys, ["identity.seed", "writer.incarnation"]);
    assert!(d.poll(platform::now_ms()).persist.is_none());
    // with a seed from the host, only the incarnation is the device's to keep
    let mut d = Device::open(
        Vec::new(),
        DeviceOptions {
            seed: Some([4; 32]),
            ..options()
        },
    )
    .unwrap();
    let rows = d.poll(platform::now_ms()).persist.unwrap().rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].key, META_INCARNATION);
}
