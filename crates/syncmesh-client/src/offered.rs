//! What left on one session and is not confirmed yet (`packages/transport/src/offered.ts`).
//!
//! The far side says where it stands after each thing it takes in, and at that moment more is on
//! its way to it. Sending all of that again each time costs a burst of `n` events about `n²/2`. So
//! an event leaves once, and again when the far side asks or confirmations stop coming.

use std::collections::{BTreeMap, BTreeSet};

use syncmesh_core::event::{PeerId, SeqNum};

use crate::store::StoredEvent;

/// Nothing was confirmed for this long, so what was sent is taken for lost.
const QUIET_MS: i64 = 2_000;
/// How long two copies that go on changing are not compared again.
const COMPARE_MS: i64 = 30_000;

/// Where the far side said it stands: its cursors, and what it holds above them.
type Position = (Vec<(PeerId, SeqNum)>, BTreeMap<PeerId, Vec<SeqNum>>);

#[derive(Debug, Default)]
pub(crate) struct Offered {
    out: BTreeSet<String>,
    /// When something was last confirmed, or first looked at.
    moved_ms: Option<i64>,
    last: Option<Position>,
    /// How many positions the far side has said.
    heard: u64,
    compared_ms: Option<i64>,
}

impl Offered {
    /// The far side said where it stands. The same position said again, or one further back, is a
    /// question, and not progress. Answers whether this device says in turn what its copy looks
    /// like: to a question, and else only once in a while.
    pub fn heard(
        &mut self,
        cursors: &[(PeerId, SeqNum)],
        ahead: &BTreeMap<PeerId, Vec<SeqNum>>,
        now_ms: i64,
    ) -> bool {
        self.heard += 1;
        let said = (cursors.to_vec(), ahead.clone());
        let question = self
            .last
            .as_ref()
            .is_none_or(|last| *last == said || is_behind(cursors, &last.0));
        if question {
            self.forget();
        }
        self.last = Some(said);
        let lately = self
            .compared_ms
            .is_some_and(|at| now_ms.saturating_sub(at) < COMPARE_MS);
        if !question && lately {
            return false;
        }
        self.compared_ms = Some(now_ms);
        true
    }

    /// Which of the far side's positions is answered now, counted from its first.
    pub fn answers(&self) -> u64 {
        self.heard
    }

    pub fn sent(&mut self, id: String) {
        self.out.insert(id);
    }

    /// What the far side lacks, without what is on its way there.
    pub fn left(&mut self, owed: Vec<StoredEvent>, now_ms: i64) -> Vec<StoredEvent> {
        let lacking: BTreeSet<String> = owed.iter().map(StoredEvent::id).collect();
        let before = self.out.len();
        self.out.retain(|id| lacking.contains(id));
        let since = self.moved_ms.unwrap_or(now_ms);
        if self.out.len() < before {
            self.moved_ms = Some(now_ms);
        } else if now_ms.saturating_sub(since) >= QUIET_MS {
            self.forget();
        } else {
            self.moved_ms = Some(since);
        }
        owed.into_iter()
            .filter(|entry| !self.out.contains(&entry.id()))
            .collect()
    }

    /// Everything the far side lacks goes again.
    pub fn forget(&mut self) {
        self.out.clear();
        self.moved_ms = None;
    }
}

/// Whether a position is before another in anything.
fn is_behind(now: &[(PeerId, SeqNum)], before: &[(PeerId, SeqNum)]) -> bool {
    before.iter().any(|(author, seq)| {
        now.iter()
            .find(|(each, _)| each == author)
            .is_none_or(|(_, at)| at < seq)
    })
}
