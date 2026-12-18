//! Live editing of app pages: the part of the app that owns synced notes.
//!
//! A [`Hub`] is this device's node plus what it remembers between runs: its
//! key, which pages are synced, and each synced note with its history. The
//! editor talks to it in JSON through [`Hub::handle`], so the same code
//! serves the desktop app (a Tauri command) and a browser (a local
//! WebSocket, see the `serve` command).
//!
//! # Two ways a page is synced
//!
//! **My devices.** Devices of one person are *paired*: they hold one list
//! (the *space*) of that person's pages and devices, and every page on it
//! syncs between all of them with no further step. Journal days are on the
//! list under a name made from their date, so the same day written on two
//! devices is one note holding both texts.
//!
//! **Other people.** A single page can be shared by code with anyone. A
//! journal day cannot: a journal belongs to its person.
//!
//! Paired devices can also use an *always-on peer* ([`crate::blind`]): each
//! leaves its changes there, encrypted, and takes in what the others left,
//! so devices that are never online together still sync. The peer is on the
//! list, so every device uses it once one of them was given its code.
//!
//! # How an editor stays in step
//!
//! The editor holds a text and the *version* that text stands for. Every
//! edit it makes is sent as "at this version, replace this range with this".
//! The hub records the edit at that version and answers with the version the
//! editor's text now stands for (`own`) and the note's current version; when
//! another device's edits were merged in, it also sends the merged text. The
//! editor shows the merged text only if the user has not typed since, so the
//! text on screen always stands for an exact version.
//!
//! # Requests
//!
//! | `op`          | fields                                      | answer                                  |
//! |---------------|---------------------------------------------|-----------------------------------------|
//! | `info`        |                                             | `id`                                    |
//! | `open`        | `page`                                      | `live`, and when live: `text`, `version`, `code`, `peers`, `personal`, `kind` |
//! | `share`       | `page`, `source`                            | as `open`                               |
//! | `join`        | `code`                                      | `doc`, `text`, and `page` when already joined |
//! | `bind`        | `page`, `doc`                               | as `open`; a note that had a page moves |
//! | `edit`        | `page`, `base`, `start`, `delete`, `insert` | `own`, `version`, `text` when merged    |
//! | `stop`        | `page`                                      |                                         |
//! | `space`       |                                             | `paired`, and when paired: `name`, `devices`, `others`, `linked`, `peers`, `peers_linked`, `pages`, `folders`; `sync` always |
//! | `space-start` |                                             | as `space`; makes the space if needed   |
//! | `space-name`  | `name`                                      | as `space`; names this device           |
//! | `pair-offer`  | `name`                                      | `code`, `seconds`; makes the space if needed |
//! | `pair-answer` | `device`, `allow`                           | lets in the device that asked, or not   |
//! | `pair-shut`   |                                             | takes the offer back                    |
//! | `pair-join`   | `code`, `name`                              | `number`; `pair-done` follows           |
//! | `pair-leave`  |                                             | stops waiting to be let in              |
//! | `space-add`   | `page`, `kind`, `date`, `source`, `seed`    | as `open`, plus `own`                   |
//! | `space-adopt` | `page`, `doc`                               | as `open`                               |
//! | `space-text`  | `doc`                                       | `text`                                  |
//! | `space-put`   | `page`, `base`, `source`                    | as `edit`                               |
//! | `space-remove`| `page`                                      | deletes the page on every paired device |
//! | `space-folders`| `set`                                    | as `space`; `set` has folders, each `true`, or `false` for a deleted one |
//! | `space-forget`| `pages`                                     | the app removed pages reported as `gone`|
//! | `space-peer-add` | `code`                                   | as `space`; starts using an always-on peer |
//! | `space-peer-remove` | `device`                              | as `space`; stops using it on every device |
//! | `space-device-remove` | `device`                            | as `space`; takes a device off the list |
//! | `sync-now`    |                                             | as `space`; looks for the other devices at once |
//! | `sync-offline`| `offline`                                   | as `space`; stops or goes on syncing, also after a restart |
//! | `sync-relay`  | `address`                                   | as `space`; uses this relay, or the public ones when empty |
//!
//! | `here`        | `page`, `version`, `at`, `anchor`, `editing` | tells who syncs the page that it is open here; `at` is where the caret is, if anywhere, and `anchor` where a selection starts |
//! | `away`        |                                             | no page is open here                    |
//! | `visitors`    |                                             | `pages`, as in the event `here`         |
//! | `person-name` | `name`                                      | as `space`; what other people are told this person is called |
//!
//! Every answer has `ok`; a failed one has `error`.
//!
//! The app repeats `here` at least every minute, and says `away` when it is no
//! longer looked at; a page that is not heard of again counts as left.
//! `space` has the person's own name as `person`.
//!
//! `space-add` puts a page the app holds on the list. For a journal day that
//! another device already wrote, the two texts are combined. `space-adopt`
//! gives a page to a note that arrived from another device. `space-put`
//! records a change the app made to a page outside the editor.
//!
//! A page says itself which folder it is in. `folders` are the ones that were
//! made by hand, which exist without a page: `true` for each, or `false` for
//! one that was deleted, so that a device that was away does not bring it back.
//!
//! `sync` says how syncing is going: `offline`, `reach` (how many devices and
//! always-on peers are connected), `waiting` (how many notes one of those is
//! not known to have as they are here), and `relay` with `own` (the address
//! given with `sync-relay`) and `connected`.
//!
//! # Events
//!
//! `{"event": "sync", "sync"}` when any of that changed.
//!
//! `{"event": "here", "pages"}` when another device opened a page, left it, or
//! moved its caret: for each page others are on, the note's `version` and
//! `visitors`, each with `device`, `name`, `own` (one of this person's own
//! devices), `editing`, and `at`, where its caret is in that version, with
//! `anchor` when it selected text from there.
//!
//! `{"event": "changed", "page", "version"}` when a synced page changed,
//! `{"event": "peers", "page", "peers"}` when a device started or stopped
//! syncing it, `{"event": "space-page", "doc"}` when a note arrived that has
//! no page on this device yet, `{"event": "space-gone", "page"}` when a page
//! was deleted on another device, and `{"event": "space"}` when the list or
//! the devices on it changed.
//!
//! While adding a device ([`crate::pair`]): `{"event": "pair-ask", "device",
//! "name", "number"}` when one asks, `{"event": "pair-gone", "device"}` when
//! it stopped waiting, and on the new device `{"event": "pair-done", "ok",
//! "error"}`.
//!
//! A deleted page stays on the list as a deleted entry, so a device that was
//! away learns of it. Until the app removes its page, `space` reports the
//! page under `gone`.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{broadcast, watch};

use crate::blind::{Client, Keys};
use crate::here::Here;
use crate::nearby;
use crate::net::{Handle, Node, PeerError, Reach};
use crate::note::{Note, NoteError, parse_version, version_text};
use crate::pair::{self, Door, clean_name, one_line};

/// How long joining waits for the other device to answer and send the note.
const JOIN_TIMEOUT: Duration = Duration::from_secs(30);

/// How long offering a pairing code waits for the relay.
const ONLINE_WAIT: Duration = Duration::from_secs(5);

/// How often a note with a known device but no link to it retries.
const RETRY: Duration = Duration::from_secs(3);

/// How long a changed note waits before it is stored, so a burst of typing
/// is one write.
const STORE_DELAY: Duration = Duration::from_millis(400);

/// The space's list holds one entry per page and one per device.
const PAGE_ENTRY: &str = "page:";
const DEVICE_ENTRY: &str = "device:";
const PEER_ENTRY: &str = "peer:";
const NAME_ENTRY: &str = "name:";
const FOLDER_ENTRY: &str = "folder:";
/// What the person calls themself.
const PERSON_ENTRY: &str = "person";

/// The longest path of a folder the list takes, in bytes.
const FOLDER_MAX: usize = 1000;

/// How long after an edit its changes are left with the always-on peers,
/// so that a burst of typing is one record and not one per key.
const KEEP_DELAY: Duration = Duration::from_millis(700);

/// How often it is checked whether the day, and with it the name this device
/// announces, has changed.
const NEARBY_CHECK: Duration = Duration::from_secs(60);

/// How long the report on syncing waits after each, at least.
const REPORT_DELAY: Duration = Duration::from_millis(120);

/// How often the app is told where other people's carets are, at most.
const VISITORS_DELAY: Duration = Duration::from_millis(50);

/// How long the app can be silent before the page it had open counts as left.
const HERE_FOR: Duration = Duration::from_secs(90);

/// How often an always-on peer is asked what it has when nothing said to.
const KEEP_CHECK: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum HubError {
    #[error("could not use the data folder: {0}")]
    Storage(#[from] std::io::Error),
    #[error("the stored list of synced pages is unreadable: {0}")]
    Index(#[from] serde_json::Error),
    #[error(transparent)]
    Peer(#[from] PeerError),
    #[error(transparent)]
    Note(#[from] NoteError),
}

/// One synced page, as stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Binding {
    /// The note's name, the same on every device.
    doc: String,
    /// Other people's devices to keep this note in sync with, as written in
    /// share codes.
    #[serde(default)]
    remotes: Vec<String>,
    /// On the space's list: syncs with this person's own devices.
    #[serde(default)]
    personal: bool,
}

/// The space this device is paired into, as stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Space {
    /// The name of the note that holds the list.
    id: String,
    /// Devices learned from pairing codes. The list itself names every
    /// device once it has synced; this is how the first contact is made.
    #[serde(default)]
    remotes: Vec<String>,
    /// Pages of the app whose notes were deleted on another device and that
    /// the app has not been seen to remove yet.
    #[serde(default)]
    gone: Vec<String>,
}

/// One page on the space's list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    /// `page` or `journal`.
    kind: String,
    /// The day, for a journal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    date: Option<String>,
    /// The text every device starts this note from; see [`Note::seeded`].
    #[serde(default)]
    seed: String,
    /// The note was made before it was on the list, so other devices cannot
    /// start it themselves and wait to receive it.
    #[serde(default)]
    received: bool,
    /// The page was deleted. The entry stays, so that a device that was
    /// away learns of it instead of bringing the page back.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    deleted: bool,
}

/// How far this device has got with one note on one always-on peer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Progress {
    /// How many of the peer's records for the note have been taken in.
    fetched: u64,
    /// The version of the note the peer has had from this device.
    sent: String,
}

/// Progress by peer id, then by note name.
type Kept = HashMap<String, HashMap<String, Progress>>;

/// What the person chose about syncing on this device, as stored.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Settings {
    #[serde(default)]
    offline: bool,
    /// The relay to use in the place of the public ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relay: Option<RelayUrl>,
    /// What the person calls themself, for when there is no list to keep it
    /// on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    person: Option<String>,
}

#[derive(Debug, Default)]
struct State {
    settings: Settings,
    /// When each other device was last connected, in seconds since 1970.
    seen: HashMap<String, u64>,
    /// Synced pages by the app's page id.
    pages: HashMap<String, Binding>,
    /// Notes joined by code but not given a page yet, with where they came
    /// from.
    pending: HashMap<String, Vec<String>>,
    space: Option<Space>,
}

#[derive(Debug)]
struct Inner {
    node: Node,
    reach: Reach,
    directory: PathBuf,
    state: Mutex<State>,
    events: broadcast::Sender<Value>,
    /// Devices being dialled right now, so a device that is away is tried
    /// by one task at a time.
    dialling: Mutex<HashSet<EndpointId>>,
    /// Woken when a note starts being held, so it is linked at once and
    /// not at the next retry.
    relink: tokio::sync::Notify,
    /// The hub's long-running tasks, stopped at shutdown so that nothing
    /// keeps the endpoint (and its port) alive afterwards.
    tasks: Mutex<Vec<tokio::task::AbortHandle>>,
    /// Goes up whenever a held note changes.
    edits: watch::Sender<u64>,
    /// What each always-on peer has had and given; stored.
    kept: Mutex<Kept>,
    /// The always-on peers being talked to, and whether each is connected.
    keeping: Mutex<HashMap<EndpointId, bool>>,
    /// Held while something is stored, from before its content is read:
    /// two saves of one file would share its temporary file, and the older
    /// content could end up on top.
    disk: Mutex<()>,
    /// Where new devices ask to be added.
    door: Door,
    /// Where devices were last seen on this network; see [`nearby`].
    nearby: Mutex<HashMap<EndpointId, Vec<SocketAddr>>>,
    /// Woken to look for devices nearby from the start.
    look_again: tokio::sync::Notify,
    /// This device waiting to be let in somewhere, while that can still be
    /// called off.
    asking: Mutex<Option<tokio::task::AbortHandle>>,
    /// Takes this device off the page it is on when the app stops saying so.
    leaving: Mutex<Option<tokio::task::AbortHandle>>,
}

/// This device's synced notes. Cloning gives another handle to the same hub.
#[derive(Debug, Clone)]
pub struct Hub {
    inner: Arc<Inner>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(".tmp");
    let temporary = PathBuf::from(temporary);
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, path)
}

fn device_key(directory: &Path) -> std::io::Result<SecretKey> {
    let path = directory.join("device.key");
    if let Ok(bytes) = std::fs::read(&path)
        && let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice())
    {
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    write_atomic(&path, &key.to_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(key)
}

/// A note name becomes a file name, and names arrive from other devices:
/// only plain ones are accepted.
fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn is_day(date: &str) -> bool {
    let bytes = date.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

/// A code is `<device>:<note>`, with `@ip:port,ip:port` after the device
/// when it cannot be found by id alone. Pairing codes have the same shape
/// after [`pair::PREFIX`], with a token in the place of the note.
fn parse_code(code: &str) -> Option<(String, String)> {
    let (remote, doc) = code.trim().rsplit_once(':')?;
    // An address list contains colons too, so the note name is whatever
    // follows the last one; it is hex and has none.
    if remote.is_empty() || doc.is_empty() || !doc.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    parse_remote(remote)?;
    Some((remote.to_owned(), doc.to_owned()))
}

fn parse_remote(remote: &str) -> Option<EndpointAddr> {
    let (id, addresses) = match remote.split_once('@') {
        Some((id, addresses)) => (id, Some(addresses)),
        None => (remote, None),
    };
    let mut addr = EndpointAddr::new(id.parse::<EndpointId>().ok()?);
    for address in addresses.into_iter().flat_map(|list| list.split(',')) {
        addr = addr.with_ip_addr(address.parse().ok()?);
    }
    Some(addr)
}

fn random_name() -> String {
    // The actor id type is a handy source of a random hex name.
    automerge::ActorId::random().to_hex_string()
}

/// Whether `path` can be a folder: names with `/` between them.
fn plain_folder(path: &str) -> bool {
    path.len() <= FOLDER_MAX
        && path
            .split('/')
            .all(|name| !name.is_empty() && name.trim() == name)
        && !path.chars().any(char::is_control)
}

/// The relay meant by what a person typed, `https` unless they said.
fn parse_relay(address: &str) -> Option<RelayUrl> {
    let address = if address.contains("://") {
        address.to_owned()
    } else {
        format!("https://{address}")
    };
    let url: RelayUrl = address.parse().ok()?;
    let plain = matches!(url.scheme(), "https" | "http")
        && url.host_str().is_some_and(|host| !host.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none();
    plain.then_some(url)
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

fn stored<T: Default + serde::de::DeserializeOwned>(path: &Path) -> T {
    // Nothing that syncing depends on: starting over is better than not
    // starting.
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn failure(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "error": error.to_string() })
}

fn text_field<'a>(request: &'a Value, name: &str) -> Result<&'a str, Value> {
    request
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| failure(format!("missing field: {name}")))
}

fn count_field(request: &Value, name: &str) -> Result<usize, Value> {
    request
        .get(name)
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .ok_or_else(|| failure(format!("missing field: {name}")))
}

/// What [`watch`] has seen of a note so far. Taken before the watching task
/// is started, so a change made right after is not missed.
struct Seen {
    changes: tokio::sync::watch::Receiver<u64>,
    links: tokio::sync::watch::Receiver<Vec<EndpointId>>,
}

impl Seen {
    fn of(handle: &Handle) -> Self {
        Self {
            changes: handle.changes(),
            links: handle.link_changes(),
        }
    }
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn doc_path(&self, doc: &str) -> PathBuf {
        self.directory
            .join("notes")
            .join(format!("{doc}.automerge"))
    }

    fn store_pages(&self) -> Result<(), HubError> {
        let _turn = lock(&self.disk);
        let bytes = serde_json::to_vec_pretty(&self.state().pages)?;
        write_atomic(&self.directory.join("pages.json"), &bytes)?;
        Ok(())
    }

    fn store_space(&self) -> Result<(), HubError> {
        let _turn = lock(&self.disk);
        let path = self.directory.join("space.json");
        let space = self.state().space.clone();
        match space {
            Some(space) => write_atomic(&path, &serde_json::to_vec_pretty(&space)?)?,
            None => {
                let _ = std::fs::remove_file(path);
            }
        }
        Ok(())
    }

    fn store_doc(&self, doc: &str, handle: &Handle) {
        if let Err(error) = self.write_doc(doc, handle) {
            eprintln!("could not store note {doc}: {error}");
        }
    }

    fn write_doc(&self, doc: &str, handle: &Handle) -> std::io::Result<()> {
        let _turn = lock(&self.disk);
        write_atomic(&self.doc_path(doc), &handle.save())
    }

    /// This device as other devices should dial it.
    fn remote_text(&self) -> String {
        let id = self.node.id();
        match self.reach {
            Reach::Internet => id.to_string(),
            Reach::Direct => {
                let addresses: Vec<String> = self
                    .node
                    .addr()
                    .ip_addrs()
                    .map(ToString::to_string)
                    .collect();
                format!("{id}@{}", addresses.join(","))
            }
        }
    }

    fn bound(&self, page: &str) -> Option<(Binding, Handle)> {
        let binding = self.state().pages.get(page).cloned()?;
        let handle = self.node.get(&binding.doc)?;
        Some((binding, handle))
    }

    fn page_of(&self, doc: &str) -> Option<String> {
        self.state()
            .pages
            .iter()
            .find(|(_, binding)| binding.doc == doc)
            .map(|(page, _)| page.clone())
    }

    /// The space's list, when this device is paired.
    fn list(&self) -> Option<(Space, Handle)> {
        let space = self.state().space.clone()?;
        let handle = self.node.get(&space.id)?;
        Some((space, handle))
    }

    /// Every page entry on the list, deleted ones included.
    fn all_entries(&self) -> Vec<(String, Entry)> {
        let Some((_, list)) = self.list() else {
            return Vec::new();
        };
        list.entries()
            .into_iter()
            .filter_map(|(key, value)| {
                let doc = key.strip_prefix(PAGE_ENTRY)?;
                if !plain_name(doc) {
                    return None;
                }
                let entry = serde_json::from_str(&value).ok()?;
                Some((doc.to_owned(), entry))
            })
            .collect()
    }

    /// The pages on the list, by note name.
    fn entries(&self) -> Vec<(String, Entry)> {
        self.all_entries()
            .into_iter()
            .filter(|(_, entry)| !entry.deleted)
            .collect()
    }

    /// Stops holding a note and removes its stored copy.
    fn discard(&self, doc: &str) {
        self.node.close(doc);
        let _ = std::fs::remove_file(self.doc_path(doc));
    }

    fn entry(&self, doc: &str) -> Option<Entry> {
        self.entries()
            .into_iter()
            .find(|(name, _)| name == doc)
            .map(|(_, entry)| entry)
    }

    /// This person's other devices, as they should be dialled.
    fn own_devices(&self) -> Vec<String> {
        let Some((space, list)) = self.list() else {
            return Vec::new();
        };
        let me = self.node.id();
        let mut seen = HashSet::new();
        let mut devices = Vec::new();
        let entries = list.entries();
        // A removed device stays on the list with nothing after its name.
        let removed: HashSet<&str> = entries
            .iter()
            .filter(|(_, remote)| remote.is_empty())
            .filter_map(|(key, _)| key.strip_prefix(DEVICE_ENTRY))
            .collect();
        // The list is fresher than what a pairing code said.
        let listed = entries
            .iter()
            .filter(|(key, _)| key.starts_with(DEVICE_ENTRY))
            .map(|(_, remote)| remote.clone());
        for remote in listed.chain(space.remotes) {
            let Some(addr) = parse_remote(&remote) else {
                continue;
            };
            if removed.contains(addr.id.to_string().as_str()) {
                continue;
            }
            if addr.id != me && seen.insert(addr.id) {
                devices.push(remote);
            }
        }
        devices
    }

    /// Writes this device onto the list, with where it can be reached now.
    /// A device that was removed from the list stays off it.
    fn announce(&self) -> Result<(), PeerError> {
        if let Some((_, list)) = self.list() {
            let key = format!("{DEVICE_ENTRY}{}", self.node.id());
            let removed = list
                .entries()
                .iter()
                .any(|(name, remote)| *name == key && remote.is_empty());
            if !removed {
                list.put_entry(&key, &self.remote_text())?;
            }
        }
        Ok(())
    }

    /// What the devices on the list call themselves, by device id.
    fn names(&self) -> HashMap<String, String> {
        let Some((_, list)) = self.list() else {
            return HashMap::new();
        };
        list.entries()
            .into_iter()
            .filter_map(|(key, name)| {
                Some((key.strip_prefix(NAME_ENTRY)?.to_owned(), clean_name(&name)))
            })
            .collect()
    }

    /// The folders on the list by path, and whether each is still there.
    fn folders(&self) -> serde_json::Map<String, Value> {
        let Some((_, list)) = self.list() else {
            return serde_json::Map::new();
        };
        list.entries()
            .into_iter()
            .filter_map(|(key, kept)| {
                let path = key.strip_prefix(FOLDER_ENTRY)?;
                plain_folder(path).then(|| (path.to_owned(), Value::Bool(!kept.is_empty())))
            })
            .collect()
    }

    /// Writes what this device is called onto the list.
    fn call_self(&self, name: &str) -> Result<(), PeerError> {
        if let Some((_, list)) = self.list() {
            let key = format!("{NAME_ENTRY}{}", self.node.id());
            list.put_entry(&key, &clean_name(name))?;
        }
        Ok(())
    }

    /// What the person calls themself, the same on all their devices.
    fn person(&self) -> Option<String> {
        let listed = self.list().and_then(|(_, list)| {
            let entries = list.entries();
            let entry = entries.into_iter().find(|(key, _)| key == PERSON_ENTRY);
            entry.map(|(_, name)| one_line(&name))
        });
        listed
            .or_else(|| self.state().settings.person.clone())
            .filter(|name| !name.is_empty())
    }

    /// Who else is on this device's pages; see the module documentation.
    fn visitors(&self) -> Value {
        let others_here = self.node.others_here();
        if others_here.is_empty() {
            return json!({});
        }
        let own: HashSet<EndpointId> = self
            .own_devices()
            .iter()
            .filter_map(|remote| parse_remote(remote))
            .map(|addr| addr.id)
            .collect();
        let names = self.names();
        let mut pages = serde_json::Map::new();
        for (doc, others) in others_here {
            let (Some(page), Some(handle)) = (self.page_of(&doc), self.node.get(&doc)) else {
                continue;
            };
            // Read first: a place found in a later text is off by little, and
            // the change that made it so is told next.
            let version = version_text(&handle.version());
            let visitors: Vec<Value> = others
                .into_iter()
                .map(|(id, here)| {
                    let device = id.to_string();
                    let own = own.contains(&id);
                    json!({
                        // An own device is known by what it is called.
                        "name": if own { names.get(&device).cloned() } else { here.name },
                        "device": device,
                        "own": own,
                        "editing": here.editing,
                        "at": here.place.and_then(|place| handle.find_place(&place)),
                        "anchor": here.anchor.and_then(|place| handle.find_place(&place)),
                    })
                })
                .collect();
            pages.insert(page, json!({ "version": version, "visitors": visitors }));
        }
        Value::Object(pages)
    }

    /// Says that this device left the page it was on.
    fn leave_page(&self) {
        if let Some(task) = lock(&self.leaving).take() {
            task.abort();
        }
        self.node.enter(None);
    }

    /// The always-on peers on the list, as they should be dialled.
    fn own_peers(&self) -> Vec<String> {
        let Some((_, list)) = self.list() else {
            return Vec::new();
        };
        list.entries()
            .into_iter()
            .filter(|(key, _)| key.starts_with(PEER_ENTRY))
            .map(|(_, remote)| remote)
            .filter(|remote| parse_remote(remote).is_some())
            .collect()
    }

    fn store_kept(&self) {
        let _turn = lock(&self.disk);
        let stored = serde_json::to_vec_pretty(&*lock(&self.kept))
            .map_err(std::io::Error::other)
            .and_then(|bytes| write_atomic(&self.directory.join("keepers.json"), &bytes));
        if let Err(error) = stored {
            eprintln!("could not store what the always-on peers have: {error}");
        }
    }

    fn store_settings(&self) -> Result<(), HubError> {
        let _turn = lock(&self.disk);
        let bytes = serde_json::to_vec_pretty(&self.state().settings)?;
        write_atomic(&self.directory.join("settings.json"), &bytes)?;
        Ok(())
    }

    fn store_seen(&self) {
        let _turn = lock(&self.disk);
        let seen = self.state().seen.clone();
        // Only shown to the person; not worth a word when it fails.
        let _ = serde_json::to_vec_pretty(&seen)
            .map_err(std::io::Error::other)
            .and_then(|bytes| write_atomic(&self.directory.join("seen.json"), &bytes));
    }

    /// This person's other devices that are connected now.
    fn linked_devices(&self) -> HashSet<EndpointId> {
        let Some((_, list)) = self.list() else {
            return HashSet::new();
        };
        let links = list.links();
        self.own_devices()
            .iter()
            .filter_map(|remote| parse_remote(remote))
            .map(|addr| addr.id)
            .filter(|id| links.contains(id))
            .collect()
    }

    /// Something announced itself on this network; see [`nearby`].
    fn met(&self, space: &str, day: u64, seen: nearby::Found) {
        // Clocks differ, and a name is kept until its device makes another.
        let days = day.saturating_sub(1)..=day + 1;
        let device = self
            .own_devices()
            .iter()
            .filter_map(|remote| parse_remote(remote))
            .map(|addr| addr.id)
            .find(|id| {
                days.clone()
                    .any(|day| nearby::name(space, &id.to_string(), day) == seen.name)
            });
        if let Some(id) = device {
            let addresses = seen.addresses;
            let before = lock(&self.nearby).insert(id, addresses.clone());
            if before != Some(addresses) {
                self.relink.notify_one();
            }
        }
    }

    /// How syncing is going; see the module documentation.
    fn sync(&self) -> Value {
        let own = self.linked_devices();
        let peers: Vec<String> = lock(&self.keeping)
            .iter()
            .filter(|(_, linked)| **linked)
            .map(|(id, _)| id.to_string())
            .collect();
        let mut personal: HashSet<String> =
            self.entries().into_iter().map(|(doc, _)| doc).collect();
        personal.extend(self.state().space.as_ref().map(|space| space.id.clone()));
        let mut reach = own.clone();
        let mut waiting = 0;
        for doc in self.node.names() {
            let Some(handle) = self.node.get(&doc) else {
                continue;
            };
            let links = handle.links();
            let mut behind = links.iter().any(|id| !handle.agrees_with(id));
            if personal.contains(&doc) {
                behind |= own.iter().any(|id| !links.contains(id));
                if !behind && !peers.is_empty() {
                    let version = version_text(&handle.version());
                    let kept = lock(&self.kept);
                    behind = peers.iter().any(|peer| {
                        let sent = kept.get(peer).and_then(|notes| notes.get(&doc));
                        sent.is_none_or(|progress| progress.sent != version)
                    });
                }
            }
            reach.extend(links);
            waiting += usize::from(behind);
        }
        let settings = self.state().settings.clone();
        let relays = self.node.endpoint().home_relay_status().get();
        json!({
            "offline": settings.offline,
            "reach": reach.len() + peers.len(),
            "waiting": waiting,
            "relay": {
                "own": settings.relay,
                "connected": relays.iter().any(iroh::endpoint::RelayStatus::is_connected),
            },
        })
    }

    fn describe(&self, binding: &Binding, handle: &Handle) -> Value {
        let (text, version) = handle.snapshot();
        let entry = if binding.personal {
            self.entry(&binding.doc)
        } else {
            None
        };
        let journal = entry.as_ref().is_some_and(|entry| entry.kind == "journal");
        json!({
            "ok": true,
            "live": true,
            "text": text,
            "version": version_text(&version),
            // A journal belongs to its person: no code to hand out.
            "code": if journal { Value::Null } else {
                Value::String(format!("{}:{}", self.remote_text(), binding.doc))
            },
            "peers": handle.links().len(),
            "personal": binding.personal,
            "kind": entry.map_or_else(|| "page".to_owned(), |entry| entry.kind),
        })
    }

    fn emit(&self, event: Value) {
        // No one listening is fine.
        let _ = self.events.send(event);
    }

    /// Holds the note under `doc`, starting it from its stored copy or,
    /// failing that, from `fresh`. A note already held is returned as is.
    fn hold(
        self: &Arc<Self>,
        doc: &str,
        fresh: impl FnOnce() -> Result<Note, NoteError>,
    ) -> Result<Handle, HubError> {
        if let Some(handle) = self.node.get(doc) {
            return Ok(handle);
        }
        let note = match std::fs::read(self.doc_path(doc)) {
            Ok(bytes) => Note::load(&bytes)?,
            Err(_) => fresh()?,
        };
        let handle = self.node.open(doc, note);
        let seen = Seen::of(&handle);
        let task = tokio::spawn(watch(self.clone(), doc.to_owned(), handle.clone(), seen));
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.retain(|task| !task.is_finished());
            tasks.push(task.abort_handle());
        }
        self.relink.notify_one();
        Ok(handle)
    }

    /// Holds a note from the list the way its entry says to start it.
    fn hold_listed(self: &Arc<Self>, doc: &str, entry: &Entry) -> Result<Handle, HubError> {
        self.hold(doc, || {
            if entry.received {
                Ok(Note::empty())
            } else {
                Note::seeded(doc, &entry.seed)
            }
        })
    }

    /// Stores the list now. A deletion must be on disk before the note it
    /// deletes is let go: a list from before it would, after a crash, name a
    /// note that has no text any more, and the app would make an empty page
    /// for it.
    fn store_list(&self) {
        if let Some((space, list)) = self.list() {
            self.store_doc(&space.id, &list);
        }
    }

    /// Holds every note on the list and reports the ones that have no page
    /// on this device yet.
    fn scan(self: &Arc<Self>) {
        for (doc, entry) in self.all_entries() {
            if entry.deleted {
                // Deleted on some device: let go of the note, and tell the
                // app if it still has a page for it.
                let page = self.page_of(&doc);
                if self.node.get(&doc).is_none() && page.is_none() {
                    continue;
                }
                self.store_list();
                if let Some(page) = page {
                    {
                        let mut state = self.state();
                        state.pages.remove(&page);
                        if let Some(space) = state.space.as_mut()
                            && !space.gone.contains(&page)
                        {
                            space.gone.push(page.clone());
                        }
                    }
                    if let Err(error) = self.store_pages().and_then(|()| self.store_space()) {
                        eprintln!("could not store the list of pages: {error}");
                    }
                    self.emit(json!({ "event": "space-gone", "page": page }));
                }
                self.discard(&doc);
                continue;
            }
            if let Err(error) = self.hold_listed(&doc, &entry) {
                eprintln!("could not hold note {doc}: {error}");
                continue;
            }
            if self.page_of(&doc).is_none() {
                self.emit(json!({ "event": "space-page", "doc": doc }));
            }
        }
    }

    fn summary(&self) -> Value {
        let Some((space, list)) = self.list() else {
            return json!({
                "ok": true,
                "paired": false,
                "person": self.person(),
                "sync": self.sync(),
            });
        };
        let pages: Vec<Value> = self
            .entries()
            .into_iter()
            .map(|(doc, entry)| {
                json!({
                    "doc": doc,
                    "kind": entry.kind,
                    "date": entry.date,
                    "page": self.page_of(&doc),
                })
            })
            .collect();
        let names = self.names();
        let links = list.links();
        let seen = self.state().seen.clone();
        let others: Vec<Value> = self
            .own_devices()
            .iter()
            .filter_map(|remote| parse_remote(remote))
            .map(|addr| {
                let id = addr.id.to_string();
                json!({
                    "name": names.get(&id),
                    "linked": links.contains(&addr.id),
                    "seen": seen.get(&id),
                    "id": id,
                })
            })
            .collect();
        json!({
            "ok": true,
            "paired": true,
            "name": names.get(&self.node.id().to_string()),
            "person": self.person(),
            "devices": others.len(),
            "others": others,
            "linked": links.len(),
            "peers": self.own_peers().len(),
            "peers_linked": lock(&self.keeping).values().filter(|linked| **linked).count(),
            "pages": pages,
            "folders": self.folders(),
            "gone": space.gone,
            "sync": self.sync(),
        })
    }
}

/// Stores a held note and tells the editor whenever it changes, until the
/// note stops being held.
async fn watch(inner: Arc<Inner>, doc: String, handle: Handle, mut seen: Seen) {
    let changes = &mut seen.changes;
    let links = &mut seen.links;
    let held = |inner: &Inner| inner.node.get(&doc).is_some();
    let is_list = |inner: &Inner| {
        inner
            .state()
            .space
            .as_ref()
            .is_some_and(|space| space.id == doc)
    };
    // When the note is next stored. A burst of edits is stored once, but
    // every one of them is announced: an editor must not miss a change that
    // arrives while a store is pending.
    let mut store_at: Option<tokio::time::Instant> = None;
    loop {
        let store = async {
            match store_at {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            changed = changes.changed() => {
                if changed.is_err() || !held(&inner) {
                    return;
                }
                inner.edits.send_modify(|count| *count += 1);
                if is_list(&inner) {
                    inner.scan();
                    // A device or a page may be new: link to it now.
                    inner.relink.notify_one();
                    inner.emit(json!({ "event": "space" }));
                } else if let Some(page) = inner.page_of(&doc) {
                    let (_, version) = handle.snapshot();
                    inner.emit(json!({
                        "event": "changed",
                        "page": page,
                        "version": version_text(&version),
                    }));
                }
                store_at.get_or_insert_with(|| tokio::time::Instant::now() + STORE_DELAY);
            }
            changed = links.changed() => {
                if changed.is_err() || !held(&inner) {
                    return;
                }
                links.borrow_and_update();
                let peers = handle.links().len();
                if is_list(&inner) {
                    inner.emit(json!({ "event": "space" }));
                } else if let Some(page) = inner.page_of(&doc) {
                    inner.emit(json!({ "event": "peers", "page": page, "peers": peers }));
                }
            }
            () = store => {
                store_at = None;
                if !held(&inner) {
                    return;
                }
                inner.store_doc(&doc, &handle);
            }
        }
    }
}

/// Tells the app how syncing is going whenever that changes, and remembers
/// when each device was last there.
async fn report(inner: Arc<Inner>) {
    let mut news = inner.node.news();
    let mut relays = inner.node.endpoint().home_relay_status();
    let mut told = Value::Null;
    let mut there = HashSet::new();
    loop {
        news.borrow_and_update();
        let linked = inner.linked_devices();
        if linked != there {
            {
                let mut state = inner.state();
                for id in linked.union(&there) {
                    state.seen.insert(id.to_string(), now());
                }
            }
            inner.store_seen();
            there = linked;
            // `seen` is part of the summary.
            inner.emit(json!({ "event": "space" }));
        }
        let sync = inner.sync();
        if sync != told {
            inner.emit(json!({ "event": "sync", "sync": sync }));
            told = sync;
        }
        tokio::select! {
            changed = news.changed() => if changed.is_err() { return },
            changed = relays.updated() => if changed.is_err() { return },
        }
        // A burst of typing, or a whole list being sent, is told in steps.
        tokio::time::sleep(REPORT_DELAY).await;
    }
}

/// Tells the app who is on its pages whenever that changes, or the text their
/// carets are in does.
async fn show_visitors(inner: Arc<Inner>) {
    let mut here = inner.node.here_changes();
    let mut edits = inner.edits.subscribe();
    let mut told = json!({});
    loop {
        here.borrow_and_update();
        edits.borrow_and_update();
        let pages = inner.visitors();
        if pages != told {
            inner.emit(json!({ "event": "here", "pages": pages }));
            told = pages;
        }
        tokio::select! {
            changed = here.changed() => if changed.is_err() { return },
            changed = edits.changed() => if changed.is_err() { return },
        }
        tokio::time::sleep(VISITORS_DELAY).await;
    }
}

/// Announces this device to this person's others on the same network, and
/// notes where those are, while it is paired and not offline.
async fn look_nearby(inner: Arc<Inner>) {
    let mut news = inner.node.news();
    // What was announced, so that it is done again when it changes: on
    // another day, in another space, or not at all.
    let wanted = |inner: &Inner| {
        let space = inner.state().space.as_ref().map(|space| space.id.clone());
        let online = !*inner.node.paused().borrow();
        space
            .filter(|_| online)
            .map(|space| (space, nearby::day(now())))
    };
    loop {
        news.borrow_and_update();
        let current = wanted(&inner);
        let port = inner
            .node
            .endpoint()
            .bound_sockets()
            .iter()
            .find(|address| address.is_ipv4())
            .map(SocketAddr::port);
        let (Some((space, day)), Some(port)) = (current.clone(), port) else {
            if news.changed().await.is_err() {
                return;
            }
            continue;
        };
        let me = nearby::name(&space, &inner.node.id().to_string(), day);
        let (found, mut seen) = tokio::sync::mpsc::channel(16);
        let running = nearby::start(&me, port, found);
        while running.is_ok() && wanted(&inner) == current {
            tokio::select! {
                device = seen.recv() => match device {
                    Some(device) => inner.met(&space, day, device),
                    None => break,
                },
                changed = news.changed() => if changed.is_err() { return },
                () = inner.look_again.notified() => break,
                // The day changes without anything else happening.
                () = tokio::time::sleep(NEARBY_CHECK) => {}
            }
        }
        drop(running);
        // Also when the system will not do it: the person may allow it later.
        tokio::time::sleep(RETRY).await;
    }
}

/// Keeps every synced note linked to the devices it should sync with.
async fn reconnect(inner: Arc<Inner>) {
    let mut ticker = tokio::time::interval(RETRY);
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            () = inner.relink.notified() => {
                // Let the request that woke this finish what it is doing
                // (a note is held before it is put on the list).
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        }
        if *inner.node.paused().borrow() {
            continue;
        }
        // Which notes each device should be syncing.
        let mut wanted: HashMap<EndpointId, (EndpointAddr, Vec<String>)> = HashMap::new();
        let mut want = |remote: &str, doc: &str| {
            if let Some(addr) = parse_remote(remote) {
                wanted
                    .entry(addr.id)
                    .or_insert_with(|| (addr, Vec::new()))
                    .1
                    .push(doc.to_owned());
            }
        };
        if let Some((space, _)) = inner.list() {
            let devices = inner.own_devices();
            let mut docs = vec![space.id];
            docs.extend(inner.entries().into_iter().map(|(doc, _)| doc));
            for device in &devices {
                for doc in &docs {
                    want(device, doc);
                }
            }
        }
        let bindings: Vec<Binding> = inner.state().pages.values().cloned().collect();
        for binding in bindings {
            for remote in &binding.remotes {
                want(remote, &binding.doc);
            }
        }
        for remote in inner.own_peers() {
            let Some(addr) = parse_remote(&remote) else {
                continue;
            };
            {
                let mut keeping = lock(&inner.keeping);
                if keeping.contains_key(&addr.id) {
                    continue;
                }
                keeping.insert(addr.id, false);
            }
            let keeper = inner.clone();
            let task = tokio::spawn(async move {
                // An always-on peer that is away is tried again next round.
                let mut paused = keeper.node.paused();
                tokio::select! {
                    _ = keep(&keeper, &remote, addr.clone()) => {}
                    _ = paused.wait_for(|paused| *paused) => {}
                }
                lock(&keeper.keeping).remove(&addr.id);
                keeper.node.tell();
                keeper.emit(json!({ "event": "space" }));
            });
            if let Ok(mut tasks) = inner.tasks.lock() {
                tasks.retain(|task| !task.is_finished());
                tasks.push(task.abort_handle());
            }
        }
        for (id, (mut addr, docs)) in wanted {
            for address in lock(&inner.nearby).get(&id).into_iter().flatten() {
                addr = addr.with_ip_addr(*address);
            }
            let missing: Vec<String> = docs
                .into_iter()
                .filter(|doc| {
                    inner
                        .node
                        .get(doc)
                        .is_some_and(|handle| !handle.links().contains(&id))
                })
                .collect();
            if missing.is_empty() || !inner.dialling.lock().is_ok_and(|mut set| set.insert(id)) {
                continue;
            }
            let inner = inner.clone();
            tokio::spawn(async move {
                for doc in missing {
                    // A device that is away is the normal case; the rest of
                    // its notes wait for the next round.
                    let dial = inner.node.connect(addr.clone(), &doc);
                    if !matches!(tokio::time::timeout(RETRY * 3, dial).await, Ok(Ok(()))) {
                        break;
                    }
                }
                if let Ok(mut set) = inner.dialling.lock() {
                    set.remove(&id);
                }
            });
        }
    }
}

/// Leaves this device's changes with one always-on peer and takes in what
/// other devices left there, until the peer goes away or is taken off the
/// list. See [`crate::blind`].
async fn keep(inner: &Arc<Inner>, remote: &str, addr: EndpointAddr) -> Result<(), PeerError> {
    let Some((space, _)) = inner.list() else {
        return Ok(());
    };
    let peer = addr.id.to_string();
    let keys = Keys::of(&space.id);
    let connect = Client::connect(inner.node.endpoint(), addr.clone(), &keys);
    let client = tokio::time::timeout(RETRY * 3, connect)
        .await
        .map_err(|_| PeerError::Connect("the always-on peer did not answer".to_owned()))??;
    let mut watching = client.watch().await?;
    let mut edits = inner.edits.subscribe();
    lock(&inner.keeping).insert(addr.id, true);
    inner.node.tell();
    inner.emit(json!({ "event": "space" }));
    loop {
        edits.borrow_and_update();
        if !inner.own_peers().iter().any(|listed| listed == remote) {
            return Ok(());
        }
        let index = client.index().await?;
        let mut docs = vec![space.id.clone()];
        docs.extend(inner.entries().into_iter().map(|(doc, _)| doc));
        let mut stored = false;
        for doc in docs {
            let Some(handle) = inner.node.get(&doc) else {
                continue;
            };
            let name = keys.name(&doc);
            let before = lock(&inner.kept)
                .get(&peer)
                .and_then(|notes| notes.get(&doc))
                .cloned()
                .unwrap_or_default();
            let mut progress = before.clone();
            let count = index.get(&name).copied().unwrap_or(0);
            if count < progress.fetched {
                // The peer lost what it had: give it everything again.
                progress = Progress::default();
            }
            let mut sent = parse_version(&progress.sent).unwrap_or_default();
            if count > progress.fetched {
                let (records, next) = client.fetch(&name, progress.fetched).await?;
                for record in records {
                    // A record that does not open or apply is not ours to
                    // read; the peer cannot make one that does.
                    let Some(changes) = keys.open(&name, &record) else {
                        continue;
                    };
                    if let Ok((was, now)) = handle.absorb(&changes)
                        && was == sent
                    {
                        // Nothing of this device's own is waiting, so the
                        // peer has all of the note as it is now.
                        sent = now;
                    }
                }
                progress.fetched = next;
            }
            let (changes, version) = handle.changes_after(&sent);
            if let Some(changes) = changes {
                let total = client.append(&name, &[keys.seal(&name, &changes)]).await?;
                if total == progress.fetched + 1 {
                    // Only this device's record was added since the fetch.
                    progress.fetched = total;
                }
            }
            progress.sent = version_text(&version);
            if progress != before {
                lock(&inner.kept)
                    .entry(peer.clone())
                    .or_default()
                    .insert(doc, progress);
                stored = true;
            }
        }
        if stored {
            inner.store_kept();
            inner.node.tell();
        }
        tokio::select! {
            changed = watching.changed() => changed?,
            changed = edits.changed() => {
                if changed.is_err() {
                    return Ok(());
                }
                tokio::time::sleep(KEEP_DELAY).await;
            }
            () = tokio::time::sleep(KEEP_CHECK) => {}
        }
    }
}

impl Hub {
    /// Starts this device from what `directory` holds, creating it and a
    /// device key on first use.
    pub async fn start(directory: impl Into<PathBuf>, reach: Reach) -> Result<Self, HubError> {
        Self::start_on(directory, reach, None).await
    }

    /// [`Hub::start`] on a fixed UDP port; see [`Node::spawn_on`].
    pub async fn start_on(
        directory: impl Into<PathBuf>,
        reach: Reach,
        port: Option<u16>,
    ) -> Result<Self, HubError> {
        let directory = directory.into();
        std::fs::create_dir_all(directory.join("notes"))?;
        let key = device_key(&directory)?;
        let pages: HashMap<String, Binding> = match std::fs::read(directory.join("pages.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(_) => HashMap::new(),
        };
        let space: Option<Space> = match std::fs::read(directory.join("space.json")) {
            Ok(bytes) => Some(serde_json::from_slice(&bytes)?),
            Err(_) => None,
        };
        let kept: Kept = match std::fs::read(directory.join("keepers.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(_) => Kept::new(),
        };
        let settings: Settings = stored(&directory.join("settings.json"));
        let seen = stored(&directory.join("seen.json"));
        let events = broadcast::channel(256).0;
        let door = Door::new(events.clone());
        let node = Node::spawn_with(
            reach,
            key,
            port,
            Some(door.clone()),
            settings.relay.clone(),
            settings.offline,
        )
        .await?;
        let inner = Arc::new(Inner {
            node,
            reach,
            directory,
            state: Mutex::new(State {
                settings,
                seen,
                pages,
                pending: HashMap::new(),
                space: space.clone(),
            }),
            events,
            dialling: Mutex::default(),
            relink: tokio::sync::Notify::new(),
            tasks: Mutex::default(),
            edits: watch::channel(0).0,
            kept: Mutex::new(kept),
            keeping: Mutex::default(),
            disk: Mutex::default(),
            door,
            nearby: Mutex::default(),
            look_again: tokio::sync::Notify::new(),
            asking: Mutex::default(),
            leaving: Mutex::default(),
        });
        if let Some(space) = space {
            inner.hold(&space.id, || Note::seeded(&space.id, ""))?;
            // The address may have changed since the last run.
            inner.announce()?;
            inner.scan();
        }
        // Read again: the scan above lets go of pages that were deleted.
        let bindings: Vec<Binding> = inner.state().pages.values().cloned().collect();
        for binding in bindings {
            // Pages shared by code. A note joined but never received starts
            // empty and asks again.
            inner.hold(&binding.doc, || Ok(Note::empty()))?;
        }
        let running = [
            tokio::spawn(reconnect(inner.clone())),
            tokio::spawn(report(inner.clone())),
            tokio::spawn(show_visitors(inner.clone())),
        ];
        if let Ok(mut tasks) = inner.tasks.lock() {
            tasks.extend(running.iter().map(tokio::task::JoinHandle::abort_handle));
        }
        Ok(Self { inner })
    }

    /// Finds this person's devices on the same network as well, also when
    /// there is no internet; see [`nearby`].
    pub fn look_nearby(&self) {
        let task = tokio::spawn(look_nearby(self.inner.clone()));
        lock(&self.inner.tasks).push(task.abort_handle());
    }

    /// This device's public key.
    pub fn id(&self) -> EndpointId {
        self.inner.node.id()
    }

    /// Waits until other devices can dial this one by id.
    pub async fn online(&self) {
        self.inner.node.online().await;
    }

    /// Events for the editor; see the module documentation.
    pub fn events(&self) -> broadcast::Receiver<Value> {
        self.inner.events.subscribe()
    }

    /// Answers one request from the editor. Never fails: a request that
    /// cannot be done is answered with `ok: false`.
    pub async fn handle(&self, request: &Value) -> Value {
        match self.dispatch(request).await {
            Ok(answer) | Err(answer) => answer,
        }
    }

    async fn dispatch(&self, request: &Value) -> Result<Value, Value> {
        let inner = &self.inner;
        let op = text_field(request, "op")?;
        if matches!(op, "join" | "pair-offer" | "pair-join" | "space-peer-add")
            && inner.state().settings.offline
        {
            return Err(failure("you are working offline; go online first"));
        }
        match op {
            "info" => Ok(json!({ "ok": true, "id": inner.node.id().to_string() })),
            "open" => {
                let page = text_field(request, "page")?;
                Ok(match inner.bound(page) {
                    Some((binding, handle)) if handle.is_ready() => {
                        inner.describe(&binding, &handle)
                    }
                    Some(_) => json!({ "ok": true, "live": true, "waiting": true }),
                    None => json!({ "ok": true, "live": false }),
                })
            }
            "share" => {
                let page = text_field(request, "page")?;
                let source = text_field(request, "source")?;
                if let Some((binding, handle)) = inner.bound(page) {
                    return Ok(inner.describe(&binding, &handle));
                }
                let doc = random_name();
                let handle = inner.hold(&doc, || Note::create(source)).map_err(failure)?;
                let binding = Binding {
                    doc,
                    remotes: Vec::new(),
                    personal: false,
                };
                self.bind(page, binding, &handle).map_err(failure)
            }
            "join" => self.join(text_field(request, "code")?).await,
            "bind" => {
                let page = text_field(request, "page")?;
                let doc = text_field(request, "doc")?;
                let (remotes, personal) = {
                    let mut state = inner.state();
                    let pending = state.pending.remove(doc);
                    // A note that already has a page moves to the new one:
                    // the app lost the old page and made another for it.
                    let previous = state
                        .pages
                        .iter()
                        .find(|(_, binding)| binding.doc == doc)
                        .map(|(page, _)| page.clone());
                    let moved = previous.and_then(|page| state.pages.remove(&page));
                    match (pending, moved) {
                        (Some(remotes), _) => Some((remotes, false)),
                        (None, Some(binding)) => Some((binding.remotes, binding.personal)),
                        (None, None) => None,
                    }
                }
                .ok_or_else(|| failure("that note was not joined"))?;
                let handle = inner
                    .node
                    .get(doc)
                    .ok_or_else(|| failure("that note was not joined"))?;
                let binding = Binding {
                    doc: doc.to_owned(),
                    remotes,
                    personal,
                };
                self.bind(page, binding, &handle).map_err(failure)
            }
            "edit" => {
                let page = text_field(request, "page")?;
                let base = parse_version(text_field(request, "base")?)
                    .ok_or_else(|| failure("unknown-version"))?;
                let start = count_field(request, "start")?;
                let delete = count_field(request, "delete")?;
                let insert = text_field(request, "insert")?;
                let (_, handle) = inner
                    .bound(page)
                    .ok_or_else(|| failure("this page is not synced"))?;
                let (spliced, text) = handle
                    .splice_from(&base, start, delete, insert)
                    .map_err(version_failure)?;
                Ok(edit_answer(&spliced, text))
            }
            "stop" => {
                let page = text_field(request, "page")?;
                if inner
                    .state()
                    .pages
                    .get(page)
                    .is_some_and(|binding| binding.personal)
                {
                    return Err(failure("this page syncs with your own devices"));
                }
                let removed = inner.state().pages.remove(page);
                if let Some(binding) = removed {
                    inner.node.close(&binding.doc);
                    let _ = std::fs::remove_file(inner.doc_path(&binding.doc));
                    inner.store_pages().map_err(failure)?;
                }
                Ok(json!({ "ok": true, "live": false }))
            }
            "space" => Ok(inner.summary()),
            "here" => {
                let page = text_field(request, "page")?;
                let version = parse_version(text_field(request, "version")?)
                    .ok_or_else(|| failure("unknown-version"))?;
                let (binding, handle) = inner
                    .bound(page)
                    .ok_or_else(|| failure("this page is not synced"))?;
                let place = |name: &str| match request.get(name) {
                    None | Some(Value::Null) => Ok(None),
                    Some(_) => count_field(request, name).map(|at| handle.place_at(&version, at)),
                };
                let at = place("at")?;
                let here = Here {
                    name: inner.person(),
                    editing: request["editing"].as_bool().unwrap_or(false),
                    // A selection is from somewhere to the caret.
                    anchor: if at.is_some() { place("anchor")? } else { None },
                    place: at,
                };
                let later = Arc::downgrade(inner);
                let task = tokio::spawn(async move {
                    tokio::time::sleep(HERE_FOR).await;
                    if let Some(inner) = later.upgrade() {
                        inner.node.enter(None);
                    }
                });
                if let Some(before) = lock(&inner.leaving).replace(task.abort_handle()) {
                    before.abort();
                }
                inner.node.enter(Some((binding.doc, here)));
                Ok(json!({ "ok": true }))
            }
            "away" => {
                inner.leave_page();
                Ok(json!({ "ok": true }))
            }
            "visitors" => Ok(json!({ "ok": true, "pages": inner.visitors() })),
            "person-name" => {
                let name = one_line(text_field(request, "name")?);
                if let Some((_, list)) = inner.list() {
                    list.put_entry(PERSON_ENTRY, &name).map_err(failure)?;
                }
                inner.state().settings.person = Some(name);
                inner.store_settings().map_err(failure)?;
                Ok(inner.summary())
            }
            "sync-now" => {
                self.network_changed().await;
                // Wakes the always-on peers' tasks as well.
                inner.edits.send_modify(|count| *count += 1);
                inner.relink.notify_one();
                Ok(inner.summary())
            }
            "sync-offline" => {
                let offline = request
                    .get("offline")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| failure("missing field: offline"))?;
                inner.state().settings.offline = offline;
                if offline {
                    inner.door.shut();
                }
                self.settings_changed().await
            }
            "sync-relay" => {
                let address = text_field(request, "address")?.trim();
                let relay = if address.is_empty() {
                    None
                } else {
                    Some(parse_relay(address).ok_or_else(|| {
                        failure("that is not a relay address; it looks like relay.example.com")
                    })?)
                };
                inner.state().settings.relay = relay;
                self.settings_changed().await
            }
            "space-start" => {
                self.start_space()?;
                Ok(inner.summary())
            }
            "space-name" => {
                inner
                    .call_self(text_field(request, "name")?)
                    .map_err(failure)?;
                Ok(inner.summary())
            }
            "pair-offer" => {
                self.start_space()?;
                inner
                    .call_self(text_field(request, "name")?)
                    .map_err(failure)?;
                if inner.reach == Reach::Internet {
                    // The code names this device by id alone, so it has to
                    // be known to the relay. Without one, a device nearby
                    // may still get through.
                    let _ = tokio::time::timeout(ONLINE_WAIT, inner.node.online()).await;
                }
                let token = inner.door.offer();
                Ok(json!({
                    "ok": true,
                    "code": format!("{}{}:{token}", pair::PREFIX, inner.remote_text()),
                    "seconds": pair::OFFER_TIME.as_secs(),
                }))
            }
            "pair-answer" => {
                let device = text_field(request, "device")?;
                let allow = request.get("allow").and_then(Value::as_bool) == Some(true);
                let (space, _) = inner
                    .list()
                    .ok_or_else(|| failure("this device is not paired"))?;
                if !inner.door.answer(device, allow.then_some(space.id)) {
                    return Err(failure("that device is no longer waiting"));
                }
                Ok(json!({ "ok": true }))
            }
            "pair-shut" => {
                inner.door.shut();
                Ok(json!({ "ok": true }))
            }
            "pair-join" => {
                self.ask_in(text_field(request, "code")?, text_field(request, "name")?)
                    .await
            }
            "pair-leave" => {
                if let Some(asking) = lock(&inner.asking).take() {
                    asking.abort();
                }
                Ok(json!({ "ok": true }))
            }
            "space-peer-add" => {
                let (remote, invite) = parse_code(text_field(request, "code")?)
                    .ok_or_else(|| failure("that is not an always-on peer's code"))?;
                let addr = parse_remote(&remote).ok_or_else(|| failure("bad peer address"))?;
                let (space, list) = inner
                    .list()
                    .ok_or_else(|| failure("turn on syncing between your devices first"))?;
                let keys = Keys::of(&space.id);
                let claim = Client::claim(inner.node.endpoint(), addr.clone(), &invite, &keys);
                match tokio::time::timeout(JOIN_TIMEOUT, claim).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(error)) => return Err(failure(error)),
                    Err(_) => {
                        return Err(failure("the always-on peer did not answer; is it running?"));
                    }
                }
                list.put_entry(&format!("{PEER_ENTRY}{}", addr.id), &remote)
                    .map_err(failure)?;
                inner.relink.notify_one();
                Ok(inner.summary())
            }
            "space-peer-remove" | "space-device-remove" => {
                // Taken off the list on every device. What an always-on
                // peer already holds stays there, unreadable. A removed
                // device still knows the space's secret: this stops this
                // person's devices calling it, not it calling them.
                let id = text_field(request, "device")?
                    .parse::<EndpointId>()
                    .map_err(|_| failure("that is not a device id"))?;
                if id == inner.node.id() {
                    return Err(failure("that is this device"));
                }
                let (_, list) = inner
                    .list()
                    .ok_or_else(|| failure("this device is not paired"))?;
                let prefix = if op == "space-peer-remove" {
                    PEER_ENTRY
                } else {
                    DEVICE_ENTRY
                };
                list.put_entry(&format!("{prefix}{id}"), "")
                    .map_err(failure)?;
                if let Some(space) = inner.state().space.as_mut() {
                    space
                        .remotes
                        .retain(|remote| parse_remote(remote).is_none_or(|addr| addr.id != id));
                }
                inner.store_space().map_err(failure)?;
                Ok(inner.summary())
            }
            "space-text" => {
                let doc = text_field(request, "doc")?;
                let handle = inner
                    .node
                    .get(doc)
                    .filter(|_| inner.entry(doc).is_some())
                    .ok_or_else(|| failure("that note is not on this device"))?;
                Ok(json!({ "ok": true, "text": handle.text(), "ready": handle.is_ready() }))
            }
            "space-adopt" => {
                let page = text_field(request, "page")?;
                let doc = text_field(request, "doc")?;
                let entry = inner
                    .entry(doc)
                    .ok_or_else(|| failure("that note is not on this device"))?;
                let handle = inner.hold_listed(doc, &entry).map_err(failure)?;
                self.bind_personal(page, doc, &handle).map_err(failure)
            }
            "space-add" => self.add(request),
            "space-remove" => {
                let page = text_field(request, "page")?;
                let (_, list) = inner
                    .list()
                    .ok_or_else(|| failure("this device is not paired"))?;
                let Some(binding) = inner.state().pages.get(page).cloned() else {
                    return Ok(json!({ "ok": true }));
                };
                if !binding.personal {
                    return Err(failure(
                        "this page is shared by code; stop sharing it first",
                    ));
                }
                if let Some(mut entry) = inner.entry(&binding.doc) {
                    entry.deleted = true;
                    let value = serde_json::to_string(&entry).map_err(failure)?;
                    // Marked and let go in one step: `scan` runs as soon as
                    // the list changes, and would report a page that is still
                    // here as deleted on another device.
                    let mut state = inner.state();
                    list.put_entry(&format!("{PAGE_ENTRY}{}", binding.doc), &value)
                        .map_err(failure)?;
                    state.pages.remove(page);
                    drop(state);
                    inner.store_list();
                }
                inner.state().pages.remove(page);
                inner.discard(&binding.doc);
                inner.store_pages().map_err(failure)?;
                Ok(json!({ "ok": true }))
            }
            "space-folders" => {
                let (_, list) = inner
                    .list()
                    .ok_or_else(|| failure("this device is not paired"))?;
                let set = request
                    .get("set")
                    .and_then(Value::as_object)
                    .ok_or_else(|| failure("missing field: set"))?;
                if !set.iter().all(|(path, _)| plain_folder(path)) {
                    return Err(failure("that cannot be the name of a folder"));
                }
                let known = inner.folders();
                for (path, kept) in set {
                    if known.get(path) == Some(kept) {
                        continue;
                    }
                    let value = if kept.as_bool() == Some(true) {
                        "1"
                    } else {
                        ""
                    };
                    list.put_entry(&format!("{FOLDER_ENTRY}{path}"), value)
                        .map_err(failure)?;
                }
                Ok(inner.summary())
            }
            "space-forget" => {
                // The app removed these pages; stop reporting them.
                let pages: Vec<&str> = request
                    .get("pages")
                    .and_then(Value::as_array)
                    .map(|pages| pages.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                if let Some(space) = inner.state().space.as_mut() {
                    space.gone.retain(|page| !pages.contains(&page.as_str()));
                }
                inner.store_space().map_err(failure)?;
                Ok(json!({ "ok": true }))
            }
            "space-put" => {
                let page = text_field(request, "page")?;
                let base = parse_version(text_field(request, "base")?)
                    .ok_or_else(|| failure("unknown-version"))?;
                let source = text_field(request, "source")?;
                let (_, handle) = inner
                    .bound(page)
                    .ok_or_else(|| failure("this page is not synced"))?;
                let (spliced, text) = handle
                    .replace_from(&base, source)
                    .map_err(version_failure)?;
                Ok(edit_answer(&spliced, text))
            }
            other => Err(failure(format!("unknown op: {other}"))),
        }
    }

    /// Joins a page someone shared by code.
    async fn join(&self, code: &str) -> Result<Value, Value> {
        let inner = &self.inner;
        let (remote, doc) = parse_code(code).ok_or_else(|| failure("that is not a share code"))?;
        let addr = parse_remote(&remote).ok_or_else(|| failure("bad device address"))?;
        if addr.id == inner.node.id() {
            return Err(failure("that code is from this device"));
        }
        if let Some(page) = inner.page_of(&doc) {
            // Already joined. The text comes along in case the app no
            // longer has that page and makes a new one for it.
            let text = inner.node.get(&doc).map(|handle| handle.text());
            return Ok(json!({ "ok": true, "page": page, "doc": doc, "text": text }));
        }
        let handle = inner.hold(&doc, || Ok(Note::empty())).map_err(failure)?;
        inner
            .state()
            .pending
            .insert(doc.clone(), vec![remote.clone()]);
        let arrive = async {
            inner.node.connect(addr, &doc).await?;
            let mut changes = handle.changes();
            while !handle.is_ready() {
                if changes.changed().await.is_err() {
                    break;
                }
            }
            Ok::<_, PeerError>(())
        };
        match tokio::time::timeout(JOIN_TIMEOUT, arrive).await {
            Ok(Ok(())) if handle.is_ready() => {
                Ok(json!({ "ok": true, "doc": doc, "text": handle.text() }))
            }
            outcome => {
                inner.state().pending.remove(&doc);
                inner.node.close(&doc);
                Err(match outcome {
                    Ok(Err(error)) => failure(error),
                    _ => failure(
                        "the other device did not answer; is it running and sharing this page?",
                    ),
                })
            }
        }
    }

    /// Makes this device a space of its own unless it is in one.
    fn start_space(&self) -> Result<(), Value> {
        let inner = &self.inner;
        if inner.list().is_none() {
            let id = random_name();
            inner.hold(&id, || Note::seeded(&id, "")).map_err(failure)?;
            inner.state().space = Some(Space {
                id,
                remotes: Vec::new(),
                gone: Vec::new(),
            });
            inner.store_space().map_err(failure)?;
            inner.announce().map_err(failure)?;
            let person = inner.state().settings.person.clone();
            if let (Some(name), Some((_, list))) = (person, inner.list()) {
                list.put_entry(PERSON_ENTRY, &name).map_err(failure)?;
            }
        }
        Ok(())
    }

    /// Uses a pairing code: asks the device that showed it to be let in.
    /// Answers with the number to compare; `pair-done` tells the outcome.
    async fn ask_in(&self, code: &str, name: &str) -> Result<Value, Value> {
        let inner = &self.inner;
        let (remote, token) = code
            .trim()
            .strip_prefix(pair::PREFIX)
            .and_then(parse_code)
            .ok_or_else(|| failure("that is not a pairing code"))?;
        let addr = parse_remote(&remote).ok_or_else(|| failure("bad device address"))?;
        if addr.id == inner.node.id() {
            return Err(failure("that code is from this device"));
        }
        if !inner.own_devices().is_empty() {
            return Err(failure("this device is already paired with other devices"));
        }
        let ask = pair::ask(inner.node.endpoint(), addr, &token, name);
        let waiting = tokio::time::timeout(JOIN_TIMEOUT, ask)
            .await
            .map_err(|_| failure("the other device did not answer; is it showing this code?"))?
            .map_err(failure)?;
        let number = waiting.number.clone();
        let hub = self.clone();
        let name = name.to_owned();
        let task = tokio::spawn(async move {
            let outcome = waiting.outcome().await;
            // Let in or not: there is nothing left to call off.
            lock(&hub.inner.asking).take();
            let outcome = match outcome {
                Ok(space) if plain_name(&space) => hub.enter(&remote, space).await,
                Ok(_) => Err(failure("the other device sent a bad answer")),
                Err(error) => Err(failure(error)),
            };
            let done = match outcome.and_then(|()| hub.inner.call_self(&name).map_err(failure)) {
                Ok(()) => json!({ "event": "pair-done", "ok": true }),
                Err(error) => json!({ "event": "pair-done", "ok": false, "error": error["error"] }),
            };
            hub.inner.emit(done);
        });
        if let Some(earlier) = lock(&inner.asking).replace(task.abort_handle()) {
            earlier.abort();
        }
        Ok(json!({ "ok": true, "number": number }))
    }

    /// Moves this device into the space `id`, which the device `remote` is
    /// in.
    async fn enter(&self, remote: &str, id: String) -> Result<(), Value> {
        let inner = &self.inner;
        let addr = parse_remote(remote).ok_or_else(|| failure("bad device address"))?;
        if let Some((space, _)) = inner.list() {
            if space.id == id {
                return Ok(());
            }
            if !inner.own_devices().is_empty() {
                return Err(failure("this device is already paired with other devices"));
            }
            // A space this device started and nobody joined: leave it. Its
            // pages are put on the new list by the app.
            let personal: Vec<(String, String)> = inner
                .state()
                .pages
                .iter()
                .filter(|(_, binding)| binding.personal)
                .map(|(page, binding)| (page.clone(), binding.doc.clone()))
                .collect();
            for (page, doc) in personal {
                inner.state().pages.remove(&page);
                inner.node.close(&doc);
            }
            for (doc, _) in inner.entries() {
                inner.node.close(&doc);
            }
            inner.node.close(&space.id);
            inner.state().space = None;
            inner.store_pages().map_err(failure)?;
        }
        let list = inner.hold(&id, || Note::seeded(&id, "")).map_err(failure)?;
        inner.state().space = Some(Space {
            id: id.clone(),
            remotes: vec![remote.to_owned()],
            gone: Vec::new(),
        });
        let me = format!("{DEVICE_ENTRY}{}", inner.node.id());
        let arrive = async {
            inner.node.connect(addr, &id).await?;
            let mut changes = list.changes();
            // The list has arrived once it names a device other than this.
            while !list
                .entries()
                .iter()
                .any(|(key, _)| key.starts_with(DEVICE_ENTRY) && *key != me)
            {
                if changes.changed().await.is_err() {
                    break;
                }
            }
            Ok::<_, PeerError>(())
        };
        match tokio::time::timeout(JOIN_TIMEOUT, arrive).await {
            Ok(Ok(())) => {
                inner.store_space().map_err(failure)?;
                inner.announce().map_err(failure)?;
                inner.scan();
                Ok(())
            }
            outcome => {
                inner.state().space = None;
                inner.node.close(&id);
                let _ = std::fs::remove_file(inner.doc_path(&id));
                Err(match outcome {
                    Ok(Err(error)) => failure(error),
                    _ => failure(
                        "the other device did not answer; is it running and showing this code?",
                    ),
                })
            }
        }
    }

    /// Puts a page the app holds on the space's list.
    fn add(&self, request: &Value) -> Result<Value, Value> {
        let inner = &self.inner;
        let page = text_field(request, "page")?;
        let kind = text_field(request, "kind")?;
        let source = text_field(request, "source")?;
        let seed = request.get("seed").and_then(Value::as_str).unwrap_or("");
        let date = request.get("date").and_then(Value::as_str);
        let (space, list) = inner
            .list()
            .ok_or_else(|| failure("this device is not paired"))?;
        let journal = kind == "journal";
        if let Some((binding, handle)) = inner.bound(page).filter(|(binding, _)| {
            // A journal day that was shared by code before journals became
            // personal is not kept as a shared page: it becomes that day in
            // the journal like any other, below.
            binding.personal || !journal
        }) {
            if binding.personal {
                return Ok(with_own(inner.describe(&binding, &handle)));
            }
            // A page already shared by code joins the list as it is. Other
            // devices cannot start it themselves; they receive it.
            let entry = Entry {
                kind: "page".to_owned(),
                received: true,
                ..Entry::default()
            };
            self.list_entry(&list, &binding.doc, &entry)?;
            return self
                .bind_personal(page, &binding.doc, &handle)
                .map(with_own)
                .map_err(failure);
        }
        if journal && let Some(shared) = inner.state().pages.remove(page) {
            inner.node.close(&shared.doc);
        }
        let (doc, entry) = match (kind, date) {
            ("journal", Some(date)) if is_day(date) => (
                format!("{}-j-{date}", space.id),
                Entry {
                    kind: "journal".to_owned(),
                    date: Some(date.to_owned()),
                    seed: seed.to_owned(),
                    ..Entry::default()
                },
            ),
            ("page", _) => (
                random_name(),
                Entry {
                    kind: "page".to_owned(),
                    ..Entry::default()
                },
            ),
            _ => return Err(failure("a page is `page`, or `journal` with its `date`")),
        };
        // What another device put on the list first decides how the note
        // starts; this device's seed is only for a note nobody listed yet.
        let entry = inner.entry(&doc).unwrap_or(entry);
        let was_here = inner.page_of(&doc).is_some();
        let handle = inner.hold_listed(&doc, &entry).map_err(failure)?;
        self.list_entry(&list, &doc, &entry)?;
        if was_here || entry.received {
            // The note had a page on this device before (the app lost it):
            // the note is the truth, the app's text an old copy of it.
            return self
                .bind_personal(page, &doc, &handle)
                .map(with_own)
                .map_err(failure);
        }
        // First meeting. The app's text is an edit of the text the note
        // started from, so it is added to whatever other devices wrote.
        let start = Note::seed_version(&doc, &entry.seed).map_err(failure)?;
        let (spliced, _) = match handle.replace_from(&start, source) {
            Err(PeerError::Note(NoteError::UnknownVersion)) => {
                // The note here started from another seed. Every seeded
                // note shares its empty beginning.
                let empty = Note::seed_version(&doc, "").map_err(failure)?;
                handle.replace_from(&empty, source)
            }
            other => other,
        }
        .map_err(failure)?;
        let mut answer = self.bind_personal(page, &doc, &handle).map_err(failure)?;
        answer["own"] = Value::String(version_text(&spliced.own));
        Ok(answer)
    }

    fn list_entry(&self, list: &Handle, doc: &str, entry: &Entry) -> Result<(), Value> {
        if self.inner.entry(doc).is_none() {
            let value = serde_json::to_string(entry).map_err(failure)?;
            list.put_entry(&format!("{PAGE_ENTRY}{doc}"), &value)
                .map_err(failure)?;
        }
        Ok(())
    }

    /// Gives `page` to a note on the list, taking it from any page that had
    /// it before.
    fn bind_personal(&self, page: &str, doc: &str, handle: &Handle) -> Result<Value, HubError> {
        let remotes = {
            let mut state = self.inner.state();
            let previous: Vec<String> = state
                .pages
                .iter()
                .filter(|(_, binding)| binding.doc == doc)
                .map(|(page, _)| page.clone())
                .collect();
            let mut remotes = Vec::new();
            for page in previous {
                if let Some(binding) = state.pages.remove(&page) {
                    remotes = binding.remotes;
                }
            }
            remotes
        };
        let binding = Binding {
            doc: doc.to_owned(),
            remotes,
            personal: true,
        };
        self.bind(page, binding, handle)
    }

    fn bind(&self, page: &str, binding: Binding, handle: &Handle) -> Result<Value, HubError> {
        let inner = &self.inner;
        inner.store_doc(&binding.doc, handle);
        inner.state().pages.insert(page.to_owned(), binding.clone());
        inner.store_pages()?;
        Ok(inner.describe(&binding, handle))
    }

    /// Stores every held note now. Call before the app exits.
    pub fn flush(&self) {
        for doc in self.inner.node.names() {
            if let Some(handle) = self.inner.node.get(&doc) {
                self.inner.store_doc(&doc, &handle);
            }
        }
    }

    async fn settings_changed(&self) -> Result<Value, Value> {
        let inner = &self.inner;
        inner.store_settings().map_err(failure)?;
        let Settings { offline, relay, .. } = inner.state().settings.clone();
        inner.node.configure(offline, relay).await;
        if !offline {
            inner.relink.notify_one();
        }
        Ok(inner.summary())
    }

    /// Tells the node that its connections may be dead, as after a
    /// suspended app returns, so that it looks for the devices again at once.
    pub async fn network_changed(&self) {
        self.inner.node.endpoint().network_change().await;
        self.inner.look_again.notify_one();
    }

    /// Stores everything and closes the endpoint.
    pub async fn shutdown(self) {
        self.flush();
        if let Ok(mut tasks) = self.inner.tasks.lock() {
            for task in tasks.drain(..) {
                task.abort();
            }
        }
        self.inner.node.clone().shutdown().await;
    }
}

fn version_failure(error: PeerError) -> Value {
    match error {
        PeerError::Note(NoteError::UnknownVersion) => failure("unknown-version"),
        other => failure(other),
    }
}

fn edit_answer(spliced: &crate::note::Spliced, text: String) -> Value {
    let mut answer = json!({
        "ok": true,
        "own": version_text(&spliced.own),
        "version": version_text(&spliced.heads),
    });
    if spliced.own != spliced.heads {
        answer["text"] = Value::String(text);
    }
    answer
}

/// For a page whose text the app already has as the note has it: the app's
/// text stands for the note's version.
fn with_own(mut answer: Value) -> Value {
    answer["own"] = answer["version"].clone();
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "inkeri-live-{name}-{}",
            automerge::ActorId::random().to_hex_string()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    async fn ask(hub: &Hub, request: Value) -> Value {
        let answer = hub.handle(&request).await;
        assert_eq!(answer["ok"], true, "{request} -> {answer}");
        answer
    }

    async fn text_of(hub: &Hub, page: &str) -> String {
        ask(hub, json!({ "op": "open", "page": page })).await["text"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    async fn settle(hubs: &[(&Hub, &str)], expected: &str) {
        let wait = async {
            loop {
                let mut all = true;
                for (hub, page) in hubs {
                    all &= text_of(hub, page).await == expected;
                }
                if all {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .is_err()
        {
            let mut texts = Vec::new();
            for (hub, page) in hubs {
                texts.push(text_of(hub, page).await);
            }
            panic!("did not converge on {expected:?}: {texts:?}");
        }
    }

    /// Shares a page from `a` and joins it on `b` as page `theirs`.
    async fn share_and_join(a: &Hub, b: &Hub, source: &str) {
        let shared = ask(
            a,
            json!({ "op": "share", "page": "mine", "source": source }),
        )
        .await;
        let code = shared["code"].as_str().unwrap().to_owned();
        let joined = ask(b, json!({ "op": "join", "code": code })).await;
        assert_eq!(joined["text"], source);
        let doc = joined["doc"].as_str().unwrap().to_owned();
        ask(b, json!({ "op": "bind", "page": "theirs", "doc": doc })).await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_shared_page_is_edited_live_from_both_devices() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        share_and_join(&a, &b, "* One\nbody\n").await;

        // b types at the end of the heading.
        let opened = ask(&b, json!({ "op": "open", "page": "theirs" })).await;
        let edit = ask(
            &b,
            json!({
                "op": "edit", "page": "theirs", "base": opened["version"],
                "start": 5, "delete": 0, "insert": " edited",
            }),
        )
        .await;
        assert_eq!(edit["own"], edit["version"]);
        assert!(edit.get("text").is_none());
        settle(&[(&a, "mine"), (&b, "theirs")], "* One edited\nbody\n").await;

        // a's editor is told, and both devices count one peer.
        let peers = ask(&a, json!({ "op": "open", "page": "mine" })).await["peers"].clone();
        assert_eq!(peers, 1);
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn typing_on_an_older_text_keeps_what_the_other_device_added() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        share_and_join(&a, &b, "* One\nbody\n").await;
        let mut events = a.events();
        let stale = ask(&a, json!({ "op": "open", "page": "mine" })).await;

        let theirs = ask(&b, json!({ "op": "open", "page": "theirs" })).await;
        ask(
            &b,
            json!({
                "op": "edit", "page": "theirs", "base": theirs["version"],
                "start": 11, "delete": 0, "insert": "* Two from b\n",
            }),
        )
        .await;
        settle(&[(&a, "mine")], "* One\nbody\n* Two from b\n").await;
        let event = next_change(&mut events).await;
        assert_eq!(event["page"], "mine");

        // a's editor has not shown that yet and types into its older text.
        let edit = ask(
            &a,
            json!({
                "op": "edit", "page": "mine", "base": stale["version"],
                "start": 2, "delete": 0, "insert": "DONE ",
            }),
        )
        .await;
        assert_ne!(edit["own"], edit["version"]);
        assert_eq!(edit["text"], "* DONE One\nbody\n* Two from b\n");
        settle(
            &[(&a, "mine"), (&b, "theirs")],
            "* DONE One\nbody\n* Two from b\n",
        )
        .await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn shared_pages_survive_a_restart_and_reconnect_by_themselves() {
        let a_directory = scratch("a");
        let b_directory = scratch("b");
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        share_and_join(&a, &b, "* One\n").await;
        b.shutdown().await;

        // a edits while b is away.
        let opened = ask(&a, json!({ "op": "open", "page": "mine" })).await;
        ask(
            &a,
            json!({
                "op": "edit", "page": "mine", "base": opened["version"],
                "start": 6, "delete": 0, "insert": "while away\n",
            }),
        )
        .await;

        // b comes back knowing its page and the device it came from. a keeps
        // its address across b's restart, so b finds it again.
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        assert_eq!(text_of(&b, "theirs").await, "* One\n");
        settle(&[(&a, "mine"), (&b, "theirs")], "* One\nwhile away\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }

    /// The next "changed" event. Others, such as how far syncing got, may
    /// come at any time.
    async fn next_change(events: &mut broadcast::Receiver<Value>) -> Value {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["event"] == "changed" {
                    return event;
                }
            }
        })
        .await
        .expect("a change is announced")
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_device_gets_every_one_of_hundreds_of_pages() {
        // Both devices dial, so the old limit of 100 on each side let 200 by.
        const PAGES: usize = 220;
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        ask(&a, json!({ "op": "space-start" })).await;
        for index in 0..PAGES {
            let page = json!({
                "op": "space-add", "page": format!("p{index}"), "kind": "page",
                "source": format!("* {index}\n"),
            });
            assert_eq!(ask(&a, page).await["ok"], true);
        }
        pair(&a, &b).await;
        let found = listed(&b, "page", PAGES).await;
        let texts = || -> HashSet<String> {
            let text = |doc: &String| b.inner.node.get(doc).map(|note| note.text());
            found.iter().filter_map(text).collect()
        };
        let expected: HashSet<String> = (0..PAGES).map(|index| format!("* {index}\n")).collect();
        let arrived = async {
            while texts() != expected {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(40), arrived)
            .await
            .expect("every page arrives");
        a.shutdown().await;
        b.shutdown().await;
    }

    /// Waits until `hub` sees exactly one other on `page`, as `wanted` says.
    async fn visited(hub: &Hub, page: &str, wanted: impl Fn(&Value) -> bool) -> Value {
        let wait = async {
            loop {
                let pages = ask(hub, json!({ "op": "visitors" })).await["pages"].clone();
                let visitors = pages[page]["visitors"].as_array().cloned();
                if let Some([one]) = visitors.as_deref()
                    && wanted(one)
                {
                    return one.clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .expect("somebody is on the page")
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn people_on_a_shared_page_see_each_others_carets() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        share_and_join(&a, &b, "* One\nbody\n").await;
        let named = ask(&b, json!({ "op": "person-name", "name": " Bo\n" })).await;
        assert_eq!(named["person"], "Bo");
        let mut events = a.events();
        let opened = ask(&b, json!({ "op": "open", "page": "theirs" })).await;
        let here = json!({
            "op": "here", "page": "theirs", "version": opened["version"], "at": 8, "editing": true,
        });
        assert_eq!(ask(&b, here).await["ok"], true);
        let seen = visited(&a, "mine", |one| one["at"] == 8).await;
        assert_eq!(seen["name"], "Bo");
        assert_eq!(seen["own"], false);
        assert_eq!(seen["editing"], true);
        assert_eq!(seen["device"], b.id().to_string());
        assert_eq!(seen["anchor"], Value::Null);
        // What is selected is told from its start to the caret, typing or not.
        let here = json!({
            "op": "here", "page": "theirs", "version": opened["version"],
            "at": 8, "anchor": 2, "editing": false,
        });
        assert_eq!(ask(&b, here).await["ok"], true);
        let seen = visited(&a, "mine", |one| one["anchor"] == 2).await;
        assert_eq!((&seen["at"], &seen["editing"]), (&json!(8), &json!(false)));

        // Text added above moves the caret along, and the app hears of it.
        let opened = ask(&a, json!({ "op": "open", "page": "mine" })).await;
        let edit = json!({
            "op": "edit", "page": "mine", "base": opened["version"],
            "start": 0, "delete": 0, "insert": "New\n",
        });
        let version = ask(&a, edit).await["version"].clone();
        let told = async {
            loop {
                let event = events.recv().await.unwrap();
                let page = &event["pages"]["mine"];
                if event["event"] == "here" && page["version"] == version {
                    return page["visitors"][0]["at"].clone();
                }
            }
        };
        let at = tokio::time::timeout(Duration::from_secs(5), told).await;
        assert_eq!(at.expect("the app is told"), 12);

        ask(&b, json!({ "op": "away" })).await;
        let left = async {
            while ask(&a, json!({ "op": "visitors" })).await["pages"] != json!({}) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), left)
            .await
            .expect("b has left");
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_own_device_on_a_page_is_called_by_its_name() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        ask(&a, json!({ "op": "person-name", "name": "Ann" })).await;
        ask(&a, json!({ "op": "space-start" })).await;
        ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "* One\n" }),
        )
        .await;
        pair(&a, &b).await;
        ask(&b, json!({ "op": "space-name", "name": "Tablet" })).await;
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "* One\n").await;
        let opened = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        let here = json!({ "op": "here", "page": "b1", "version": opened["version"] });
        assert_eq!(ask(&b, here).await["ok"], true);
        let seen = visited(&a, "a1", |one| one["name"] == "Tablet").await;
        assert_eq!(seen["own"], true);
        assert_eq!(seen["at"], Value::Null);
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn every_change_in_a_burst_is_announced() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let shared = ask(
            &a,
            json!({ "op": "share", "page": "p", "source": "* One\n" }),
        )
        .await;
        let mut events = a.events();
        let mut version = shared["version"].clone();
        // Three edits well inside the pause before the note is stored.
        for _ in 0..3 {
            let edit = ask(
                &a,
                json!({
                    "op": "edit", "page": "p", "base": version,
                    "start": 5, "delete": 0, "insert": "!",
                }),
            )
            .await;
            version = edit["version"].clone();
            let event = next_change(&mut events).await;
            assert_eq!(event["version"], version);
        }
        a.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_joined_note_can_move_to_a_new_page() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        share_and_join(&a, &b, "* One\n").await;
        let code = ask(&a, json!({ "op": "open", "page": "mine" })).await["code"].clone();
        // Joining again reports the page it already has, with the text.
        let again = ask(&b, json!({ "op": "join", "code": code })).await;
        assert_eq!(again["page"], "theirs");
        assert_eq!(again["text"], "* One\n");
        // The app made a new page for it.
        let moved = ask(
            &b,
            json!({ "op": "bind", "page": "new", "doc": again["doc"] }),
        )
        .await;
        assert_eq!(moved["text"], "* One\n");
        assert_eq!(
            b.handle(&json!({ "op": "open", "page": "theirs" })).await,
            json!({ "ok": true, "live": false })
        );
        // The moved page still follows the other device.
        let opened = ask(&a, json!({ "op": "open", "page": "mine" })).await;
        ask(
            &a,
            json!({
                "op": "edit", "page": "mine", "base": opened["version"],
                "start": 5, "delete": 0, "insert": " more",
            }),
        )
        .await;
        settle(&[(&b, "new")], "* One more\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn requests_that_cannot_be_done_are_refused() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let answer = a.handle(&json!({ "op": "open", "page": "none" })).await;
        assert_eq!(answer, json!({ "ok": true, "live": false }));
        for request in [
            json!({ "op": "join", "code": "nonsense" }),
            json!({ "op": "bind", "page": "p", "doc": "abc" }),
            json!({ "op": "edit", "page": "p", "base": "", "start": 0, "delete": 0, "insert": "" }),
            json!({ "op": "what" }),
            json!({}),
        ] {
            let answer = a.handle(&request).await;
            assert_eq!(answer["ok"], false, "{request} -> {answer}");
        }
        let shared = ask(
            &a,
            json!({ "op": "share", "page": "p", "source": "* One\n" }),
        )
        .await;
        // An edit based on a version this note never had.
        let mut other = Note::create("* Other\n").unwrap();
        let foreign = version_text(&other.heads());
        let answer = a
            .handle(&json!({
                "op": "edit", "page": "p", "base": foreign,
                "start": 0, "delete": 0, "insert": "x",
            }))
            .await;
        assert_eq!(answer["error"], "unknown-version");
        // A device cannot join its own page.
        let answer = a
            .handle(&json!({ "op": "join", "code": shared["code"] }))
            .await;
        assert_eq!(answer["ok"], false);
        // Stopping makes the page ordinary again.
        ask(&a, json!({ "op": "stop", "page": "p" })).await;
        assert_eq!(
            a.handle(&json!({ "op": "open", "page": "p" })).await,
            json!({ "ok": true, "live": false })
        );
        a.shutdown().await;
    }

    const SEED: &str = "#+TITLE: Monday, November 30\n\n";

    /// The next event of that name.
    async fn event(events: &mut broadcast::Receiver<Value>, name: &str) -> Value {
        let wait = async {
            loop {
                if let Ok(event) = events.recv().await
                    && event["event"] == name
                {
                    return event;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(15), wait)
            .await
            .unwrap_or_else(|_| panic!("no {name} event"))
    }

    /// `b` asks `a` to be let in, and the person on `a` answers.
    async fn knock(a: &Hub, b: &Hub, allow: bool) -> Value {
        let mut on_a = a.events();
        let mut on_b = b.events();
        let offer = ask(a, json!({ "op": "pair-offer", "name": "Desk" })).await;
        let asked = ask(
            b,
            json!({ "op": "pair-join", "code": offer["code"], "name": "Pocket" }),
        )
        .await;
        let shown = event(&mut on_a, "pair-ask").await;
        assert_eq!(shown["name"], "Pocket");
        assert_eq!(shown["number"], asked["number"], "both show one number");
        assert_eq!(shown["device"], b.id().to_string());
        ask(
            a,
            json!({ "op": "pair-answer", "device": shown["device"], "allow": allow }),
        )
        .await;
        event(&mut on_b, "pair-done").await
    }

    async fn pair(a: &Hub, b: &Hub) {
        let done = knock(a, b, true).await;
        assert_eq!(done["ok"], true, "{done}");
        assert_eq!(ask(b, json!({ "op": "space" })).await["paired"], true);
    }

    fn docs(summary: &Value, kind: &str) -> Vec<String> {
        summary["pages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|page| page["kind"] == kind)
            .map(|page| page["doc"].as_str().unwrap().to_owned())
            .collect()
    }

    /// Waits until the hub's list has `count` pages of `kind`.
    async fn listed(hub: &Hub, kind: &str, count: usize) -> Vec<String> {
        let wait = async {
            loop {
                let found = docs(&ask(hub, json!({ "op": "space" })).await, kind);
                if found.len() == count {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .unwrap_or_else(|_| panic!("the list never had {count} {kind} entries"))
    }

    async fn doc_text(hub: &Hub, doc: &str, expected: &str) {
        let wait = async {
            loop {
                let answer = hub.handle(&json!({ "op": "space-text", "doc": doc })).await;
                if answer["text"] == expected {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .is_err()
        {
            let answer = hub.handle(&json!({ "op": "space-text", "doc": doc })).await;
            panic!("{doc} never read {expected:?}: {answer}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn paired_devices_sync_every_page_without_sharing_each() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        assert_eq!(ask(&a, json!({ "op": "space" })).await["paired"], false);
        // a has a page before pairing; the app puts it on the list.
        ask(&a, json!({ "op": "space-start" })).await;
        let added = ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "#+TITLE: Plans\n" }),
        )
        .await;
        assert_eq!(added["personal"], true);
        assert_eq!(added["own"], added["version"]);
        let mut events = b.events();
        pair(&a, &b).await;

        // b learns of the page and gets its text with no further step.
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "#+TITLE: Plans\n").await;
        let mut announced = false;
        while let Ok(Ok(event)) = tokio::time::timeout(Duration::from_secs(2), events.recv()).await
        {
            if event["event"] == "space-page" && event["doc"] == found[0].as_str() {
                announced = true;
                break;
            }
        }
        assert!(announced, "b's app is told a note arrived");
        let adopted = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        assert_eq!(adopted["text"], "#+TITLE: Plans\n");

        // Edits travel both ways through the ordinary editor requests.
        ask(
            &b,
            json!({
                "op": "edit", "page": "b1", "base": adopted["version"],
                "start": 15, "delete": 0, "insert": "* From b\n",
            }),
        )
        .await;
        settle(&[(&a, "a1"), (&b, "b1")], "#+TITLE: Plans\n* From b\n").await;

        // A page made on b after pairing reaches a the same way.
        ask(
            &b,
            json!({ "op": "space-add", "page": "b2", "kind": "page", "source": "#+TITLE: Later\n" }),
        )
        .await;
        let found = listed(&a, "page", 2).await;
        let later = found
            .iter()
            .find(|doc| !ask_blocking_page(&a, doc))
            .cloned()
            .expect("one page has no page on a yet");
        doc_text(&a, &later, "#+TITLE: Later\n").await;

        let summary = ask(&a, json!({ "op": "space" })).await;
        assert_eq!(summary["devices"], 1);
        a.shutdown().await;
        b.shutdown().await;
    }

    /// Waits until how syncing is going is as `wanted` says.
    async fn sync_is(hub: &Hub, what: &str, wanted: impl Fn(&Value) -> bool) -> Value {
        let mut last = Value::Null;
        for _ in 0..1000 {
            last = ask(hub, json!({ "op": "space" })).await;
            if wanted(&last["sync"]) {
                return last;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never {what}: {last}");
    }

    fn synced(sync: &Value) -> bool {
        sync["reach"] == 1 && sync["waiting"] == 0
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn working_offline_stops_syncing_until_told_otherwise() {
        let (at_a, at_b) = (scratch("a"), scratch("b"));
        let a = Hub::start(&at_a, Reach::Direct).await.unwrap();
        let b = Hub::start(&at_b, Reach::Direct).await.unwrap();
        let alone = ask(&a, json!({ "op": "space" })).await;
        assert_eq!(alone["sync"]["reach"], 0);
        ask(&a, json!({ "op": "space-start" })).await;
        let add = json!({ "op": "space-add", "page": "one", "kind": "page", "source": "* One\n" });
        ask(&a, add).await;
        pair(&a, &b).await;
        sync_is(&a, "synced", synced).await;
        sync_is(&b, "synced", synced).await;
        let doc = listed(&b, "page", 1).await.remove(0);
        doc_text(&b, &doc, "* One\n").await;
        // Long enough for the device to be noticed.
        tokio::time::sleep(REPORT_DELAY * 3).await;

        let mut events = a.events();
        let off = ask(&a, json!({ "op": "sync-offline", "offline": true })).await;
        assert_eq!(off["sync"]["offline"], true);
        assert_eq!(event(&mut events, "sync").await["sync"]["offline"], true);
        sync_is(&a, "apart", |sync| sync["reach"] == 0).await;
        sync_is(&b, "apart", |sync| sync["reach"] == 0).await;
        let left = ask(&b, json!({ "op": "space" })).await;
        assert!(left["others"][0]["seen"].as_u64().unwrap() > 1_600_000_000);
        let edit = json!({
            "op": "edit", "page": "one", "base": ask(&a, json!({ "op": "open", "page": "one" })).await["version"],
            "start": 6, "delete": 0, "insert": "offline\n",
        });
        ask(&a, edit).await;
        // Nor does pairing go on behind its back.
        let offer = json!({ "op": "pair-offer", "name": "A" });
        assert_eq!(a.handle(&offer).await["ok"], false);
        // The other device keeps trying: longer than it waits between tries.
        tokio::time::sleep(RETRY + Duration::from_millis(500)).await;
        doc_text(&b, &doc, "* One\n").await;

        // It stays that way over a restart.
        a.shutdown().await;
        let a = Hub::start(&at_a, Reach::Direct).await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let still = ask(&a, json!({ "op": "space" })).await;
        assert_eq!(still["sync"]["offline"], true);
        assert_eq!(still["sync"]["reach"], 0);

        ask(&a, json!({ "op": "sync-offline", "offline": false })).await;
        ask(&a, json!({ "op": "sync-now" })).await;
        doc_text(&b, &doc, "* One\noffline\n").await;
        sync_is(&a, "synced again", synced).await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_always_on_peer_counts_once_it_has_everything() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let keeper = crate::blind::Keeper::start(scratch("keeper"), Reach::Direct, None)
            .await
            .unwrap();
        ask(&a, json!({ "op": "space-start" })).await;
        ask(&a, json!({ "op": "space-peer-add", "code": keeper.code() })).await;
        let add = json!({ "op": "space-add", "page": "one", "kind": "page", "source": "* One\n" });
        let added = ask(&a, add).await;
        sync_is(&a, "kept", synced).await;
        ask(
            &a,
            json!({ "op": "edit", "page": "one", "base": added["version"], "start": 0, "delete": 0, "insert": "x" }),
        )
        .await;
        // It is left there a moment later, and not called synced before.
        let just = ask(&a, json!({ "op": "space" })).await;
        assert_eq!(just["sync"]["waiting"], 1);
        sync_is(&a, "kept again", synced).await;
        a.shutdown().await;
        keeper.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_relay_is_checked_and_remembered() {
        let at = scratch("a");
        let a = Hub::start(&at, Reach::Direct).await.unwrap();
        let set = |address: &str| json!({ "op": "sync-relay", "address": address });
        for bad in [
            "not a host",
            "ftp://relay.example.com",
            "https://me@relay.example.com",
            "https://",
        ] {
            assert_eq!(a.handle(&set(bad)).await["ok"], false, "{bad}");
        }
        let own = ask(&a, set(" relay.example.com ")).await["sync"]["relay"]["own"].clone();
        assert!(
            own.as_str()
                .unwrap()
                .starts_with("https://relay.example.com"),
            "{own}"
        );
        a.shutdown().await;
        let a = Hub::start(&at, Reach::Direct).await.unwrap();
        assert_eq!(
            ask(&a, json!({ "op": "space" })).await["sync"]["relay"]["own"],
            own
        );
        assert_eq!(ask(&a, set("")).await["sync"]["relay"]["own"], Value::Null);
        a.shutdown().await;
    }

    /// `cargo test -p inkeri-p2p nearby -- --ignored`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs multicast"]
    async fn devices_that_both_moved_find_each_other_nearby() {
        let (at_a, at_b) = (scratch("a"), scratch("b"));
        let a = Hub::start(&at_a, Reach::Direct).await.unwrap();
        let b = Hub::start(&at_b, Reach::Direct).await.unwrap();
        ask(&a, json!({ "op": "space-start" })).await;
        pair(&a, &b).await;
        sync_is(&a, "synced", synced).await;
        // Without a relay, neither knows the other's new port after this.
        a.shutdown().await;
        b.shutdown().await;
        let a = Hub::start(&at_a, Reach::Direct).await.unwrap();
        let b = Hub::start(&at_b, Reach::Direct).await.unwrap();
        tokio::time::sleep(RETRY * 2).await;
        let apart = ask(&a, json!({ "op": "space" })).await;
        assert_eq!(apart["sync"]["reach"], 0);
        a.look_nearby();
        b.look_nearby();
        sync_is(&a, "found", synced).await;
        sync_is(&b, "found", synced).await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn folders_made_by_hand_are_on_every_device_until_deleted() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let alone = json!({ "op": "space-folders", "set": { "Work": true } });
        assert_eq!(a.handle(&alone).await["ok"], false);
        ask(&a, json!({ "op": "space-start" })).await;
        let made = ask(
            &a,
            json!({ "op": "space-folders", "set": { "Work": true, "Work/Old plans": true } }),
        )
        .await;
        assert_eq!(
            made["folders"],
            json!({ "Work": true, "Work/Old plans": true })
        );
        pair(&a, &b).await;
        let shows = async |hub: &Hub, expected: Value| {
            for _ in 0..500 {
                if ask(hub, json!({ "op": "space" })).await["folders"] == expected {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("the folders never were {expected}");
        };
        shows(&b, json!({ "Work": true, "Work/Old plans": true })).await;

        // Deleted on one, and known to have been on the other.
        ask(
            &b,
            json!({ "op": "space-folders", "set": { "Work/Old plans": false } }),
        )
        .await;
        shows(&a, json!({ "Work": true, "Work/Old plans": false })).await;

        for bad in ["", "/Work", "Work//Plans", " Work", "Wo\nrk"] {
            let answer = a
                .handle(&json!({ "op": "space-folders", "set": { bad: true } }))
                .await;
            assert_eq!(answer["ok"], false, "{bad:?}");
        }
        a.shutdown().await;
        b.shutdown().await;
    }

    /// Whether `doc` already has a page on this device.
    fn ask_blocking_page(hub: &Hub, doc: &str) -> bool {
        hub.inner.page_of(doc).is_some()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_journal_day_written_on_both_devices_becomes_one_page_with_both() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        ask(&a, json!({ "op": "space-start" })).await;
        let day = json!({
            "op": "space-add", "page": "a-day", "kind": "journal", "date": "2026-11-30",
            "seed": SEED, "source": format!("{SEED}* Written on a\n"),
        });
        let on_a = ask(&a, day).await;
        assert_eq!(on_a["kind"], "journal");
        // A journal belongs to its person: there is no code to hand out.
        assert_eq!(on_a["code"], Value::Null);

        // b wrote the same day before it was paired.
        pair(&a, &b).await;
        let found = listed(&b, "journal", 1).await;
        doc_text(&b, &found[0], &format!("{SEED}* Written on a\n")).await;
        let on_b = ask(
            &b,
            json!({
                "op": "space-add", "page": "b-day", "kind": "journal", "date": "2026-11-30",
                "seed": SEED, "source": format!("{SEED}* Written on b\n"),
            }),
        )
        .await;
        // One page, one title, both texts; and b's own text has a version
        // of its own, so an editor holding it can go on typing.
        let merged = on_b["text"].as_str().unwrap().to_owned();
        assert_eq!(merged.matches("#+TITLE").count(), 1, "{merged:?}");
        assert!(merged.contains("* Written on a\n") && merged.contains("* Written on b\n"));
        assert_ne!(on_b["own"], on_b["version"]);
        settle(&[(&a, "a-day"), (&b, "b-day")], &merged).await;
        // Still one journal entry on the list, not two.
        assert_eq!(listed(&a, "journal", 1).await, found);

        // The same day added again under a new page id (the app lost its
        // page) takes the note as it is and adds nothing twice.
        let again = ask(
            &b,
            json!({
                "op": "space-add", "page": "b-day-2", "kind": "journal", "date": "2026-11-30",
                "seed": SEED, "source": format!("{SEED}* Written on b\n"),
            }),
        )
        .await;
        assert_eq!(again["text"], merged.as_str());
        assert_eq!(
            b.handle(&json!({ "op": "open", "page": "b-day" })).await,
            json!({ "ok": true, "live": false })
        );
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_day_both_devices_start_while_apart_merges_when_they_meet() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        b.shutdown().await;
        // A new day; each device writes it without having the other's.
        ask(
            &a,
            json!({
                "op": "space-add", "page": "a-day", "kind": "journal", "date": "2026-12-01",
                "seed": SEED, "source": format!("{SEED}* Morning on a\n"),
            }),
        )
        .await;
        // b comes back and writes its day at once, before or while the two
        // sync. (Without a relay a restarted device has a new address, so
        // only one side restarts here; two notes started fully apart are
        // covered by the note tests.)
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        ask(
            &b,
            json!({
                "op": "space-add", "page": "b-day", "kind": "journal", "date": "2026-12-01",
                "seed": SEED, "source": format!("{SEED}* Evening on b\n"),
            }),
        )
        .await;
        let wait = async {
            loop {
                let text = text_of(&a, "a-day").await;
                if text.contains("* Morning on a\n")
                    && text.contains("* Evening on b\n")
                    && text == text_of(&b, "b-day").await
                {
                    return text;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        let text = tokio::time::timeout(Duration::from_secs(20), wait)
            .await
            .expect("both devices end with one day holding both texts");
        assert_eq!(text.matches("#+TITLE").count(), 1, "{text:?}");
        assert_eq!(listed(&a, "journal", 1).await.len(), 1);
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_third_device_pairs_through_any_paired_device() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let c = Hub::start(scratch("c"), Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "#+TITLE: Plans\n" }),
        )
        .await;
        // c uses b's code, not a's.
        pair(&b, &c).await;
        let found = listed(&c, "page", 1).await;
        doc_text(&c, &found[0], "#+TITLE: Plans\n").await;
        // Every device comes to know the other two.
        let wait = async {
            for hub in [&a, &b, &c] {
                while ask(hub, json!({ "op": "space" })).await["devices"] != 2 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("all three know each other");
        a.shutdown().await;
        b.shutdown().await;
        c.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_change_made_outside_the_editor_is_merged_by_version() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        let added = ask(
            &a,
            json!({
                "op": "space-add", "page": "a1", "kind": "page",
                "source": "* TODO One\n* TODO Two\n",
            }),
        )
        .await;
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "* TODO One\n* TODO Two\n").await;
        let adopted = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        // b's agenda marks the second task done while a, not yet told,
        // marks the first on the text it had.
        ask(
            &b,
            json!({
                "op": "space-put", "page": "b1", "base": adopted["version"],
                "source": "* TODO One\n* DONE Two\n",
            }),
        )
        .await;
        settle(&[(&a, "a1")], "* TODO One\n* DONE Two\n").await;
        let put = ask(
            &a,
            json!({
                "op": "space-put", "page": "a1", "base": added["version"],
                "source": "* DONE One\n* TODO Two\n",
            }),
        )
        .await;
        assert_eq!(put["text"], "* DONE One\n* DONE Two\n");
        settle(&[(&a, "a1"), (&b, "b1")], "* DONE One\n* DONE Two\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pairing_rules() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let c = Hub::start(scratch("c"), Reach::Direct).await.unwrap();
        // Not paired: nothing can be put on a list.
        let answer = a
            .handle(&json!({ "op": "space-add", "page": "p", "kind": "page", "source": "" }))
            .await;
        assert_eq!(answer["ok"], false);
        ask(&a, json!({ "op": "space-start" })).await;
        let space = a.inner.list().unwrap().0.id;
        let started = ask(&a, json!({ "op": "pair-offer", "name": "a" })).await;
        // Starting again changes nothing.
        assert_eq!(a.inner.list().unwrap().0.id, space);
        // The secret is not in anything the app is told.
        let summary = ask(&a, json!({ "op": "space" })).await;
        assert!(!format!("{started}{summary}").contains(&space));
        // A device cannot pair with itself, and a journal needs its day.
        for request in [
            json!({ "op": "pair-join", "code": started["code"], "name": "a" }),
            json!({ "op": "pair-join", "code": "nonsense", "name": "a" }),
            json!({ "op": "pair-answer", "device": b.id().to_string(), "allow": true }),
            json!({ "op": "space-add", "page": "p", "kind": "journal", "source": "" }),
            json!({ "op": "space-add", "page": "p", "kind": "journal", "date": "../x", "source": "" }),
            json!({ "op": "space-adopt", "page": "p", "doc": "unknown" }),
            json!({ "op": "space-text", "doc": "unknown" }),
        ] {
            let answer = a.handle(&request).await;
            assert_eq!(answer["ok"], false, "{request} -> {answer}");
        }
        // A page that syncs with one's own devices is not "stopped".
        ask(
            &a,
            json!({ "op": "space-add", "page": "p", "kind": "page", "source": "* One\n" }),
        )
        .await;
        assert_eq!(
            a.handle(&json!({ "op": "stop", "page": "p" })).await["ok"],
            false
        );

        // b started a space of its own, alone, with a page; it can still
        // join a's. Its page comes off its old list for the app to add.
        ask(&b, json!({ "op": "space-start" })).await;
        ask(
            &b,
            json!({ "op": "space-add", "page": "q", "kind": "page", "source": "* Mine\n" }),
        )
        .await;
        pair(&a, &b).await;
        assert_eq!(
            b.handle(&json!({ "op": "open", "page": "q" })).await,
            json!({ "ok": true, "live": false })
        );
        assert_eq!(listed(&b, "page", 1).await.len(), 1);
        // Once paired with another device, a different space is refused.
        let other = ask(&c, json!({ "op": "pair-offer", "name": "c" })).await;
        let answer = b
            .handle(&json!({ "op": "pair-join", "code": other["code"], "name": "b" }))
            .await;
        assert_eq!(answer["ok"], false);
        a.shutdown().await;
        b.shutdown().await;
        c.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_device_gets_in_only_when_the_person_says_so() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let c = Hub::start(scratch("c"), Reach::Direct).await.unwrap();
        let done = knock(&a, &b, false).await;
        assert_eq!(done["ok"], false);
        assert_eq!(ask(&b, json!({ "op": "space" })).await["paired"], false);
        assert_eq!(ask(&a, json!({ "op": "space" })).await["devices"], 0);

        // A code works for the first device that uses it and no other.
        let offer = ask(&a, json!({ "op": "pair-offer", "name": "Desk" })).await;
        let mut on_a = a.events();
        let join = json!({ "op": "pair-join", "code": offer["code"], "name": "x" });
        ask(&b, join.clone()).await;
        assert_eq!(c.handle(&join).await["ok"], false);

        // A device that stops waiting is not let in afterwards.
        ask(&b, json!({ "op": "pair-leave" })).await;
        let gone = event(&mut on_a, "pair-gone").await;
        let late = json!({ "op": "pair-answer", "device": gone["device"], "allow": true });
        assert_eq!(a.handle(&late).await["ok"], false);

        // Let in after all, each knows the other by name.
        pair(&a, &b).await;
        for (hub, me, other) in [(&a, "Desk", "Pocket"), (&b, "Pocket", "Desk")] {
            let wait = async {
                loop {
                    let summary = ask(hub, json!({ "op": "space" })).await;
                    if summary["name"] == me && summary["others"][0]["name"] == other {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(10), wait)
                .await
                .expect("the devices know each other by name");
        }
        a.shutdown().await;
        b.shutdown().await;
        c.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_page_shared_with_someone_else_also_syncs_to_my_devices() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        // Shared by code first, paired later.
        ask(
            &a,
            json!({ "op": "share", "page": "p", "source": "* Shared\n" }),
        )
        .await;
        pair(&a, &b).await;
        let added = ask(
            &a,
            json!({ "op": "space-add", "page": "p", "kind": "page", "source": "* Shared\n" }),
        )
        .await;
        assert_eq!(added["personal"], true);
        assert!(added["code"].is_string());
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "* Shared\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_journal_day_once_shared_by_code_becomes_an_ordinary_journal_day() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let text = format!("{SEED}* Written on a\n");
        // Shared by code, as was possible before journals were personal.
        ask(
            &a,
            json!({ "op": "share", "page": "a-day", "source": text }),
        )
        .await;
        pair(&a, &b).await;
        let added = ask(
            &a,
            json!({
                "op": "space-add", "page": "a-day", "kind": "journal", "date": "2026-11-30",
                "seed": SEED, "source": text,
            }),
        )
        .await;
        assert_eq!(added["kind"], "journal");
        assert_eq!(added["code"], Value::Null);
        assert_eq!(added["text"], text.as_str());
        // It is on the list as that day, so b's own day joins it.
        let found = listed(&b, "journal", 1).await;
        assert!(found[0].ends_with("-j-2026-11-30"), "{found:?}");
        doc_text(&b, &found[0], &text).await;
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_deleted_page_is_deleted_on_every_device_and_stays_deleted() {
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        for (page, title) in [("a1", "Keep"), ("a2", "Drop")] {
            ask(
                &a,
                json!({ "op": "space-add", "page": page, "kind": "page", "source": format!("#+TITLE: {title}\n") }),
            )
            .await;
        }
        let found = listed(&b, "page", 2).await;
        for (index, doc) in found.iter().enumerate() {
            ask(
                &b,
                json!({ "op": "space-adopt", "page": format!("b{index}"), "doc": doc }),
            )
            .await;
        }
        // Wait for both texts, so each page is known for what it is.
        let wait = async {
            while !(text_of(&b, "b0").await.contains("TITLE")
                && text_of(&b, "b1").await.contains("TITLE"))
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("both pages arrive on b");
        let drop_on_b = if text_of(&b, "b0").await.contains("Drop") {
            "b0"
        } else {
            "b1"
        };
        let mut events = b.events();

        ask(&a, json!({ "op": "space-remove", "page": "a2" })).await;
        assert_eq!(
            a.handle(&json!({ "op": "open", "page": "a2" })).await,
            json!({ "ok": true, "live": false })
        );
        assert_eq!(listed(&a, "page", 1).await.len(), 1);

        // b is told which of its pages went, and keeps saying so until the
        // app has removed the page.
        assert_eq!(listed(&b, "page", 1).await.len(), 1);
        let mut told = false;
        while let Ok(Ok(event)) = tokio::time::timeout(Duration::from_secs(2), events.recv()).await
        {
            if event["event"] == "space-gone" {
                assert_eq!(event["page"], drop_on_b);
                told = true;
                break;
            }
        }
        assert!(told, "b's app is told the page was deleted");
        assert_eq!(
            ask(&b, json!({ "op": "space" })).await["gone"],
            json!([drop_on_b])
        );
        // Still reported after a restart.
        b.shutdown().await;
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        assert_eq!(
            ask(&b, json!({ "op": "space" })).await["gone"],
            json!([drop_on_b])
        );
        ask(&b, json!({ "op": "space-forget", "pages": [drop_on_b] })).await;
        assert_eq!(ask(&b, json!({ "op": "space" })).await["gone"], json!([]));
        // The page does not come back, and the other one is untouched.
        assert_eq!(listed(&b, "page", 1).await.len(), 1);
        assert_eq!(listed(&a, "page", 1).await.len(), 1);
        assert_eq!(text_of(&a, "a1").await, "#+TITLE: Keep\n");
        a.shutdown().await;
        b.shutdown().await;
    }

    /// A copy of a device's folder as it is right now, which is what is left
    /// when the app dies at this moment.
    fn crashed(directory: &Path) -> PathBuf {
        let copy = scratch("crashed");
        std::fs::create_dir_all(copy.join("notes")).unwrap();
        for folder in ["", "notes"] {
            for entry in std::fs::read_dir(directory.join(folder)).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_file() {
                    std::fs::copy(entry.path(), copy.join(folder).join(entry.file_name())).unwrap();
                }
            }
        }
        copy
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn saves_at_the_same_moment_do_not_collide() {
        let hub = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let text = "a line of text\n".repeat(50);
        ask(
            &hub,
            json!({ "op": "share", "page": "one", "source": text }),
        )
        .await;
        let inner = &hub.inner;
        let doc = inner.state().pages["one"].doc.clone();
        let handle = inner.node.get(&doc).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..100 {
                        // The list of pages is the quickest to prepare, so
                        // its saves are the likeliest to overlap.
                        inner.store_pages().expect("the pages are stored");
                        inner.write_doc(&doc, &handle).expect("the note is stored");
                    }
                });
            }
        });
        let stored = std::fs::read(inner.doc_path(&doc)).unwrap();
        Note::load(&stored).expect("what is stored is a whole note");
        hub.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_deleted_page_stays_deleted_when_the_app_dies_right_after() {
        let a_directory = scratch("a");
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "#+TITLE: Drop\n" }),
        )
        .await;
        let found = listed(&b, "page", 1).await;
        ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        // Let the list with the page on it reach both disks.
        tokio::time::sleep(STORE_DELAY * 3).await;

        let mut events = b.events();
        ask(&a, json!({ "op": "space-remove", "page": "a1" })).await;
        let a_crashed = crashed(&a_directory);
        let told = async { while events.recv().await.unwrap()["event"] != "space-gone" {} };
        tokio::time::timeout(Duration::from_secs(10), told)
            .await
            .expect("b hears of the deletion");
        let b_crashed = crashed(&b_directory);
        a.shutdown().await;
        b.shutdown().await;

        for (directory, gone) in [(a_crashed, json!([])), (b_crashed, json!(["b1"]))] {
            let hub = Hub::start(&directory, Reach::Direct).await.unwrap();
            let space = ask(&hub, json!({ "op": "space" })).await;
            assert_eq!(space["pages"], json!([]), "the page is not listed again");
            assert_eq!(space["gone"], gone);
            hub.shutdown().await;
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_always_on_peer_carries_notes_between_devices_that_never_meet() {
        // The peer is a hub with no app: paired like any device, it holds
        // every note on the list.
        let a_directory = scratch("a");
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        let keeper = Hub::start(scratch("keeper"), Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &keeper).await;
        pair(&a, &b).await;
        // Everyone knows everyone, then b goes away.
        let wait = async {
            for hub in [&a, &keeper, &b] {
                while ask(hub, json!({ "op": "space" })).await["devices"] != 2 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("all three know each other");
        b.shutdown().await;

        // a writes while b is away; only the peer hears it. Then a leaves.
        ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "#+TITLE: While b was away\n" }),
        )
        .await;
        let held = listed(&keeper, "page", 1).await;
        doc_text(&keeper, &held[0], "#+TITLE: While b was away\n").await;
        a.shutdown().await;

        // b returns to find a gone, and still gets the page from the peer.
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "#+TITLE: While b was away\n").await;
        // What b writes now reaches a later the same way.
        let adopted = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        ask(
            &b,
            json!({
                "op": "edit", "page": "b1", "base": adopted["version"],
                "start": 26, "delete": 0, "insert": "* Answer from b\n",
            }),
        )
        .await;
        doc_text(
            &keeper,
            &held[0],
            "#+TITLE: While b was away\n* Answer from b\n",
        )
        .await;
        b.shutdown().await;
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        settle(
            &[(&a, "a1")],
            "#+TITLE: While b was away\n* Answer from b\n",
        )
        .await;
        a.shutdown().await;
        keeper.shutdown().await;
    }

    /// Waits until the hub has left everything it holds with its peers.
    async fn all_kept(hub: &Hub) {
        let wait = async {
            loop {
                let docs = hub.inner.node.names();
                let done = docs.iter().all(|doc| {
                    let version = hub.inner.node.get(doc).map(|handle| handle.snapshot().1);
                    let kept = lock(&hub.inner.kept);
                    version.is_none_or(|version| {
                        kept.values()
                            .next()
                            .and_then(|notes| notes.get(doc))
                            .map(|progress| progress.sent.clone())
                            == Some(version_text(&version))
                    })
                });
                if done && !docs.is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .expect("everything is left with the peer");
    }

    async fn summary_has(hub: &Hub, field: &str, expected: u64) {
        let wait = async {
            while ask(hub, json!({ "op": "space" })).await[field] != expected {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .is_err()
        {
            let summary = ask(hub, json!({ "op": "space" })).await;
            panic!("{field} did not become {expected}: {summary}");
        }
    }

    fn everything_in(directory: &Path) -> Vec<u8> {
        let mut found = Vec::new();
        let mut folders = vec![directory.to_owned()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    found.extend(path.to_string_lossy().as_bytes());
                    found.extend(std::fs::read(path).unwrap());
                }
            }
        }
        found
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn devices_that_never_meet_sync_through_a_peer_that_cannot_read_their_notes() {
        let keeper_directory = scratch("blind");
        let keeper = crate::blind::Keeper::start(&keeper_directory, Reach::Direct, None)
            .await
            .unwrap();
        let a_directory = scratch("a");
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        let space = a.inner.list().unwrap().0.id;
        // One device is given the peer's code; the other learns of the peer
        // from the list.
        let added = ask(&a, json!({ "op": "space-peer-add", "code": keeper.code() })).await;
        assert_eq!(added["ok"], true, "{added}");
        for hub in [&a, &b] {
            summary_has(hub, "peers", 1).await;
            summary_has(hub, "peers_linked", 1).await;
        }
        b.shutdown().await;

        // a writes while b is away, a journal day among it, then leaves.
        ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "#+TITLE: Only for my eyes\n" }),
        )
        .await;
        ask(
            &a,
            json!({
                "op": "space-add", "page": "journal-2026-12-02", "kind": "journal",
                "date": "2026-12-02", "source": "#+TITLE: 2026-12-02\nDear diary\n",
                "seed": "#+TITLE: 2026-12-02\n",
            }),
        )
        .await;
        all_kept(&a).await;
        a.shutdown().await;

        // b returns to find a gone, and gets both from the peer.
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "#+TITLE: Only for my eyes\n").await;
        let day = listed(&b, "journal", 1).await;
        doc_text(&b, &day[0], "#+TITLE: 2026-12-02\nDear diary\n").await;
        // What b writes now reaches a later the same way.
        let adopted = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        ask(
            &b,
            json!({
                "op": "edit", "page": "b1", "base": adopted["version"],
                "start": 26, "delete": 0, "insert": "* Answer from b\n",
            }),
        )
        .await;
        all_kept(&b).await;
        b.shutdown().await;
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        settle(
            &[(&a, "a1")],
            "#+TITLE: Only for my eyes\n* Answer from b\n",
        )
        .await;
        a.shutdown().await;

        // The peer carried all of it and can read none of it: not the
        // text, not a title, not the day, not the secret the devices share.
        let (lockers, notes, records) = keeper.held();
        assert_eq!((lockers, notes), (1, 3));
        assert!(records >= 4, "{records} records");
        keeper.shutdown().await;
        let stored = everything_in(&keeper_directory);
        for hidden in [
            "Only for my eyes",
            "Dear diary",
            "Answer from b",
            "TITLE",
            "2026-12-02",
            space.as_str(),
        ] {
            assert!(
                !stored
                    .windows(hidden.len())
                    .any(|window| window == hidden.as_bytes()),
                "the peer's files contain {hidden:?}"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edits_made_on_both_devices_while_apart_merge_through_the_peer() {
        let keeper = crate::blind::Keeper::start(scratch("blind"), Reach::Direct, None)
            .await
            .unwrap();
        let a_directory = scratch("a");
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        let b_directory = scratch("b");
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        ask(&a, json!({ "op": "space-peer-add", "code": keeper.code() })).await;
        let opened = ask(
            &a,
            json!({ "op": "space-add", "page": "a1", "kind": "page", "source": "* One\n* Two\n" }),
        )
        .await;
        let found = listed(&b, "page", 1).await;
        doc_text(&b, &found[0], "* One\n* Two\n").await;
        let adopted = ask(
            &b,
            json!({ "op": "space-adopt", "page": "b1", "doc": found[0] }),
        )
        .await;
        for hub in [&a, &b] {
            summary_has(hub, "peers_linked", 1).await;
        }
        all_kept(&a).await;
        b.shutdown().await;

        // a edits the first line and leaves; b comes back, sees the old
        // text, and edits the second.
        ask(
            &a,
            json!({
                "op": "edit", "page": "a1", "base": opened["version"],
                "start": 5, "delete": 0, "insert": " by a",
            }),
        )
        .await;
        // b's own edit is made before it has heard anything.
        let mut offline = Note::load(
            &std::fs::read(
                b_directory
                    .join("notes")
                    .join(format!("{}.automerge", found[0])),
            )
            .unwrap(),
        )
        .unwrap();
        let base = parse_version(adopted["version"].as_str().unwrap()).unwrap();
        offline.splice_from(&base, 11, 0, " by b").unwrap();
        std::fs::write(
            b_directory
                .join("notes")
                .join(format!("{}.automerge", found[0])),
            offline.save(),
        )
        .unwrap();
        all_kept(&a).await;
        a.shutdown().await;
        let b = Hub::start(&b_directory, Reach::Direct).await.unwrap();
        settle(&[(&b, "b1")], "* One by a\n* Two by b\n").await;
        all_kept(&b).await;
        b.shutdown().await;
        let a = Hub::start(&a_directory, Reach::Direct).await.unwrap();
        settle(&[(&a, "a1")], "* One by a\n* Two by b\n").await;
        a.shutdown().await;
        keeper.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_device_or_a_peer_taken_off_the_list_is_no_longer_called() {
        let keeper = crate::blind::Keeper::start(scratch("blind"), Reach::Direct, None)
            .await
            .unwrap();
        let a = Hub::start(scratch("a"), Reach::Direct).await.unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        let c = Hub::start(scratch("c"), Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        pair(&a, &c).await;
        for hub in [&a, &b, &c] {
            summary_has(hub, "devices", 2).await;
        }
        // An always-on peer needs devices that are paired, and its own code.
        let lone = Hub::start(scratch("lone"), Reach::Direct).await.unwrap();
        let refused = lone
            .handle(&json!({ "op": "space-peer-add", "code": keeper.code() }))
            .await;
        assert_eq!(refused["ok"], false);
        lone.shutdown().await;
        let wrong = format!("{}:00ff", keeper.code().rsplit_once(':').unwrap().0);
        let refused = a
            .handle(&json!({ "op": "space-peer-add", "code": wrong }))
            .await;
        assert_eq!(refused["ok"], false, "{refused}");
        summary_has(&a, "peers", 0).await;

        ask(&a, json!({ "op": "space-peer-add", "code": keeper.code() })).await;
        for hub in [&a, &b, &c] {
            summary_has(hub, "peers_linked", 1).await;
        }
        let removed = ask(
            &b,
            json!({ "op": "space-peer-remove", "device": keeper.id().to_string() }),
        )
        .await;
        assert_eq!(removed["ok"], true, "{removed}");
        for hub in [&a, &b, &c] {
            summary_has(hub, "peers", 0).await;
            summary_has(hub, "peers_linked", 0).await;
        }

        // c is retired: a and b stop counting it, and c does not put
        // itself back when it restarts.
        let c_id = c.id().to_string();
        let own = a
            .handle(&json!({ "op": "space-device-remove", "device": a.id().to_string() }))
            .await;
        assert_eq!(own["ok"], false);
        ask(&a, json!({ "op": "space-device-remove", "device": c_id })).await;
        for hub in [&a, &b] {
            summary_has(hub, "devices", 1).await;
        }
        a.shutdown().await;
        b.shutdown().await;
        c.shutdown().await;
        keeper.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_fixed_port_keeps_a_device_reachable_after_it_restarts() {
        let port = 40_000 + (std::process::id() % 20_000) as u16;
        let a_directory = scratch("a");
        let a = Hub::start_on(&a_directory, Reach::Direct, Some(port))
            .await
            .unwrap();
        let b = Hub::start(scratch("b"), Reach::Direct).await.unwrap();
        pair(&a, &b).await;
        a.shutdown().await;
        ask(
            &b,
            json!({ "op": "space-add", "page": "b1", "kind": "page", "source": "#+TITLE: After\n" }),
        )
        .await;
        // a comes back at the same address, so b finds it by itself. (In
        // one process the port is freed a moment after shutdown returns; a
        // real restart is a new process.)
        let mut attempts = 0;
        let a = loop {
            match Hub::start_on(&a_directory, Reach::Direct, Some(port)).await {
                Ok(hub) => break hub,
                Err(error) if attempts < 50 => {
                    attempts += 1;
                    eprintln!("port not free yet ({error}); attempt {attempts}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(error) => panic!("the port never became free: {error}"),
            }
        };
        let found = listed(&a, "page", 1).await;
        doc_text(&a, &found[0], "#+TITLE: After\n").await;
        a.shutdown().await;
        b.shutdown().await;
    }
}
