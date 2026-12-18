# How sync works

Devices sync with each other directly. There is no account and no server that
holds your notes. This page describes the design in `crates/p2p`, and what it
does and does not protect. It has not been reviewed by anyone outside the
project.

## Notes and merging

Each synced note is an [Automerge](https://automerge.org) document holding the
org text as one text object (`note.rs`). It carries its own history, so edits
made on two devices at once, or while offline, merge letter by letter and both
devices end up with the same text. Merging is about text, not meaning: if two
people rewrite the same sentence at the same time, both versions are kept, mixed
together, and someone has to tidy it up.

The editor always knows which version of the note its text stands for, and sends
every edit as "at this version, replace this range with this". Edits from other
devices are shown only once the hub has answered for everything typed here, so
typing is never overwritten (`live.rs`, "How an editor stays in step").

## Devices and connections

A device is a key pair made on its first run. Devices connect with
[iroh](https://iroh.computer), which encrypts the connection from one device to
the other and finds a direct path between them. When there is none, traffic goes
through a public relay run by n0, the makers of iroh. A relay sees which devices
talk, when and how much, but not what. `serve --lan` uses no relay and stays on
the local network.

A device can use a relay of your own in place of the public ones (Settings → Sync
and devices). It has to run [`iroh-relay`](https://github.com/n0-computer/iroh),
and each device is set on its own. Devices still look each other up by key in
n0's address service.

### On the same network

Paired devices also find each other with multicast DNS (Bonjour), so they sync
with no internet at all (`nearby.rs`). Pairing itself still needs it.

Everyone on a network can read such an announcement. It therefore carries only a
name made from the pairing secret, the device and the day: your own devices know
whose it is, and nobody else can, or can tell that tomorrow's is the same device.
It does show that something there runs Inkeri, and at which address; a Mac,
iPhone or iPad adds its own network name, which it announces anyway.

**Work offline** closes every connection, refuses new ones and leaves the relays
and stops announcing, until you go online again, also over a restart.

## What "Synced" means

While two devices sync a note, each knows which version the other has. The button
in the top bar says "Synced" only when every device and always-on peer that is
connected has every note exactly as it is here. It says nothing about a device
that is not connected (`sync` in `live.rs`, `sync-state.ts` in the app).

A note is found by its name. The name is the access control: a device that knows
it can read and edit the note, and nothing else is asked. Names of ordinary pages
are random and too long to guess, and are only sent inside codes or to devices
that already have them.

## Who is on a page

Devices that are connected tell each other which page is open on them, whether
somebody typed there in the last minute, and where, or what is selected there
(`here.rs`). A caret that was only left somewhere while reading is not told. It travels on the
same encrypted connection as the notes, is never stored, and is gone when the
connection is. A device only hears of pages it syncs itself.

People who joined a page by its code are connected to the one who shared it, so
that device passes on what it hears, one step and no further. An always-on peer
that cannot read notes is told nothing: devices that only meet there do not see
each other.

Your own devices show by the name each was given. Other people see the name in
Settings → Sync and devices → Your name, or "Someone" while that is empty, and
never what your devices are called. A journal is not shared, so nobody else sees
you in it.

A place in the text is told as "before this letter", as Automerge knows each one,
so it is right even where two devices have not caught up with each other yet.

## Pairing your own devices

Paired devices hold one list, the *space*: your pages, your devices and your
always-on peers. The list is a note like any other, and its random name is the
*pairing secret*. **A device that has it gets everything**, so it is never shown
and is not part of a pairing code.

Adding a device (`pair.rs`):

1. A paired device makes a code holding its address and a random token, good for
   one use and five minutes, and shows it as a QR code.
2. The new device connects to that address with the token and gives its name.
   Connections are encrypted to the address in the code, so the new device knows
   it has reached the one that showed it.
3. Both show a six-digit number made from the two devices' keys and the token.
   Someone else who used the code first shows another number.
4. Once the person confirms on the first device, it sends the pairing secret.


- Every page on the list syncs between all devices on it, new pages included.
- A journal day's name is made from the pairing secret and the date, so the same
  day written on two devices is one note holding both texts. Journal days cannot
  be shared with other people.
- Folders made by hand are on the list too, so an empty one is on every device.
- Deleting a page leaves a deleted entry on the list, so a device that was away
  learns of it.

## Sharing a page with someone

A share code is a device's address plus the name of that one page. It gives read
and write access to the page, including its edit history from when it was first
synced, and to nothing else.

## Always-on peers

Devices sync only while they are on together. An always-on peer is a machine that
keeps their changes in between (`blind.rs`). It must never be able to read notes,
so it is not a device on the list: it is never sent the pairing secret.

From the pairing secret, every paired device derives with BLAKE3:

| Derived value | Used for | Given to the peer |
| --- | --- | --- |
| encryption key | encrypting changes | no |
| naming key | giving each note a name that says nothing | no |
| locker name | where the space's records are kept | yes |
| access token | showing that a device may use the locker | yes |

Changes are encrypted on the device with XChaCha20-Poly1305 before they are sent.
Each record is bound to its note, so a peer cannot pass off one note's record as
another's, or alter one unnoticed. The peer keeps a growing list of records per
note; devices add theirs and fetch what they have not seen.

**A peer can see** how many notes there are, how large and how frequent their
changes are, which device sent them, and the devices' network addresses.
**It cannot see** text, titles, dates or page names. It can still withhold or
delete records; devices then sync only when they are on together.

To use a peer, a device shows it the invitation from the peer's code once. Anyone
with that code can store records on the peer, so it protects the peer's disk, not
your notes.

## What is not protected

- **Notes on your own devices are not encrypted.** Use disk encryption.
- **Codes cannot be taken back.** A removed device keeps the pairing secret, and
  so do people who were given a share code. Taking a device off the list only
  stops your other devices from calling it.
- **Nothing hides that you use it.** Relays and always-on peers see when your
  devices are on.
- **An always-on peer keeps every record** it was ever given, so it grows with
  each edit.

## What is stored

In `live/` in the app's data folder, or in the folder given with `serve --data`:

| File | Contents |
| --- | --- |
| `device.key` | this device's private key |
| `space.json` | the pairing secret and known devices |
| `settings.json` | whether you work offline, and your own relay |
| `seen.json` | when each of your devices was last connected |
| `pages.json` | which page of the app is which note |
| `keepers.json` | what each always-on peer was given and what was fetched |
| `notes/` | each note with its history |

The protocol names and the strings used to derive keys are part of the
format. Changing one cuts off every device and peer that still has the old one.
