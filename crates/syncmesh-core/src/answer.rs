//! The key holder's signed answer to a run of one author's writes (plan/api-redesign.md, 15.1
//! part 4): every event `seq..=through` was judged the same way.
//!
//! Core map keys, frozen by `conformance/answer-vectors.json`: `v`0 `signer`1 `author`2 `seq`3
//! `through`4 `verdict`5 `tag`6 `issuedAt`7. Verified under the signer the core names, like a
//! receipt; whether that signer is the key holder is the receiver's to judge. `accepted` says
//! the key holder's engine judged the events and its database committed them. An answer never
//! moves a row: a refused write is taken out by its blank.

use crate::cbor::{Key, Value, decode};
use crate::event::{PeerId, SeqNum};
use crate::identity::{Identity, verify};
use crate::receipt::ReceiptError;
use crate::signed::{Signed, instant_ms, peer_from_bytes, safe_non_negative, sign_core, split};

const KEY_V: i64 = 0;
const KEY_SIGNER: i64 = 1;
const KEY_AUTHOR: i64 = 2;
const KEY_SEQ: i64 = 3;
const KEY_THROUGH: i64 = 4;
const KEY_VERDICT: i64 = 5;
const KEY_TAG: i64 = 6;
const KEY_ISSUED_AT: i64 = 7;

/// What the key holder made of a write. `Later` is its answer to a waiting write it dropped
/// because its organization's budget was full: it holds nothing of it, and the author sends it
/// again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerVerdict {
    Accepted,
    Refused,
    Waiting,
    Later,
}

impl AnswerVerdict {
    pub const fn as_str(self) -> &'static str {
        match self {
            AnswerVerdict::Accepted => "accepted",
            AnswerVerdict::Refused => "refused",
            AnswerVerdict::Waiting => "waiting",
            AnswerVerdict::Later => "later",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "accepted" => Some(AnswerVerdict::Accepted),
            "refused" => Some(AnswerVerdict::Refused),
            "waiting" => Some(AnswerVerdict::Waiting),
            "later" => Some(AnswerVerdict::Later),
            _ => None,
        }
    }

    /// Whether the answer is the last word on its write.
    pub const fn is_final(self) -> bool {
        matches!(self, AnswerVerdict::Accepted | AnswerVerdict::Refused)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    /// Who judged; the signature is checked against this key.
    pub signer: PeerId,
    pub author: PeerId,
    /// The first sequence the answer covers.
    pub seq: SeqNum,
    /// The last sequence it covers; `seq` again for one event.
    pub through: SeqNum,
    pub verdict: AnswerVerdict,
    /// With `Refused`, the verdict's tag; with `Waiting`, what the write waits for.
    pub tag: Option<String>,
    pub issued_at_ms: i64,
}

impl Answer {
    pub const VERSION: i64 = 1;

    /// Whether the answer covers one sequence of its author.
    pub fn covers(&self, seq: SeqNum) -> bool {
        self.seq <= seq && seq <= self.through
    }
}

/// `^[A-Za-z][A-Za-z0-9-]{0,63}$` — the TypeScript's `ANSWER_TAG`: a tag, never a sentence.
pub fn is_answer_tag(s: &str) -> bool {
    let bytes = s.as_bytes();
    matches!(bytes.first(), Some(b) if b.is_ascii_alphabetic())
        && bytes.len() <= 64
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

fn core_value(answer: &Answer) -> Value {
    let mut core = vec![
        (Key::Int(KEY_V), Value::Int(Answer::VERSION)),
        (
            Key::Int(KEY_SIGNER),
            Value::Bytes(answer.signer.key_bytes().to_vec()),
        ),
        (
            Key::Int(KEY_AUTHOR),
            Value::Bytes(answer.author.key_bytes().to_vec()),
        ),
        (Key::Int(KEY_SEQ), Value::Int(answer.seq.get() as i64)),
        (
            Key::Int(KEY_THROUGH),
            Value::Int(answer.through.get() as i64),
        ),
        (Key::Int(KEY_VERDICT), Value::text(answer.verdict.as_str())),
        (Key::Int(KEY_ISSUED_AT), Value::Int(answer.issued_at_ms)),
    ];
    if let Some(tag) = &answer.tag {
        core.push((Key::Int(KEY_TAG), Value::Text(tag.clone())));
    }
    Value::map(core)
}

/// The core bytes an answer's signature covers.
pub fn encode_answer(answer: &Answer) -> Vec<u8> {
    crate::cbor::encode(&core_value(answer))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnswerRequest {
    pub author: PeerId,
    pub seq: SeqNum,
    /// `None` covers `seq` alone.
    pub through: Option<SeqNum>,
    pub verdict: AnswerVerdict,
    pub tag: Option<String>,
    pub now_ms: i64,
}

/// Signs one as wire bytes `[core, sig]`; the signer is the signing identity, never a parameter.
///
/// # Panics
/// If `tag` is not a tag, or `through` is below `seq` — a definition mistake, as in the TypeScript.
pub fn issue_answer(holder: &Identity, request: &AnswerRequest) -> Vec<u8> {
    let through = request.through.unwrap_or(request.seq);
    assert!(
        request.tag.as_deref().is_none_or(is_answer_tag),
        "an answer's reason is a tag, not {:?}",
        request.tag
    );
    assert!(through >= request.seq, "an answer covers no run");
    let answer = Answer {
        signer: holder.peer_id().clone(),
        author: request.author.clone(),
        seq: request.seq,
        through,
        verdict: request.verdict,
        tag: request.tag.clone(),
        issued_at_ms: request.now_ms,
    };
    sign_core(holder, &core_value(&answer))
}

/// Decodes, then verifies the received core bytes under the signer the core names. Never panics.
pub fn verify_answer(wire: &[u8]) -> Result<Signed<Answer>, ReceiptError> {
    let (core, sig) = split(wire)?;
    let answer = decode_answer_core(&core)?;
    if !verify(&core, &sig, &answer.signer.key_bytes()) {
        return Err(ReceiptError::BadSignature);
    }
    Ok(Signed {
        value: answer,
        wire: wire.to_vec(),
        core,
        sig,
    })
}

fn malformed<T>(m: &'static str) -> Result<T, ReceiptError> {
    Err(ReceiptError::Malformed(m))
}

/// Reads one sequence out of an answer's core.
fn seq_at(m: &std::collections::BTreeMap<Key, Value>, key: i64) -> Result<SeqNum, ReceiptError> {
    match safe_non_negative(m.get(&Key::Int(key))).and_then(|n| SeqNum::parse(n as u64)) {
        Some(seq) => Ok(seq),
        None => malformed("seq is not a sequence"),
    }
}

pub fn decode_answer_core(core: &[u8]) -> Result<Answer, ReceiptError> {
    let Value::Map(m) = decode(core).map_err(ReceiptError::Cbor)? else {
        return malformed("answer core is not a map");
    };
    if m.get(&Key::Int(KEY_V)) != Some(&Value::Int(Answer::VERSION)) {
        return malformed("unsupported answer version");
    }
    let (Some(Value::Bytes(signer)), Some(Value::Bytes(author))) =
        (m.get(&Key::Int(KEY_SIGNER)), m.get(&Key::Int(KEY_AUTHOR)))
    else {
        return malformed("answer names a device it cannot read");
    };
    let Some(verdict) = (match m.get(&Key::Int(KEY_VERDICT)) {
        Some(Value::Text(text)) => AnswerVerdict::parse(text),
        _ => None,
    }) else {
        return malformed("verdict is not known");
    };
    let tag = match m.get(&Key::Int(KEY_TAG)) {
        None => None,
        Some(Value::Text(tag)) if is_answer_tag(tag) => Some(tag.clone()),
        Some(_) => return malformed("tag is not a tag"),
    };
    let Some(issued_at_ms) = instant_ms(m.get(&Key::Int(KEY_ISSUED_AT))) else {
        return malformed("issuedAt is not a timestamp");
    };
    let seq = seq_at(&m, KEY_SEQ)?;
    let through = seq_at(&m, KEY_THROUGH)?;
    if through < seq {
        return malformed("through is below seq");
    }
    Ok(Answer {
        signer: peer_from_bytes(signer).map_err(ReceiptError::Malformed)?,
        author: peer_from_bytes(author).map_err(ReceiptError::Malformed)?,
        seq,
        through,
        verdict,
        tag,
        issued_at_ms,
    })
}
