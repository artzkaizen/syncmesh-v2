//! The key holder's signed answers, as a device keeps them (plan/api-redesign.md, 15.1 part 4):
//! the ones about its own writes are what a write's status reads, and the ones about another
//! device's are carried to that device, which may have no path to the key holder.
//!
//! The reading is the TypeScript's (`procedures/src/device/status.ts`): `accepted` says the key
//! holder's engine judged the write and its database committed it; `later` says it dropped a
//! waiting write to keep an organization inside its budget and holds nothing of it, which reads
//! as not reached. The newest answer that covers a write is the one read, and at the same instant
//! a refusal is the last word.

use std::collections::BTreeMap;

use syncmesh_core::answer::{Answer, AnswerVerdict, verify_answer};
use syncmesh_core::event::{PeerId, SeqNum};

use crate::store::StoreError;

/// What the key holder has said of one write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteStatus {
    /// Nobody but this device has told it they have this write.
    NotReached,
    /// The key holder has it and has not judged it yet; the tag says what it waits for.
    Waiting { tag: String },
    /// The key holder checked it against the rules and stored it.
    Accepted,
    /// The key holder checked it and turned it away; the tag says why.
    Refused { tag: String },
}

impl WriteStatus {
    /// The word `WriteStatus.server` carries in the TypeScript.
    pub const fn as_str(&self) -> &'static str {
        match self {
            WriteStatus::NotReached => "not-reached",
            WriteStatus::Waiting { .. } => "waiting",
            WriteStatus::Accepted => "accepted",
            WriteStatus::Refused { .. } => "refused",
        }
    }

    /// Whether the key holder's last word on the write is in.
    pub const fn is_final(&self) -> bool {
        matches!(self, WriteStatus::Accepted | WriteStatus::Refused { .. })
    }
}

const fn rank(verdict: AnswerVerdict) -> u8 {
    match verdict {
        AnswerVerdict::Refused => 3,
        AnswerVerdict::Accepted => 2,
        AnswerVerdict::Waiting => 1,
        AnswerVerdict::Later => 0,
    }
}

/// Why an answer off a link was dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerDropped {
    /// It does not decode, or its signature does not cover it.
    Unverified,
    /// It is signed by a device that is not this device's key holder.
    NotKeyHolder,
}

impl std::fmt::Display for AnswerDropped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            AnswerDropped::Unverified => "an answer did not verify",
            AnswerDropped::NotKeyHolder => {
                "an answer is signed by a device that is not this device's key holder"
            }
        })
    }
}

/// The most answers carried for other devices; the oldest goes first.
pub const MOST_CARRIED: usize = 1024;

/// How long an answer is carried, counted back from the newest one kept: the history a key
/// holder keeps, past which the write an answer is about is nobody's to ask after. 30 days.
pub const CARRIED_FOR_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// Where the answers a device carries for others are kept across a restart
/// (`storage/src/carried-answers.ts`): each as it was signed, the newest per run, the oldest
/// dropped past [`MOST_CARRIED`] and with the history they answer for.
pub trait CarriedAnswerStore: Send {
    /// Keeps one answer for the run it covers, unless a newer one is kept for the same run.
    fn keep(&mut self, answer: &Answer, wire: &[u8]) -> Result<(), StoreError>;
    /// Every answer kept, as signed, oldest first.
    fn all(&self) -> Result<Vec<Vec<u8>>, StoreError>;
}

/// A device's answers: its own, read as statuses, and the ones it carries for others. What it
/// carries is held here and, over a [`CarriedAnswerStore`], kept across a restart: a carrier
/// that starts again still hands an author the answer it was told for it.
#[derive(Default)]
pub struct Answers {
    own: Vec<Answer>,
    /// Per author and run, the signed wire to hand that author, and when it was signed.
    carried: BTreeMap<(PeerId, u64, u64), (i64, Vec<u8>)>,
    order: Vec<(PeerId, u64, u64)>,
    kept: Option<Box<dyn CarriedAnswerStore>>,
    /// What keeping a carried answer failed with, until [`Answers::take_unkept`] reads it.
    unkept: Vec<String>,
}

impl std::fmt::Debug for Answers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Answers")
            .field("own", &self.own.len())
            .field("carried", &self.carried.len())
            .field("kept", &self.kept.is_some())
            .finish()
    }
}

impl Answers {
    pub fn new() -> Answers {
        Answers::default()
    }

    /// The answers of a device that keeps what it carries in `store`: what the store holds is
    /// carried again, where `key_holder` signed it and it is not about `me`.
    pub fn over(
        store: Box<dyn CarriedAnswerStore>,
        me: &PeerId,
        key_holder: Option<&PeerId>,
    ) -> Result<Answers, StoreError> {
        let mut answers = Answers::new();
        for wire in store.all()? {
            let Ok(signed) = verify_answer(&wire) else {
                continue;
            };
            let answer = signed.value;
            if key_holder != Some(&answer.signer) || &answer.author == me {
                continue;
            }
            answers.hold(&answer, wire);
        }
        answers.kept = Some(store);
        Ok(answers)
    }

    /// What keeping a carried answer failed with since this was last read: the answer is still
    /// carried while the device runs, and not across a restart.
    pub fn take_unkept(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unkept)
    }

    fn hold(&mut self, answer: &Answer, wire: Vec<u8>) {
        let key = (
            answer.author.clone(),
            answer.seq.get(),
            answer.through.get(),
        );
        if self
            .carried
            .insert(key.clone(), (answer.issued_at_ms, wire))
            .is_none()
        {
            self.order.push(key);
        }
        while self.order.len() > MOST_CARRIED {
            let oldest = self.order.remove(0);
            self.carried.remove(&oldest);
        }
    }

    /// One answer off a link. Kept when `key_holder` signed it: as this device's own when it is
    /// about `me`, carried otherwise. Answers the answer when it was this device's own.
    pub fn take(
        &mut self,
        wire: &[u8],
        me: &PeerId,
        key_holder: Option<&PeerId>,
    ) -> Result<Option<Answer>, AnswerDropped> {
        let answer = verify_answer(wire)
            .map_err(|_| AnswerDropped::Unverified)?
            .value;
        // a device told of no key holder has nobody's answer to believe, and nothing to say of one
        let Some(key_holder) = key_holder else {
            return Ok(None);
        };
        if key_holder != &answer.signer {
            return Err(AnswerDropped::NotKeyHolder);
        }
        if &answer.author == me {
            self.own.push(answer.clone());
            return Ok(Some(answer));
        }
        self.hold(&answer, wire.to_vec());
        if let Some(store) = self.kept.as_mut()
            && let Err(e) = store.keep(&answer, wire)
        {
            self.unkept.push(e.to_string());
        }
        Ok(None)
    }

    /// The answers carried for one author, to hand it over a link.
    pub fn carried(&self, author: &PeerId) -> Vec<Vec<u8>> {
        self.carried
            .iter()
            .filter(|((held, _, _), _)| held == author)
            .map(|(_, (_, wire))| wire.clone())
            .collect()
    }

    /// What the key holder has said of this device's write `seq`.
    pub fn status(&self, seq: SeqNum) -> WriteStatus {
        let newest = self
            .own
            .iter()
            .filter(|answer| answer.covers(seq))
            .max_by_key(|answer| (answer.issued_at_ms, rank(answer.verdict)));
        let Some(answer) = newest else {
            return WriteStatus::NotReached;
        };
        let tag = || {
            answer
                .tag
                .clone()
                .unwrap_or_else(|| answer.verdict.as_str().to_owned())
        };
        match answer.verdict {
            AnswerVerdict::Accepted => WriteStatus::Accepted,
            AnswerVerdict::Later => WriteStatus::NotReached,
            AnswerVerdict::Waiting => WriteStatus::Waiting { tag: tag() },
            AnswerVerdict::Refused => WriteStatus::Refused { tag: tag() },
        }
    }
}
