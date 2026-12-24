//! The bytes every syncmesh peer must reproduce (D35).
//!
//! One implementation of the layers that have to be bit-identical across Bun, the browser, a
//! phone and a native app: canonical CBOR, hex, identity, the hybrid logical clock and its drift
//! bound, stamps, records and the four lattice joins, the fold, and the event codec with its
//! `[core, sig]` envelope. Measured against `conformance/*.json` before anything else.
//!
//! Every failure is a value. Decoders never panic on foreign bytes.

pub mod apply;
pub mod cbor;
pub mod doc;
pub mod doc_checkpoint;
pub mod envelope;
pub mod event;
pub mod event_codec;
pub mod hex;
pub mod hlc;
pub mod identity;
pub mod policy;
pub mod record;
pub mod row_codec;
pub mod stamp;
pub mod state;
pub mod strategy;

pub use apply::{apply_change, merge_record};
pub use cbor::{Key, Value, decode as decode_cbor, encode as encode_cbor};
pub use claims::Claims;
pub use doc::{
    DocBlobRef, DocChange, DocColumns, DocUpdate, GENESIS_RULE, Genesis, Id16, LINEAGE_RULE,
    LineageCell, LineageCellRefused, SETTLED_RULE, Settled, derive_lineage, doc_change_id,
    geneses_of, lineage_cell, lineage_of, lineage_rule, parse_lineage_cells, read_lineage_cell,
    settle_walk, winning_lineage, with_doc_columns,
};
pub use doc_checkpoint::{DocCheckpoint, decode_doc_checkpoint, sign_doc_checkpoint};
pub use envelope::{VerifiedEvent, decode_and_verify, sign_event, split_envelope};
pub use event::{
    Blank, BlankReason, Change, EventUser, PeerId, SchemaVersion, SyncEvent, event_id,
};
pub use event_codec::{decode_event_core, encode_event_core};
pub use hex::{from_hex, to_hex};
pub use hlc::{DEFAULT_MAX_DRIFT_MS, Hlc, HlcClock};
pub use identity::{Identity, verify};
pub use policy::{AllowBlock, PolicyDoc, PolicyNode, RoleSet, evaluate, parse_policy_doc};
pub use record::{Cell, CellValue, JsonValue, RowRecord, canonical_json};
pub use stamp::Stamp;
pub use state::State;
pub use strategy::{MergeSpec, StrategyName, compare_value, counter_value};

// The four remaining signed cores (D35 slice 3) and the record codec checkpoint rows are made of.
pub mod account;
pub mod answer;
pub mod checkpoint;
pub mod claims;
pub mod grant;
pub mod receipt;
pub mod record_codec;
pub mod refusal;
pub mod sealing;
pub mod signed;
pub mod snapshot_codec;

pub use account::{AccountCore, LinkOp, sign_link, verify_link};
pub use answer::{Answer, AnswerVerdict, issue_answer, verify_answer};
pub use checkpoint::{
    CheckpointCertificate, CheckpointRow, checkpoint_hash, standing_hash, verify_checkpoint,
    verify_standing,
};
pub use grant::{Grant, issue_grant, parse_grant, verify_grant};
pub use receipt::{CustodyReceipt, issue_receipt, verify_receipt};
pub use record_codec::{decode_record, encode_record};
pub use refusal::{QuarantineReason, RefusalReceipt, issue_refusal, verify_refusal};
pub use signed::Signed;
pub use snapshot_codec::{
    MalformedSnapshot, PageCheckpoint, PageDocs, SnapshotPage, SnapshotRow, decode_snapshot_page,
    decode_snapshot_rows, encode_snapshot_page, encode_snapshot_rows,
};

// Session frames, BLE fragments, length framing, relay control frames, the join proof and the
// link handshake (D35 slice 4).
pub mod fragment;
pub mod frames;
pub mod framing;
pub mod handshake;
pub mod join_proof;
pub mod keys;
pub mod rejoin;
pub mod relay_frames;

pub use fragment::{FragmentError, Reassembler, fragment};
pub use frames::{Frame, MalformedFrame, SnapshotFrame, decode_frame};
pub use framing::{FrameReader, FramingError, frame_with_length};
pub use handshake::{
    HandshakeFailed, Hello, SessionKeys, read_hello, seal, session_keys, unseal, write_hello,
};
pub use join_proof::{prove_join, verify_join_proof};
pub use rejoin::below_peer_floor;
pub use relay_frames::{Join, RELAY_PROTOCOL_VERSIONS, RelayFrame, decode_relay_frame, join_core};
