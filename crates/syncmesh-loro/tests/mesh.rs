//! `mesh.docs().open(...)` on the assembled tokio device: two meshes through the Rust room, a Loro
//! document edited on one, flushed on the pacing, applied on the other, and undone across both.

use std::time::Duration;

use syncmesh_client::core::event::PartitionKey;
use syncmesh_client::core::identity::Identity;
use syncmesh_client::doc_set::DocColumn;
use syncmesh_client::docs::Adapters;
use syncmesh_client::driver::serve_room;
use syncmesh_client::mesh::{DocHandle, Mesh, MeshDocsOptions, MeshEvent, MeshOptions};
use syncmesh_client::relay::RelayOptions;
use syncmesh_client::room::{Room, RoomOptions};
use syncmesh_client::{EngineOptions, MemoryEventStore};
use syncmesh_loro::LoroAdapter;
use tokio::time::timeout;

const STEP: Duration = Duration::from_secs(20);

async fn room() -> (String, syncmesh_client::core::event::PeerId) {
    let identity = Identity::from_seed(&[9; 32]);
    let key = identity.peer_id().clone();
    let room = Room::new(
        identity,
        Box::new(MemoryEventStore::new()),
        RoomOptions::default(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(serve_room(listener, room));
    (format!("ws://127.0.0.1:{port}/docs"), key)
}

fn device(n: u8, url: &str, key: &syncmesh_client::core::event::PeerId) -> Mesh {
    Mesh::open(
        MeshOptions {
            identity: Identity::from_seed(&[n; 32]),
            url: url.to_owned(),
            relay: RelayOptions {
                relay_key: Some(key.clone()),
                reconnect_ms: 50,
                ..RelayOptions::default()
            },
            engine: EngineOptions::default(),
            store: Box::new(MemoryEventStore::new()),
            state_store: None,
            blob_store: None,
            issuer: None,
            keyring: None,
            docs: MeshDocsOptions {
                adapters: Adapters::new().with(LoroAdapter::default()),
                ..MeshDocsOptions::default()
            },
            carried_answers: None,
        },
        &tokio::runtime::Handle::current(),
    )
    .unwrap()
}

async fn until(mesh: &mut Mesh, want: impl Fn(&MeshEvent) -> bool) {
    timeout(STEP, async {
        loop {
            let e = mesh.next_event().await.expect("the mesh ended");
            if want(&e) {
                return;
            }
        }
    })
    .await
    .expect("waited too long for a mesh event")
}

fn text(h: &DocHandle<LoroAdapter>) -> String {
    h.doc().get_text("body").to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_document_flushes_applies_remotely_and_undoes_across_meshes() {
    let (url, key) = room().await;
    let mut a = device(1, &url, &key);
    let mut b = device(2, &url, &key);
    until(&mut a, |e| matches!(e, MeshEvent::CaughtUp)).await;
    until(&mut b, |e| matches!(e, MeshEvent::CaughtUp)).await;

    let column = DocColumn::new("notes", "content", &LoroAdapter::default());
    let partition = Some(PartitionKey::parse("workspace:w1").unwrap());
    let ha = a
        .docs()
        .open::<LoroAdapter>(&column, partition.clone(), "n1")
        .unwrap();
    let hb = b
        .docs()
        .open::<LoroAdapter>(&column, partition.clone(), "n1")
        .unwrap();
    // two opens of one address share one document
    let ha2 = a
        .docs()
        .open::<LoroAdapter>(&column, partition.clone(), "n1")
        .unwrap();

    {
        let d = ha.doc();
        d.get_text("body").insert(0, "Hello").unwrap();
        d.commit();
    }
    assert_eq!(text(&ha2), "Hello");
    // the pacing task flushes after 300 ms of quiet; b applies it
    until(&mut b, |e| matches!(e, MeshEvent::DocsChanged(_))).await;
    assert_eq!(text(&hb), "Hello");

    {
        let d = hb.doc();
        let t = d.get_text("body");
        t.insert(t.len_unicode(), " world").unwrap();
        d.commit();
    }
    until(&mut a, |e| matches!(e, MeshEvent::DocsChanged(_))).await;
    assert_eq!(text(&ha), "Hello world");

    let undone = a.undo().unwrap();
    assert!(undone.action.is_some());
    assert_eq!(text(&ha), " world");
    until(&mut b, |e| matches!(e, MeshEvent::DocsChanged(_))).await;
    assert_eq!(text(&hb), " world");

    a.stop().await;
    b.stop().await;
}
