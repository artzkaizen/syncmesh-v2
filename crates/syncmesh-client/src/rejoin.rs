//! Rejoining from state (`transport/src/rejoin.ts`, `session-join.ts`, D46). A peer that
//! compacted says how far on every cursors frame — its floor, at index 4 — and a device whose
//! cursor is below it knows the history it lacks is in no log that peer still has. Delta sync
//! cannot reach it, so the device asks for state instead, through the [`JoinExchange`].
//!
//! **Who decides what the answer may adopt.** The floor is an unsigned claim, so it never buys
//! coverage on its own. With `trust` set the device asks at once and adopts only state the issuer
//! vouched for; anything less merges its rows and leaves a [`BelowFloor`] issue. With no `trust`
//! nothing could vouch for a snapshot, so the device does not ask at all: it raises the issue and
//! stays where it is until the app accepts it ([`Rejoins::accept`]), which asks and adopts up to
//! the claimed floor for the authors below it (decided 2026-11-08).
//!
//! **How often.** At most once per (peer, floor) per session, and one request at a time across
//! every link to that peer. A request still open when its session ends, or answered with state
//! that was refused, counts as unanswered; three sessions asked with no install completed raise
//! the issue instead of a fourth request. An install that completes and leaves the device below a
//! floor ends the asking for that floor in every later session too. All of it is kept by the
//! [`Rejoins`] record, one per mesh, and not persisted.
//!
//! Sans-IO: one [`PeerJoin`] per peer link holds that session's exchange and its view of the
//! record. The host hands it each decoded cursors and snapshot frame and sends what comes back;
//! after [`Rejoins::accept`] answers `Requested` it calls [`PeerJoin::flush`] on its links. The
//! TypeScript sweeps its issues on every fold; here [`Rejoins::sweep`] is called after one, and
//! [`Rejoins::issues`] sweeps before it answers.
//!
//! **A relay's floor reads the same** (gaps U30, U37). A relay link refused with `retention` says
//! so with `relay::Action::BelowFloor`; the host gives it to [`Rejoins::relay_refused`], which
//! raises the issue under the relay's name beside the peers', and `relay::Action::FloorCleared`
//! to [`Rejoins::relay_cleared`]. The link itself decides when that is: it holds the floor, a
//! join was served, or it stopped.

use std::collections::{BTreeMap, BTreeSet};

use syncmesh_core::event::PeerId;
use syncmesh_core::frames::SnapshotFrame;
use syncmesh_core::rejoin::below_peer_floor;

use crate::coverage::higher_floor;
use crate::engine::Engine;
use crate::interest::Interest;
use crate::join::{JoinExchange, JoinOutcome, JoinPolicy, JoinStep, Settled, Ticket};
use crate::relay::{cursors_to_map, cursors_to_pairs};
use crate::store::{Cursors, StoreError};

/// Per author, the sender's floor this device is below — `syncmesh_core::rejoin::below_peer_floor`
/// over this crate's cursor maps.
pub fn below_floor(own: &PeerId, ours: &Cursors, theirs: &Cursors, floor: &Cursors) -> Cursors {
    cursors_to_map(&below_peer_floor(
        own,
        &cursors_to_pairs(ours),
        &cursors_to_pairs(theirs),
        &cursors_to_pairs(floor),
    ))
}

/// Why a device below a floor is still there, as a stable cause.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BelowFloorReason {
    /// The mesh has no `trust`: nothing can vouch for the state, so nothing was asked until accepted.
    Untrusted,
    /// `trust` is set and the state arrived without a certificate from it: rows merged, nothing adopted.
    Unvouched,
    /// An install completed and some authors are still below: withheld tables, a scoped sender, doc columns.
    Incomplete,
    /// Three sessions asked and no install completed.
    Unanswered,
    /// A relay refused the join below the floor it trimmed to (gaps U30): it folds nothing and
    /// serves no state, so the way out is state from a peer.
    Retention,
    /// The floor came through a relay, from a peer this device has no link of its own to ask: a
    /// relay carries cursors and events, never state (gaps U52).
    Relayed,
}

impl BelowFloorReason {
    /// The TypeScript's `BelowFloorReason` string.
    pub fn as_str(self) -> &'static str {
        match self {
            BelowFloorReason::Untrusted => "untrusted",
            BelowFloorReason::Unvouched => "unvouched",
            BelowFloorReason::Incomplete => "incomplete",
            BelowFloorReason::Unanswered => "unanswered",
            BelowFloorReason::Retention => "retention",
            BelowFloorReason::Relayed => "relayed",
        }
    }

    /// The TypeScript's message for it, word for word.
    pub fn message(self) -> &'static str {
        match self {
            BelowFloorReason::Untrusted => {
                "this mesh has no trust anchor, so nothing can vouch for that peer's state; accept it to take the state and adopt up to its floor"
            }
            BelowFloorReason::Unvouched => {
                "the peer's state carried no certificate this device trusts: its rows merged, the coverage did not move"
            }
            BelowFloorReason::Incomplete => {
                "the peer's state did not cover these authors up to its floor (withheld tables, a scope it does not hold, or document columns)"
            }
            BelowFloorReason::Unanswered => {
                "asked for state in three sessions and no install completed"
            }
            BelowFloorReason::Retention => {
                "the relay has trimmed its history below these cursors and refused the join: take state from a peer that folds (a peer link, or $recovery.rebuild); the link dials that room again once this device holds the floor, or when it is woken"
            }
            BelowFloorReason::Relayed => {
                "this peer's floor reached this device through a relay, which carries no state, and no link of this device's own reaches the peer: take state from a peer link to it (accept it to adopt up to its floor once one opens) or $recovery.rebuild"
            }
        }
    }
}

/// Who named the floor: a peer on its cursors frame (D46), or a relay's `retention` refusal
/// (gaps U30), by the relay transport's name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FloorSource {
    Peer(PeerId),
    Relay(String),
}

/// A device below a floor, and what is known about why (D46). The TypeScript's `BelowFloor`
/// union: `source` says which side named it, and a relay's reason is always
/// [`BelowFloorReason::Retention`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BelowFloor {
    pub source: FloorSource,
    /// Per author this device is below, the floor the peer claimed or the room trimmed to.
    pub floor: Cursors,
    /// Missing positions, including any other authors in the snapshot. Only an explicit approval may retire this history.
    pub offered: Option<Cursors>,
    pub reason: BelowFloorReason,
}

/// What [`Rejoins::accept`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Accepted {
    /// A session to the peer is open; [`PeerJoin::flush`] on it sends the request.
    Requested,
    /// No session to the peer is open: the next one that sees the same floor asks.
    Deferred,
    /// Nothing is waiting on that peer: no issue, or this device is no longer below it.
    NothingToAccept,
}

/// Sessions asked per (peer, floor) before the issue is raised instead of a fourth request.
const ASKS_PER_FLOOR: u32 = 3;

/// A session, as the record names it.
pub type SessionId = u64;

fn floor_key(peer: &PeerId, floor: &Cursors) -> String {
    let mut entries: Vec<String> = floor
        .iter()
        .map(|(author, seq)| format!("{author}:{}", seq.get()))
        .collect();
    entries.sort();
    format!("{peer}|{}", entries.join(","))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Approval {
    floor: Cursors,
    through: Cursors,
    exact: bool,
}

/// Require the offer to cover the issue. Exclude our own run even if a peer claims more.
fn offered_positions(
    own: &PeerId,
    ours: &Cursors,
    floor: &Cursors,
    at: &Cursors,
) -> Option<Cursors> {
    let through = below_floor(own, ours, at, at);
    if floor
        .iter()
        .any(|(author, seq)| through.get(author).is_none_or(|held| held < seq))
    {
        return None;
    }
    Some(through)
}

/// One request a session put on the wire and has not heard back on.
#[derive(Debug, Clone)]
struct Asked {
    key: String,
    peer: PeerId,
    below: Cursors,
    approval: Option<Approval>,
}

/// An ask the record decided on, waiting for its session's exchange to send it.
#[derive(Debug, Clone)]
struct Ask {
    peer: PeerId,
    below: Cursors,
    approval: Option<Approval>,
}

#[derive(Debug, Default)]
struct Session {
    /// (peer, floor) pairs this session already acted on.
    acted: BTreeSet<String>,
    /// Peers this session stopped asking: an install left it below, and the issue says so.
    stopped: BTreeSet<PeerId>,
    asked: BTreeMap<Ticket, Asked>,
    pending: Vec<Ask>,
}

/// The mesh's record of every peer this device is below, shared by every session so the count of
/// attempts outlives each one (D46).
#[derive(Debug, Default)]
pub struct Rejoins {
    raised: BTreeMap<PeerId, BelowFloor>,
    /// Relays that refused this device with `retention`, one issue per relay name (gaps U37).
    relays: BTreeMap<String, BelowFloor>,
    attempts: BTreeMap<String, u32>,
    /// (peer, floor) pairs with a request on the wire, and whether it was an accepted one.
    inflight: BTreeMap<String, bool>,
    /// (peer, floor) pairs an install left below: no later session asks again on its own.
    halted: BTreeSet<String>,
    /// Floors the app accepted unvouched, per peer, matched per author.
    accepted: BTreeMap<PeerId, Approval>,
    /// Open sessions per peer, oldest first.
    live: BTreeMap<PeerId, Vec<SessionId>>,
    sessions: BTreeMap<SessionId, Session>,
    next: SessionId,
    changes: u64,
}

fn still_below(issue: &BelowFloor, ours: &Cursors) -> bool {
    issue
        .floor
        .iter()
        .any(|(author, seq)| ours.get(author).map_or(0, |s| s.get()) < seq.get())
}

impl Rejoins {
    pub fn new() -> Rejoins {
        Rejoins::default()
    }

    /// Counts every time an issue was raised or cleared; a host compares it to know when to
    /// re-read [`Rejoins::issues`] (the TypeScript's `onChange`).
    pub fn changes(&self) -> u64 {
        self.changes
    }

    fn raise(&mut self, peer: &PeerId, floor: Cursors, reason: BelowFloorReason) {
        let issue = BelowFloor {
            source: FloorSource::Peer(peer.clone()),
            floor,
            offered: None,
            reason,
        };
        self.raised.insert(peer.clone(), issue);
        self.changes += 1;
    }

    fn clear(&mut self, peer: &PeerId) {
        self.accepted.remove(peer);
        if self.raised.remove(peer).is_some() {
            self.changes += 1;
        }
    }

    /// Drops every peer's issue whose authors caught up, however they got there; whether any
    /// went. What a host calls after a fold. A relay's issue is the link's to clear
    /// ([`Rejoins::relay_cleared`]): it reads the cursors its next join sends, which a re-page
    /// empties whatever the coverage says.
    pub fn sweep(&mut self, ours: &Cursors) -> bool {
        let before = self.raised.len();
        self.raised.retain(|_, issue| still_below(issue, ours));
        let dropped = self.raised.len() != before;
        if dropped {
            self.accepted
                .retain(|peer, _| self.raised.contains_key(peer));
            self.changes += 1;
        }
        dropped
    }

    /// The peers and relays this device is still below, with why; the peers' swept against
    /// `ours` first.
    pub fn issues(&mut self, ours: &Cursors) -> Vec<BelowFloor> {
        self.sweep(ours);
        self.raised
            .values()
            .chain(self.relays.values())
            .cloned()
            .collect()
    }

    /// A relay refused this device's join with `retention` (`relay::Action::BelowFloor`): raises
    /// its issue under the relay's name, or replaces it. Nothing here asks the relay for state; it
    /// serves none.
    pub fn relay_refused(&mut self, relay: &str, floor: Cursors) {
        let issue = BelowFloor {
            source: FloorSource::Relay(relay.to_owned()),
            floor,
            offered: None,
            reason: BelowFloorReason::Retention,
        };
        self.relays.insert(relay.to_owned(), issue);
        self.changes += 1;
    }

    /// Drops a relay's issue (`relay::Action::FloorCleared`): the link holds the floor, was
    /// served, or stopped.
    pub fn relay_cleared(&mut self, relay: &str) {
        if self.relays.remove(relay).is_some() {
            self.changes += 1;
        }
    }

    /// A peer's cursors frame came through a relay naming a floor this device is below
    /// (`relay::Action::BelowPeerFloor`, gaps U52). The relay cannot carry the state that would
    /// answer it, so the issue is raised as [`BelowFloorReason::Relayed`] — unless a link of this
    /// device's own reaches the peer, whose session asks for that state itself, or that link
    /// already raised the peer's issue. Answers whether the issues changed.
    pub fn relayed_floor(&mut self, peer: &PeerId, below: Cursors) -> bool {
        if below.is_empty() || self.live.contains_key(peer) {
            return false;
        }
        if let Some(held) = self.raised.get(peer) {
            // a link of this device's own judged that peer already: its reason is the better one
            if held.reason != BelowFloorReason::Relayed || held.floor == below {
                return false;
            }
        }
        self.raise(peer, below, BelowFloorReason::Relayed);
        true
    }

    /// Whether the app accepted every author of `below` at the floor it names.
    fn consented(&self, peer: &PeerId, below: &Cursors) -> bool {
        self.accepted.get(peer).is_some_and(|approval| {
            below
                .iter()
                .all(|(a, seq)| approval.floor.get(a) == Some(seq))
        })
    }

    /// Takes state from this peer although nothing vouched for it, adopting per author at most
    /// the floor it claimed. The app's or the operator's call, never this library's. Applies to the
    /// floor in the issue only; the issue stays raised until an install answers it.
    pub fn accept(&mut self, peer: &PeerId, ours: &Cursors) -> Accepted {
        self.approve(peer, ours, None)
    }

    /// Retire the intervening history too, only through the exact offer the operator saw.
    pub fn accept_offer(&mut self, peer: &PeerId, ours: &Cursors, through: &Cursors) -> Accepted {
        self.approve(peer, ours, Some(through))
    }

    fn approve(&mut self, peer: &PeerId, ours: &Cursors, through: Option<&Cursors>) -> Accepted {
        let Some(issue) = self.raised.get(peer).filter(|i| still_below(i, ours)) else {
            self.clear(peer);
            return Accepted::NothingToAccept;
        };
        if through.is_some() && issue.offered.as_ref() != through {
            return Accepted::NothingToAccept;
        }
        let floor = issue.floor.clone();
        let key = floor_key(peer, &floor);
        if self.inflight.get(&key) == Some(&true) {
            return Accepted::Requested;
        }
        self.accepted.insert(
            peer.clone(),
            Approval {
                floor: floor.clone(),
                through: through.unwrap_or(&floor).clone(),
                exact: through.is_some(),
            },
        );
        let Some(&first) = self.live.get(peer).and_then(|s| s.first()) else {
            return Accepted::Deferred;
        };
        if let Some(session) = self.sessions.get_mut(&first) {
            session.acted.insert(key.clone());
        }
        self.ask(first, peer, floor, true);
        Accepted::Requested
    }

    fn open(&mut self) -> SessionId {
        self.next += 1;
        self.sessions.insert(self.next, Session::default());
        self.next
    }

    fn register(&mut self, session: SessionId, peer: &PeerId) {
        let sessions = self.live.entry(peer.clone()).or_default();
        if !sessions.contains(&session) {
            sessions.push(session);
        }
    }

    fn ask(&mut self, session: SessionId, peer: &PeerId, below: Cursors, adopt_unvouched: bool) {
        self.inflight
            .insert(floor_key(peer, &below), adopt_unvouched);
        if let Some(s) = self.sessions.get_mut(&session) {
            s.pending.push(Ask {
                peer: peer.clone(),
                below,
                approval: if adopt_unvouched {
                    self.accepted.get(peer).cloned()
                } else {
                    None
                },
            });
        }
    }

    /// A delayed answer cannot lower the floor the operator is being asked to accept.
    fn outstanding(&self, peer: &PeerId, own: &PeerId, ours: &Cursors, floor: &Cursors) -> Cursors {
        let next = match self.raised.get(peer) {
            Some(issue) => higher_floor(&issue.floor, floor),
            None => floor.clone(),
        };
        below_floor(own, ours, &next, &next)
    }

    fn on_cursors(
        &mut self,
        session: SessionId,
        context: SessionContext<'_>,
        peer: &PeerId,
        theirs: &Cursors,
        floor: Option<&Cursors>,
    ) {
        self.register(session, peer);
        if self
            .raised
            .get(peer)
            .is_some_and(|i| !still_below(i, context.ours))
        {
            self.clear(peer);
        }
        let Some(floor) = floor.filter(|f| !f.is_empty()) else {
            return;
        };
        let below = below_floor(context.own, context.ours, theirs, floor);
        // nothing below, or every entry ignored (a repage frame carries no cursors): no guard used
        if below.is_empty() {
            return;
        }
        let key = floor_key(peer, &below);
        let Some(state) = self.sessions.get(&session) else {
            return;
        };
        // another link to the same peer already asked: its answer is this one's too
        if state.acted.contains(&key) || self.inflight.contains_key(&key) {
            return;
        }
        if self.consented(peer, &below) {
            self.acted(session, key);
            return self.ask(session, peer, below, true);
        }
        if state.stopped.contains(peer) {
            let next = self.outstanding(peer, context.own, context.ours, &below);
            let held = self.raised.get(peer);
            if held.is_none_or(|issue| issue.floor != next) {
                let reason = held.map_or(BelowFloorReason::Incomplete, |issue| issue.reason);
                self.raise(peer, next, reason);
            }
            return;
        }
        if self.halted.contains(&key) {
            return;
        }
        self.acted(session, key.clone());
        if !context.trusted {
            return self.raise(peer, below, BelowFloorReason::Untrusted);
        }
        let asked = self.attempts.get(&key).copied().unwrap_or(0);
        if asked >= ASKS_PER_FLOOR {
            return self.raise(peer, below, BelowFloorReason::Unanswered);
        }
        self.attempts.insert(key, asked + 1);
        self.ask(session, peer, below, false);
    }

    fn acted(&mut self, session: SessionId, key: String) {
        if let Some(s) = self.sessions.get_mut(&session) {
            s.acted.insert(key);
        }
    }

    fn settled(&mut self, session: SessionId, settled: &Settled, own: &PeerId, ours: &Cursors) {
        let Some(asked) = self
            .sessions
            .get_mut(&session)
            .and_then(|s| s.asked.remove(&settled.ticket))
        else {
            return;
        };
        self.inflight.remove(&asked.key);
        let (vouched, offered) = match &settled.outcome {
            // a refused install merged nothing and completed nothing: it stays an unanswered ask
            JoinOutcome::Refused(_) => return,
            JoinOutcome::Installed { vouched, installed } => (*vouched, installed.offered.as_ref()),
        };
        self.attempts.remove(&asked.key);
        if asked.approval.is_some() && self.accepted.get(&asked.peer) == asked.approval.as_ref() {
            self.accepted.remove(&asked.peer);
        }
        let left = self.outstanding(&asked.peer, own, ours, &asked.below);
        if left.is_empty() {
            return self.clear(&asked.peer);
        }
        if let Some(s) = self.sessions.get_mut(&session) {
            s.stopped.insert(asked.peer.clone());
        }
        self.halted.insert(asked.key);
        let reason = if vouched || asked.approval.is_some() {
            BelowFloorReason::Incomplete
        } else {
            BelowFloorReason::Unvouched
        };
        self.raise(&asked.peer, left, reason);
        if let Some(issue) = self.raised.get_mut(&asked.peer) {
            issue.offered = offered.and_then(|at| offered_positions(own, ours, &issue.floor, at));
        }
    }

    fn close(&mut self, session: SessionId) {
        let Some(state) = self.sessions.remove(&session) else {
            return;
        };
        // a request still open when its session ends counts as never answered
        for asked in state.asked.values() {
            self.inflight.remove(&asked.key);
        }
        for ask in &state.pending {
            self.inflight.remove(&floor_key(&ask.peer, &ask.below));
        }
        self.live.retain(|_, sessions| {
            sessions.retain(|s| *s != session);
            !sessions.is_empty()
        });
    }
}

/// What a session's decisions read of the device: who it is, what it holds, and whether a
/// certificate could vouch for state here at all.
#[derive(Clone, Copy)]
struct SessionContext<'a> {
    own: &'a PeerId,
    ours: &'a Cursors,
    trusted: bool,
}

/// One peer link's join exchange and its view of the mesh's [`Rejoins`] record (`session-join.ts`).
pub struct PeerJoin {
    exchange: JoinExchange,
    session: SessionId,
    /// The slice this link syncs: a device that joined with an interest asks with it.
    interest: Option<Interest>,
}

impl PeerJoin {
    /// A session over `exchange`, recorded in `rejoins`. Whether the device asks at once below a
    /// floor is the exchange's own `JoinOptions::trust`: set, a certificate could vouch for the
    /// answer.
    ///
    /// **Call [`PeerJoin::close`] when the link ends.** A dropped `PeerJoin` leaves its open
    /// requests in `rejoins` for good, and every later session then reads that floor as asked by
    /// another link and never asks it again.
    pub fn open(
        rejoins: &mut Rejoins,
        exchange: JoinExchange,
        interest: Option<Interest>,
    ) -> PeerJoin {
        PeerJoin {
            exchange,
            session: rejoins.open(),
            interest,
        }
    }

    pub fn exchange(&mut self) -> &mut JoinExchange {
        &mut self.exchange
    }

    /// A cursors frame arrived from `peer`; `floor` absent is an older build or no compaction.
    /// Returns the frames to send: a request for state when this device is below the floor and
    /// may ask.
    pub fn on_cursors(
        &mut self,
        rejoins: &mut Rejoins,
        engine: &Engine,
        peer: &PeerId,
        theirs: &Cursors,
        floor: Option<&Cursors>,
    ) -> Vec<Vec<u8>> {
        let ours = engine.coverage().synced;
        let context = SessionContext {
            own: engine.peer_id(),
            ours: &ours,
            trusted: self.exchange.trusts(),
        };
        rejoins.on_cursors(self.session, context, peer, theirs, floor);
        self.flush(rejoins)
    }

    /// Sends what the record decided for this session and has not sent yet: a request it raised
    /// on a cursors frame, or one [`Rejoins::accept`] put here.
    pub fn flush(&mut self, rejoins: &mut Rejoins) -> Vec<Vec<u8>> {
        let Some(state) = rejoins.sessions.get_mut(&self.session) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for ask in std::mem::take(&mut state.pending) {
            let cap = match &ask.approval {
                None => ask.below.clone(),
                Some(approval) => {
                    let mut through = approval.through.clone();
                    through.retain(|author, _| {
                        !approval.floor.contains_key(author) || ask.below.contains_key(author)
                    });
                    through
                }
            };
            let policy = JoinPolicy {
                adopt_unvouched: ask.approval.is_some(),
                floor: Some(cap),
                exact_offer: ask.approval.as_ref().is_some_and(|approval| approval.exact),
            };
            let (ticket, frame) = self.exchange.request_under(self.interest.as_ref(), policy);
            state.asked.insert(
                ticket,
                Asked {
                    key: floor_key(&ask.peer, &ask.below),
                    peer: ask.peer,
                    below: ask.below,
                    approval: ask.approval,
                },
            );
            out.push(frame);
        }
        out
    }

    /// One frame of the join exchange. An install that answers a floor request is settled into
    /// the record here, raising or clearing its issue; the step is returned whole either way.
    pub fn on_snapshot(
        &mut self,
        rejoins: &mut Rejoins,
        engine: &mut Engine,
        frame: SnapshotFrame,
    ) -> Result<JoinStep, StoreError> {
        let step = self.exchange.dispatch(engine, frame)?;
        if let Some(settled) = &step.settled {
            let ours = engine.coverage().synced;
            rejoins.settled(self.session, settled, engine.peer_id(), &ours);
        }
        Ok(step)
    }

    /// The link ended: requests still open count as never answered. Required: see
    /// [`PeerJoin::open`].
    pub fn close(self, rejoins: &mut Rejoins) {
        rejoins.close(self.session);
    }
}
