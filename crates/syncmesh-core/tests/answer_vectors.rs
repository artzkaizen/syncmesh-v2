//! The key holder's answer and its blank against `conformance/answer-vectors.json`, byte for byte
//! (plan/api-redesign.md, 15.0 part 3 and 15.1 part 4): each answer verifies under the holder
//! the document names, carries the fields the TypeScript suite checks, and is minted again by
//! Rust from the same seed; each blank verifies under its signer, never its author, stands at the
//! refused write's id, and re-encodes to the core the key holder signed.

use std::path::PathBuf;

use syncmesh_core::answer::{self, AnswerRequest, AnswerVerdict};
use syncmesh_core::envelope::{decode_and_verify, envelope};
use syncmesh_core::event::{BlankReason, PeerId, SeqNum};
use syncmesh_core::event_codec::blank_rules_out;
use syncmesh_core::relay_frames::{RelayFrame, decode_relay_frame};
use syncmesh_core::{Identity, encode_event_core, from_hex, to_hex};

const NOW: i64 = 1_700_000_000_000;

fn vectors(name: &str) -> serde_json::Value {
    let path: PathBuf = [env!("CARGO_MANIFEST_DIR"), "..", "..", "conformance", name]
        .iter()
        .collect();
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .expect("json")
}

fn text<'a>(v: &'a serde_json::Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_else(|| panic!("{key} is text"))
}

/// `seed(n)` in the TypeScript fixtures: bytes `n, n+1, …`.
fn seed(n: u8) -> Identity {
    Identity::from_seed(&std::array::from_fn(|i| n.wrapping_add(i as u8)))
}

#[test]
fn answers_verify_under_the_named_holder_and_remint() {
    let doc = vectors("answer-vectors.json");
    let (holder, author) = (seed(21), seed(121));
    assert_eq!(holder.peer_id().as_str(), text(&doc, "holderId"));
    assert_eq!(author.peer_id().as_str(), text(&doc, "authorId"));

    let list = doc["answers"].as_array().unwrap();
    assert_eq!(list.len(), 6);
    for v in list {
        let what = text(v, "description");
        let wire = from_hex(text(v, "wireHex")).unwrap();
        let signed = answer::verify_answer(&wire).unwrap_or_else(|e| panic!("{what}: {e}"));
        let a = &signed.value;
        let verdict = AnswerVerdict::parse(text(v, "verdict")).expect("verdict");
        let tag = v["tag"].as_str().map(str::to_owned);
        assert_eq!(&a.signer, holder.peer_id(), "{what}");
        assert_eq!(&a.author, author.peer_id(), "{what}");
        assert_eq!(a.seq.get(), v["seq"].as_u64().unwrap(), "{what}");
        assert_eq!(a.through.get(), v["through"].as_u64().unwrap(), "{what}");
        assert_eq!(a.verdict, verdict, "{what}");
        assert_eq!(a.tag, tag, "{what}");
        assert_eq!(a.issued_at_ms, NOW, "{what}");
        assert_eq!(
            to_hex(&answer::encode_answer(a)),
            to_hex(&signed.core),
            "{what}: re-encode"
        );
        let request = AnswerRequest {
            author: author.peer_id().clone(),
            seq: a.seq,
            through: Some(a.through),
            verdict,
            tag,
            now_ms: NOW,
        };
        assert_eq!(
            to_hex(&answer::issue_answer(&holder, &request)),
            to_hex(&wire),
            "{what}: Rust mints the frozen bytes"
        );
        // the author re-signing the holder's core is refused: the core names its verifier
        let forged = envelope(&signed.core, &author.sign(&signed.core));
        assert!(answer::verify_answer(&forged).is_err(), "{what}: forged");
    }
}

#[test]
fn a_run_answer_covers_its_run_and_nothing_else() {
    let doc = vectors("answer-vectors.json");
    let run = &doc["answers"][1];
    let signed = answer::verify_answer(&from_hex(text(run, "wireHex")).unwrap()).unwrap();
    let seq = |n| SeqNum::parse(n).unwrap();
    assert!(!signed.value.covers(seq(1)));
    assert!(signed.value.covers(seq(2)));
    assert!(signed.value.covers(seq(65)));
    assert!(!signed.value.covers(seq(66)));
}

#[test]
fn blanks_verify_under_their_signer_and_stand_where_the_refused_write_would() {
    let doc = vectors("answer-vectors.json");
    let (holder, author) = (seed(21), seed(121));
    let refused = decode_and_verify(&from_hex(text(&doc, "refusedWireHex")).unwrap())
        .expect("the refused write verifies under its author");
    assert!(refused.event.blank.is_none());

    let list = doc["blanks"].as_array().unwrap();
    assert_eq!(list.len(), 3);
    for v in list {
        let what = text(v, "description");
        let wire = from_hex(text(v, "wireHex")).unwrap();
        let verified = decode_and_verify(&wire).unwrap_or_else(|e| panic!("{what}: {e}"));
        let event = &verified.event;
        let blank = event.blank.as_ref().expect("a blank");
        assert_eq!(event.id(), text(v, "eventId"), "{what}");
        assert_eq!(event.id(), refused.event.id(), "{what}");
        assert_eq!(event.hlc, refused.event.hlc, "{what}");
        assert_eq!(event.partition, refused.event.partition, "{what}");
        assert!(event.changes.is_empty(), "{what}");
        assert_eq!(&blank.signer, holder.peer_id(), "{what}");
        // a reason with no name here reads as unknown, and is kept as the key holder wrote it
        assert_eq!(blank.reason.read(), text(v, "reason"), "{what}");
        match v["named"].as_str() {
            Some(named) => assert_eq!(blank.reason, BlankReason::Unknown(named.to_owned())),
            None => assert_eq!(
                blank.reason,
                BlankReason::parse(text(v, "reason")),
                "{what}"
            ),
        }
        assert_eq!(to_hex(&blank.hash), text(v, "hashHex"), "{what}");
        assert_eq!(blank.tag, text(v, "tag"), "{what}");
        let touched: Vec<(String, String)> = v["touched"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| {
                (
                    pair[0].as_str().unwrap().to_owned(),
                    pair[1].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        assert_eq!(blank.touched, touched, "{what}");
        // whoever holds it hands on what the key holder signed
        assert_eq!(
            to_hex(&encode_event_core(event)),
            to_hex(&verified.core),
            "{what}: re-encode"
        );
        // the author signing the same core is not the signer the core names
        let forged = envelope(&verified.core, &author.sign(&verified.core));
        assert!(decode_and_verify(&forged).is_err(), "{what}: forged");
    }
}

/// A blank stands for the write it was made from, and for no other under the same number: the
/// negative vectors are the writes a device restored from a backup would hold there.
#[test]
fn a_blank_rules_out_one_writes_content_and_no_other() {
    let doc = vectors("answer-vectors.json");
    let groups = doc["rulesOut"].as_array().unwrap();
    assert_eq!(groups.len(), 2);
    let mut refused = 0;
    for group in groups {
        let what = text(group, "description");
        let blank = decode_and_verify(&from_hex(text(group, "blankWireHex")).unwrap())
            .unwrap_or_else(|e| panic!("{what}: {e}"))
            .event
            .blank
            .expect("a blank");
        for v in group["held"].as_array().unwrap() {
            let held = decode_and_verify(&from_hex(text(v, "heldWireHex")).unwrap())
                .unwrap_or_else(|e| panic!("{what}: {e}"));
            let stands = v["stands"].as_bool().unwrap();
            let case = text(v, "description");
            assert_eq!(
                blank_rules_out(&blank, &held.core),
                stands,
                "{what}: {case}"
            );
            // a device that holds the write decoded, with no core beside it, answers the same
            if !held.event.sealed {
                assert_eq!(
                    blank_rules_out(&blank, &encode_event_core(&held.event)),
                    stands,
                    "{what}: {case}, re-encoded"
                );
            }
            refused += usize::from(!stands);
        }
    }
    assert!(refused >= 3, "the negative cases are in the vectors");
}

#[test]
fn what_must_not_be_believed_is_refused_or_is_not_the_key_holders() {
    let doc = vectors("answer-vectors.json");
    let holder = seed(21);
    let list = doc["negatives"].as_array().unwrap();
    assert_eq!(list.len(), 4);
    for v in list {
        let what = text(v, "description");
        let wire = from_hex(text(v, "wireHex")).unwrap();
        let verifies = v["verifies"].as_bool().unwrap();
        if text(v, "kind") == "answer" {
            let answer = answer::verify_answer(&wire);
            assert_eq!(answer.is_ok(), verifies, "{what}");
            if let Ok(signed) = answer {
                assert_ne!(&signed.value.signer, holder.peer_id(), "{what}");
            }
        } else {
            let blank = decode_and_verify(&wire);
            assert_eq!(blank.is_ok(), verifies, "{what}");
            if let Ok(verified) = blank {
                let signer = &verified.event.blank.as_ref().expect("a blank").signer;
                assert_ne!(signer, holder.peer_id(), "{what}");
            }
        }
    }
}

#[test]
fn the_rooms_frames_of_protocol_five_decode_and_reencode() {
    let doc = vectors("relay-vectors.json");
    let answers = vectors("answer-vectors.json");
    let first = from_hex(text(&answers["answers"][0], "wireHex")).unwrap();
    let mut seen = Vec::new();
    for v in doc["vectors"].as_array().unwrap() {
        let wire = from_hex(text(v, "wireHex")).unwrap();
        let frame = decode_relay_frame(&wire).unwrap();
        match &frame {
            RelayFrame::Answer { wire: carried } => {
                assert_eq!(to_hex(carried), to_hex(&first));
                seen.push("answer".to_owned());
            }
            RelayFrame::Rows {
                more,
                statement,
                scope,
                role,
                ..
            } => seen.push(format!(
                "rows:{more}:{}:{}:{role:?}",
                statement.is_some(),
                scope.is_some()
            )),
            RelayFrame::Heard { epoch, offset } => seen.push(format!("heard:{epoch}:{offset}")),
            RelayFrame::Hello {
                durable,
                answers: true,
                ..
            } => seen.push(format!("hello:{durable}")),
            RelayFrame::Error {
                versions: Some(versions),
                ..
            } => seen.push(format!("version:{versions:?}")),
            _ => continue,
        }
        assert_eq!(to_hex(&frame.encode().unwrap()), to_hex(&wire));
    }
    assert_eq!(
        seen,
        [
            "answer",
            "rows:false:false:false:None",
            "rows:true:false:false:None",
            "rows:false:true:true:None",
            "rows:false:true:true:Some(Closing)",
            "rows:false:true:false:Some(Closing)",
            "rows:false:false:false:Some(Gated)",
            "heard:epoch-1:42",
            "hello:true",
            "hello:false",
            "version:[5]",
        ]
    );
    let _ = PeerId::parse(text(&answers, "holderId")).expect("a device id");
}
