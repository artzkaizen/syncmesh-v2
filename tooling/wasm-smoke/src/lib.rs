//! Bare-wasm smoke, built the way Exact builds a Rust data module (nightly, `-Zbuild-std`,
//! `panic = "abort"`) and with **no imports**: entropy and the clock arrive as data, through
//! `syncmesh_client::platform::hosted`, never as host functions.
//!
//! Two `host::Device`s and a relay room in one instance, sealed handshake and all. Device A edits
//! a Loro doc column, the paced flush waits for persistence before it is sent, device B applies
//! it, B edits back, A undoes its own edit (B's stays), and A reopens from its persisted rows.
//! `smoke` returns a bitmask; every check passing is [`ALL`].

use syncmesh_client::core::doc::DocColumns;
use syncmesh_client::core::event::PartitionKey;
use syncmesh_client::doc_log::DocAddress;
use syncmesh_client::doc_set::DocColumn;
use syncmesh_client::docs::Adapters;
use syncmesh_client::host::local::LocalNet;
use syncmesh_client::host::{Device, DeviceOptions};
use syncmesh_client::platform::hosted;
use syncmesh_loro::LoroAdapter;
use syncmesh_loro::loro::LoroDoc;

/// Where the host writes 32 bytes of entropy before calling `smoke`.
static mut SEED: [u8; 32] = [0; 32];

#[unsafe(no_mangle)]
pub extern "C" fn seed_buffer() -> *mut u8 {
    &raw mut SEED as *mut u8
}

const B_GOT_A: u32 = 1;
const HELD_UNTIL_PERSISTED: u32 = 2;
const A_GOT_B: u32 = 4;
const UNDO_KEPT_B: u32 = 8;
const RELOADED: u32 = 16;
/// Every check.
pub const ALL: u32 = 31;

fn options() -> DeviceOptions {
    let docs: DocColumns = [(
        "notes".to_owned(),
        [("content".to_owned(), "loro@1".to_owned())].into(),
    )]
    .into();
    DeviceOptions {
        docs: Some(docs),
        adapters: Adapters::new().with(LoroAdapter::default()),
        ..DeviceOptions::default()
    }
}

fn text(device: &Device, doc: &DocAddress) -> String {
    device.doc::<LoroDoc>(doc).unwrap().get_text("body").to_string()
}

fn append(device: &Device, doc: &DocAddress, s: &str) {
    let d = device.doc::<LoroDoc>(doc).unwrap();
    let t = d.get_text("body");
    t.insert(t.len_unicode(), s).unwrap();
    d.commit();
}

/// Lets the pacing flush device `i`'s burst: a poll now, a tick 300 ms later.
fn flush(net: &mut LocalNet, i: usize, now: &mut i64) {
    let out = net.device(i).poll(*now);
    net.handle(i, out, *now);
    advance(now, 300);
    net.tick(i, *now);
}

fn advance(now: &mut i64, ms: i64) {
    *now += ms;
    hosted::set_now(*now);
}

#[unsafe(no_mangle)]
pub extern "C" fn smoke(now_ms: f64) -> u32 {
    hosted::seed(&unsafe { SEED });
    let mut now = now_ms as i64;
    hosted::set_now(now);
    hosted::install();

    let mut passed = 0;
    let mut net = LocalNet::new();
    for _ in 0..2 {
        let i = net.add(Device::open(Vec::new(), options()).unwrap());
        net.connect(i, now);
    }
    let column = DocColumn::new("notes", "content", &LoroAdapter::default());
    let partition = Some(PartitionKey::parse("workspace:w1").unwrap());
    let a = net.device(0).open_doc(&column, partition.clone(), "n1").unwrap();
    let b = net.device(1).open_doc(&column, partition.clone(), "n1").unwrap();

    // A types; its flush is held until the host says the batch landed
    append(&net.slots[0].device, &a, "hello from wasm");
    let out = net.device(0).poll(now);
    net.handle(0, out, now);
    advance(&mut now, 300);
    net.slots[0].hold_persist = true;
    let out = net.device(0).on_tick(now);
    let held = out.persist.is_some() && out.send.is_empty();
    net.handle(0, out, now);
    net.settle(now);
    if held && text(&net.slots[1].device, &b).is_empty() {
        passed |= HELD_UNTIL_PERSISTED;
    }
    net.release(0, now);
    if text(&net.slots[1].device, &b) == "hello from wasm" {
        passed |= B_GOT_A;
    }

    // B answers
    advance(&mut now, 2_000);
    append(&net.slots[1].device, &b, ", and back");
    flush(&mut net, 1, &mut now);
    if text(&net.slots[0].device, &a) == "hello from wasm, and back" {
        passed |= A_GOT_B;
    }

    // A undoes its own action; B's edit stays on both
    advance(&mut now, 2_000);
    net.act(0, now, |d| d.undo(now));
    if text(&net.slots[0].device, &a) == ", and back" && text(&net.slots[1].device, &b) == ", and back" {
        passed |= UNDO_KEPT_B;
    }

    // A reopens from what it persisted
    let rows = net.rows(0);
    let mut reopened = Device::open(rows, options()).unwrap();
    let doc = reopened.open_doc(&column, partition, "n1").unwrap();
    if text(&reopened, &doc) == ", and back" && reopened.can_redo() {
        passed |= RELOADED;
    }
    passed
}
