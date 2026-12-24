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

/// Where the far side said it stands: its cursors, and what it holds above them.
type Position = (Vec<(PeerId, SeqNum)>, BTreeMap<PeerId, Vec<SeqNum>>);

#[derive(Debug, Default)]
pub(crate) struct Offered {
    out: BTreeSet<String>,
    /// When something was last confirmed, or first looked at.
    moved_ms: Option<i64>,
    last: Option<Position>,
}

impl Offered {
    /// The far side said where it stands. The same position said again is a question, and not
    /// progress.
    pub fn heard(&mut self, cursors: &[(PeerId, SeqNum)], ahead: &BTreeMap<PeerId, Vec<SeqNum>>) {
        let said = (cursors.to_vec(), ahead.clone());
        if self.last.as_ref() == Some(&said) {
            self.forget();
        }
        self.last = Some(said);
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
