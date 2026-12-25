//! The IO in this crate: a tokio task that dials a relay over a WebSocket and runs a [`RelayLink`]
//! against it, and one that runs a [`PeerLink`] over any [`PeerMedium`] (gap U3's radios).
//! Everything a link decides, it decides sans-IO; these loops only move bytes, sleep when told to,
//! and turn the link's facts into events on a channel.
//!
//! The host talks to a running link through commands and keeps the engine behind a
//! mutex it shares with the task, so a write made on the host's own thread and the fold of a
//! relayed event never interleave inside the engine.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use syncmesh_core::event::PeerId;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::blobs::PutRefusal;
use crate::engine::{Engine, FoldBatch};
use crate::peer::{PeerAction, PeerLink, PeerOptions};
use crate::relay::{Action, RelayLink};
use crate::store::{Cursors, StoredEvent};

/// What a host asks of a running link.
#[derive(Debug, Clone, PartialEq)]
#[allow(
    clippy::large_enum_variant,
    reason = "a write is the command a link carries most; boxing it would allocate per write to save bytes on the rare ones"
)]
pub enum LinkCommand {
    /// This device wrote something (the entry `Engine::mutate` returned).
    Write(StoredEvent),
    Presence(Vec<u8>),
    Grants(Vec<Vec<u8>>),
    /// A plaintext relay or session frame to seal and send — a blob get, say.
    RawFrame(Vec<u8>),
    /// A `blob-put` frame for `hash`; the link says when it could not leave, and keeps it until a
    /// relay answers or the socket it left on says nothing for `BLOB_ANSWER_WAIT`.
    BlobPut {
        hash: String,
        frame: Vec<u8>,
    },
    /// Something folded from another source; push what the relay lacks and report our cursors.
    RemoteFold,
    Resync,
    Wake,
    Stop,
}

/// A fact the link established, in the order it did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkEvent {
    Online(bool),
    CaughtUp,
    Folded(FoldBatch),
    Presence(Vec<u8>),
    Grant(Vec<u8>),
    GrantRequest {
        peer_id: PeerId,
        invite: Option<String>,
    },
    BlobAnswer {
        hash: String,
        bytes: Option<Vec<u8>>,
    },
    BlobPutAnswer {
        hash: String,
        refusal: Option<PutRefusal>,
    },
    BlobPutUnsent {
        hash: String,
    },
    PeerHeard(PeerId),
    Dropped(String),
    /// The key holder's verified answer to one of this device's own writes.
    Answered(syncmesh_core::answer::Answer),
    /// The server speaks only protocol versions past this build's: `update-needed`.
    UpdateNeeded(Vec<u64>),
    /// The room refused the join with `retention`; the link holds off below this floor (gaps U37).
    BelowFloor(Cursors),
    /// The relay's floor issue is over.
    FloorCleared,
    /// A peer's floor, passed on by the room, that this device is below (gaps U52).
    BelowPeerFloor {
        peer: PeerId,
        floor: Cursors,
    },
    /// Permanent; the task ends after this.
    Refused(String),
    /// The socket ended, and why the link thinks so where it was the one to hang up.
    Closed(String),
    DialFailed(String),
}

impl LinkEvent {
    /// The facts among a link's actions; `Send`, `Close` and `Redial` are the driver's to act on.
    pub fn from_action(action: Action) -> Option<LinkEvent> {
        Some(match action {
            Action::Online(on) => LinkEvent::Online(on),
            Action::CaughtUp => LinkEvent::CaughtUp,
            Action::Folded(batch) => LinkEvent::Folded(batch),
            Action::Presence(wire) => LinkEvent::Presence(wire),
            Action::Grant(wire) => LinkEvent::Grant(wire),
            Action::GrantRequest { peer_id, invite } => LinkEvent::GrantRequest { peer_id, invite },
            Action::BlobAnswer { hash, bytes } => LinkEvent::BlobAnswer { hash, bytes },
            Action::BlobPutAnswer { hash, refusal } => LinkEvent::BlobPutAnswer { hash, refusal },
            Action::BlobPutUnsent { hash } => LinkEvent::BlobPutUnsent { hash },
            Action::PeerHeard(peer) => LinkEvent::PeerHeard(peer),
            Action::Dropped(why) => LinkEvent::Dropped(why),
            Action::Answered(answer) => LinkEvent::Answered(answer),
            Action::UpdateNeeded { versions } => LinkEvent::UpdateNeeded(versions),
            Action::BelowFloor { floor } => LinkEvent::BelowFloor(floor),
            Action::FloorCleared => LinkEvent::FloorCleared,
            Action::BelowPeerFloor { peer, floor } => LinkEvent::BelowPeerFloor { peer, floor },
            Action::Refused { reason } => LinkEvent::Refused(reason),
            Action::Send(_) | Action::Close { .. } | Action::Redial { .. } => return None,
        })
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// What a batch of actions asked the socket to do, once the facts have been reported.
#[derive(Default)]
struct Asked {
    send: Vec<Vec<u8>>,
    close: Option<String>,
    redial: Option<u64>,
}

async fn report(actions: Vec<Action>, events: &mpsc::Sender<LinkEvent>) -> Asked {
    let mut asked = Asked::default();
    for action in actions {
        match action {
            Action::Send(bytes) => asked.send.push(bytes),
            Action::Close { reason } => asked.close = Some(reason),
            Action::Redial { after_ms } => asked.redial = Some(after_ms),
            fact => {
                if let Some(event) = LinkEvent::from_action(fact) {
                    // a host that stopped listening has stopped caring; the link runs on
                    let _ = events.send(event).await;
                }
            }
        }
    }
    asked
}

fn apply(link: &mut RelayLink, engine: &Arc<Mutex<Engine>>, command: LinkCommand) -> Vec<Action> {
    match command {
        LinkCommand::Write(entry) => link.on_local_write(&entry),
        LinkCommand::Presence(wire) => link.send_presence(&wire),
        LinkCommand::Grants(wires) => link.send_grants(wires),
        LinkCommand::RawFrame(plain) => link.send_raw_frame(plain),
        LinkCommand::BlobPut { hash, frame } => link.send_blob_put(hash, frame, now_ms()),
        LinkCommand::RemoteFold => {
            let engine = engine.lock().unwrap_or_else(PoisonError::into_inner);
            link.on_remote_fold(&engine)
        }
        LinkCommand::Resync => {
            let engine = engine.lock().unwrap_or_else(PoisonError::into_inner);
            link.resync(&engine, now_ms())
        }
        LinkCommand::Wake => link.wake(),
        LinkCommand::Stop => link.stop(),
    }
}

/// Runs the link until it is stopped or refused. Dials `url`, feeds every binary message to the
/// link, honours its closes and redials, ticks it at its deadline, and reports its facts.
pub async fn run_link(
    mut link: RelayLink,
    engine: Arc<Mutex<Engine>>,
    url: String,
    mut commands: mpsc::Receiver<LinkCommand>,
    events: mpsc::Sender<LinkEvent>,
) {
    // `None` waits for a command alone: the link holds off below a relay's floor (gaps U37)
    let mut wait_ms: Option<u64> = Some(0);
    loop {
        // the backoff, interruptible by a command: a stop must not wait out thirty seconds
        let sleep = tokio::time::sleep(Duration::from_millis(wait_ms.unwrap_or(0)));
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep, if wait_ms.is_some() => break,
                command = commands.recv() => {
                    let Some(command) = command else {
                        link.stop();
                        return;
                    };
                    let stopping = matches!(command, LinkCommand::Stop);
                    let asked = report(apply(&mut link, &engine, command), &events).await;
                    if stopping || link.is_stopped() || link.is_refused() {
                        return;
                    }
                    // a wake, or a fold that brought this device up to the floor it held off below
                    if asked.redial == Some(0) {
                        break;
                    }
                }
            }
        }

        let (mut socket, _) = match tokio_tungstenite::connect_async(&url).await {
            Ok(opened) => opened,
            Err(e) => {
                let _ = events.send(LinkEvent::DialFailed(e.to_string())).await;
                let asked = report(link.on_dial_failed(now_ms()), &events).await;
                match asked.redial {
                    Some(after) => {
                        wait_ms = Some(after);
                        continue;
                    }
                    None => return,
                }
            }
        };
        let asked = report(link.on_dialed(now_ms()), &events).await;
        if asked.close.is_some() {
            let _ = socket.close(None).await;
            return;
        }

        let mut stopping = false;
        let closed_for: String = loop {
            let deadline = link.next_deadline_ms();
            let until = Duration::from_millis(deadline.map_or(0, |d| (d - now_ms()).max(0)) as u64);
            let actions = tokio::select! {
                message = socket.next() => match message {
                    Some(Ok(Message::Binary(bytes))) => {
                        let mut engine = engine.lock().unwrap_or_else(PoisonError::into_inner);
                        link.on_bytes(&mut engine, &bytes, now_ms())
                    }
                    // pings are answered by the socket itself; text is noise on a binary protocol
                    Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Text(_) | Message::Frame(_))) => Vec::new(),
                    Some(Ok(Message::Close(Some(frame))))=>break frame.reason.to_string(),
                    Some(Ok(Message::Close(None))) | Some(Err(_)) | None => break "the socket closed".to_owned(),
                },
                command = commands.recv() => match command {
                    Some(LinkCommand::Stop) | None => {
                        stopping = true;
                        link.stop()
                    }
                    Some(command) => apply(&mut link, &engine, command),
                },
                _ = tokio::time::sleep(until), if deadline.is_some() => link.on_tick(now_ms()),
            };
            let asked = report(actions, &events).await;
            let mut sent_ok = true;
            for bytes in asked.send {
                if socket.send(Message::Binary(bytes.into())).await.is_err() {
                    sent_ok = false;
                    break;
                }
            }
            if !sent_ok {
                break "the frame did not leave the relay socket".to_owned();
            }
            if let Some(reason) = asked.close {
                let _ = socket.close(None).await;
                break reason;
            }
        };
        let _ = events.send(LinkEvent::Closed(closed_for.clone())).await;
        if stopping {
            return;
        }
        let asked = report(link.on_closed_with_reason(now_ms(), &closed_for), &events).await;
        match asked.redial {
            Some(after) => wait_ms = Some(after),
            None if link.is_holding() => wait_ms = None,
            None => return,
        }
    }
}

/// A room behind a WebSocket listener: the server half in Rust, for a process that wants to be
/// its own relay and for the tests that need one without Bun. Every accepted socket is one
/// [`crate::room::Room`] conversation; the room speaks first, as it must (D33/D36).
///
/// Runs until the listener is dropped or the task is aborted. The room is shared behind a mutex
/// because one socket's ingest fans out to every other socket's sender.
pub async fn serve_room(listener: tokio::net::TcpListener, room: crate::room::Room) {
    use crate::room::{RoomAction, SocketId};
    type Senders =
        Arc<Mutex<std::collections::HashMap<SocketId, mpsc::UnboundedSender<Option<Vec<u8>>>>>>;
    let room = Arc::new(Mutex::new(room));
    let senders: Senders = Arc::default();

    /// Delivers a batch of room actions to their sockets; `None` closes one.
    fn deliver(actions: Vec<RoomAction>, senders: &Senders) {
        let senders = senders.lock().unwrap_or_else(PoisonError::into_inner);
        for action in actions {
            match action {
                RoomAction::Send { socket, bytes } => {
                    if let Some(tx) = senders.get(&socket) {
                        let _ = tx.send(Some(bytes));
                    }
                }
                RoomAction::Close { socket, .. } => {
                    if let Some(tx) = senders.get(&socket) {
                        let _ = tx.send(None);
                    }
                }
            }
        }
    }

    // keepalives on the room's cadence
    {
        let room = room.clone();
        let senders = senders.clone();
        let keepalive = room
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .options()
            .keepalive_ms;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(keepalive.max(50))).await;
                if Arc::strong_count(&room) == 1 {
                    return;
                }
                let actions = room
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .tick(now_ms());
                deliver(actions, &senders);
            }
        });
    }

    while let Ok((stream, _)) = listener.accept().await {
        let Ok(socket) = tokio_tungstenite::accept_async(stream).await else {
            continue;
        };
        let (mut sink, mut source) = socket.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Option<Vec<u8>>>();
        let (id, first) = room
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .connect(now_ms());
        senders
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id, tx);
        deliver(first, &senders);
        let room = room.clone();
        let senders = senders.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    out = rx.recv() => match out {
                        Some(Some(bytes)) => {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() { break; }
                        }
                        Some(None) | None => {
                            let _ = sink.close().await;
                            break;
                        }
                    },
                    message = source.next() => match message {
                        Some(Ok(Message::Binary(bytes))) => {
                            let actions = room.lock().unwrap_or_else(PoisonError::into_inner).receive(id, &bytes, now_ms());
                            deliver(actions, &senders);
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Text(_) | Message::Frame(_))) => {}
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    },
                }
            }
            senders
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&id);
            room.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .closed(id);
        });
    }
}

// --- peer links -------------------------------------------------------------------------------

/// A byte duplex a [`PeerLink`] runs over: a TCP socket, a Wi-Fi Aware data path, a WebSocket, a
/// BLE characteristic's writes and notifications. [`StreamMedium`] adapts anything that is
/// `AsyncRead + AsyncWrite`; [`MessageMedium`] anything that is a `Stream` and a `Sink` of whole
/// messages. A medium of another shape implements this directly.
///
/// It splits into a read half and a write half, which [`run_peer`] drives at once: a write the
/// far side is slow to take never stops this side reading, so two devices that each owe the
/// other more than the medium buffers both drain.
pub trait PeerMedium: Send {
    type Reader: PeerRead;
    type Writer: PeerWrite;

    fn split(self) -> (Self::Reader, Self::Writer);
}

/// The read half of a [`PeerMedium`].
pub trait PeerRead: Send {
    /// The next read, or `None` once the medium has closed. Must be cancel-safe: the driver drops
    /// a pending read when a command or a deadline comes first.
    fn read(&mut self) -> impl std::future::Future<Output = Option<Vec<u8>>> + Send;
}

/// The write half of a [`PeerMedium`].
///
/// `write` must fail when the bytes did not leave: a loud failure ends the link and the next one
/// resyncs from the cursors, a silent one leaves two devices believing different things.
pub trait PeerWrite: Send {
    fn write(
        &mut self,
        bytes: Vec<u8>,
    ) -> impl std::future::Future<Output = std::io::Result<()>> + Send;
    fn close(&mut self) -> impl std::future::Future<Output = ()> + Send;
}

/// A medium that streams bytes with no boundaries; pair it with [`crate::peer::Framing::Stream`].
#[derive(Debug)]
pub struct StreamMedium<S> {
    inner: S,
}

impl<S> StreamMedium<S> {
    pub fn new(inner: S) -> StreamMedium<S> {
        StreamMedium { inner }
    }
}

/// The read half of a [`StreamMedium`].
#[derive(Debug)]
pub struct StreamReader<S> {
    inner: tokio::io::ReadHalf<S>,
    buffer: Vec<u8>,
}

/// The write half of a [`StreamMedium`].
#[derive(Debug)]
pub struct StreamWriter<S> {
    inner: tokio::io::WriteHalf<S>,
}

impl<S> PeerMedium for StreamMedium<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send,
{
    type Reader = StreamReader<S>;
    type Writer = StreamWriter<S>;

    fn split(self) -> (StreamReader<S>, StreamWriter<S>) {
        let (read, write) = tokio::io::split(self.inner);
        (
            StreamReader {
                inner: read,
                buffer: vec![0; 64 * 1024],
            },
            StreamWriter { inner: write },
        )
    }
}

impl<S> PeerRead for StreamReader<S>
where
    S: tokio::io::AsyncRead + Send,
{
    async fn read(&mut self) -> Option<Vec<u8>> {
        use tokio::io::AsyncReadExt;
        match self.inner.read(&mut self.buffer).await {
            Ok(0) | Err(_) => None,
            Ok(n) => Some(self.buffer[..n].to_vec()),
        }
    }
}

impl<S> PeerWrite for StreamWriter<S>
where
    S: tokio::io::AsyncWrite + Send,
{
    async fn write(&mut self, bytes: Vec<u8>) -> std::io::Result<()> {
        use tokio::io::AsyncWriteExt;
        self.inner.write_all(&bytes).await?;
        self.inner.flush().await
    }

    async fn close(&mut self) {
        use tokio::io::AsyncWriteExt;
        let _ = self.inner.shutdown().await;
    }
}

/// A medium that keeps message boundaries; pair it with [`crate::peer::Framing::Messages`], or
/// [`crate::peer::Framing::BleCentral`] or [`crate::peer::Framing::BlePeripheral`] for GATT packets.
#[derive(Debug)]
pub struct MessageMedium<T> {
    inner: T,
}

impl<T> MessageMedium<T> {
    pub fn new(inner: T) -> MessageMedium<T> {
        MessageMedium { inner }
    }
}

/// The read half of a [`MessageMedium`].
#[derive(Debug)]
pub struct MessageReader<T> {
    inner: futures_util::stream::SplitStream<T>,
}

/// The write half of a [`MessageMedium`].
#[derive(Debug)]
pub struct MessageWriter<T> {
    inner: futures_util::stream::SplitSink<T, Vec<u8>>,
}

impl<T, E> PeerMedium for MessageMedium<T>
where
    T: futures_util::Stream<Item = Result<Vec<u8>, E>>
        + futures_util::Sink<Vec<u8>, Error = E>
        + Send,
    E: std::fmt::Display + Send,
{
    type Reader = MessageReader<T>;
    type Writer = MessageWriter<T>;

    fn split(self) -> (MessageReader<T>, MessageWriter<T>) {
        let (write, read) = self.inner.split();
        (
            MessageReader { inner: read },
            MessageWriter { inner: write },
        )
    }
}

impl<T, E> PeerRead for MessageReader<T>
where
    T: futures_util::Stream<Item = Result<Vec<u8>, E>> + Send,
    E: Send,
{
    async fn read(&mut self) -> Option<Vec<u8>> {
        self.inner.next().await?.ok()
    }
}

impl<T, E> PeerWrite for MessageWriter<T>
where
    T: futures_util::Sink<Vec<u8>, Error = E> + Send,
    E: std::fmt::Display + Send,
{
    async fn write(&mut self, bytes: Vec<u8>) -> std::io::Result<()> {
        self.inner
            .send(bytes)
            .await
            .map_err(|e| std::io::Error::other(e.to_string()))
    }

    async fn close(&mut self) {
        let _ = self.inner.close().await;
    }
}

/// Frames waiting for the write half, oldest first. A presence value replaces one still waiting
/// under its slot (`FrameLink.sendLatest`, D16).
#[derive(Default)]
struct Outbox {
    queued: std::collections::VecDeque<(Option<String>, Vec<Vec<u8>>)>,
    /// Set once the link is over: write what is queued, then close the medium.
    closing: bool,
}

/// The write half's side of a link: the outbox, and a wake-up when it changes.
#[derive(Clone, Default)]
struct Outgoing {
    outbox: Arc<Mutex<Outbox>>,
    changed: Arc<tokio::sync::Notify>,
}

impl Outgoing {
    fn lock(&self) -> std::sync::MutexGuard<'_, Outbox> {
        self.outbox.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn send(&self, slot: Option<String>, units: Vec<Vec<u8>>) {
        {
            let mut outbox = self.lock();
            let waiting = slot.as_ref().and_then(|slot| {
                outbox
                    .queued
                    .iter_mut()
                    .find(|(queued, _)| queued.as_ref() == Some(slot))
            });
            match waiting {
                Some((_, held)) => *held = units,
                None => outbox.queued.push_back((slot, units)),
            }
        }
        self.changed.notify_one();
    }

    /// Ends the write half: after what is queued when `flush`, at once otherwise.
    fn close(&self, flush: bool) {
        {
            let mut outbox = self.lock();
            outbox.closing = true;
            if !flush {
                outbox.queued.clear();
            }
        }
        self.changed.notify_one();
    }

    /// Writes what is queued until the link closes or a write fails; then closes the medium. A
    /// failure is said on `failed`.
    async fn drain<W: PeerWrite>(self, mut writer: W, failed: tokio::sync::oneshot::Sender<()>) {
        loop {
            let next = {
                let mut outbox = self.lock();
                match outbox.queued.pop_front() {
                    Some((_, units)) => Some(units),
                    None if outbox.closing => break,
                    None => None,
                }
            };
            let Some(units) = next else {
                self.changed.notified().await;
                continue;
            };
            for bytes in units {
                if writer.write(bytes).await.is_err() {
                    let _ = failed.send(());
                    writer.close().await;
                    return;
                }
            }
        }
        writer.close().await;
    }
}

/// What a host asks of a running peer link.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
#[allow(
    clippy::large_enum_variant,
    reason = "a write is the command a link carries most; boxing it would allocate per write"
)]
pub enum PeerCommand {
    /// This device wrote something (the entry `Engine::mutate` returned).
    Write(StoredEvent),
    Presence(Vec<u8>),
    Grants(Vec<Vec<u8>>),
    RequestGrant(Option<String>),
    /// Ask for state rather than history (RFC-0019).
    RequestSnapshot {
        interest: Option<crate::interest::Interest>,
        adopt_unvouched: bool,
    },
    /// Consent to install unvouched state from this peer up to its floor (D46).
    AcceptFloor,
    /// Something folded from another source; tell the peer where this device stands now.
    RemoteFold,
    Resync,
    Close,
}

fn apply_peer(
    link: &mut PeerLink,
    engine: &Arc<Mutex<Engine>>,
    command: PeerCommand,
) -> Vec<PeerAction> {
    let engine = || engine.lock().unwrap_or_else(PoisonError::into_inner);
    match command {
        PeerCommand::Write(entry) => link.on_local_write(&entry),
        PeerCommand::Presence(wire) => link.send_presence(&wire),
        PeerCommand::Grants(wires) => link.send_grants(&wires),
        PeerCommand::RequestGrant(invite) => link.request_grant(invite.as_deref()),
        PeerCommand::RequestSnapshot {
            interest,
            adopt_unvouched,
        } => link.request_snapshot(interest.as_ref(), adopt_unvouched).1,
        PeerCommand::AcceptFloor => link.accept_floor(&engine()).1,
        PeerCommand::RemoteFold => link.on_remote_fold(&engine()),
        PeerCommand::Resync => link.resync(&engine()),
        PeerCommand::Close => link.close(),
    }
}

/// Runs one peer link over `medium` until either end closes it. Sends our hello at once — both
/// ends speak first — feeds every read to the link, ticks it at its deadline, queues what it asks
/// to send for the medium's write half, which writes while this keeps reading, and reports its
/// facts on `events`, the last of which is [`PeerAction::Ended`].
pub async fn run_peer<M: PeerMedium>(
    identity: syncmesh_core::identity::Identity,
    options: PeerOptions,
    engine: Arc<Mutex<Engine>>,
    medium: M,
    mut commands: mpsc::Receiver<PeerCommand>,
    events: mpsc::Sender<PeerAction>,
) {
    let (mut reader, writer) = medium.split();
    let outgoing = Outgoing::default();
    let (failed_tx, mut failed) = tokio::sync::oneshot::channel();
    let drain = outgoing.clone().drain(writer, failed_tx);
    // owns what it reads: the command queue closes when the link is over, not when the last
    // write leaves
    let drive = async move {
        let (mut link, first) = PeerLink::open(identity, options, now_ms());
        let mut actions = first;
        let mut write_failed = false;
        let reason = loop {
            let mut close = None;
            for action in actions {
                match action {
                    PeerAction::Send(bytes) => outgoing.send(None, vec![bytes]),
                    PeerAction::SendLatest { slot, units } => outgoing.send(Some(slot), units),
                    PeerAction::Close { reason } => close = close.or(Some(reason)),
                    fact => {
                        // a host that stopped listening has stopped caring; the link runs on
                        let _ = events.send(fact).await;
                    }
                }
            }
            if let Some(reason) = close {
                break (reason, true);
            }
            let deadline = link.next_deadline_ms();
            let until = Duration::from_millis(deadline.map_or(0, |d| (d - now_ms()).max(0)) as u64);
            actions = tokio::select! {
                read = reader.read() => match read {
                    Some(bytes) => {
                        let mut engine = engine.lock().unwrap_or_else(PoisonError::into_inner);
                        link.on_bytes(&mut engine, &bytes, now_ms())
                    }
                    None => break ("the medium closed".to_owned(), false),
                },
                said = &mut failed, if !write_failed => {
                    write_failed = true;
                    if said.is_ok() {
                        break ("the frame did not leave the medium".to_owned(), false);
                    }
                    Vec::new()
                }
                command = commands.recv() => match command {
                    Some(command) => apply_peer(&mut link, &engine, command),
                    None => link.close(),
                },
                _ = tokio::time::sleep(until), if deadline.is_some() => {
                    let engine = engine.lock().unwrap_or_else(PoisonError::into_inner);
                    link.on_tick(&engine, now_ms())
                }
            };
        };
        let (reason, flush) = reason;
        // what the link said last (a refusal, a close) leaves before the medium closes; a medium
        // that closed or failed takes nothing more
        outgoing.close(flush);
        for fact in link.on_closed(&reason) {
            let _ = events.send(fact).await;
        }
        flush
    };
    let mut drain = std::pin::pin!(drain);
    let mut drive = std::pin::pin!(drive);
    let mut drained = false;
    let flush = loop {
        tokio::select! {
            flush = &mut drive => break flush,
            () = &mut drain, if !drained => drained = true,
        }
    };
    // a write parked on a far side that stopped reading never finishes on its own: what is left
    // gets a grace when the link asked for it, and dropping the writer ends the rest
    if !drained && flush {
        let _ = tokio::time::timeout(CLOSE_GRACE, drain).await;
    }
}

/// How long a closing peer link waits for its last frames to leave before it drops the medium.
pub const CLOSE_GRACE: Duration = Duration::from_secs(5);
