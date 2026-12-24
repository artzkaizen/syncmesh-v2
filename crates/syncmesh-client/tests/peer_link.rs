//! The peer link (gap U3's radios), two Rust devices with nothing between them, synchronously and
//! with explicit clocks: every framing a medium may need, the handshake's refusals and its restart,
//! the gap rule, digests, custody, presence, the join exchange and a floor (D46), and liveness.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use syncmesh_client::peer::{
    DEFAULT_KEEPALIVE_MS, NOT_ADMITTED, OLDER_PEER, QUIET, UNPINNED, UPDATE_NEEDED,
};
use syncmesh_client::{
    Engine, EngineOptions, Framing, GrantRegistry, JoinOutcome, Manifest, MemoryEventStore,
    MemoryStateStore, PeerAction, PeerLink, PeerOptions, PeerSession, Rejoins, SessionOptions,
    ValidatorOptions,
};
use syncmesh_core::envelope::envelope;
use syncmesh_core::event::{Change, PartitionKey, PeerId};
use syncmesh_core::event_codec::encode_event_core_with;
use syncmesh_core::frames::{
    Alive, Frame, PROTOCOL_VERSION, alive_frame, cursors_frame, decode_frame, event_frame,
    grant_frame,
};
use syncmesh_core::grant::{GrantRequest, issue_grant, parse_grant};
use syncmesh_core::identity::Identity;
use syncmesh_core::record::{CellValue, Row};

const NOW: i64 = 1_700_000_000_000;

fn identity(n: u8) -> Identity {
    Identity::from_seed(&[n; 32])
}

fn engine(n: u8) -> Engine {
    Engine::open(
        identity(n),
        Box::new(MemoryEventStore::new()),
        Some(Box::new(MemoryStateStore::new())),
        EngineOptions {
            now_ms: Some(Box::new(|| NOW)),
            ..EngineOptions::default()
        },
    )
    .expect("engine")
}

fn note(key: &str, body: &str) -> Change {
    let mut row = Row::new();
    row.insert("body".to_owned(), CellValue::text(body));
    Change::Insert {
        table: "notes".into(),
        key: key.into(),
        row,
    }
}

fn write(engine: &mut Engine, key: &str, body: &str) -> syncmesh_client::StoredEvent {
    engine
        .mutate("notes.create", vec![note(key, body)], None)
        .expect("a write")
        .entry
}

fn body(engine: &Engine, key: &str) -> Option<CellValue> {
    engine
        .state()
        .read_row("notes", key)
        .and_then(|row| row.get("body").cloned())
}

/// One end of a link under test: the device, its link, and what it has been told.
struct End {
    engine: Engine,
    link: PeerLink,
    facts: Vec<PeerAction>,
    /// What this end put on the medium and the other has not read yet.
    wire: Vec<Vec<u8>>,
    closed: Option<String>,
    /// The first unit this end put on the medium: its hello.
    hello: Vec<u8>,
}

impl End {
    fn open(n: u8, options: PeerOptions) -> End {
        End::over(engine(n), n, options)
    }

    fn over(engine: Engine, n: u8, options: PeerOptions) -> End {
        let peripheral = matches!(options.framing, Framing::BlePeripheral { .. });
        let (link, actions) = PeerLink::open(identity(n), options, NOW);
        let mut end = End {
            engine,
            link,
            facts: Vec::new(),
            wire: Vec::new(),
            closed: None,
            hello: Vec::new(),
        };
        end.take(actions);
        if !peripheral {
            end.hello = end.wire.first().cloned().expect("a hello first");
        }
        end
    }

    fn take(&mut self, actions: Vec<PeerAction>) {
        for action in actions {
            match action {
                PeerAction::Send(bytes) => self.wire.push(bytes),
                PeerAction::SendLatest { units, .. } => self.wire.extend(units),
                PeerAction::Close { reason } => self.closed = Some(reason),
                fact => self.facts.push(fact),
            }
        }
    }
}

/// What `from` wrote, read by `to`.
fn deliver(from: &mut End, to: &mut End, split: bool) {
    let units = std::mem::take(&mut from.wire);
    if from.closed.is_some() {
        return;
    }
    for unit in units {
        let pieces: Vec<Vec<u8>> = if split {
            unit.iter().map(|byte| vec![*byte]).collect()
        } else {
            vec![unit]
        };
        for piece in pieces {
            let actions = to.link.on_bytes(&mut to.engine, &piece, NOW);
            to.take(actions);
        }
    }
}

/// Delivers what each end wrote to the other until neither has anything left to say. `split`
/// cuts every unit into single bytes, as a stream may deliver them.
fn pump(a: &mut End, b: &mut End, split: bool) {
    for _ in 0..200 {
        if a.wire.is_empty() && b.wire.is_empty() {
            return;
        }
        deliver(a, b, split);
        deliver(b, a, split);
    }
    panic!("the two ends never went quiet");
}

fn options(framing: Framing) -> PeerOptions {
    PeerOptions {
        framing,
        ..PeerOptions::default()
    }
}

fn converge(framing: Framing, split: bool) {
    let mut a = End::open(1, options(framing));
    let mut b = End::open(2, options(framing));
    // written before the link: the cursors exchanged on open carry them across
    write(&mut a.engine, "a1", "from a");
    write(&mut b.engine, "b1", "from b");
    pump(&mut a, &mut b, split);
    assert_eq!(a.link.peer(), Some(identity(2).peer_id()));
    assert_eq!(b.link.peer(), Some(identity(1).peer_id()));
    assert_eq!(body(&a.engine, "b1"), Some(CellValue::text("from b")));
    assert_eq!(body(&b.engine, "a1"), Some(CellValue::text("from a")));

    // and live: a write handed to the link is folded on the far side
    let entry = write(&mut a.engine, "a2", "live");
    let actions = a.link.on_local_write(&entry);
    a.take(actions);
    pump(&mut a, &mut b, split);
    assert_eq!(body(&b.engine, "a2"), Some(CellValue::text("live")));
    assert_eq!(a.engine.state(), b.engine.state(), "one state on both ends");
    for end in [&a, &b] {
        assert!(end.closed.is_none(), "{:?}", end.closed);
        assert!(
            !end.facts
                .iter()
                .any(|f| matches!(f, PeerAction::Dropped(_))),
            "{:?}",
            end.facts
        );
    }
}

#[test]
fn two_devices_converge_directly_over_a_stream() {
    converge(Framing::STREAM, false);
}

#[test]
fn a_stream_delivered_one_byte_at_a_time_still_converges() {
    converge(Framing::STREAM, true);
}

#[test]
fn two_devices_converge_over_a_message_medium() {
    converge(Framing::Messages, false);
}

#[test]
fn tagged_ble_accounts_for_the_tag_and_filters_other_connections() {
    let mut central = End::open(1, options(Framing::BleCentral { write_limit: 40 }));
    let mut peripheral = End::open(2, options(Framing::BlePeripheral { write_limit: 40 }));
    assert!(peripheral.wire.is_empty());
    let tag = central.hello[..4].to_vec();
    assert!(
        central
            .wire
            .iter()
            .all(|p| p.starts_with(&tag) && p.len() <= 40)
    );
    deliver(&mut central, &mut peripheral, false);
    assert!(!peripheral.wire.is_empty());
    for unit in &peripheral.wire {
        assert!(unit.starts_with(&tag) && unit.len() <= 40);
        let mut foreign = unit.clone();
        foreign[0] ^= 1;
        assert!(
            central
                .link
                .on_bytes(&mut central.engine, &foreign, NOW)
                .is_empty()
        );
    }
    assert!(!central.link.is_established());
    pump(&mut central, &mut peripheral, false);
    assert!(central.link.is_established() && peripheral.link.is_established());
    let entry = write(&mut peripheral.engine, "p1", "from the peripheral");
    let actions = peripheral.link.on_local_write(&entry);
    peripheral.take(actions);
    peripheral.wire.reverse();
    pump(&mut central, &mut peripheral, false);
    assert_eq!(
        body(&central.engine, "p1"),
        Some(CellValue::text("from the peripheral"))
    );
}

#[test]
fn two_devices_converge_over_ble_fragments_no_wider_than_a_write() {
    let mut a = End::open(1, options(Framing::fragments(40)));
    let mut b = End::open(2, options(Framing::fragments(40)));
    write(
        &mut a.engine,
        "a1",
        "a body long enough to need several fragments of forty bytes",
    );
    pump(&mut a, &mut b, false);
    assert!(body(&b.engine, "a1").is_some());
    // every unit is one write: header and all, within the limit
    let entry = write(
        &mut b.engine,
        "b1",
        "and back the other way, cut up the same",
    );
    let actions = b.link.on_local_write(&entry);
    b.take(actions);
    assert!(b.wire.len() > 1, "a frame took several fragments");
    assert!(b.wire.iter().all(|unit| unit.len() <= 40));
    // and arriving in reverse, as a radio may deliver them, still one frame
    b.wire.reverse();
    pump(&mut a, &mut b, false);
    assert!(body(&a.engine, "b1").is_some());
    assert_eq!(a.engine.state(), b.engine.state());
}

#[test]
fn a_pinned_link_refuses_a_hello_from_another_key() {
    let pinned = PeerOptions {
        peer_key: Some(identity(9).peer_id().clone()),
        ..PeerOptions::default()
    };
    let mut a = End::open(1, pinned);
    let mut b = End::open(2, PeerOptions::default());
    write(&mut b.engine, "b1", "secret");
    pump(&mut a, &mut b, false);
    assert_eq!(a.closed.as_deref(), Some(UNPINNED));
    assert!(a.facts.contains(&PeerAction::Refused {
        peer: identity(2).peer_id().clone(),
        reason: UNPINNED.to_owned(),
    }));
    assert!(!a.link.is_established());
    assert_eq!(
        body(&a.engine, "b1"),
        None,
        "nothing crossed a refused link"
    );
}

#[test]
fn the_door_refuses_a_proved_peer_it_does_not_admit() {
    let door = PeerOptions {
        admits: Some(Box::new(|peer: &PeerId| peer != identity(2).peer_id())),
        ..PeerOptions::default()
    };
    let mut a = End::open(1, door);
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    assert_eq!(a.closed.as_deref(), Some(NOT_ADMITTED));
    assert!(
        a.facts
            .iter()
            .any(|f| matches!(f, PeerAction::Refused { reason, .. } if reason == NOT_ADMITTED))
    );
}

fn granted(issuer: &Identity, devices: &[u8]) -> Arc<Mutex<GrantRegistry>> {
    let mut registry = GrantRegistry::new(issuer.peer_id().clone());
    for device in devices {
        let wire = issue_grant(
            issuer,
            &GrantRequest {
                account: format!("acct_{device}"),
                device: identity(*device).peer_id().clone(),
                role: Some("member".to_owned()),
                partitions: vec![PartitionKey::parse("org:acme").unwrap()],
                claims: std::collections::BTreeMap::new(),
                keys: Vec::new(),
                valid_for_ms: 86_400_000,
                now_ms: NOW,
            },
        );
        registry.register(&wire, NOW).unwrap();
    }
    Arc::new(Mutex::new(registry))
}

/// A door that admits whoever `held` has a grant for.
fn granted_door(held: &Arc<Mutex<GrantRegistry>>) -> PeerOptions {
    let known = held.clone();
    PeerOptions {
        admits: Some(Box::new(move |peer: &PeerId| {
            known.lock().unwrap().get(peer, NOW).is_some()
        })),
        session: SessionOptions {
            grants: Some(held.clone()),
            ..SessionOptions::default()
        },
        ..PeerOptions::default()
    }
}

/// A grant reaches a device only over a link its door admitted, so a peer the door has not heard
/// of presents its own.
#[test]
fn a_door_that_has_not_heard_of_a_peer_takes_the_grant_it_presents() {
    let issuer = identity(9);
    let (ours, theirs) = (granted(&issuer, &[1]), granted(&issuer, &[2]));
    let mut a = End::open(1, granted_door(&ours));
    let mut b = End::open(2, granted_door(&theirs));
    write(&mut b.engine, "b1", "behind the door");
    cross(&mut a, &mut b);
    assert!(a.closed.is_none() && b.closed.is_none());
    assert!(
        ours.lock()
            .unwrap()
            .get(identity(2).peer_id(), NOW)
            .is_some()
    );
    assert_eq!(
        body(&a.engine, "b1"),
        Some(CellValue::text("behind the door"))
    );
}

#[test]
fn a_stranger_that_asks_to_be_let_in_is_heard_and_then_hung_up_on() {
    let held = granted(&identity(9), &[1]);
    let mut a = End::open(1, granted_door(&held));
    let mut stranger = End::open(
        2,
        PeerOptions {
            asks: Some("Bob's phone".to_owned()),
            ..PeerOptions::default()
        },
    );
    cross(&mut a, &mut stranger);
    assert!(a.facts.contains(&PeerAction::GrantRequest {
        peer_id: identity(2).peer_id().clone(),
        invite: Some("Bob's phone".to_owned()),
    }));
    assert!(a.closed.is_none(), "it may still present a grant");
    let actions = a.link.on_tick(&a.engine, NOW + 1_000);
    a.take(actions);
    assert_eq!(a.closed.as_deref(), Some(NOT_ADMITTED));
    assert!(!a.link.is_established());
}

/// What each end wrote reaches the other, close or no close: a medium delivers what was written
/// before it was hung up on. Run until neither has anything left to say.
fn cross(a: &mut End, b: &mut End) {
    for _ in 0..200 {
        let (from_a, from_b) = (std::mem::take(&mut a.wire), std::mem::take(&mut b.wire));
        if from_a.is_empty() && from_b.is_empty() {
            return;
        }
        for unit in from_a {
            let actions = b.link.on_bytes(&mut b.engine, &unit, NOW);
            b.take(actions);
        }
        for unit in from_b {
            let actions = a.link.on_bytes(&mut a.engine, &unit, NOW);
            a.take(actions);
        }
    }
    panic!("the two ends never went quiet");
}

fn speaking(version: u64) -> PeerOptions {
    PeerOptions {
        version,
        ..PeerOptions::default()
    }
}

fn refused_for(end: &End, why: &str) -> bool {
    end.facts
        .iter()
        .any(|f| matches!(f, PeerAction::Refused { reason, .. } if reason == why))
}

fn outdated(end: &End) -> Vec<u64> {
    end.facts
        .iter()
        .filter_map(|f| match f {
            PeerAction::Outdated { version, .. } => Some(*version),
            _ => None,
        })
        .collect()
}

/// plan/api-redesign.md, 15.0 part 1: one protocol version, said by both ends before anything
/// else is read. Another version ends the link on both sides, and the older one is told.
#[test]
fn an_older_device_and_a_newer_one_both_end_the_link_and_only_the_older_needs_an_update() {
    let mut older = End::open(1, speaking(PROTOCOL_VERSION));
    let mut newer = End::open(2, speaking(PROTOCOL_VERSION + 1));
    write(&mut older.engine, "a1", "from the older build");
    write(&mut newer.engine, "b1", "from the newer build");
    cross(&mut older, &mut newer);
    assert_eq!(older.closed.as_deref(), Some(UPDATE_NEEDED));
    assert_eq!(newer.closed.as_deref(), Some(OLDER_PEER));
    assert_eq!(outdated(&older), vec![PROTOCOL_VERSION + 1]);
    assert_eq!(outdated(&newer), Vec::<u64>::new());
    assert!(refused_for(&older, UPDATE_NEEDED) && refused_for(&newer, OLDER_PEER));
    assert!(older.link.is_closed() && newer.link.is_closed());
    // nothing of either build's log was read by the other's rules
    assert_eq!(body(&older.engine, "b1"), None);
    assert_eq!(body(&newer.engine, "a1"), None);
}

#[test]
fn a_newer_peer_the_door_would_not_admit_is_refused_with_no_word_of_an_update() {
    let door = PeerOptions {
        admits: Some(Box::new(|peer: &PeerId| peer != identity(2).peer_id())),
        ..speaking(PROTOCOL_VERSION)
    };
    let mut a = End::open(1, door);
    let mut stranger = End::open(2, speaking(PROTOCOL_VERSION + 4));
    cross(&mut a, &mut stranger);
    // the door answered first: whatever number the stranger claims is never believed
    assert_eq!(a.closed.as_deref(), Some(NOT_ADMITTED));
    assert_eq!(
        outdated(&a),
        Vec::<u64>::new(),
        "a stranger claims any number"
    );
}

#[test]
fn a_peer_that_never_opened_the_session_is_left_as_it_was_before_the_exchange() {
    let mut a = End::open(1, PeerOptions::default());
    let b = End::open(2, PeerOptions::default());
    // its hello arrives and ours never reached it: it seals nothing under the session
    let actions = a.link.on_bytes(&mut a.engine, &b.hello, NOW);
    a.take(actions);
    // nothing waits on its version: the link's own liveness is what finds a link nothing crosses
    let actions = a.link.on_tick(&a.engine, NOW + 1_000);
    a.take(actions);
    assert!(a.closed.is_none(), "{:?}", a.closed);
    assert!(
        !a.facts
            .iter()
            .any(|f| matches!(f, PeerAction::Refused { .. })),
        "{:?}",
        a.facts
    );
}

#[test]
fn a_far_side_whose_version_was_not_heard_is_not_hung_up_on() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    write(&mut b.engine, "b1", "sealed behind a version that was lost");
    let b_hello = std::mem::take(&mut b.wire).remove(0);
    let a_hello = std::mem::take(&mut a.wire).remove(0);
    let actions = a.link.on_bytes(&mut a.engine, &b_hello, NOW);
    a.take(actions);
    let actions = b.link.on_bytes(&mut b.engine, &a_hello, NOW);
    b.take(actions);
    // b's version is the first unit it sealed: sessions that start over while frames are in
    // flight lose one, and what arrives first is whatever the session says next
    let mut said = std::mem::take(&mut b.wire);
    said.remove(0);
    for unit in said {
        let actions = a.link.on_bytes(&mut a.engine, &unit, NOW);
        a.take(actions);
    }
    assert!(a.closed.is_none(), "{:?}", a.closed);
    assert!(
        !a.facts
            .iter()
            .any(|f| matches!(f, PeerAction::Refused { .. }))
    );
    // the session goes on as it did before the exchange
    pump(&mut a, &mut b, false);
    assert!(body(&a.engine, "b1").is_some());
}

#[test]
fn a_peer_that_restarts_as_a_newer_build_ends_the_session_it_had() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    assert!(a.link.is_established() && b.link.is_established());
    let engine = std::mem::replace(&mut b.engine, engine(2));
    let mut b = End::over(engine, 2, speaking(PROTOCOL_VERSION + 2));
    cross(&mut a, &mut b);
    assert_eq!(outdated(&a), vec![PROTOCOL_VERSION + 2]);
    assert_eq!(a.closed.as_deref(), Some(UPDATE_NEEDED));
    assert_eq!(b.closed.as_deref(), Some(OLDER_PEER));
}

#[test]
fn a_peer_that_restarts_on_the_same_link_supersedes_the_session() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    assert!(a.link.is_established() && b.link.is_established());

    // b's process restarts; its medium is the one a was already holding, and nothing said so
    let mut engine = std::mem::replace(&mut b.engine, engine(2));
    write(&mut engine, "b1", "after the restart");
    let mut b = End::over(engine, 2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    assert!(
        a.facts
            .contains(&PeerAction::Superseded(identity(2).peer_id().clone())),
        "{:?}",
        a.facts
    );
    assert_eq!(
        body(&a.engine, "b1"),
        Some(CellValue::text("after the restart"))
    );
    assert!(a.closed.is_none());

    // a hello this link has already agreed a session under, offered again, is refused
    let replayed = b.hello.clone();
    let actions = a.link.on_bytes(&mut a.engine, &replayed, NOW);
    assert!(
        actions.iter().any(
            |f| matches!(f, PeerAction::Dropped(why) if why.contains("already agreed a session"))
        ),
        "{actions:?}"
    );
    assert!(a.link.is_established());
}

#[test]
fn hellos_that_cross_on_a_live_link_settle_on_one_session_rather_than_re_keying_forever() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);

    // b restarts twice before a hears anything sealed: a supersedes on the first hello and its
    // answer crosses the second, which is then the answer to a's, not a call for another
    let engine = std::mem::replace(&mut b.engine, engine(2));
    let first = End::over(engine, 2, PeerOptions::default());
    let mut engine = first.engine;
    write(&mut engine, "b1", "after two restarts");
    let mut b = End::over(engine, 2, PeerOptions::default());
    let actions = a.link.on_bytes(&mut a.engine, &first.hello, NOW);
    a.take(actions);
    pump(&mut a, &mut b, false);
    let superseded = |end: &End| {
        end.facts
            .iter()
            .filter(|f| matches!(f, PeerAction::Superseded(_)))
            .count()
    };
    assert_eq!(superseded(&a), 2, "{:?}", a.facts);
    assert!(superseded(&b) <= 1, "{:?}", b.facts);
    assert!(a.link.is_established() && b.link.is_established());
    assert_eq!(
        body(&a.engine, "b1"),
        Some(CellValue::text("after two restarts"))
    );
    let entry = write(&mut a.engine, "a1", "and back");
    let actions = a.link.on_local_write(&entry);
    a.take(actions);
    pump(&mut a, &mut b, false);
    assert_eq!(body(&b.engine, "a1"), Some(CellValue::text("and back")));
}

// --- the session, over plaintext frames -------------------------------------------------------

/// A session on `engine` with a peer `n`, and the frames it opened with.
fn session(
    engine: &Engine,
    me: u8,
    peer: u8,
    options: SessionOptions,
) -> (PeerSession, Vec<PeerAction>) {
    PeerSession::open(
        identity(me),
        identity(peer).peer_id().clone(),
        options,
        engine,
    )
}

fn sent(actions: &[PeerAction]) -> Vec<Vec<u8>> {
    actions
        .iter()
        .flat_map(|a| match a {
            PeerAction::Send(bytes) => vec![bytes.clone()],
            PeerAction::SendLatest { units, .. } => units.clone(),
            _ => Vec::new(),
        })
        .collect()
}

fn kinds(actions: &[PeerAction]) -> Vec<&'static str> {
    sent(actions)
        .iter()
        .map(|bytes| decode_frame(bytes).expect("a frame").kind())
        .collect()
}

/// `n` events by author `who`, as event frames in sequence order.
fn authored(who: u8, n: usize) -> Vec<Vec<u8>> {
    let mut author = engine(who);
    for i in 0..n {
        write(&mut author, &format!("{who}-{i}"), "x");
    }
    author
        .all_events()
        .unwrap()
        .iter()
        .map(|e| event_frame(&e.envelope().unwrap()))
        .collect()
}

#[test]
fn an_event_past_a_hole_waits_for_the_hole_and_then_folds_in_order() {
    let mut receiver = engine(1);
    let (mut s, _) = session(&receiver, 1, 3, SessionOptions::default());
    let frames = authored(3, 3);
    for frame in [&frames[1], &frames[2]] {
        let actions = s.on_frame(&mut receiver, frame, NOW);
        assert!(!actions.iter().any(|a| matches!(a, PeerAction::Folded(_))));
    }
    assert!(receiver.state().read_rows("notes").is_empty());
    let actions = s.on_frame(&mut receiver, &frames[0], NOW);
    let folded: Vec<usize> = actions
        .iter()
        .filter_map(|a| match a {
            PeerAction::Folded(batch) => Some(batch.event_count),
            _ => None,
        })
        .collect();
    assert_eq!(
        folded,
        vec![3],
        "the run folds whole once the hole is filled"
    );
    // and the fold is announced: our cursors follow it
    assert_eq!(kinds(&actions).last(), Some(&"cursors"));
    assert_eq!(receiver.cursors()[identity(3).peer_id()].get(), 3);
}

#[test]
fn a_hole_the_holdback_cannot_hold_asks_again_from_the_cursors() {
    let mut receiver = engine(1);
    let options = SessionOptions {
        gap_limit: 1,
        ..SessionOptions::default()
    };
    let (mut s, _) = session(&receiver, 1, 3, options);
    let frames = authored(3, 3);
    let first = s.on_frame(&mut receiver, &frames[2], NOW);
    assert!(kinds(&first).is_empty());
    let overflowed = s.on_frame(&mut receiver, &frames[1], NOW);
    assert_eq!(kinds(&overflowed), vec!["cursors"]);
    let Frame::Cursors { cursors, .. } = decode_frame(&sent(&overflowed)[0]).unwrap() else {
        unreachable!()
    };
    assert!(cursors.is_empty(), "nothing of the author is held yet");
}

#[test]
fn a_cursors_frame_is_answered_with_what_the_peer_lacks_and_a_digest() {
    let mut holder = engine(1);
    write(&mut holder, "h1", "one");
    write(&mut holder, "h2", "two");
    let (mut s, opened) = session(&holder, 1, 2, SessionOptions::default());
    assert_eq!(kinds(&opened), vec!["cursors"]);
    // the asker's own cursors, from a session on its own engine
    let mut asker = engine(2);
    let (mut theirs, asked) = session(&asker, 2, 1, SessionOptions::default());
    let answer = s.on_frame(&mut holder, &sent(&asked)[0], NOW);
    assert_eq!(kinds(&answer), vec!["event", "event", "digest"]);
    for frame in sent(&answer) {
        let actions = theirs.on_frame(&mut asker, &frame, NOW);
        assert!(
            !actions
                .iter()
                .any(|a| matches!(a, PeerAction::Divergence { .. })),
            "{actions:?}"
        );
    }
    assert_eq!(asker.state(), holder.state());
}

#[test]
fn a_digest_at_the_same_position_over_other_rows_is_divergence() {
    let mut a = engine(1);
    let mut b = engine(2);
    // a local-only row: no cursor counts it, and the digest does
    a.mutate_local("notes.create", vec![note("mine", "only here")], None)
        .expect("a local write");
    let (mut sa, opened_a) = session(&a, 1, 2, SessionOptions::default());
    let (mut sb, _) = session(&b, 2, 1, SessionOptions::default());
    let answer = sb.on_frame(&mut b, &sent(&opened_a)[0], NOW);
    let digest = sent(&answer)
        .into_iter()
        .find(|f| decode_frame(f).unwrap().kind() == "digest")
        .expect("a digest answers the cursors");
    let actions = sa.on_frame(&mut a, &digest, NOW);
    assert!(
        actions.contains(&PeerAction::Divergence {
            tables: vec!["notes".to_owned()]
        }),
        "{actions:?}"
    );

    // a peer at another position is merely behind or ahead, and says nothing comparable
    write(&mut b, "b1", "one");
    let (mut sb, _) = session(&b, 2, 1, SessionOptions::default());
    let answer = sb.on_frame(&mut b, &sent(&opened_a)[0], NOW);
    for frame in sent(&answer) {
        if decode_frame(&frame).unwrap().kind() != "digest" {
            continue;
        }
        let actions = sa.on_frame(&mut a, &frame, NOW);
        assert!(
            !actions
                .iter()
                .any(|a| matches!(a, PeerAction::Divergence { .. }))
        );
    }
}

#[test]
fn a_holder_with_an_incarnation_signs_what_it_folded_back_to_the_author() {
    let mut author = engine(1);
    let entry = write(&mut author, "a1", "held");
    let mut holder = engine(2);
    let options = SessionOptions {
        incarnation: Some("disk-1".to_owned()),
        ..SessionOptions::default()
    };
    let (mut held, _) = session(&holder, 2, 1, options);
    let actions = held.on_frame(&mut holder, &event_frame(&entry.envelope().unwrap()), NOW);
    assert_eq!(kinds(&actions), vec!["receipt", "cursors"]);
    let (mut back, _) = session(&author, 1, 2, SessionOptions::default());
    let receipt = &sent(&actions)[0];
    let told = back.on_frame(&mut author, receipt, NOW);
    let Some(PeerAction::Receipt(receipt)) = told.first() else {
        panic!("{told:?}");
    };
    assert_eq!(&receipt.holder, identity(2).peer_id());
    assert_eq!(receipt.through_seq.get(), 1);
    assert_eq!(receipt.incarnation, "disk-1");
}

fn snapshot_vectors() -> serde_json::Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "snapshot-vectors.json",
    ]
    .iter()
    .collect();
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn policy_manifest() -> Manifest {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "conformance",
        "policy-vectors.json",
    ]
    .iter()
    .collect();
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    Manifest::from_json(&doc["schema"]).unwrap()
}

#[test]
fn an_event_that_arrives_before_its_authors_grant_folds_when_the_grant_does() {
    let issuer = identity(100);
    let acme = PartitionKey::parse("org:acme").unwrap();
    let mut author = engine(1);
    let mut row = Row::new();
    for (column, value) in [("id", "n1"), ("title", "early"), ("ownerId", "acct_a")] {
        row.insert(column.to_owned(), CellValue::text(value));
    }
    let insert = Change::Insert {
        table: "notes".into(),
        key: "n1".into(),
        row,
    };
    let entry = author
        .mutate("notes.create", vec![insert], Some(acme.clone()))
        .unwrap()
        .entry;
    let registry = Arc::new(Mutex::new(GrantRegistry::new(issuer.peer_id().clone())));
    let mut judge = Engine::open(
        identity(2),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            now_ms: Some(Box::new(|| NOW)),
            validator: Some(ValidatorOptions {
                grants: Some(Box::new(registry.clone())),
                ..ValidatorOptions::new(policy_manifest())
            }),
            ..EngineOptions::default()
        },
    )
    .unwrap();
    let options = SessionOptions {
        grants: Some(registry),
        ..SessionOptions::default()
    };
    let (mut s, _) = session(&judge, 2, 1, options);
    // the event first, parked for want of a grant; nothing else folds on this side (gaps U42)
    s.on_frame(&mut judge, &event_frame(&entry.envelope().unwrap()), NOW);
    let parked: Vec<_> = judge.quarantine().iter().map(|p| p.verdict.tag()).collect();
    assert_eq!(parked, vec!["NoGrant"]);

    let grant = issue_grant(
        &issuer,
        &GrantRequest {
            account: "acct_a".to_owned(),
            device: identity(1).peer_id().clone(),
            role: Some("member".to_owned()),
            partitions: vec![acme],
            claims: std::collections::BTreeMap::new(),
            keys: Vec::new(),
            valid_for_ms: 86_400_000,
            now_ms: NOW,
        },
    );
    let actions = s.on_frame(&mut judge, &grant_frame(&grant), NOW);
    let after: Vec<_> = judge.quarantine().iter().map(|p| p.verdict.tag()).collect();
    assert!(after.is_empty(), "{after:?} {actions:?}");
    assert!(judge.state().read_row("notes", "n1").is_some());
    assert!(
        actions.iter().any(|a| matches!(a, PeerAction::Folded(_))),
        "{actions:?}"
    );
    // the same grant again changes nothing and retries nothing
    let again = s.on_frame(&mut judge, &grant_frame(&grant), NOW);
    assert!(!again.iter().any(|a| matches!(a, PeerAction::Folded(_))));

    // one the registry refuses (another issuer's) is said dropped, never reported as a grant
    let forged = issue_grant(
        &identity(101),
        &GrantRequest {
            account: "acct_a".to_owned(),
            device: identity(1).peer_id().clone(),
            role: Some("member".to_owned()),
            partitions: Vec::new(),
            claims: std::collections::BTreeMap::new(),
            keys: Vec::new(),
            valid_for_ms: 86_400_000,
            now_ms: NOW,
        },
    );
    let refused = s.on_frame(&mut judge, &grant_frame(&forged), NOW);
    assert!(
        refused
            .iter()
            .any(|a| matches!(a, PeerAction::Dropped(why) if why.contains("refused"))),
        "{refused:?}"
    );
    assert!(
        !refused.iter().any(|a| matches!(a, PeerAction::Grant(_))),
        "{refused:?}"
    );
}

#[test]
fn a_parked_event_is_refused_back_to_its_author_once_per_seating() {
    let mut author = engine(1);
    // `notes` lives in an `org` here, and this write names none
    let entry = write(&mut author, "a1", "nowhere");
    let manifest = Manifest::from_json(&snapshot_vectors()["localSchema"]).unwrap();
    let mut judge = Engine::open(
        identity(2),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            now_ms: Some(Box::new(|| NOW)),
            validator: Some(ValidatorOptions::new(manifest)),
            ..EngineOptions::default()
        },
    )
    .unwrap();
    let (mut s, _) = session(&judge, 2, 1, SessionOptions::default());
    let actions = s.on_frame(&mut judge, &event_frame(&entry.envelope().unwrap()), NOW);
    assert_eq!(kinds(&actions), vec!["refusal"]);
    assert_eq!(judge.quarantine().len(), 1);

    let (mut back, opened) = session(&author, 1, 2, SessionOptions::default());
    let told = back.on_frame(&mut author, &sent(&actions)[0], NOW);
    let Some(PeerAction::Refusal(refusal)) = told.first() else {
        panic!("{told:?}");
    };
    assert_eq!(&refusal.refuser, identity(2).peer_id());
    assert_eq!(refusal.seq.get(), 1);

    // the author's cursors on this link do not make it say the same refusal again
    let again = s.on_frame(&mut judge, &sent(&opened)[0], NOW);
    assert!(!kinds(&again).contains(&"refusal"), "{:?}", kinds(&again));
}

#[test]
fn a_presence_value_goes_out_slotted_by_topic_instance_and_author() {
    let me = engine(1);
    let (s, _) = session(&me, 1, 2, SessionOptions::default());
    let partition = PartitionKey::parse("org:acme").unwrap();
    let mut tier = syncmesh_client::PresenceTier::new(identity(1), "s1".to_owned());
    let mut value = Row::new();
    value.insert("x".to_owned(), CellValue::Number(1.0));
    let wire = tier.set("cursor", &partition, value, 10_000, NOW);
    let actions = s.send_presence(&wire);
    let [PeerAction::SendLatest { slot, units }] = actions.as_slice() else {
        panic!("{actions:?}");
    };
    assert_eq!(
        slot,
        &format!("cursor org:acme {}", identity(1).peer_id().as_str())
    );
    assert_eq!(
        kinds(&[PeerAction::Send(units[0].clone())]),
        vec!["presence"]
    );
}

// --- the join exchange and the floor, over whole links ----------------------------------------

#[test]
fn a_device_asks_its_peer_for_state_and_installs_it() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    write(&mut b.engine, "b1", "one");
    write(&mut b.engine, "b2", "two");
    let (ticket, actions) = a.link.request_snapshot(None, true);
    assert!(ticket.is_some());
    a.take(actions);
    pump(&mut a, &mut b, false);
    let settled = a
        .facts
        .iter()
        .find_map(|f| match f {
            PeerAction::Snapshot(settled) => Some(settled.clone()),
            _ => None,
        })
        .expect("the install settled");
    assert_eq!(Some(settled.ticket), ticket);
    let JoinOutcome::Installed { installed, vouched } = settled.outcome else {
        panic!("refused");
    };
    assert_eq!(installed.rows, 2);
    assert!(!vouched && installed.provisional);
    assert_eq!(body(&a.engine, "b2"), Some(CellValue::text("two")));
}

#[test]
fn a_device_below_its_peers_floor_is_told_and_installs_state_once_it_consents() {
    // c writes; b takes c's state rather than its history, so b's log stands on a floor
    let mut c = End::open(3, PeerOptions::default());
    write(&mut c.engine, "c1", "one");
    write(&mut c.engine, "c2", "two");
    let mut b = End::open(2, PeerOptions::default());
    // b asks c for state before c's cursors can page it history
    let mut b_hello = std::mem::take(&mut b.wire);
    let mut c_hello = std::mem::take(&mut c.wire);
    let opened = c.link.on_bytes(&mut c.engine, &b_hello.remove(0), NOW);
    let opened_b = b.link.on_bytes(&mut b.engine, &c_hello.remove(0), NOW);
    let (_, ask) = b.link.request_snapshot(None, true);
    b.take(opened_b);
    // the snapshot request leaves before b's cursors reach c, and behind b's protocol version,
    // which is the first thing b seals
    let mut cursors = std::mem::take(&mut b.wire);
    b.wire.push(cursors.remove(0));
    b.take(ask);
    b.wire.extend(cursors);
    c.take(opened);
    // c's cursors never leave; its protocol version, the first thing it sealed, does
    c.wire.truncate(1);
    pump(&mut b, &mut c, false);
    let floor = b.engine.floor();
    assert_eq!(floor.get(identity(3).peer_id()).map(|s| s.get()), Some(2));

    // a, empty, meets b: below b's floor for c, with nothing it trusts to vouch
    let rejoins = Arc::new(Mutex::new(Rejoins::new()));
    let mut a = End::open(
        1,
        PeerOptions {
            session: SessionOptions {
                rejoins: Some(rejoins.clone()),
                ..SessionOptions::default()
            },
            ..PeerOptions::default()
        },
    );
    let mut b = End::over(
        std::mem::replace(&mut b.engine, engine(2)),
        2,
        PeerOptions::default(),
    );
    pump(&mut a, &mut b, false);
    let ours = a.engine.coverage().synced;
    let issues = rejoins.lock().unwrap().issues(&ours);
    assert_eq!(issues.len(), 1, "{issues:?}");
    assert_eq!(
        issues[0].source,
        syncmesh_client::FloorSource::Peer(identity(2).peer_id().clone())
    );
    assert!(
        a.facts.contains(&PeerAction::Recovery),
        "the session said it raised the issue"
    );

    let (accepted, ask) = a.link.accept_floor(&a.engine);
    assert_eq!(accepted, Some(syncmesh_client::Accepted::Requested));
    assert_eq!(ask.len(), 1);
    a.take(ask);
    pump(&mut a, &mut b, false);
    assert_eq!(body(&a.engine, "c2"), Some(CellValue::text("two")));
    assert_eq!(a.engine.coverage().synced[identity(3).peer_id()].get(), 2);
    let ours = a.engine.coverage().synced;
    assert!(rejoins.lock().unwrap().issues(&ours).is_empty());
}

// --- liveness ---------------------------------------------------------------------------------

#[test]
fn a_quiet_link_is_prodded_with_cursors_and_hung_up_on_past_its_deadline() {
    let mut a = End::open(1, PeerOptions::default());
    let mut b = End::open(2, PeerOptions::default());
    pump(&mut a, &mut b, false);
    let every = DEFAULT_KEEPALIVE_MS as i64;
    assert_eq!(a.link.next_deadline_ms(), Some(NOW + every));
    // a keepalive of silence: the probe is our cursors, which the far side answers
    let prod = a.link.on_tick(&a.engine, NOW + every);
    assert_eq!(prod.len(), 1, "{prod:?}");
    a.take(prod);
    let heard_back = std::mem::take(&mut a.wire);
    let answer = b.link.on_bytes(&mut b.engine, &heard_back[0], NOW + every);
    assert!(
        !sent(&answer).is_empty(),
        "a digest answers every cursors frame"
    );
    // past two and a half keepalives with nothing heard, the link is over
    let ticks: Vec<PeerAction> = [2, 3]
        .into_iter()
        .flat_map(|n| a.link.on_tick(&a.engine, NOW + every * n + 1))
        .collect();
    assert!(
        ticks.contains(&PeerAction::Close {
            reason: QUIET.to_owned()
        }),
        "{ticks:?}"
    );
    assert_eq!(
        a.link.on_closed(QUIET),
        vec![PeerAction::Ended {
            reason: QUIET.to_owned()
        }]
    );
    assert!(a.link.on_closed(QUIET).is_empty(), "idempotent");
}

#[test]
fn an_announced_length_past_the_cap_ends_the_link() {
    let mut a = End::open(
        1,
        options(Framing::Stream {
            max_frame_bytes: 1024,
        }),
    );
    let actions = a.link.on_bytes(&mut a.engine, &[0, 0, 0x10, 0], NOW);
    assert!(
        actions
            .iter()
            .any(|f| matches!(f, PeerAction::Close { .. })),
        "{actions:?}"
    );
    assert!(a.link.is_closed());
}

fn access(issuer: &Identity, device: u8, partitions: &[&PartitionKey]) -> Vec<u8> {
    issue_grant(
        issuer,
        &GrantRequest {
            account: format!("acct_{device}"),
            device: identity(device).peer_id().clone(),
            role: Some("member".to_owned()),
            partitions: partitions.iter().map(|p| (*p).clone()).collect(),
            claims: std::collections::BTreeMap::new(),
            keys: Vec::new(),
            valid_for_ms: 86_400_000,
            now_ms: NOW,
        },
    )
}

/// The partitions each grant frame among `actions` names, by the account it is of.
fn disclosed(actions: &[PeerAction], issuer: &Identity) -> Vec<(String, Vec<String>)> {
    sent(actions)
        .iter()
        .filter_map(|bytes| match decode_frame(bytes).expect("a frame") {
            Frame::Grant { wire } => {
                let grant = parse_grant(&wire, issuer.peer_id()).expect("a grant").value;
                let named = grant
                    .entries
                    .iter()
                    .map(|e| e.partition.as_str().to_owned());
                Some((grant.account.clone(), named.collect()))
            }
            _ => None,
        })
        .collect()
}

/// A device outside a sealed partition carries its events unread (D40), and hands on with them
/// the author's record for that partition and no other: `sealed-carriage.test.ts` in Rust.
#[test]
fn a_sealed_event_is_carried_with_its_authors_record_for_that_partition() {
    let issuer = identity(100);
    let [acme, globex] = ["org:acme", "org:globex"].map(|p| PartitionKey::parse(p).unwrap());
    let author = identity(1);
    // an event as its author sent it: the partition in the clear, the content opaque
    let mut plain = engine(1);
    let written = plain
        .mutate("notes.create", vec![note("g1", "x")], Some(globex.clone()))
        .unwrap()
        .entry;
    let core = encode_event_core_with(&written.event, Some(vec![7; 24]));
    let sealed = envelope(&core, &author.sign(&core));

    let registry = Arc::new(Mutex::new(GrantRegistry::new(issuer.peer_id().clone())));
    for wire in [
        access(&issuer, 1, &[&acme, &globex]),
        access(&issuer, 2, &[&acme]),
        access(&issuer, 3, &[]),
        access(&issuer, 5, &[&globex]),
    ] {
        registry.lock().unwrap().register(&wire, NOW).unwrap();
    }
    let mut carrier = engine(2);
    let options = || SessionOptions {
        grants: Some(registry.clone()),
        ..SessionOptions::default()
    };
    // another carrier, in no partition at all: it is told of nobody before anything is carried
    let (mut onward, opened) = session(&carrier, 2, 3, options());
    assert_eq!(disclosed(&opened, &issuer), vec![("acct_3".into(), vec![])]);

    let (mut inward, _) = session(&carrier, 2, 1, options());
    inward.on_frame(&mut carrier, &event_frame(&sealed), NOW);
    assert_eq!(carrier.coverage().synced.len(), 1, "it is held, unread");
    let theirs = cursors_frame(identity(3).peer_id(), &[], None, None, None);
    let answered = onward.on_frame(&mut carrier, &theirs, NOW);
    let wanted = vec![("acct_1".to_owned(), vec!["org:globex".to_owned()])];
    assert_eq!(disclosed(&answered, &issuer), wanted);
    let order = kinds(&answered);
    let at = |kind| order.iter().position(|k| *k == kind).expect(kind);
    assert!(at("grant") < at("event"), "{order:?}");

    // a newer one follows it, and one of a member who wrote nothing does not
    let [moved, silent] = [
        access(&issuer, 1, &[&globex]),
        access(&issuer, 5, &[&globex]),
    ];
    assert_eq!(
        disclosed(&onward.send_grants(&[moved, silent]), &issuer),
        wanted
    );
}

/// The authority writes to everybody in no partition, so everybody is told which device it is.
#[test]
fn a_peer_that_shares_nothing_with_the_authority_is_sent_the_record_that_names_no_partition() {
    let issuer = identity(100);
    let acme = PartitionKey::parse("org:acme").unwrap();
    let registry = Arc::new(Mutex::new(GrantRegistry::new(issuer.peer_id().clone())));
    for wire in [
        access(&issuer, 9, &[&acme]),
        access(&issuer, 2, &[&acme]),
        access(&issuer, 3, &[]),
    ] {
        registry.lock().unwrap().register(&wire, NOW).unwrap();
    }
    let device = Engine::open(
        identity(2),
        Box::new(MemoryEventStore::new()),
        None,
        EngineOptions {
            key_holder: Some(identity(9).peer_id().clone()),
            ..EngineOptions::default()
        },
    )
    .unwrap();
    let options = SessionOptions {
        grants: Some(registry),
        ..SessionOptions::default()
    };
    let (_, opened) = session(&device, 2, 3, options);
    let mut told = disclosed(&opened, &issuer);
    told.sort();
    assert_eq!(
        told,
        vec![("acct_3".into(), vec![]), ("acct_9".into(), vec![])]
    );
}

/// Writes `count` notes on `a` and offers each to the link, with nothing delivered meanwhile.
fn burst(a: &mut End, count: usize) {
    for n in 0..count {
        let entry = write(&mut a.engine, &format!("burst{n}"), "Buy milk");
        let actions = a.link.on_local_write(&entry);
        a.take(actions);
    }
}

/// Like [`pump`], one unit at a time, so every confirmation is read with the rest still under way.
fn pump_and_count(a: &mut End, b: &mut End) -> usize {
    let mut from_a = 0;
    while !(a.wire.is_empty() && b.wire.is_empty()) {
        if !a.wire.is_empty() {
            let unit = a.wire.remove(0);
            from_a += 1;
            let actions = b.link.on_bytes(&mut b.engine, &unit, NOW);
            b.take(actions);
        }
        for unit in std::mem::take(&mut b.wire) {
            let actions = a.link.on_bytes(&mut a.engine, &unit, NOW);
            a.take(actions);
        }
        assert!(from_a < 10_000, "the two ends never went quiet");
    }
    from_a
}

#[test]
fn a_burst_leaves_once_and_not_again_at_every_confirmation() {
    let mut a = End::open(1, options(Framing::Messages));
    let mut b = End::open(2, options(Framing::Messages));
    pump(&mut a, &mut b, false);
    burst(&mut a, 100);
    let sent = pump_and_count(&mut a, &mut b);
    assert!(body(&b.engine, "burst99").is_some());
    // a hundred notes, and what answers each confirmation; it was over five thousand
    assert!(sent <= 250, "{sent} units for a hundred notes");
}

#[test]
fn the_last_of_a_burst_lost_on_the_way_is_sent_again_on_a_quiet_link() {
    let mut a = End::open(1, options(Framing::Messages));
    let mut b = End::open(2, options(Framing::Messages));
    pump(&mut a, &mut b, false);
    burst(&mut a, 3);
    a.wire.pop().expect("the last note");
    pump(&mut a, &mut b, false);
    assert!(body(&b.engine, "burst2").is_none());
    let later = NOW + DEFAULT_KEEPALIVE_MS as i64;
    let actions = a.link.on_tick(&a.engine, later);
    a.take(actions);
    pump(&mut a, &mut b, false);
    assert!(body(&b.engine, "burst2").is_some());
}

#[test]
fn a_link_is_told_that_what_it_sent_arrived() {
    let mut engine = engine(1);
    let (mut session, _) = PeerSession::open(
        identity(1),
        identity(2).peer_id().clone(),
        SessionOptions::default(),
        &engine,
    );
    let said = session.on_frame(&mut engine, &alive_frame(&Alive::Ask(7)), NOW);
    assert_eq!(
        said,
        vec![PeerAction::Send(alive_frame(&Alive::Arrived(7)))]
    );
}
