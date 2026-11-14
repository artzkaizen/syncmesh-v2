//! Bare-wasm smoke: two devices and a room in one wasm instance, sealed link and all. The host
//! gives entropy and a clock through raw imports, the way Exact's `exact_data` glue does; no
//! wasm-bindgen. Returns 1 when device B holds device A's row after the exchange.
use std::collections::{BTreeMap, VecDeque};
use syncmesh_client::core::event::Change;
use syncmesh_client::core::identity::Identity;
use syncmesh_client::core::record::CellValue;
use syncmesh_client::platform::{self, Platform};
use syncmesh_client::room::{Room, RoomAction, RoomOptions};
use syncmesh_client::{
    Action, Engine, EngineOptions, MemoryEventStore, MemoryStateStore, RelayLink, RelayOptions,
};

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    fn random(ptr: *mut u8, len: usize);
    fn now_ms() -> f64;
}
fn fill(out: &mut [u8]) {
    unsafe { random(out.as_mut_ptr(), out.len()) }
}
fn clock() -> i64 {
    unsafe { now_ms() as i64 }
}

fn ident() -> Identity {
    Identity::from_seed(&syncmesh_client::random::seed())
}
fn engine(id: &Identity) -> Engine {
    Engine::open(
        id.clone(),
        Box::new(MemoryEventStore::new()),
        Some(Box::new(MemoryStateStore::new())),
        EngineOptions::default(),
    )
    .unwrap()
}

#[unsafe(no_mangle)]
pub extern "C" fn smoke() -> u32 {
    platform::install(Platform {
        fill,
        now_ms: clock,
    });
    let mut room = Room::new(
        ident(),
        Box::new(MemoryEventStore::new()),
        RoomOptions::default(),
    )
    .unwrap();
    let ids = [ident(), ident()];
    let mut devs: Vec<(Engine, RelayLink, u64)> = Vec::new();
    // queue: (to_room, device index, bytes)
    let mut q: VecDeque<(bool, usize, Vec<u8>)> = VecDeque::new();
    let mut row = BTreeMap::new();
    row.insert("body".to_owned(), CellValue::text("hello from wasm"));
    for (i, id) in ids.iter().enumerate() {
        let mut e = engine(id);
        if i == 0 {
            e.mutate(
                "notes.create",
                vec![Change::Insert {
                    table: "notes".into(),
                    key: "n1".into(),
                    row: row.clone(),
                }],
                None,
            )
            .unwrap();
        }
        let mut link = RelayLink::new(id.clone(), RelayOptions::default());
        let (socket, ra) = room.connect(clock());
        let _ = link.on_dialed(clock());
        devs.push((e, link, socket));
        for a in ra {
            if let RoomAction::Send { bytes, .. } = a {
                q.push_back((false, i, bytes));
            }
        }
        while let Some((to_room, i, bytes)) = q.pop_front() {
            if to_room {
                let sock = devs[i].2;
                for a in room.receive(sock, &bytes, clock()) {
                    if let RoomAction::Send { socket, bytes } = a {
                        if let Some(j) = devs.iter().position(|d| d.2 == socket) {
                            q.push_back((false, j, bytes));
                        }
                    }
                }
            } else {
                let (e, l, _) = &mut devs[i];
                for a in l.on_bytes(e, &bytes, clock()) {
                    if let Action::Send(b) = a {
                        q.push_back((true, i, b));
                    }
                }
            }
        }
    }
    (devs[1].0.state().read_row("notes", "n1").is_some()) as u32
}
