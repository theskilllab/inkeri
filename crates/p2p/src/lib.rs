//! Spike: peer-to-peer notes.
//!
//! Each device holds a note as an Automerge text document ([`note::Note`]).
//! Devices connect to each other with iroh and run Automerge's sync protocol
//! over a QUIC stream per note ([`net::Node`]), so edits made on both sides
//! at the same time merge and both ends converge on the same text. There is
//! no server: iroh dials the other device by its public key, going through a
//! relay only to get the two devices connected.
//!
//! [`live::Hub`] is what the app uses: a device with its stored notes, which
//! the editor talks to in JSON to share a page, join one, and edit it live.
//! [`ws`] serves a hub to a browser copy of the app. The command-line tool
//! (`share`/`join`) syncs a plain file through [`net::Peer`] instead.
//!
//! [`blind::Keeper`] is an always-on peer: devices leave their changes with
//! it, encrypted with a key it never has, so that devices which are not
//! online together still sync (the `peer` command).
//!
//! [`here`] tells who is on a note right now.
//!
//! [`pair`] adds a device to one's own with a code that works once.
//!
//! This is a spike. Between devices, notes are protected by iroh's transport
//! encryption; on an always-on peer, by the devices' own key. A share code
//! is the only access control of a page: anyone who has one, or a device's id for
//! the file tool, can read and edit.

pub mod blind;
pub mod here;
pub mod live;
mod nearby;
pub mod net;
pub mod note;
pub mod pair;
pub mod ws;
