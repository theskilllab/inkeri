//! An always-on peer that keeps notes it cannot read.
//!
//! A person's devices are not always on at the same time. A [`Keeper`] is a
//! machine that is: devices leave their changes with it and pick up each
//! other's. It never learns what the notes say. Everything it is given was
//! encrypted on a device, with a key the keeper is never sent.
//!
//! # What each side knows
//!
//! Paired devices share one secret: the name of their space's list, which
//! only ever travels inside pairing codes. [`Keys`] derives from it:
//!
//! - the key that encrypts changes, which stays on the devices;
//! - a *locker* name and an access token, which the keeper is given: the
//!   locker is where the space's records are kept, and the token is what a
//!   device shows to use it;
//! - a name for each note that says nothing about it (not its date, not
//!   which space it is in).
//!
//! None of these lead back to the secret or to the encryption key.
//!
//! The keeper therefore sees: how many notes a space has, how large and how
//! frequent their changes are, and which devices bring them. It does not see
//! text, titles, dates or page names.
//!
//! # What is stored
//!
//! For each note, a list of records that only grows. A record is some
//! Automerge changes ([`crate::note::Note::changes_after`]), encrypted. A
//! device appends what the keeper has not had from it and fetches what it
//! has not seen; Automerge accepts changes in any order and any number of
//! times, so the keeper need not understand them.
//!
//! # Who may use a keeper
//!
//! A keeper prints an invitation when it starts. A device that has it
//! *claims* a locker for its space; after that, any device that knows the
//! locker's token (every paired device does) may use the locker.
//!
//! This is a spike: records are never removed, so a locker grows for as
//! long as its notes are edited, and a keeper holds all of it in memory.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use chacha20poly1305::aead::{Aead, Generate, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler, Router};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::net::{MAX_FRAME, PeerError, Reach, bind, read_frame, write_frame};

/// The protocol name devices use to find a keeper.
///
/// This and the strings in [`Keys::of`] are part of the format: with other
/// ones, devices and keepers no longer understand each other, and what a
/// keeper holds cannot be read.
pub const ALPN: &[u8] = b"inkeri/blind/1";

/// Requests and answers are small; records travel in their own frames.
const MAX_HEADER: usize = 1024 * 1024;

/// The most records one request carries.
const MAX_BATCH: usize = 4096;

const NONCE: usize = 24;

/// How many requests one device may have open at once.
const MAX_REQUESTS: u32 = 100;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn hex(bytes: &[u8; 32]) -> String {
    blake3::Hash::from_bytes(*bytes).to_hex().to_string()
}

/// A name that becomes a file name on the keeper: short hex only.
fn plain(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// What a space's devices derive from the secret they share.
pub struct Keys {
    cipher: XChaCha20Poly1305,
    names: [u8; 32],
    locker: String,
    token: String,
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the keys themselves.
        formatter
            .debug_struct("Keys")
            .field("locker", &self.locker)
            .finish_non_exhaustive()
    }
}

impl Keys {
    pub fn of(secret: &str) -> Self {
        let derive = |purpose: &str| blake3::derive_key(purpose, secret.as_bytes());
        let cipher = XChaCha20Poly1305::new(&derive("inkeri 2026-12 note changes").into());
        let mut locker = hex(&derive("inkeri 2026-12 locker name"));
        locker.truncate(32);
        Self {
            cipher,
            names: derive("inkeri 2026-12 note names"),
            locker,
            token: hex(&derive("inkeri 2026-12 locker access")),
        }
    }

    /// Where the keeper keeps this space's records.
    pub fn locker(&self) -> &str {
        &self.locker
    }

    /// The name the keeper knows a note by.
    pub fn name(&self, doc: &str) -> String {
        let mut name = blake3::keyed_hash(&self.names, doc.as_bytes())
            .to_hex()
            .to_string();
        name.truncate(32);
        name
    }

    /// Encrypts changes of the note the keeper knows as `name`.
    pub fn seal(&self, name: &str, changes: &[u8]) -> Vec<u8> {
        let nonce = XNonce::generate();
        let payload = Payload {
            msg: changes,
            aad: name.as_bytes(),
        };
        // Encrypting in memory only fails for inputs far over any frame.
        let sealed = self.cipher.encrypt(&nonce, payload).unwrap_or_default();
        let mut record = nonce.to_vec();
        record.extend_from_slice(&sealed);
        record
    }

    /// The changes in a record, or `None` if it was not made with this key
    /// for this note, or was altered.
    pub fn open(&self, name: &str, record: &[u8]) -> Option<Vec<u8>> {
        if record.len() < NONCE {
            return None;
        }
        let (nonce, sealed) = record.split_at(NONCE);
        let payload = Payload {
            msg: sealed,
            aad: name.as_bytes(),
        };
        let nonce = <&XNonce>::try_from(nonce).ok()?;
        self.cipher.decrypt(nonce, payload).ok()
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
enum Request {
    /// Makes a locker, shown the keeper's invitation.
    Claim {
        invite: String,
        locker: String,
        token: String,
    },
    /// How many records each note has.
    Index { locker: String, token: String },
    /// A note's records from position `from`, leaving out the caller's own.
    Fetch {
        locker: String,
        token: String,
        note: String,
        from: u64,
    },
    /// Adds the `records` frames that follow to a note.
    Append {
        locker: String,
        token: String,
        note: String,
        records: usize,
    },
    /// Keeps the stream open; a frame arrives whenever the locker changes.
    Watch { locker: String, token: String },
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Answer {
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// `index`: records per note.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    notes: HashMap<String, u64>,
    /// `fetch` and `append`: how many records the note has now.
    #[serde(default)]
    count: u64,
    /// `fetch`: how many record frames follow.
    #[serde(default)]
    records: usize,
}

impl Answer {
    fn ok() -> Self {
        Self {
            ok: true,
            ..Self::default()
        }
    }

    fn refused(reason: &str) -> Self {
        Self {
            error: Some(reason.to_owned()),
            ..Self::default()
        }
    }
}

struct Record {
    from: EndpointId,
    sealed: Vec<u8>,
}

struct Locker {
    token: String,
    notes: HashMap<String, Vec<Record>>,
    /// Goes up whenever a record is added.
    changed: watch::Sender<u64>,
}

impl Locker {
    fn new(token: String) -> Self {
        Self {
            token,
            notes: HashMap::new(),
            changed: watch::channel(0).0,
        }
    }
}

struct Store {
    directory: PathBuf,
    invite: String,
    lockers: Mutex<HashMap<String, Locker>>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Store")
            .field("directory", &self.directory)
            .finish_non_exhaustive()
    }
}

fn read_or_make_key(path: &Path) -> std::io::Result<[u8; 32]> {
    if let Ok(bytes) = std::fs::read(path)
        && let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice())
    {
        return Ok(bytes);
    }
    let key = SecretKey::generate().to_bytes();
    std::fs::write(path, key)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(key)
}

impl Store {
    /// A record on disk is the sender's id, a length, and the sealed bytes.
    fn load(directory: PathBuf) -> std::io::Result<Self> {
        let root = directory.join("lockers");
        std::fs::create_dir_all(&root)?;
        let mut invite = hex(&read_or_make_key(&directory.join("invite.key"))?);
        invite.truncate(32);
        let mut lockers = HashMap::new();
        for folder in std::fs::read_dir(&root)? {
            let folder = folder?.path();
            let Some(name) = folder.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Ok(token) = std::fs::read_to_string(folder.join("token")) else {
                continue;
            };
            let mut locker = Locker::new(token.trim().to_owned());
            for file in std::fs::read_dir(&folder)? {
                let file = file?.path();
                let (Some(note), Some("log")) = (
                    file.file_stem().and_then(|stem| stem.to_str()),
                    file.extension().and_then(|extension| extension.to_str()),
                ) else {
                    continue;
                };
                let bytes = std::fs::read(&file)?;
                let mut records = Vec::new();
                let mut rest = bytes.as_slice();
                // A record cut short by a crash ends the list; what came
                // before it is whole.
                while rest.len() >= 36 {
                    let (head, tail) = rest.split_at(36);
                    let (Ok(from), Ok(length)) = (
                        <[u8; 32]>::try_from(&head[..32]),
                        <[u8; 4]>::try_from(&head[32..]),
                    ) else {
                        break;
                    };
                    let length = u32::from_be_bytes(length) as usize;
                    let Ok(from) = EndpointId::from_bytes(&from) else {
                        break;
                    };
                    if tail.len() < length {
                        break;
                    }
                    records.push(Record {
                        from,
                        sealed: tail[..length].to_vec(),
                    });
                    rest = &tail[length..];
                }
                locker.notes.insert(note.to_owned(), records);
            }
            lockers.insert(name.to_owned(), locker);
        }
        Ok(Self {
            directory,
            invite,
            lockers: Mutex::new(lockers),
        })
    }

    fn folder(&self, locker: &str) -> PathBuf {
        self.directory.join("lockers").join(locker)
    }

    fn claim(&self, invite: &str, locker: &str, token: &str) -> Answer {
        if invite != self.invite {
            return Answer::refused("that invitation is not this peer's");
        }
        if !plain(locker) || !plain(token) {
            return Answer::refused("bad name");
        }
        let mut lockers = lock(&self.lockers);
        if let Some(existing) = lockers.get(locker) {
            return if existing.token == token {
                Answer::ok()
            } else {
                Answer::refused("that locker belongs to someone else")
            };
        }
        let folder = self.folder(locker);
        let stored = std::fs::create_dir_all(&folder)
            .and_then(|()| std::fs::write(folder.join("token"), token));
        if let Err(error) = stored {
            return Answer::refused(&format!("could not store: {error}"));
        }
        lockers.insert(locker.to_owned(), Locker::new(token.to_owned()));
        Answer::ok()
    }

    /// Runs `action` on the locker if `token` opens it.
    fn with<T>(
        &self,
        locker: &str,
        token: &str,
        action: impl FnOnce(&mut Locker) -> T,
    ) -> Result<T, Answer> {
        let mut lockers = lock(&self.lockers);
        match lockers.get_mut(locker) {
            Some(found) if found.token == token => Ok(action(found)),
            // The same answer whether or not the locker exists.
            _ => Err(Answer::refused("no such locker")),
        }
    }

    fn append(
        &self,
        locker: &str,
        token: &str,
        note: &str,
        from: EndpointId,
        records: Vec<Vec<u8>>,
    ) -> Answer {
        if !plain(note) {
            return Answer::refused("bad name");
        }
        let path = self.folder(locker).join(format!("{note}.log"));
        let outcome = self.with(locker, token, |locker| {
            let mut bytes = Vec::new();
            for sealed in &records {
                let Ok(length) = u32::try_from(sealed.len()) else {
                    return Err(std::io::Error::other("record too large"));
                };
                bytes.extend_from_slice(from.as_bytes());
                bytes.extend_from_slice(&length.to_be_bytes());
                bytes.extend_from_slice(sealed);
            }
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)?;
            file.write_all(&bytes)?;
            file.sync_data()?;
            let list = locker.notes.entry(note.to_owned()).or_default();
            list.extend(records.into_iter().map(|sealed| Record { from, sealed }));
            locker.changed.send_modify(|count| *count += 1);
            Ok(list.len() as u64)
        });
        match outcome {
            Ok(Ok(count)) => Answer {
                count,
                ..Answer::ok()
            },
            Ok(Err(error)) => Answer::refused(&format!("could not store: {error}")),
            Err(refused) => refused,
        }
    }
}

#[derive(Debug, Clone)]
struct Handler {
    store: Arc<Store>,
}

async fn answer(send: &mut SendStream, answer: &Answer) -> Result<(), String> {
    let bytes = serde_json::to_vec(answer).map_err(|error| error.to_string())?;
    write_frame(send, &bytes).await
}

async fn serve(store: Arc<Store>, remote: EndpointId, mut send: SendStream, mut recv: RecvStream) {
    let Ok(header) = read_frame(&mut recv, MAX_HEADER).await else {
        return;
    };
    let Ok(request) = serde_json::from_slice::<Request>(&header) else {
        let _ = answer(&mut send, &Answer::refused("bad request")).await;
        return;
    };
    match request {
        Request::Claim {
            invite,
            locker,
            token,
        } => {
            let _ = answer(&mut send, &store.claim(&invite, &locker, &token)).await;
        }
        Request::Index { locker, token } => {
            let outcome = store.with(&locker, &token, |locker| Answer {
                notes: locker
                    .notes
                    .iter()
                    .map(|(note, records)| (note.clone(), records.len() as u64))
                    .collect(),
                ..Answer::ok()
            });
            let (Ok(reply) | Err(reply)) = outcome;
            let _ = answer(&mut send, &reply).await;
        }
        Request::Fetch {
            locker,
            token,
            note,
            from,
        } => {
            let outcome = store.with(&locker, &token, |locker| {
                let records = locker.notes.get(&note).map_or(&[][..], Vec::as_slice);
                let start = usize::try_from(from)
                    .unwrap_or(usize::MAX)
                    .min(records.len());
                let end = records.len().min(start.saturating_add(MAX_BATCH));
                let wanted: Vec<Vec<u8>> = records[start..end]
                    .iter()
                    .filter(|record| record.from != remote)
                    .map(|record| record.sealed.clone())
                    .collect();
                (end as u64, wanted)
            });
            match outcome {
                Ok((count, records)) => {
                    let reply = Answer {
                        count,
                        records: records.len(),
                        ..Answer::ok()
                    };
                    if answer(&mut send, &reply).await.is_err() {
                        return;
                    }
                    for record in records {
                        if write_frame(&mut send, &record).await.is_err() {
                            return;
                        }
                    }
                }
                Err(refused) => {
                    let _ = answer(&mut send, &refused).await;
                }
            }
        }
        Request::Append {
            locker,
            token,
            note,
            records,
        } => {
            if records > MAX_BATCH {
                let _ = answer(&mut send, &Answer::refused("too many records")).await;
                return;
            }
            // Nothing is read for a caller that cannot open the locker.
            if let Err(refused) = store.with(&locker, &token, |_| ()) {
                let _ = answer(&mut send, &refused).await;
                return;
            }
            let mut frames = Vec::with_capacity(records);
            for _ in 0..records {
                let Ok(frame) = read_frame(&mut recv, MAX_FRAME).await else {
                    return;
                };
                frames.push(frame);
            }
            let reply = store.append(&locker, &token, &note, remote, frames);
            let _ = answer(&mut send, &reply).await;
        }
        Request::Watch { locker, token } => {
            let outcome = store.with(&locker, &token, |locker| locker.changed.subscribe());
            let mut changed = match outcome {
                Ok(changed) => changed,
                Err(refused) => {
                    let _ = answer(&mut send, &refused).await;
                    return;
                }
            };
            if answer(&mut send, &Answer::ok()).await.is_err() {
                return;
            }
            loop {
                tokio::select! {
                    next = changed.changed() => {
                        if next.is_err() || write_frame(&mut send, &[1]).await.is_err() {
                            return;
                        }
                    }
                    // The caller never writes again; this ends when it
                    // closes the stream or goes away.
                    _ = read_frame(&mut recv, 1) => return,
                }
            }
        }
    }
    let _ = send.finish();
}

impl ProtocolHandler for Handler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let remote = connection.remote_id();
        while let Ok((send, recv)) = connection.accept_bi().await {
            tokio::spawn(serve(self.store.clone(), remote, send, recv));
        }
        Ok(())
    }
}

/// An always-on peer: stores what devices leave with it, cannot read it.
#[derive(Debug)]
pub struct Keeper {
    router: Router,
    store: Arc<Store>,
    reach: Reach,
}

impl Keeper {
    /// Starts a keeper from what `directory` holds, creating it, a key and
    /// an invitation on first use. See [`crate::net::Node::spawn_on`] for
    /// `port`.
    pub async fn start(
        directory: impl Into<PathBuf>,
        reach: Reach,
        port: Option<u16>,
    ) -> Result<Self, PeerError> {
        let directory = directory.into();
        let storage = |error: std::io::Error| PeerError::Bind(format!("data folder: {error}"));
        std::fs::create_dir_all(&directory).map_err(storage)?;
        let key = read_or_make_key(&directory.join("device.key")).map_err(storage)?;
        let store = Arc::new(Store::load(directory).map_err(storage)?);
        let endpoint = bind(reach, SecretKey::from_bytes(&key), port, None, MAX_REQUESTS).await?;
        let router = Router::builder(endpoint)
            .accept(
                ALPN,
                Handler {
                    store: store.clone(),
                },
            )
            .spawn();
        Ok(Self {
            router,
            store,
            reach,
        })
    }

    pub fn id(&self) -> EndpointId {
        self.router.endpoint().id()
    }

    /// Waits until devices can dial this keeper by id.
    pub async fn online(&self) {
        self.router.endpoint().online().await;
    }

    /// What a device is given to start using this keeper:
    /// `<where it is>:<invitation>`.
    pub fn code(&self) -> String {
        let id = self.id();
        let place = match self.reach {
            Reach::Internet => id.to_string(),
            Reach::Direct => {
                let addresses: Vec<String> = self
                    .router
                    .endpoint()
                    .addr()
                    .ip_addrs()
                    .map(ToString::to_string)
                    .collect();
                format!("{id}@{}", addresses.join(","))
            }
        };
        format!("{place}:{}", self.store.invite)
    }

    /// How many lockers, notes and records are kept.
    pub fn held(&self) -> (usize, usize, usize) {
        let lockers = lock(&self.store.lockers);
        let notes = lockers.values().map(|locker| locker.notes.len()).sum();
        let records = lockers
            .values()
            .flat_map(|locker| locker.notes.values())
            .map(Vec::len)
            .sum();
        (lockers.len(), notes, records)
    }

    /// Changes whenever a record is added to the locker; `None` if there is
    /// no such locker.
    pub fn changes(&self, locker: &str) -> Option<watch::Receiver<u64>> {
        lock(&self.store.lockers)
            .get(locker)
            .map(|locker| locker.changed.subscribe())
    }

    pub async fn shutdown(self) {
        let _ = self.router.shutdown().await;
    }
}

/// A device's connection to a keeper, for one space.
#[derive(Debug)]
pub struct Client {
    connection: Connection,
    locker: String,
    token: String,
}

fn failed(error: impl std::fmt::Display) -> PeerError {
    PeerError::Connect(error.to_string())
}

/// Sends one request with its record frames and reads the answer header.
async fn ask(
    connection: &Connection,
    request: &Request,
    records: &[Vec<u8>],
) -> Result<(Answer, SendStream, RecvStream), PeerError> {
    let (mut send, mut recv) = connection.open_bi().await.map_err(failed)?;
    let header = serde_json::to_vec(request).map_err(failed)?;
    write_frame(&mut send, &header).await.map_err(failed)?;
    for record in records {
        write_frame(&mut send, record).await.map_err(failed)?;
    }
    let bytes = read_frame(&mut recv, MAX_HEADER).await.map_err(failed)?;
    let answer: Answer = serde_json::from_slice(&bytes).map_err(failed)?;
    if answer.ok {
        Ok((answer, send, recv))
    } else {
        Err(failed(
            answer.error.as_deref().unwrap_or("the peer refused"),
        ))
    }
}

impl Client {
    /// Connects to a keeper that already has this space's locker.
    pub async fn connect(
        endpoint: &Endpoint,
        addr: EndpointAddr,
        keys: &Keys,
    ) -> Result<Self, PeerError> {
        let connection = endpoint.connect(addr, ALPN).await.map_err(failed)?;
        Ok(Self {
            connection,
            locker: keys.locker.clone(),
            token: keys.token.clone(),
        })
    }

    /// Connects with the keeper's invitation and makes the space's locker.
    pub async fn claim(
        endpoint: &Endpoint,
        addr: EndpointAddr,
        invite: &str,
        keys: &Keys,
    ) -> Result<Self, PeerError> {
        let client = Self::connect(endpoint, addr, keys).await?;
        let request = Request::Claim {
            invite: invite.to_owned(),
            locker: client.locker.clone(),
            token: client.token.clone(),
        };
        ask(&client.connection, &request, &[]).await?;
        Ok(client)
    }

    /// How many records the keeper has for each note, by keeper name.
    pub async fn index(&self) -> Result<HashMap<String, u64>, PeerError> {
        let request = Request::Index {
            locker: self.locker.clone(),
            token: self.token.clone(),
        };
        Ok(ask(&self.connection, &request, &[]).await?.0.notes)
    }

    /// Other devices' records of a note from position `from`, and the
    /// position to ask from next time.
    pub async fn fetch(&self, note: &str, from: u64) -> Result<(Vec<Vec<u8>>, u64), PeerError> {
        let request = Request::Fetch {
            locker: self.locker.clone(),
            token: self.token.clone(),
            note: note.to_owned(),
            from,
        };
        let (answer, _send, mut recv) = ask(&self.connection, &request, &[]).await?;
        let mut records = Vec::with_capacity(answer.records.min(MAX_BATCH));
        for _ in 0..answer.records.min(MAX_BATCH) {
            records.push(read_frame(&mut recv, MAX_FRAME).await.map_err(failed)?);
        }
        Ok((records, answer.count))
    }

    /// Adds records to a note. Returns how many it has now.
    pub async fn append(&self, note: &str, records: &[Vec<u8>]) -> Result<u64, PeerError> {
        let request = Request::Append {
            locker: self.locker.clone(),
            token: self.token.clone(),
            note: note.to_owned(),
            records: records.len(),
        };
        Ok(ask(&self.connection, &request, records).await?.0.count)
    }

    /// Tells when the locker changes.
    pub async fn watch(&self) -> Result<Watch, PeerError> {
        let request = Request::Watch {
            locker: self.locker.clone(),
            token: self.token.clone(),
        };
        let (_, send, recv) = ask(&self.connection, &request, &[]).await?;
        Ok(Watch { _send: send, recv })
    }
}

/// See [`Client::watch`].
#[derive(Debug)]
pub struct Watch {
    /// Held open: the keeper stops when it closes.
    _send: SendStream,
    recv: RecvStream,
}

impl Watch {
    /// Waits for the next change. An error means the keeper went away.
    pub async fn changed(&mut self) -> Result<(), PeerError> {
        read_frame(&mut self.recv, 16).await.map_err(failed)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let unique = SecretKey::generate().public().to_string();
        let directory = std::env::temp_dir().join(format!("inkeri-blind-{name}-{}", &unique[..12]));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    async fn device() -> Endpoint {
        bind(
            Reach::Direct,
            SecretKey::generate(),
            None,
            None,
            MAX_REQUESTS,
        )
        .await
        .unwrap()
    }

    fn address(keeper: &Keeper) -> (EndpointAddr, String) {
        let code = keeper.code();
        let (place, invite) = code.rsplit_once(':').unwrap();
        let (id, addresses) = place.split_once('@').unwrap();
        let mut addr = EndpointAddr::new(id.parse::<EndpointId>().unwrap());
        for address in addresses.split(',') {
            addr = addr.with_ip_addr(address.parse().unwrap());
        }
        (addr, invite.to_owned())
    }

    #[test]
    fn records_already_kept_can_still_be_read() {
        // Sealed by the first version that had this format. If this fails,
        // an update would lose what people's always-on peers hold.
        let record = "1f4618cbbaab9d483e410b570416a8ea94b3ec6a9e1db38f0aa20dfb1dd48b09a4dec297f87437dfac5096c0325816551c31bdac";
        let record: Vec<u8> = (0..record.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&record[at..at + 2], 16).unwrap())
            .collect();
        let keys = Keys::of("a made-up secret");
        assert_eq!(keys.locker(), "122881efd0b3c36be3f37ad6e8a3e9ff");
        assert_eq!(keys.name("a-note"), "b3411196da3e1246e582681eaee546f1");
        assert_eq!(
            keys.open("b3411196da3e1246e582681eaee546f1", &record),
            Some(b"some changes".to_vec())
        );
    }

    #[test]
    fn what_is_derived_from_a_secret() {
        let keys = Keys::of("0123456789abcdef0123456789abcdef");
        let again = Keys::of("0123456789abcdef0123456789abcdef");
        let other = Keys::of("fedcba9876543210fedcba9876543210");
        assert_eq!(keys.locker(), again.locker());
        assert_eq!(keys.name("a-j-2026-12-02"), again.name("a-j-2026-12-02"));
        assert_ne!(keys.locker(), other.locker());
        assert_ne!(keys.name("one"), keys.name("two"));
        // Nothing the keeper is told contains the secret or a note's name.
        for told in [keys.locker(), &keys.token, &keys.name("a-j-2026-12-02")] {
            assert!(plain(told));
            assert!(!told.contains("0123456789abcdef"));
            assert!(!told.contains("2026"));
        }

        let name = keys.name("one");
        let record = keys.seal(&name, b"* A heading\n");
        assert!(!record.windows(9).any(|window| window == b"A heading"));
        assert_eq!(keys.open(&name, &record).unwrap(), b"* A heading\n");
        // Sealing the same changes twice gives different records.
        assert_ne!(record, keys.seal(&name, b"* A heading\n"));
        // Another space's key, another note's name, or a changed byte: no.
        assert!(other.open(&name, &record).is_none());
        assert!(keys.open(&keys.name("two"), &record).is_none());
        let mut altered = record.clone();
        *altered.last_mut().unwrap() ^= 1;
        assert!(keys.open(&name, &altered).is_none());
        assert!(keys.open(&name, &record[..10]).is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn records_left_by_one_device_reach_another_and_survive_a_restart() {
        let directory = scratch("keeper");
        let keeper = Keeper::start(&directory, Reach::Direct, None)
            .await
            .unwrap();
        let (addr, invite) = address(&keeper);
        let keys = Keys::of("5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e");
        let (one, two) = (device().await, device().await);

        let first = Client::claim(&one, addr.clone(), &invite, &keys)
            .await
            .unwrap();
        let note = keys.name("a page");
        let secret_text = b"the text of my note";
        assert_eq!(
            first
                .append(&note, &[keys.seal(&note, secret_text)])
                .await
                .unwrap(),
            1
        );

        // A second device of the same space needs no invitation.
        let second = Client::connect(&two, addr.clone(), &keys).await.unwrap();
        let mut watch = second.watch().await.unwrap();
        assert_eq!(second.index().await.unwrap().get(&note), Some(&1));
        let (records, next) = second.fetch(&note, 0).await.unwrap();
        assert_eq!(next, 1);
        assert_eq!(keys.open(&note, &records[0]).unwrap(), secret_text);
        // A device is not handed its own records back.
        let (own, next) = first.fetch(&note, 0).await.unwrap();
        assert!(own.is_empty());
        assert_eq!(next, 1);

        first
            .append(&note, &[keys.seal(&note, b"more")])
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), watch.changed())
            .await
            .expect("the watcher hears of the new record")
            .unwrap();
        let (records, next) = second.fetch(&note, 1).await.unwrap();
        assert_eq!((records.len(), next), (1, 2));

        // Nothing on the keeper's disk is readable.
        let mut stored = Vec::new();
        let mut folders = vec![directory.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    stored.extend(path.to_string_lossy().as_bytes());
                    stored.extend(std::fs::read(path).unwrap());
                }
            }
        }
        for hidden in [&secret_text[..], b"5ca1ab1e5ca1ab1e", b"a page"] {
            assert!(!stored.windows(hidden.len()).any(|window| window == hidden));
        }

        keeper.shutdown().await;
        let keeper = Keeper::start(&directory, Reach::Direct, None)
            .await
            .unwrap();
        assert_eq!(keeper.held(), (1, 1, 2));
        let (addr, again) = address(&keeper);
        assert_eq!(again, invite);
        let second = Client::connect(&two, addr, &keys).await.unwrap();
        let (records, _) = second.fetch(&note, 0).await.unwrap();
        assert_eq!(keys.open(&note, &records[1]).unwrap(), b"more");
        keeper.shutdown().await;
        one.close().await;
        two.close().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_keeper_serves_only_those_it_should() {
        let keeper = Keeper::start(scratch("guard"), Reach::Direct, None)
            .await
            .unwrap();
        let (addr, invite) = address(&keeper);
        let mine = Keys::of("5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e");
        let theirs = Keys::of("0ddba110ddba110ddba110ddba110dd0");
        let (one, two) = (device().await, device().await);

        // No invitation, no locker.
        assert!(
            Client::claim(&two, addr.clone(), "0000", &theirs)
                .await
                .is_err()
        );
        let stranger = Client::connect(&two, addr.clone(), &theirs).await.unwrap();
        assert!(stranger.index().await.is_err());

        let owner = Client::claim(&one, addr.clone(), &invite, &mine)
            .await
            .unwrap();
        let note = mine.name("a page");
        owner
            .append(&note, &[mine.seal(&note, b"text")])
            .await
            .unwrap();

        // Knowing where a locker is does not open it.
        let thief = Client {
            connection: stranger.connection.clone(),
            locker: mine.locker().to_owned(),
            token: theirs.token.clone(),
        };
        assert!(thief.index().await.is_err());
        assert!(thief.fetch(&note, 0).await.is_err());
        assert!(thief.append(&note, &[vec![1, 2, 3]]).await.is_err());
        assert!(thief.watch().await.is_err());
        // Nor can it be claimed again with another token.
        let request = Request::Claim {
            invite: invite.clone(),
            locker: mine.locker().to_owned(),
            token: theirs.token.clone(),
        };
        assert!(ask(&stranger.connection, &request, &[]).await.is_err());
        // Names that would leave the locker's folder are refused.
        assert!(owner.append("../escape", &[vec![1]]).await.is_err());
        assert_eq!(keeper.held(), (1, 1, 1));

        keeper.shutdown().await;
        one.close().await;
        two.close().await;
    }
}
