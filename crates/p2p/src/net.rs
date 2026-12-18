//! Devices that hold notes and sync them with each other over iroh.
//!
//! A [`Node`] is one device: an iroh endpoint with a key, holding any number
//! of notes by name. Two nodes that both hold a note of the same name sync it
//! when one connects to the other; every edit on either side then reaches the
//! other. Devices are dialled by their public key, and iroh finds a direct
//! path or falls back to a relay.
//!
//! This is a spike. There is no access control beyond knowing a note's name.
//! iroh encrypts the connection from one device to the other; for a machine
//! that keeps notes without being able to read them, see [`crate::blind`].

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use automerge::{ChangeHash, sync};
use iroh::endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, presets};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl, SecretKey};
use tokio::sync::{mpsc, watch};

use crate::here::{self, Here, Room};
use crate::note::{Note, NoteError, Spliced};
use crate::pair;

/// The protocol name devices use to find this service on each other.
pub const ALPN: &[u8] = b"inkeri/note-sync/1";

/// Frames above this size are refused. A sync message for a large note is
/// far below it.
pub(crate) const MAX_FRAME: usize = 64 * 1024 * 1024;

/// A note name is sent first on every stream; it is short.
const MAX_NAME: usize = 256;

/// How many notes another device may sync on one connection: each has a stream
/// of its own for as long as the connection lasts. The default, 100, left the
/// rest of a person's notes waiting for ever. It is far above what a journal
/// kept daily for decades comes to, and costs a few bytes for each.
const MAX_NOTES: u32 = 32_768;

/// How often another device is told where a caret went, at most.
const TELL_DELAY: Duration = Duration::from_millis(50);

/// The name [`Peer`] gives its one note.
const SINGLE: &str = "note";

#[derive(Debug, thiserror::Error)]
pub enum PeerError {
    #[error("could not start the endpoint: {0}")]
    Bind(String),
    #[error("could not connect: {0}")]
    Connect(String),
    #[error("this device is working offline")]
    Paused,
    #[error("this device does not hold a note named {0}")]
    NoSuchNote(String),
    #[error(transparent)]
    Note(#[from] NoteError),
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug)]
struct Shared {
    note: Mutex<Note>,
    /// Goes up on every change to the note, local or remote.
    version: watch::Sender<u64>,
    /// The devices this note is syncing with right now.
    links: watch::Sender<Vec<EndpointId>>,
    /// The sessions whose other side is known to have exactly this version.
    agreed: Mutex<HashMap<u64, EndpointId>>,
    /// The node's; see [`Node::news`].
    news: News,
}

/// Goes up whenever a note, a link or what another device has changes.
type News = Arc<watch::Sender<u64>>;

fn tell(news: &News) {
    news.send_modify(|count| *count += 1);
}

impl Shared {
    fn new(note: Note, news: News) -> Arc<Self> {
        Arc::new(Self {
            note: Mutex::new(note),
            version: watch::channel(0).0,
            links: watch::channel(Vec::new()).0,
            agreed: Mutex::default(),
            news,
        })
    }

    fn note(&self) -> MutexGuard<'_, Note> {
        lock(&self.note)
    }

    fn bump(&self) {
        self.version.send_modify(|version| *version += 1);
        tell(&self.news);
    }
}

/// Removes the device from the note's links when its session ends.
struct Linked {
    shared: Arc<Shared>,
    remote: EndpointId,
    session: u64,
}

impl Linked {
    fn new(shared: Arc<Shared>, remote: EndpointId) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        shared.links.send_modify(|links| links.push(remote));
        tell(&shared.news);
        Self {
            shared,
            remote,
            session: NEXT.fetch_add(1, Ordering::Relaxed),
        }
    }

    /// Notes whether the other side has what this one has.
    fn agrees(&self, same: bool) {
        let changed = {
            let mut agreed = lock(&self.shared.agreed);
            if same {
                agreed.insert(self.session, self.remote).is_none()
            } else {
                agreed.remove(&self.session).is_some()
            }
        };
        if changed {
            tell(&self.shared.news);
        }
    }
}

impl Drop for Linked {
    fn drop(&mut self) {
        lock(&self.shared.agreed).remove(&self.session);
        self.shared.links.send_modify(|links| {
            if let Some(index) = links.iter().position(|id| *id == self.remote) {
                links.remove(index);
            }
        });
        tell(&self.shared.news);
    }
}

type Notes = Mutex<HashMap<String, Arc<Shared>>>;

/// How a node can be reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// The n0 public relays and address lookup: other devices can dial this
    /// one by its id alone, from anywhere.
    Internet,
    /// No relay and no lookup. Other devices need this one's full address;
    /// nothing leaves the local network. Used by tests.
    Direct,
}

/// One note held by a [`Node`]. Cloning gives another handle to the same note.
#[derive(Debug, Clone)]
pub struct Handle {
    shared: Arc<Shared>,
}

impl Handle {
    pub fn text(&self) -> String {
        self.shared.note().text()
    }

    /// False until a joining device has received the note.
    pub fn is_ready(&self) -> bool {
        self.shared.note().is_ready()
    }

    /// The text together with the version it stands for.
    pub fn snapshot(&self) -> (String, Vec<ChangeHash>) {
        let mut note = self.shared.note();
        (note.text(), note.heads())
    }

    /// Records one editor edit; see [`Note::splice_from`].
    pub fn splice_from(
        &self,
        base: &[ChangeHash],
        start: usize,
        delete: usize,
        insert: &str,
    ) -> Result<(Spliced, String), PeerError> {
        let (spliced, text) = {
            let mut note = self.shared.note();
            let spliced = note.splice_from(base, start, delete, insert)?;
            let text = note.text();
            (spliced, text)
        };
        if delete > 0 || !insert.is_empty() {
            self.shared.bump();
        }
        Ok((spliced, text))
    }

    /// Records an edit made to the copy taken at `base`; see
    /// [`Note::set_text_from`].
    pub fn set_text_from(&self, base: &[ChangeHash], text: &str) -> Result<bool, PeerError> {
        let changed = self.shared.note().set_text_from(base, text)?;
        if changed {
            self.shared.bump();
        }
        Ok(changed)
    }

    /// Records an edit by a caller that holds the current text; see
    /// [`Note::set_text`].
    pub fn set_text(&self, text: &str) -> Result<bool, PeerError> {
        let changed = self.shared.note().set_text(text)?;
        if changed {
            self.shared.bump();
        }
        Ok(changed)
    }

    /// Records a whole text that was an edit of the copy taken at `base`;
    /// see [`Note::replace_from`]. Also returns the text after merging.
    pub fn replace_from(
        &self,
        base: &[ChangeHash],
        text: &str,
    ) -> Result<(Spliced, String), PeerError> {
        let (spliced, merged, changed) = {
            let mut note = self.shared.note();
            let before = note.heads();
            let spliced = note.replace_from(base, text)?;
            let changed = spliced.heads != before;
            (spliced, note.text(), changed)
        };
        if changed {
            self.shared.bump();
        }
        Ok((spliced, merged))
    }

    /// The changes a copy at `version` lacks, with the version this note
    /// is at; see [`Note::changes_after`].
    pub fn changes_after(&self, version: &[ChangeHash]) -> (Option<Vec<u8>>, Vec<ChangeHash>) {
        let mut note = self.shared.note();
        (note.changes_after(version), note.heads())
    }

    /// Takes in changes from another device; see [`Note::absorb`]. Returns
    /// the version before and after.
    pub fn absorb(&self, changes: &[u8]) -> Result<(Vec<ChangeHash>, Vec<ChangeHash>), PeerError> {
        let (before, after) = {
            let mut note = self.shared.note();
            let before = note.heads();
            note.absorb(changes)?;
            (before, note.heads())
        };
        if before != after {
            self.shared.bump();
        }
        Ok((before, after))
    }

    /// Sets a top-level entry; see [`Note::put_entry`].
    pub fn put_entry(&self, key: &str, value: &str) -> Result<bool, PeerError> {
        let changed = self.shared.note().put_entry(key, value)?;
        if changed {
            self.shared.bump();
        }
        Ok(changed)
    }

    pub fn entries(&self) -> Vec<(String, String)> {
        self.shared.note().entries()
    }

    /// The note with its history, for storing.
    pub fn save(&self) -> Vec<u8> {
        self.shared.note().save()
    }

    /// Changes whenever the note does, whether edited here or by another
    /// device.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.shared.version.subscribe()
    }

    /// The devices this note is syncing with right now, each once. (Two
    /// devices that dialled each other have two sessions for the note.)
    pub fn links(&self) -> Vec<EndpointId> {
        let mut links = self.shared.links.borrow().clone();
        links.sort_unstable_by_key(|id| *id.as_bytes());
        links.dedup();
        links
    }

    /// Whether `device` is linked and known to have exactly this version.
    pub fn agrees_with(&self, device: &EndpointId) -> bool {
        lock(&self.shared.agreed).values().any(|id| id == device)
    }

    pub fn version(&self) -> Vec<ChangeHash> {
        self.shared.note().heads()
    }

    /// See [`Note::place_at`].
    pub fn place_at(&self, version: &[ChangeHash], units: usize) -> Option<String> {
        self.shared.note().place_at(version, units)
    }

    /// See [`Note::find_place`].
    pub fn find_place(&self, place: &str) -> Option<usize> {
        self.shared.note().find_place(place)
    }

    /// Changes whenever a device starts or stops syncing this note.
    pub fn link_changes(&self) -> watch::Receiver<Vec<EndpointId>> {
        self.shared.links.subscribe()
    }
}

/// The connection to each device this one dialled, kept so that every
/// note shared with a device travels on the same connection. The inner lock
/// is held while dialling, so two notes do not dial one device twice.
type Dialled = Mutex<HashMap<EndpointId, Arc<tokio::sync::Mutex<Option<Connection>>>>>;

/// One device: an endpoint holding notes by name.
#[derive(Debug, Clone)]
pub struct Node {
    notes: Arc<Notes>,
    dialled: Arc<Dialled>,
    router: Router,
    paused: Arc<watch::Sender<bool>>,
    news: News,
    room: Arc<Room>,
    /// The relays in use, when this node uses any.
    relays: Arc<tokio::sync::Mutex<Option<RelayMap>>>,
}

#[derive(Debug, Clone)]
struct Handler {
    notes: Arc<Notes>,
    news: News,
    room: Arc<Room>,
    paused: watch::Receiver<bool>,
}

impl ProtocolHandler for Handler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let remote = connection.remote_id();
        // One connection carries every note the two devices share, each on
        // its own stream.
        let mut paused = self.paused.clone();
        loop {
            let stream = tokio::select! {
                stream = connection.accept_bi() => stream,
                _ = paused.wait_for(|paused| *paused) => {
                    connection.close(0u32.into(), b"offline");
                    break;
                }
            };
            let Ok((send, mut recv)) = stream else { break };
            let notes = self.notes.clone();
            let (news, room) = (self.news.clone(), self.room.clone());
            tokio::spawn(async move {
                // The other device says which note the stream is for first.
                let Ok(name) = read_frame(&mut recv, MAX_NAME).await else {
                    return;
                };
                if name == here::STREAM {
                    tell_who(&notes, &news, &room, remote, send, recv).await;
                    return;
                }
                let Ok(name) = String::from_utf8(name) else {
                    return;
                };
                let shared = lock(&notes).get(&name).cloned();
                if let Some(shared) = shared {
                    session(&Linked::new(shared, remote), send, recv).await;
                }
            });
        }
        Ok(())
    }
}

/// The relays to use: none while paused, so that nothing is contacted.
fn relay_map(own: Option<RelayUrl>, paused: bool) -> RelayMap {
    match (paused, own) {
        (true, _) => RelayMap::empty(),
        (false, Some(url)) => RelayMap::from(url),
        (false, None) => iroh::endpoint::default_relay_mode().relay_map(),
    }
}

/// Starts an endpoint on which another device may have `streams` streams open
/// at once; see [`Node::spawn_on`] for `port`.
pub(crate) async fn bind(
    reach: Reach,
    key: SecretKey,
    port: Option<u16>,
    relays: Option<RelayMap>,
    streams: u32,
) -> Result<Endpoint, PeerError> {
    let mut builder = match reach {
        Reach::Internet => {
            let builder = Endpoint::builder(presets::N0);
            match relays {
                Some(relays) => builder.relay_mode(RelayMode::Custom(relays)),
                None => builder,
            }
        }
        Reach::Direct => Endpoint::builder(presets::Minimal),
    };
    if let Some(port) = port {
        builder = builder
            .clear_ip_transports()
            .bind_addr((std::net::Ipv4Addr::UNSPECIFIED, port))
            .map_err(|error| PeerError::Bind(error.to_string()))?;
    }
    builder
        .transport_config(
            QuicTransportConfig::builder()
                .max_concurrent_bidi_streams(streams.into())
                .build(),
        )
        .secret_key(key)
        .bind()
        .await
        .map_err(|error| PeerError::Bind(error.to_string()))
}

impl Node {
    pub async fn spawn(reach: Reach, key: SecretKey) -> Result<Self, PeerError> {
        Self::spawn_on(reach, key, None).await
    }

    /// [`Node::spawn`] on a fixed UDP port (IPv4), for a machine whose
    /// firewall or container publishes that port. Other devices can then
    /// reach it directly, and its address is the same after a restart.
    pub async fn spawn_on(
        reach: Reach,
        key: SecretKey,
        port: Option<u16>,
    ) -> Result<Self, PeerError> {
        Self::spawn_with(reach, key, port, None, None, false).await
    }

    /// [`Node::spawn_on`] that also lets new devices ask at `door`, uses
    /// `relay` in the place of the public ones, and may start paused.
    pub(crate) async fn spawn_with(
        reach: Reach,
        key: SecretKey,
        port: Option<u16>,
        door: Option<pair::Door>,
        relay: Option<RelayUrl>,
        paused: bool,
    ) -> Result<Self, PeerError> {
        let relays = (reach == Reach::Internet).then(|| relay_map(relay, paused));
        let endpoint = bind(reach, key, port, relays.clone(), MAX_NOTES).await?;
        let paused = Arc::new(watch::channel(paused).0);
        let host = endpoint.id();
        let notes = Arc::new(Notes::default());
        let news: News = Arc::new(watch::channel(0).0);
        let room = Arc::new(Room::new(host));
        let mut router = Router::builder(endpoint).accept(
            ALPN,
            Handler {
                notes: notes.clone(),
                news: news.clone(),
                room: room.clone(),
                paused: paused.subscribe(),
            },
        );
        if let Some(door) = door {
            router = router.accept(pair::ALPN, pair::Handler { door, host });
        }
        let router = router.spawn();
        Ok(Self {
            notes,
            dialled: Arc::default(),
            router,
            paused,
            news,
            room,
            relays: Arc::new(tokio::sync::Mutex::new(relays)),
        })
    }

    /// Goes up whenever a note, a link or what another device has changes.
    pub fn news(&self) -> watch::Receiver<u64> {
        self.news.subscribe()
    }

    /// For changes the node does not see itself.
    pub(crate) fn tell(&self) {
        tell(&self.news);
    }

    /// True while the node neither dials other devices nor answers them.
    pub fn paused(&self) -> watch::Receiver<bool> {
        self.paused.subscribe()
    }

    /// Pauses or goes on, and uses `relay`, or the public ones without it.
    pub async fn configure(&self, paused: bool, relay: Option<RelayUrl>) {
        self.paused.send_replace(paused);
        if paused {
            let slots: Vec<_> = lock(&self.dialled).values().cloned().collect();
            for slot in slots {
                // One that is being dialled closes itself when it is done.
                if let Ok(mut slot) = slot.try_lock()
                    && let Some(connection) = slot.take()
                {
                    connection.close(0u32.into(), b"offline");
                }
            }
        }
        let mut current = self.relays.lock().await;
        if let Some(before) = current.as_mut() {
            let next = relay_map(relay, paused);
            let endpoint = self.router.endpoint();
            let (old, new): (HashSet<RelayUrl>, HashSet<RelayUrl>) = (before.urls(), next.urls());
            for url in old.difference(&new) {
                endpoint.remove_relay(url).await;
            }
            for url in new.difference(&old) {
                if let Some(config) = next.get(url) {
                    endpoint.insert_relay(url.clone(), config).await;
                }
            }
            *before = next;
        }
        self.tell();
    }

    /// The endpoint, for other protocols this device speaks as a caller.
    pub(crate) fn endpoint(&self) -> &Endpoint {
        self.router.endpoint()
    }

    /// The public key other devices dial.
    pub fn id(&self) -> EndpointId {
        self.router.endpoint().id()
    }

    /// The full address, including socket addresses. Needed to dial a
    /// [`Reach::Direct`] node.
    pub fn addr(&self) -> EndpointAddr {
        self.router.endpoint().addr()
    }

    /// Waits until the node can be dialled by id through a relay.
    pub async fn online(&self) {
        self.router.endpoint().online().await;
    }

    /// Starts holding `note` under `name`. If a note of that name is already
    /// held, that one is returned and `note` is dropped.
    pub fn open(&self, name: &str, note: Note) -> Handle {
        let shared = lock(&self.notes)
            .entry(name.to_owned())
            .or_insert_with(|| Shared::new(note, self.news.clone()))
            .clone();
        Handle { shared }
    }

    /// The held note of that name.
    pub fn get(&self, name: &str) -> Option<Handle> {
        let shared = lock(&self.notes).get(name).cloned()?;
        Some(Handle { shared })
    }

    /// Stops holding the note. Sessions syncing it end.
    pub fn close(&self, name: &str) {
        if let Some(shared) = lock(&self.notes).remove(name) {
            // Wakes the sessions; they stop when they see the note is gone.
            shared.version.send_modify(|version| *version = u64::MAX);
        }
    }

    /// Connects to another device and keeps the note of that name in sync
    /// with it until the connection ends.
    pub async fn connect(
        &self,
        addr: impl Into<EndpointAddr>,
        name: &str,
    ) -> Result<(), PeerError> {
        if *self.paused.borrow() {
            return Err(PeerError::Paused);
        }
        let shared = lock(&self.notes)
            .get(name)
            .cloned()
            .ok_or_else(|| PeerError::NoSuchNote(name.to_owned()))?;
        let addr = addr.into();
        let remote = addr.id;
        let slot = lock(&self.dialled).entry(remote).or_default().clone();
        let (connection, mut send, recv) = {
            let mut slot = slot.lock().await;
            let connection = match slot.as_ref() {
                Some(connection) if connection.close_reason().is_none() => connection.clone(),
                _ => {
                    let connection = self
                        .router
                        .endpoint()
                        .connect(addr, ALPN)
                        .await
                        .map_err(|error| PeerError::Connect(error.to_string()))?;
                    if *self.paused.borrow() {
                        connection.close(0u32.into(), b"offline");
                        return Err(PeerError::Paused);
                    }
                    *slot = Some(connection.clone());
                    self.tell_who_on(connection.clone());
                    connection
                }
            };
            match connection.open_bi().await {
                Ok((send, recv)) => (connection, send, recv),
                Err(error) => {
                    // The connection is no use; dial again next time.
                    *slot = None;
                    return Err(PeerError::Connect(error.to_string()));
                }
            }
        };
        write_frame(&mut send, name.as_bytes())
            .await
            .map_err(PeerError::Connect)?;
        let linked = Linked::new(shared, remote);
        tokio::spawn(async move {
            session(&linked, send, recv).await;
            drop(linked);
            // The stream needs its connection for as long as it runs.
            drop(connection);
        });
        Ok(())
    }

    /// Tells the other end of a new connection who is on the notes, and hears
    /// it from there, for as long as the connection lasts.
    fn tell_who_on(&self, connection: Connection) {
        let (notes, news, room) = (self.notes.clone(), self.news.clone(), self.room.clone());
        tokio::spawn(async move {
            let Ok((mut send, recv)) = connection.open_bi().await else {
                return;
            };
            if write_frame(&mut send, here::STREAM).await.is_ok() {
                tell_who(&notes, &news, &room, connection.remote_id(), send, recv).await;
            }
        });
    }

    /// Says which note is open on this device, if any; the devices it syncs
    /// with are told.
    pub fn enter(&self, own: Option<(String, Here)>) {
        self.room.enter(own);
    }

    /// The other devices on each note that is held here.
    pub fn others_here(&self) -> BTreeMap<String, BTreeMap<EndpointId, Here>> {
        let mut others = self.room.others();
        let notes = lock(&self.notes);
        others.retain(|name, _| notes.contains_key(name));
        others
    }

    /// Goes up whenever that may have changed.
    pub fn here_changes(&self) -> watch::Receiver<u64> {
        self.room.changes()
    }

    /// The names of the notes this device holds.
    pub fn names(&self) -> Vec<String> {
        lock(&self.notes).keys().cloned().collect()
    }

    /// Closes the endpoint. Notes are not saved here.
    pub async fn shutdown(self) {
        let _ = self.router.shutdown().await;
    }
}

/// A device holding exactly one note: what the command-line tool uses.
#[derive(Debug, Clone)]
pub struct Peer {
    node: Node,
    handle: Handle,
}

impl Peer {
    /// Starts a device with a new key.
    pub async fn spawn(note: Note, reach: Reach) -> Result<Self, PeerError> {
        Self::spawn_as(note, reach, SecretKey::generate()).await
    }

    /// Starts a device with a stored key, so its id stays the same across
    /// restarts.
    pub async fn spawn_as(note: Note, reach: Reach, key: SecretKey) -> Result<Self, PeerError> {
        let node = Node::spawn(reach, key).await?;
        let handle = node.open(SINGLE, note);
        Ok(Self { node, handle })
    }

    pub fn id(&self) -> EndpointId {
        self.node.id()
    }

    pub fn addr(&self) -> EndpointAddr {
        self.node.addr()
    }

    pub async fn online(&self) {
        self.node.online().await;
    }

    pub async fn connect(&self, addr: impl Into<EndpointAddr>) -> Result<(), PeerError> {
        self.node.connect(addr, SINGLE).await
    }

    pub fn text(&self) -> String {
        self.handle.text()
    }

    pub fn is_ready(&self) -> bool {
        self.handle.is_ready()
    }

    pub fn snapshot(&self) -> (String, Vec<ChangeHash>) {
        self.handle.snapshot()
    }

    pub fn set_text_from(&self, base: &[ChangeHash], text: &str) -> Result<bool, PeerError> {
        self.handle.set_text_from(base, text)
    }

    pub fn set_text(&self, text: &str) -> Result<bool, PeerError> {
        self.handle.set_text(text)
    }

    pub fn save(&self) -> Vec<u8> {
        self.handle.save()
    }

    pub fn changes(&self) -> watch::Receiver<u64> {
        self.handle.changes()
    }

    pub async fn shutdown(self) {
        self.node.shutdown().await;
    }
}

pub(crate) async fn write_frame(send: &mut SendStream, frame: &[u8]) -> Result<(), String> {
    let length = u32::try_from(frame.len()).map_err(|_| "frame too large".to_owned())?;
    send.write_all(&length.to_be_bytes())
        .await
        .map_err(|error| error.to_string())?;
    send.write_all(frame)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn read_frame(recv: &mut RecvStream, limit: usize) -> Result<Vec<u8>, String> {
    let mut length = [0u8; 4];
    recv.read_exact(&mut length)
        .await
        .map_err(|error| error.to_string())?;
    let length = u32::from_be_bytes(length) as usize;
    if length > limit {
        return Err(format!("frame of {length} bytes is over the limit"));
    }
    let mut frame = vec![0u8; length];
    recv.read_exact(&mut frame)
        .await
        .map_err(|error| error.to_string())?;
    Ok(frame)
}

/// Tells `remote` who is on the notes it shares with this device and hears the
/// same from it, until the stream closes.
async fn tell_who(
    notes: &Notes,
    news: &News,
    room: &Room,
    remote: EndpointId,
    mut send: SendStream,
    mut recv: RecvStream,
) {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let session = NEXT.fetch_add(1, Ordering::Relaxed);
    let hear = async {
        while let Ok(frame) = read_frame(&mut recv, here::MAX_FRAME).await {
            room.hear(session, remote, Some(here::read(&frame)));
        }
    };
    let tell = async {
        let (mut changes, mut news) = (room.changes(), news.subscribe());
        let mut told = Vec::new();
        loop {
            changes.borrow_and_update();
            news.borrow_and_update();
            let next = room.tell(remote, |name| {
                lock(notes)
                    .get(name)
                    .is_some_and(|shared| shared.links.borrow().contains(&remote))
            });
            if next != told {
                let Ok(frame) = serde_json::to_vec(&next) else {
                    return;
                };
                if write_frame(&mut send, &frame).await.is_err() {
                    return;
                }
                told = next;
            }
            tokio::select! {
                changed = changes.changed() => if changed.is_err() { return },
                changed = news.changed() => if changed.is_err() { return },
            }
            // Typing moves a caret many times a second.
            tokio::time::sleep(TELL_DELAY).await;
        }
    };
    tokio::select! {
        () = hear => {}
        () = tell => {}
    }
    room.hear(session, remote, None);
}

/// Runs the sync protocol on one stream until it closes.
///
/// Each round sends every message Automerge has for the other side, then
/// waits for either a message from them or a local change.
async fn session(linked: &Linked, mut send: SendStream, mut recv: RecvStream) {
    let shared = &linked.shared;
    // Frames are read on their own task: a half-read frame must not be
    // dropped when the loop below is woken by a local change instead.
    let (frames, mut inbox) = mpsc::channel::<Vec<u8>>(16);
    let reader = tokio::spawn(async move {
        while let Ok(frame) = read_frame(&mut recv, MAX_FRAME).await {
            if frames.send(frame).await.is_err() {
                break;
            }
        }
    });

    let mut state = sync::State::new();
    let mut changes = shared.version.subscribe();
    'session: loop {
        if *changes.borrow_and_update() == u64::MAX {
            // The note was closed on this device.
            break;
        }
        loop {
            let message = shared.note().generate(&mut state);
            let Some(message) = message else { break };
            if write_frame(&mut send, &message).await.is_err() {
                break 'session;
            }
        }
        linked.agrees({
            let sorted = |mut heads: Vec<ChangeHash>| {
                heads.sort_unstable();
                heads
            };
            let ours = shared.note().heads();
            state.their_heads.clone().map(sorted) == Some(sorted(ours))
        });
        tokio::select! {
            frame = inbox.recv() => {
                let Some(frame) = frame else { break };
                let changed = shared.note().receive(&mut state, &frame);
                match changed {
                    Ok(true) => shared.bump(),
                    Ok(false) => {}
                    Err(_) => break,
                }
            }
            changed = changes.changed() => {
                if changed.is_err() {
                    break;
                }
            }
        }
    }
    reader.abort();
    let _ = send.finish();
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn settle(peers: &[&Peer], expected: &str) {
        let wait = async {
            loop {
                if peers.iter().all(|peer| peer.text() == expected) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .is_err()
        {
            let texts: Vec<String> = peers.iter().map(|peer| peer.text()).collect();
            panic!("peers did not converge on {expected:?}: {texts:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn two_devices_sync_one_file_in_both_directions() {
        let source = "#+TITLE: Shared\n\n* TODO One\nbody\n";
        let a = Peer::spawn(Note::create(source).unwrap(), Reach::Direct)
            .await
            .unwrap();
        let b = Peer::spawn(Note::empty(), Reach::Direct).await.unwrap();
        b.connect(a.addr()).await.unwrap();
        settle(&[&a, &b], source).await;

        // A live edit on each side reaches the other.
        a.set_text("#+TITLE: Shared\n\n* DONE One\nbody\n").unwrap();
        settle(&[&a, &b], "#+TITLE: Shared\n\n* DONE One\nbody\n").await;
        b.set_text("#+TITLE: Shared\n\n* DONE One\nbody\n* Two\n")
            .unwrap();
        settle(&[&a, &b], "#+TITLE: Shared\n\n* DONE One\nbody\n* Two\n").await;

        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edits_made_while_apart_merge_on_reconnect() {
        let a = Peer::spawn(
            Note::create("* One\nfirst\n* Two\nsecond\n").unwrap(),
            Reach::Direct,
        )
        .await
        .unwrap();
        let b = Peer::spawn(Note::empty(), Reach::Direct).await.unwrap();
        b.connect(a.addr()).await.unwrap();
        settle(&[&a, &b], "* One\nfirst\n* Two\nsecond\n").await;

        // b goes away with the note, both sides edit, then b comes back as a
        // new endpoint (a restart) and reconnects.
        let saved = b.save();
        b.shutdown().await;
        a.set_text("* DONE One\nfirst\n* Two\nsecond\n").unwrap();
        let mut offline = Note::load(&saved).unwrap();
        offline
            .set_text("* One\nfirst\n* Two\nsecond, offline\n")
            .unwrap();
        let b = Peer::spawn(offline, Reach::Direct).await.unwrap();
        b.connect(a.addr()).await.unwrap();
        settle(&[&a, &b], "* DONE One\nfirst\n* Two\nsecond, offline\n").await;

        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn simultaneous_edits_to_stale_copies_both_survive() {
        let start = "* One\nbody\n";
        let a = Peer::spawn(Note::create(start).unwrap(), Reach::Direct)
            .await
            .unwrap();
        let b = Peer::spawn(Note::empty(), Reach::Direct).await.unwrap();
        b.connect(a.addr()).await.unwrap();
        settle(&[&a, &b], start).await;
        // Each side's editor holds a copy, then both save an edit of it.
        let (_, a_base) = a.snapshot();
        let (_, b_base) = b.snapshot();
        b.set_text_from(&b_base, "* One\nbody\n* Two from b\n")
            .unwrap();
        settle(&[&a, &b], "* One\nbody\n* Two from b\n").await;
        a.set_text_from(&a_base, "* DONE One\nbody\n").unwrap();
        settle(&[&a, &b], "* DONE One\nbody\n* Two from b\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn three_devices_converge_through_one_in_the_middle() {
        let a = Peer::spawn(Note::create("* Start\n").unwrap(), Reach::Direct)
            .await
            .unwrap();
        let b = Peer::spawn(Note::empty(), Reach::Direct).await.unwrap();
        let c = Peer::spawn(Note::empty(), Reach::Direct).await.unwrap();
        // b and c never connect to each other; a relays between them.
        b.connect(a.addr()).await.unwrap();
        c.connect(a.addr()).await.unwrap();
        settle(&[&a, &b, &c], "* Start\n").await;
        c.set_text("* Start\nfrom c\n").unwrap();
        settle(&[&a, &b, &c], "* Start\nfrom c\n").await;
        a.shutdown().await;
        b.shutdown().await;
        c.shutdown().await;
    }

    /// Who `node` sees on `note`: name and whether they type, by device.
    async fn sees(node: &Node, note: &str, expected: &[(&Node, &str, bool)]) {
        let wanted: BTreeMap<EndpointId, (Option<String>, bool)> = expected
            .iter()
            .map(|(node, name, editing)| (node.id(), (Some((*name).to_owned()), *editing)))
            .collect();
        let seen = || -> BTreeMap<EndpointId, (Option<String>, bool)> {
            let here = node.others_here().remove(note).unwrap_or_default();
            here.into_iter()
                .map(|(id, here)| (id, (here.name, here.editing)))
                .collect()
        };
        let wait = async {
            while seen() != wanted {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .is_err()
        {
            panic!("expected {wanted:?}, saw {:?}", seen());
        }
    }

    fn here(name: &str, editing: bool) -> Here {
        Here {
            name: Some(name.to_owned()),
            editing,
            place: None,
            anchor: None,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn devices_see_who_is_on_the_notes_they_share() {
        let mut nodes = Vec::new();
        for _ in 0..3 {
            let node = Node::spawn(Reach::Direct, SecretKey::generate());
            nodes.push(node.await.unwrap());
        }
        let [a, b, c] = nodes.try_into().unwrap();
        for node in [&a, &b, &c] {
            node.open("all", Note::seeded("all", "").unwrap());
        }
        for node in [&a, &b] {
            node.open("two", Note::seeded("two", "").unwrap());
        }
        // Somebody is there before the others connect. b and c only know a.
        b.enter(Some(("all".to_owned(), here("Bo", false))));
        for note in ["all", "two"] {
            b.connect(a.addr(), note).await.unwrap();
        }
        c.connect(a.addr(), "all").await.unwrap();
        sees(&a, "all", &[(&b, "Bo", false)]).await;
        sees(&c, "all", &[(&b, "Bo", false)]).await;
        c.enter(Some(("all".to_owned(), here("Cy", true))));
        sees(&a, "all", &[(&b, "Bo", false), (&c, "Cy", true)]).await;
        sees(&b, "all", &[(&c, "Cy", true)]).await;

        // b moves to a note c does not have: c only sees that it left.
        b.enter(Some(("two".to_owned(), here("Bo", true))));
        sees(&a, "two", &[(&b, "Bo", true)]).await;
        sees(&c, "all", &[]).await;
        assert!(!c.room.others().contains_key("two"), "c was not told");

        // Leaving and going away are seen, also one step further.
        b.enter(None);
        sees(&a, "two", &[]).await;
        c.shutdown().await;
        sees(&a, "all", &[]).await;
        sees(&b, "all", &[]).await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn hundreds_of_notes_sync_over_one_connection() {
        const COUNT: usize = 450;
        let a = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        let b = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        let mut arriving = Vec::new();
        for index in 0..COUNT {
            let name = index.to_string();
            a.open(&name, Note::create(&format!("* {index}\n")).unwrap());
            arriving.push(b.open(&name, Note::empty()));
        }
        let all = async {
            for index in 0..COUNT {
                b.connect(a.addr(), &index.to_string()).await.unwrap();
            }
            while arriving.iter().any(|handle| !handle.is_ready()) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let done = tokio::time::timeout(Duration::from_secs(20), all).await;
        let here = arriving.iter().filter(|handle| handle.is_ready()).count();
        assert!(done.is_ok(), "only {here} of {COUNT} notes arrived");
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn one_device_holds_several_notes_and_syncs_each_by_name() {
        let a = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        let b = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        let a_one = a.open("one", Note::create("* One\n").unwrap());
        let a_two = a.open("two", Note::create("* Two\n").unwrap());
        let b_one = b.open("one", Note::empty());
        let b_two = b.open("two", Note::empty());
        b.connect(a.addr(), "one").await.unwrap();
        b.connect(a.addr(), "two").await.unwrap();
        let wait = async {
            while b_one.text() != "* One\n" || b_two.text() != "* Two\n" {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("both notes arrive");
        assert_eq!(a_one.links(), vec![b.id()]);
        assert_eq!(b_two.links(), vec![a.id()]);

        // An editor edit on b reaches a, in the right note only.
        let (_, base) = b_two.snapshot();
        b_two.splice_from(&base, 5, 0, " edited").unwrap();
        let wait = async {
            while a_two.text() != "* Two edited\n" {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("the edit arrives");
        assert_eq!(a_one.text(), "* One\n");
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_note_the_other_device_does_not_hold_is_not_synced() {
        let a = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        let b = Node::spawn(Reach::Direct, SecretKey::generate())
            .await
            .unwrap();
        a.open("private", Note::create("* Private\n").unwrap());
        let guess = b.open("guess", Note::empty());
        b.connect(a.addr(), "guess").await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!guess.is_ready());
        assert!(matches!(
            b.connect(a.addr(), "never opened").await,
            Err(PeerError::NoSuchNote(_))
        ));
        a.shutdown().await;
        b.shutdown().await;
    }
}
