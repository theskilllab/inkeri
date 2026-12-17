//! Adding a device to one's own, with a code that works once.
//!
//! The secret that lets a device read everything is never part of a code.
//! The device that is already in makes an *offer*: a code (shown as a QR
//! code) naming this device and a random token, good for one use and a few
//! minutes. The new device connects with the token and *asks* to be added.
//! Both then show the same short number, and only when the person confirms
//! on the first device is the secret sent, over the connection iroh has
//! encrypted between the two.
//!
//! So a photo of the code is worth little: whoever uses it first shows up by
//! name and number and has to be let in, and the code is used up.
//!
//! On the wire: one stream with JSON frames. The new device sends [`Ask`],
//! the other answers [`Reply`] twice, first that it is waiting for the
//! person and then with the outcome.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler};
use iroh::{Endpoint, EndpointAddr, EndpointId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{broadcast, oneshot};
use tokio::time::Instant;

use crate::net::{read_frame, write_frame};

/// The protocol name devices use to ask to be added.
pub const ALPN: &[u8] = b"inkeri/pair/1";

/// What a pairing code starts with, so it is not mistaken for the code of a
/// shared page or an always-on peer.
pub const PREFIX: &str = "inkeri:pair:";

/// How long an offer stands.
pub const OFFER_TIME: Duration = Duration::from_secs(5 * 60);

/// How long the person has to confirm.
const CONFIRM_TIME: Duration = Duration::from_secs(2 * 60);

/// How long the other device may take to say something it has ready.
const PROMPT: Duration = Duration::from_secs(10);

const MAX_MESSAGE: usize = 4096;

/// The longest device name kept, in characters.
const MAX_NAME: usize = 40;

#[derive(Debug, Serialize, Deserialize)]
struct Ask {
    token: String,
    name: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Reply {
    /// The person is being asked.
    Waiting,
    /// Added: the space's secret.
    Space(String),
    Refused(String),
}

struct Offer {
    token: String,
    until: Instant,
}

/// A device that asked and waits for the person's answer.
struct Asking {
    device: EndpointId,
    answer: oneshot::Sender<Option<String>>,
}

#[derive(Default)]
struct Desk {
    offer: Option<Offer>,
    asking: Option<Asking>,
}

/// Where this device lets new ones in: at most one offer, and at most one
/// device asking, at a time.
#[derive(Clone)]
pub struct Door {
    desk: Arc<Mutex<Desk>>,
    events: broadcast::Sender<Value>,
}

impl std::fmt::Debug for Door {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Door")
    }
}

/// A text another device sent, made safe to show in one line.
pub(crate) fn one_line(text: &str) -> String {
    let printable: String = text
        .chars()
        .map(|character| if character.is_whitespace() { ' ' } else { character })
        .filter(|character| {
            // Control characters, and the ones that reorder or hide text.
            !character.is_control()
                && !matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
        })
        .collect();
    let short: String = printable.trim().chars().take(MAX_NAME).collect();
    short.trim_end().to_owned()
}

/// What to call a device that gave itself this name.
pub fn clean_name(name: &str) -> String {
    let name = one_line(name);
    if name.is_empty() {
        "Unnamed device".to_owned()
    } else {
        name
    }
}

/// The number both screens show. It depends on both devices and the code,
/// so another device that got hold of the code shows a different one.
fn number(token: &str, host: EndpointId, guest: EndpointId) -> String {
    let mut hasher = blake3::Hasher::new_derive_key("inkeri 2026-12 pairing number");
    hasher.update(host.as_bytes());
    hasher.update(guest.as_bytes());
    hasher.update(token.as_bytes());
    let hash = hasher.finalize();
    let bytes = hash.as_bytes();
    let value = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
    format!("{:03} {:03}", value / 1000, value % 1000)
}

impl Door {
    /// `events` gets `pair-ask` when a device asks and `pair-gone` when it
    /// stopped waiting.
    pub fn new(events: broadcast::Sender<Value>) -> Self {
        Self {
            desk: Arc::default(),
            events,
        }
    }

    fn desk(&self) -> MutexGuard<'_, Desk> {
        self.desk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Starts an offer and returns its token. An earlier offer ends, and a
    /// device that was asking is turned away.
    pub fn offer(&self) -> String {
        // The actor id type is a handy source of 16 random bytes.
        let token = automerge::ActorId::random().to_hex_string();
        *self.desk() = Desk {
            offer: Some(Offer {
                token: token.clone(),
                until: Instant::now() + OFFER_TIME,
            }),
            asking: None,
        };
        token
    }

    /// Ends the offer and turns away a device that is asking.
    pub fn shut(&self) {
        *self.desk() = Desk::default();
    }

    /// The person's answer to the device that is asking: the space's secret,
    /// or `None` to refuse. `device` is the one the person was shown. Returns
    /// whether that one was still asking.
    pub fn answer(&self, device: &str, space: Option<String>) -> bool {
        let mut desk = self.desk();
        if !desk
            .asking
            .as_ref()
            .is_some_and(|asking| asking.device.to_string() == device)
        {
            return false;
        }
        desk.asking
            .take()
            .is_some_and(|asking| asking.answer.send(space).is_ok())
    }

    /// Takes the offer if `token` is the right one, and notes who asks.
    fn admit(&self, token: &str, device: EndpointId) -> Option<oneshot::Receiver<Option<String>>> {
        let mut desk = self.desk();
        let fits = desk
            .offer
            .as_ref()
            .is_some_and(|offer| offer.token == token && Instant::now() < offer.until);
        if !fits {
            return None;
        }
        desk.offer = None;
        let (answer, answered) = oneshot::channel();
        desk.asking = Some(Asking { device, answer });
        Some(answered)
    }

    /// The device stopped waiting.
    fn forget(&self, device: EndpointId) {
        let mut desk = self.desk();
        if desk
            .asking
            .as_ref()
            .is_some_and(|asking| asking.device == device)
        {
            desk.asking = None;
        }
    }

    async fn serve(&self, host: EndpointId, connection: &Connection) -> Result<(), String> {
        let (mut send, mut recv) = connection
            .accept_bi()
            .await
            .map_err(|error| error.to_string())?;
        let ask: Ask = read(&mut recv).await?;
        let guest = connection.remote_id();
        let Some(answered) = self.admit(&ask.token, guest) else {
            let refusal = "that code was used already or is too old; show a new one";
            return write(&mut send, &Reply::Refused(refusal.to_owned())).await;
        };
        let _ = self.events.send(json!({
            "event": "pair-ask",
            "device": guest.to_string(),
            "name": clean_name(&ask.name),
            "number": number(&ask.token, host, guest),
        }));
        write(&mut send, &Reply::Waiting).await?;
        let outcome = tokio::select! {
            answer = answered => Some(answer.ok().flatten()),
            _ = connection.closed() => None,
            () = tokio::time::sleep(CONFIRM_TIME) => None,
        };
        let Some(space) = outcome else {
            self.forget(guest);
            let _ = self
                .events
                .send(json!({ "event": "pair-gone", "device": guest.to_string() }));
            return write(
                &mut send,
                &Reply::Refused("nobody confirmed it in time".to_owned()),
            )
            .await;
        };
        let reply = space.map_or_else(
            || Reply::Refused("the other device did not add this one".to_owned()),
            Reply::Space,
        );
        write(&mut send, &reply).await
    }
}

async fn write(send: &mut SendStream, message: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(message).map_err(|error| error.to_string())?;
    write_frame(send, &bytes).await
}

async fn read<T: for<'a> Deserialize<'a>>(recv: &mut RecvStream) -> Result<T, String> {
    let bytes = tokio::time::timeout(PROMPT, read_frame(recv, MAX_MESSAGE))
        .await
        .map_err(|_| "the other device stopped answering".to_owned())??;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

/// Answers devices that ask at a [`Door`].
#[derive(Debug, Clone)]
pub struct Handler {
    pub door: Door,
    /// This device.
    pub host: EndpointId,
}

impl ProtocolHandler for Handler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        // A device that asks wrongly is only itself to blame.
        let _ = self.door.serve(self.host, &connection).await;
        // The last answer is on its way until the other side hangs up.
        let _ = tokio::time::timeout(PROMPT, connection.closed()).await;
        Ok(())
    }
}

/// A device's side of asking to be added.
pub struct Request {
    /// What both screens show.
    pub number: String,
    connection: Connection,
    recv: RecvStream,
    // Open until the outcome is known.
    _send: SendStream,
}

/// Uses a code: connects to the device that showed it and asks to be added.
pub async fn ask(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    token: &str,
    name: &str,
) -> Result<Request, String> {
    let host = addr.id;
    let connection = endpoint
        .connect(addr, ALPN)
        .await
        .map_err(|error| format!("could not reach the other device: {error}"))?;
    let (mut send, mut recv) = connection
        .open_bi()
        .await
        .map_err(|error| error.to_string())?;
    let message = Ask {
        token: token.to_owned(),
        name: clean_name(name),
    };
    write(&mut send, &message).await?;
    match read(&mut recv).await? {
        Reply::Waiting => Ok(Request {
            number: number(token, host, endpoint.id()),
            connection,
            recv,
            _send: send,
        }),
        Reply::Refused(reason) => Err(reason),
        Reply::Space(_) => Err("the other device answered out of turn".to_owned()),
    }
}

impl Request {
    /// Waits for the person's answer; returns the space's secret.
    pub async fn outcome(mut self) -> Result<String, String> {
        let wait = read_frame(&mut self.recv, MAX_MESSAGE);
        let bytes = tokio::time::timeout(CONFIRM_TIME + PROMPT, wait)
            .await
            .map_err(|_| "nobody confirmed it in time".to_owned())?
            .map_err(|_| "the other device stopped answering".to_owned())?;
        self.connection.close(0u32.into(), b"done");
        match serde_json::from_slice(&bytes).map_err(|error| error.to_string())? {
            Reply::Space(space) => Ok(space),
            Reply::Refused(reason) => Err(reason),
            Reply::Waiting => Err("the other device answered out of turn".to_owned()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_made_safe_to_show() {
        assert_eq!(clean_name("  Anna's\niPad "), "Anna's iPad");
        assert_eq!(clean_name("\u{202e}daPi\u{0007}"), "daPi");
        assert_eq!(clean_name("\u{200b} "), "Unnamed device");
        assert_eq!(clean_name(&"x".repeat(200)).len(), MAX_NAME);
    }

    #[tokio::test(start_paused = true)]
    async fn an_offer_is_good_once_and_for_a_while() {
        let door = Door::new(broadcast::channel(4).0);
        let guest = iroh::SecretKey::generate().public();
        assert!(door.admit("", guest).is_none(), "nothing was offered");
        let token = door.offer();
        assert!(door.admit("wrong", guest).is_none());
        assert!(
            door.admit(&token, guest).is_some(),
            "a wrong try costs nothing"
        );
        assert!(door.admit(&token, guest).is_none(), "used up");
        let token = door.offer();
        tokio::time::advance(OFFER_TIME).await;
        assert!(door.admit(&token, guest).is_none(), "too old");
        let token = door.offer();
        door.shut();
        assert!(door.admit(&token, guest).is_none(), "taken back");
    }

    #[test]
    fn only_the_device_that_was_shown_is_let_in() {
        let door = Door::new(broadcast::channel(4).0);
        let first = iroh::SecretKey::generate().public();
        let second = iroh::SecretKey::generate().public();
        let token = door.offer();
        let mut answered = door.admit(&token, second).unwrap();
        assert!(!door.answer(&first.to_string(), Some("secret".to_owned())));
        assert!(answered.try_recv().is_err(), "nothing was sent");
        assert!(door.answer(&second.to_string(), None));
        assert_eq!(answered.try_recv(), Ok(None));
        assert_ne!(number(&token, first, second), number(&token, second, first));
    }
}
