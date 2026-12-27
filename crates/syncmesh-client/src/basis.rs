//! What a write of this device's says it rests on (`engine/src/basis.ts`): the events that wrote
//! the cells its permission was read from, so a key holder that lacks one waits for it before it
//! judges the write.

use syncmesh_core::event::{EventRef, MAX_BASIS, PeerId};
use syncmesh_core::event_codec::content_hash;
use syncmesh_core::stamp::Stamp;
use syncmesh_core::state::State;

use crate::store::{Cursors, EventStore, StoredEvent};
use crate::validate::ReliedCell;

/// The distinct stamps of the cells named; a cell the state does not hold has none.
pub fn cell_stamps(state: &State, cells: &[ReliedCell]) -> Vec<Stamp> {
    let mut stamps: Vec<Stamp> = cells
        .iter()
        .filter_map(|cell| {
            let record = state.record(&cell.table, &cell.key)?;
            Some(record.cells.get(&cell.column)?.stamp.clone())
        })
        .collect();
    stamps.sort();
    stamps.dedup();
    stamps
}

/// The references for those stamps, the newest [`MAX_BASIS`] of them, without the events
/// `key_holder` said it holds (`held`) and the ones it wrote. An event the log no longer holds is
/// left out, and so is everything when the log cannot be read: a write is never refused for want
/// of a reference.
pub fn references(
    store: &dyn EventStore,
    stamps: &[Stamp],
    me: &PeerId,
    key_holder: &PeerId,
    held: Option<&Cursors>,
) -> Vec<EventRef> {
    if stamps.is_empty() {
        return Vec::new();
    }
    let mut found = store.stamped(stamps).unwrap_or_default();
    found.sort_by_key(|entry| std::cmp::Reverse(entry.event.hlc));
    let mut basis: Vec<EventRef> = found
        .iter()
        .filter_map(|entry| reference(entry, me, key_holder, held))
        .collect();
    basis.truncate(MAX_BASIS);
    basis
}

fn reference(
    entry: &StoredEvent,
    me: &PeerId,
    key_holder: &PeerId,
    held: Option<&Cursors>,
) -> Option<EventRef> {
    let author = &entry.event.peer_id;
    let seq_num = entry.event.seq_num;
    let known = held
        .and_then(|cursors| cursors.get(author))
        .is_some_and(|at| *at >= seq_num);
    if entry.event.blank.is_some() || author == key_holder || known {
        return None;
    }
    // an own write is this device's to number: its sequence alone names it
    let hash = if author == me {
        None
    } else {
        Some(content_hash(entry.core.as_deref()?)?)
    };
    Some(EventRef {
        peer_id: author.clone(),
        seq_num,
        hash,
    })
}
