//! Who is on which note right now, and where they are typing.
//!
//! Devices that are connected tell each other which note is open, on one
//! stream next to the ones the notes sync on. Nothing of it is stored, and it
//! is gone as soon as the connection is. A device is only told about notes it
//! syncs itself.
//!
//! People who joined a page by its code are connected to the one who shared
//! it and not to each other, so what a device hears from the device itself it
//! also passes on, once: with one step nothing can go round in a circle and
//! keep somebody on a page who has left.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard};

use iroh::EndpointId;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::pair::one_line;

/// What a stream for this starts with, where one for a note has the note's
/// name. A version without it knows no such note and lets go of the stream.
pub(crate) const STREAM: &[u8] = b"\0here/1";

/// Frames above this size are refused.
pub(crate) const MAX_FRAME: usize = 32 * 1024;

/// More than this many on one connection are not shown.
const MAX_TOLD: usize = 64;

/// A place is a short text; see [`crate::note::Note::place_at`].
const MAX_PLACE: usize = 200;

/// Somebody on a note.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Here {
    /// What the person calls themself, if they said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// They typed a moment ago.
    #[serde(default)]
    pub editing: bool,
    /// Where their caret is; see [`crate::note::Note::place_at`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    /// Where what they selected starts, when it is more than a caret. A
    /// version that knows nothing of it shows the caret alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
}

/// One line of what a device tells another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Told {
    note: String,
    /// The device this is about, when it is not the one telling it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device: Option<EndpointId>,
    #[serde(flatten)]
    here: Here,
}

/// Reads what another device told, made safe to show.
pub(crate) fn read(frame: &[u8]) -> Vec<Told> {
    let mut told: Vec<Told> = serde_json::from_slice(frame).unwrap_or_default();
    told.truncate(MAX_TOLD);
    for line in &mut told {
        let name = line.here.name.take().map(|name| one_line(&name));
        line.here.name = name.filter(|name| !name.is_empty());
        line.here.place.take_if(|place| place.len() > MAX_PLACE);
        line.here.anchor.take_if(|place| place.len() > MAX_PLACE);
    }
    told
}

/// Who is on a device's notes: itself, and what others told.
#[derive(Debug)]
pub(crate) struct Room {
    me: EndpointId,
    /// The note that is open here.
    own: Mutex<Option<(String, Here)>>,
    /// What each connection told last, by the connection's number.
    guests: Mutex<HashMap<u64, (EndpointId, Vec<Told>)>>,
    /// Goes up whenever any of that changes.
    changes: watch::Sender<u64>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Room {
    pub fn new(me: EndpointId) -> Self {
        Self {
            me,
            own: Mutex::default(),
            guests: Mutex::default(),
            changes: watch::channel(0).0,
        }
    }

    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn changed(&self) {
        self.changes.send_modify(|count| *count += 1);
    }

    /// Sets which note is open here, if any.
    pub fn enter(&self, own: Option<(String, Here)>) {
        let before = std::mem::replace(&mut *lock(&self.own), own.clone());
        if before != own {
            self.changed();
        }
    }

    /// Takes what `remote` told on the connection `session`; `None` when
    /// that ended.
    pub fn hear(&self, session: u64, remote: EndpointId, told: Option<Vec<Told>>) {
        let mut guests = lock(&self.guests);
        match told {
            Some(told) => guests.insert(session, (remote, told)),
            None => guests.remove(&session),
        };
        drop(guests);
        self.changed();
    }

    /// What to tell `remote`, which syncs the notes `shares` is true for.
    pub fn tell(&self, remote: EndpointId, shares: impl Fn(&str) -> bool) -> Vec<Told> {
        let mut told: Vec<Told> = Vec::new();
        if let Some((note, here)) = &*lock(&self.own)
            && shares(note)
        {
            told.push(Told {
                note: note.clone(),
                device: None,
                here: here.clone(),
            });
        }
        let guests = lock(&self.guests);
        let mut sessions: Vec<_> = guests.iter().collect();
        sessions.sort_unstable_by_key(|(session, _)| **session);
        for (_, (device, lines)) in sessions {
            if *device == remote {
                continue;
            }
            for line in lines {
                let known = |told: &Told| told.note == line.note && told.device == Some(*device);
                if line.device.is_none() && shares(&line.note) && !told.iter().any(known) {
                    told.push(Told {
                        device: Some(*device),
                        ..line.clone()
                    });
                }
            }
        }
        told.truncate(MAX_TOLD);
        told
    }

    /// The others on each note, by the note's name.
    pub fn others(&self) -> BTreeMap<String, BTreeMap<EndpointId, Here>> {
        let guests = lock(&self.guests);
        let mut notes: BTreeMap<String, BTreeMap<EndpointId, Here>> = BTreeMap::new();
        for (remote, lines) in guests.values() {
            for line in lines {
                let device = match line.device {
                    None => *remote,
                    // This device itself, or one that says so itself.
                    Some(id) if id == self.me => continue,
                    Some(id) if guests.values().any(|(direct, _)| *direct == id) => continue,
                    Some(id) => id,
                };
                notes
                    .entry(line.note.clone())
                    .or_default()
                    .insert(device, line.here.clone());
            }
        }
        notes
    }
}
