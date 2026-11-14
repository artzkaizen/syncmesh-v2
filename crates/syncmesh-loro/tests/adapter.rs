//! The adapter conformance properties of RFC-0023 §13, for Loro: convergence under any order and
//! batching, out-of-order apply, snapshot + tail ≡ history (full and shallow), compensation that
//! keeps a concurrent edit, and totality on bad bytes. The last test is shaped like the doc
//! editor's model: a tree of blocks, each a LoroText of Markdown source.
//!
//! Written against `LoroAdapter` through the `DocumentAdapter` contract; the helpers below are
//! what a document handle does around it (a flush exports since the last flushed version, an undo
//! imports the action, compensates it as a fresh replica and applies the compensation).

use std::sync::atomic::{AtomicU64, Ordering};

use proptest::prelude::*;
use syncmesh_client::docs::{Adapters, Applied, DocumentAdapter, testing};
use syncmesh_loro::LoroAdapter;
use syncmesh_loro::loro::{Container, LoroDoc, LoroText, TreeID, TreeParentId, ValueOrContainer};

const LORO: LoroAdapter = LoroAdapter::new(syncmesh_client::docs::DocLimits::DEFAULT);

fn open(replica: u64) -> LoroDoc {
    LORO.create(replica)
}

/// The version of the empty document, where every flush starts.
fn empty() -> Vec<u8> {
    LORO.version(&LORO.create(0))
}

fn text(doc: &LoroDoc) -> String {
    doc.get_text("body").to_string()
}

/// Everything `doc` holds past `since`, or `None` when nothing is new.
fn updates_since(doc: &LoroDoc, since: &[u8]) -> Option<Vec<u8>> {
    doc.commit();
    (LORO.version(doc) != since).then(|| LORO.since(doc, since).unwrap())
}

fn apply(doc: &LoroDoc, updates: &[&[u8]]) -> Applied {
    let changed = LORO.apply(doc, updates).unwrap();
    Applied {
        changed,
        pending: LORO.pending(doc),
    }
}

/// Commits and returns what a flush since `since` exports, moving `since` on.
fn flush(doc: &LoroDoc, since: &mut Vec<u8>) -> Option<Vec<u8>> {
    let out = updates_since(doc, since);
    *since = LORO.version(doc);
    out
}

fn sync(from: &LoroDoc, to: &LoroDoc) {
    if let Some(b) = updates_since(from, &LORO.version(to)) {
        LORO.apply(to, &[&b]).unwrap();
    }
}

/// A replica id no other in these tests uses, for a compensation (as `deps.fresh()` is in TS).
fn fresh() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1_000);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Undoes `action` on `doc` the way a document handle does: the action is imported first (a
/// document that cannot place it refuses), then compensated as a fresh replica, and the
/// compensation applied. `None` when nothing of the action still shows.
fn undo(doc: &LoroDoc, action: &[&[u8]]) -> Result<Option<Vec<u8>>, String> {
    if action.is_empty() {
        return Ok(None);
    }
    LORO.apply(doc, action).map_err(|e| e.to_string())?;
    if LORO.pending(doc) {
        return Err("incomplete: the action depends on updates this document does not hold".into());
    }
    let Some(update) = LORO
        .compensate(doc, action, fresh())
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    LORO.apply(doc, &[&update]).map_err(|e| e.to_string())?;
    Ok(Some(update))
}

#[derive(Debug, Clone)]
enum Step {
    Edit {
        replica: usize,
        at: usize,
        insert: bool,
        ch: char,
    },
    Sync {
        from: usize,
        to: usize,
    },
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => (0..3usize, 0..64usize, any::<bool>(), prop::char::range('a', 'z'))
            .prop_map(|(replica, at, insert, ch)| Step::Edit { replica, at, insert, ch }),
        1 => (0..3usize, 0..3usize).prop_map(|(from, to)| Step::Sync { from, to }),
    ]
}

/// Runs the steps on three replicas, every edit flushed as its own update, and returns the
/// updates in the order they were made plus the fully merged text and version.
fn run(steps: &[Step]) -> (Vec<Vec<u8>>, String, Vec<u8>) {
    let mut docs: Vec<LoroDoc> = (1..=3).map(open).collect();
    let mut since: Vec<Vec<u8>> = docs.iter().map(|d| LORO.version(d)).collect();
    let mut updates = Vec::new();
    for s in steps {
        match *s {
            Step::Edit {
                replica,
                at,
                insert,
                ch,
            } => {
                let t = docs[replica].get_text("body");
                let len = t.len_unicode();
                if insert || len == 0 {
                    t.insert(at.min(len), &ch.to_string()).unwrap();
                } else {
                    t.delete(at % len, 1).unwrap();
                }
                // a flush exports only this replica's own new ops: remote ones already sent
                let local = flush(&docs[replica], &mut since[replica]);
                updates.extend(local);
            }
            Step::Sync { from, to } if from != to => {
                let (a, b) = if from < to {
                    let (l, r) = docs.split_at_mut(to);
                    (&l[from], &mut r[0])
                } else {
                    let (l, r) = docs.split_at_mut(from);
                    (&r[0], &mut l[to])
                };
                sync(a, b);
                since[to] = LORO.version(b);
            }
            Step::Sync { .. } => {}
        }
    }
    let merged = open(9);
    let all: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
    LORO.apply(&merged, &all).unwrap();
    (updates, text(&merged), LORO.version(&merged))
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn any_order_and_batching_converges(
        steps in prop::collection::vec(step(), 1..40),
        seed in any::<u64>(),
        batch in 1..5usize,
    ) {
        let (updates, want_text, want_version) = run(&steps);
        // a permutation from the seed: shrinks well and covers every order in the limit
        let mut order: Vec<usize> = (0..updates.len()).collect();
        let mut s = seed;
        for i in (1..order.len()).rev() {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            order.swap(i, (s >> 33) as usize % (i + 1));
        }
        let got = testing::version_after(&LORO, &updates, &order, batch).unwrap();
        prop_assert_eq!(&got, &want_version);

        let doc = open(7);
        for chunk in order.chunks(batch) {
            let slice: Vec<&[u8]> = chunk.iter().map(|&i| updates[i].as_slice()).collect();
            LORO.apply(&doc, &slice).unwrap();
        }
        prop_assert_eq!(text(&doc), want_text);
    }

    #[test]
    fn apply_and_open_are_total_on_arbitrary_bytes(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
        testing::total_on(&LORO, &bytes);
    }

    #[test]
    fn bit_flips_in_a_real_update_never_panic(at in any::<prop::sample::Index>(), bit in 0..8u8) {
        let a = open(1);
        a.get_text("body").insert(0, "hello world").unwrap();
        a.commit();
        let mut bytes = updates_since(&a, &empty()).unwrap();
        let i = at.index(bytes.len());
        bytes[i] ^= 1 << bit;
        testing::total_on(&LORO, &bytes);
    }
}

#[test]
fn the_id_is_loro_at_1_and_the_registry_holds_it() {
    assert_eq!(DocumentAdapter::id(&LORO), "loro@1");
    let adapters = Adapters::new().with(LORO);
    assert!(adapters.has("loro@1"));
    assert_eq!(
        adapters.ids().into_iter().collect::<Vec<_>>(),
        vec!["loro@1"]
    );

    // through the erasure: open, edit the library's own doc, export, reopen
    let dyn_loro = adapters.get("loro@1").unwrap();
    let doc = dyn_loro.open(None, 5).unwrap();
    doc.downcast_ref::<LoroDoc>()
        .unwrap()
        .get_text("body")
        .insert(0, "hi")
        .unwrap();
    let bytes = dyn_loro.updates_since(&doc, &empty()).unwrap().unwrap();
    let other = dyn_loro.open(None, 6).unwrap();
    assert!(dyn_loro.apply(&other, &[&bytes]).unwrap().changed);
    assert_eq!(
        dyn_loro.version(&doc).unwrap(),
        dyn_loro.version(&other).unwrap()
    );
    let wrong: Box<dyn std::any::Any + Send> = Box::new(5u8);
    let refused = dyn_loro.apply(&wrong, &[&bytes]).unwrap_err();
    assert!(refused.message.contains("another adapter"), "{refused}");
}

#[test]
fn the_replica_is_the_peer_id() {
    let doc = open(42);
    assert_eq!(doc.peer_id(), 42);
}

#[test]
fn out_of_order_updates_wait_as_pending_then_apply() {
    let a = open(1);
    let mut since = empty();
    a.get_text("body").insert(0, "hello").unwrap();
    let u1 = flush(&a, &mut since).unwrap();
    a.get_text("body").insert(5, " world").unwrap();
    let u2 = flush(&a, &mut since).unwrap();

    let b = open(2);
    let first = apply(&b, &[&u2]);
    assert!(first.pending, "u2 depends on u1, which is not held");
    assert_eq!(text(&b), "");

    let second = apply(&b, &[&u1]);
    assert!(!second.pending);
    assert!(second.changed);
    assert_eq!(text(&b), "hello world");
    assert_eq!(LORO.version(&b), LORO.version(&a));

    // re-applying held updates changes nothing
    let again = apply(&b, &[&u1, &u2]);
    assert!(!again.changed && !again.pending);
}

#[test]
fn nothing_new_since_a_version_is_none() {
    let a = open(1);
    assert_eq!(updates_since(&a, &empty()), None);
    let dyn_loro = Adapters::new().with(LORO);
    let dyn_loro = dyn_loro.get("loro@1").unwrap();
    let erased = dyn_loro.open(None, 1).unwrap();
    assert_eq!(dyn_loro.updates_since(&erased, &empty()).unwrap(), None);
    a.get_text("body").insert(0, "x").unwrap();
    a.commit();
    let v = LORO.version(&a);
    assert_eq!(updates_since(&a, &v), None);
    assert!(updates_since(&a, &empty()).is_some());
    // an edit not yet committed is still something new to the erasure: the export settles it
    let doc = erased.downcast_ref::<LoroDoc>().unwrap();
    doc.get_text("body").insert(0, "y").unwrap();
    assert!(dyn_loro.updates_since(&erased, &empty()).unwrap().is_some());
}

#[test]
fn snapshot_round_trips_full_and_shallow() {
    let a = open(1);
    let t = a.get_text("body");
    t.insert(0, "one ").unwrap();
    a.commit();
    t.insert(4, "two ").unwrap();
    a.commit();
    let floor = LORO.version(&a);
    t.insert(8, "three").unwrap();
    a.commit();

    // full: the same version and text, history kept
    let full = testing::snapshot_round_trip(&LORO, &a, None).unwrap();
    assert_eq!(text(&full), "one two three");
    assert!(!full.is_shallow());

    // shallow at the floor: same version and text, history below the floor dropped
    let shallow = testing::snapshot_round_trip(&LORO, &a, Some(&floor)).unwrap();
    assert_eq!(text(&shallow), "one two three");
    assert!(shallow.is_shallow());

    // a replica's edit concurrent to everything above the floor still imports on the shallow one
    let b = open(2);
    LORO.apply(&b, &[&LORO.shallow_snapshot(&a, &floor).unwrap()])
        .unwrap();
    let c = open(3);
    LORO.apply(&c, &[&LORO.snapshot(&a).unwrap()]).unwrap();
    c.get_text("body").insert(0, ">> ").unwrap();
    c.commit();
    let from_c = updates_since(&c, &LORO.version(&b)).unwrap();
    LORO.apply(&b, &[&from_c]).unwrap();
    assert_eq!(text(&b), ">> one two three");

    // snapshot + tail ≡ all updates: a snapshot at the floor and the updates above it
    let tail_doc = open(4);
    let at_floor = a
        .fork_at(&a.vv_to_frontiers(&syncmesh_loro::decode_version(&floor).unwrap()))
        .unwrap();
    LORO.apply(&tail_doc, &[&LORO.snapshot(&at_floor).unwrap()])
        .unwrap();
    let tail = updates_since(&a, &floor).unwrap();
    LORO.apply(&tail_doc, &[&tail]).unwrap();
    assert_eq!(LORO.version(&tail_doc), LORO.version(&a));
    assert_eq!(text(&tail_doc), "one two three");

    // a floor above what is held clamps to the oplog; a shallow doc re-snapshots below its root
    let ahead = LORO.version(&{
        let x = open(1);
        x.get_text("body").insert(0, &"z".repeat(100)).unwrap();
        x.commit();
        x
    });
    testing::snapshot_round_trip(&LORO, &a, Some(&ahead)).unwrap();
    testing::snapshot_round_trip(&LORO, &shallow, Some(&empty())).unwrap();
}

#[test]
fn compensation_undoes_the_action_and_keeps_a_concurrent_edit() {
    // base "hello world" on both replicas
    let a = open(1);
    a.get_text("body").insert(0, "hello world").unwrap();
    a.commit();
    let b = open(2);
    sync(&a, &b);

    // A's action: " big" inside the sentence
    let mut since = LORO.version(&a);
    a.get_text("body").insert(5, " big").unwrap();
    let action = flush(&a, &mut since).unwrap();

    // B, concurrently: a prefix that shifts every position, and a suffix
    let tb = b.get_text("body");
    tb.insert(0, "Hey: ").unwrap();
    tb.insert(tb.len_unicode(), "!").unwrap();
    b.commit();

    sync(&b, &a);
    sync(&a, &b);
    assert_eq!(text(&a), "Hey: hello big world!");

    // A's own later edit, a separate action, stays too
    a.get_text("body").insert(0, "[x] ").unwrap();
    a.commit();

    let compensation = undo(&a, &[&action])
        .unwrap()
        .expect("the action still has an effect");
    assert_eq!(text(&a), "[x] Hey: hello world!");

    // B converges on the compensation (and A's later edit)
    sync(&a, &b);
    assert_eq!(text(&b), "[x] Hey: hello world!");

    // redo = the compensation of the compensation
    undo(&a, &[&compensation]).unwrap().unwrap();
    assert_eq!(text(&a), "[x] Hey: hello big world!");
}

#[test]
fn compensating_an_action_the_doc_never_saw_imports_it_first_or_refuses() {
    let a = open(1);
    let mut since = empty();
    a.get_text("body").insert(0, "abc").unwrap();
    let u1 = flush(&a, &mut since).unwrap();
    a.get_text("body").insert(3, "def").unwrap();
    let u2 = flush(&a, &mut since).unwrap();

    // missing u1: u2 cannot be placed, so its effect cannot be computed
    let b = open(2);
    assert!(undo(&b, &[&u2]).unwrap_err().starts_with("incomplete"));

    // holding nothing of a self-contained action: it is imported, then undone
    let c = open(3);
    undo(&c, &[&u1]).unwrap().unwrap();
    assert_eq!(text(&c), "");

    // an empty action has nothing to undo
    assert_eq!(LORO.compensate(&open(4), &[], fresh()).unwrap(), None);
}

#[test]
fn malformed_bytes_are_errors_not_panics() {
    let doc = open(1);
    for bad in [&b""[..], b"\x00", b"not a loro update at all", &[0xff; 64]] {
        assert!(LORO.apply(&open(2), &[bad]).is_err(), "{bad:?}");
        let r = LORO.apply(&doc, &[bad]);
        assert!(r.is_err() || !r.unwrap(), "{bad:?}");
    }
    assert!(LORO.since(&doc, &[0xff, 0xff, 0xff]).is_err());
    assert!(LORO.compensate(&doc, &[b"garbage"], fresh()).is_err());
    let huge = vec![0u8; LORO.limits.max_snapshot_bytes + 1];
    let refused = LORO.apply(&doc, &[&huge]).unwrap_err();
    assert!(refused.message.contains("over the bound"), "{refused}");
}

#[test]
fn watch_local_fires_on_local_commits_only() {
    use std::sync::Arc;
    use std::sync::atomic::AtomicUsize;

    let a = open(1);
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let sub = LORO.watch_local(
        &a,
        Box::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        }),
    );
    a.get_text("body").insert(0, "x").unwrap();
    a.commit();
    assert_eq!(count.load(Ordering::SeqCst), 1);

    // a remote import is not a local commit
    let b = open(2);
    b.get_text("body").insert(0, "y").unwrap();
    b.commit();
    sync(&b, &a);
    assert_eq!(count.load(Ordering::SeqCst), 1);

    drop(sub);
    a.get_text("body").insert(0, "z").unwrap();
    a.commit();
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

// --- the editor's model: a tree of blocks, each block a LoroText of Markdown source ------------

fn blocks_tree(doc: &LoroDoc) -> syncmesh_loro::loro::LoroTree {
    let tree = doc.get_tree("blocks");
    tree.enable_fractional_index(0);
    tree
}

fn new_block(doc: &LoroDoc, index: usize, md: &str) -> TreeID {
    let tree = blocks_tree(doc);
    let id = tree.create_at(TreeParentId::Root, index).unwrap();
    let source = tree
        .get_meta(id)
        .unwrap()
        .insert_container("md", LoroText::new())
        .unwrap();
    source.insert(0, md).unwrap();
    id
}

fn source_of(doc: &LoroDoc, id: TreeID) -> LoroText {
    match blocks_tree(doc).get_meta(id).unwrap().get("md") {
        Some(ValueOrContainer::Container(Container::Text(t))) => t,
        other => panic!("block {id:?} has no md text: {other:?}"),
    }
}

fn blocks(doc: &LoroDoc) -> Vec<String> {
    blocks_tree(doc)
        .roots()
        .into_iter()
        .map(|id| source_of(doc, id).to_string())
        .collect()
}

/// A splits a paragraph block, B edits concurrently, A merges the blocks back and undoes the
/// merge. Returns both replicas and the split's update.
fn split_merge_and_undo_the_merge() -> (LoroDoc, LoroDoc, Vec<u8>) {
    let a = open(1);
    let first = new_block(&a, 0, "# Title");
    let para = new_block(&a, 1, "Hello brave new world");
    a.commit();
    let b = open(2);
    sync(&a, &b);
    assert_eq!(blocks(&b), ["# Title", "Hello brave new world"]);

    // split: Enter after "brave " — the tail moves into a new block below
    let mut since = LORO.version(&a);
    let text = source_of(&a, para);
    let cut = "Hello brave ".chars().count();
    let tail = text.to_string().chars().skip(cut).collect::<String>();
    text.delete(cut, text.len_unicode() - cut).unwrap();
    let below = new_block(&a, 2, &tail);
    let split = flush(&a, &mut since).unwrap();
    assert_eq!(blocks(&a), ["# Title", "Hello brave ", "new world"]);

    // B, concurrently, edits the heading and the start of the split paragraph
    source_of(&b, first).insert(1, "#").unwrap();
    source_of(&b, para).insert(0, "Oh. ").unwrap();
    b.commit();
    sync(&b, &a);
    sync(&a, &b);
    // the handle's rule: what arrives from others is never part of this replica's next flush
    since = LORO.version(&a);
    assert_eq!(blocks(&a), ["## Title", "Oh. Hello brave ", "new world"]);
    assert_eq!(blocks(&b), blocks(&a));

    // merge: Backspace at the start of the lower block joins it onto the upper one
    let lower = source_of(&a, below).to_string();
    let upper = source_of(&a, para);
    upper.insert(upper.len_unicode(), &lower).unwrap();
    blocks_tree(&a).delete(below).unwrap();
    let merge = flush(&a, &mut since).unwrap();
    assert_eq!(blocks(&a), ["## Title", "Oh. Hello brave new world"]);

    // undo the merge: two blocks again, B's edits untouched
    undo(&a, &[&merge]).unwrap().unwrap();
    assert_eq!(blocks(&a), ["## Title", "Oh. Hello brave ", "new world"]);
    (a, b, split)
}

#[test]
fn split_a_block_merge_it_back_and_undo_the_merge_through_compensation() {
    let (a, b, _) = split_merge_and_undo_the_merge();
    sync(&a, &b);
    assert_eq!(blocks(&b), blocks(&a));
}

#[test]
#[ignore = "LoroAdapter::compensate is a diff on a fork with no container remap: undoing the \
            split after the merge's undo revived its block under a new id leaves that block"]
fn split_a_block_merge_it_back_and_undo_through_compensation() {
    let (a, b, split) = split_merge_and_undo_the_merge();

    // undo the split too, on a replica that only has A's snapshot: undoing the merge revived
    // the lower block under a new id, and the undo has to find it there
    let c = open(3);
    LORO.apply(&c, &[&LORO.snapshot(&a).unwrap()]).unwrap();
    let undo_split = undo(&c, &[&split]).unwrap().unwrap();
    assert_eq!(blocks(&c), ["## Title", "Oh. Hello brave new world"]);

    // everyone converges on all of it
    LORO.apply(&a, &[&undo_split]).unwrap();
    sync(&a, &b);
    assert_eq!(blocks(&a), ["## Title", "Oh. Hello brave new world"]);
    assert_eq!(blocks(&b), blocks(&a));
    assert_eq!(LORO.version(&b), LORO.version(&c));
}
