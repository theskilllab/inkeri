# Security

Inkeri is pre-release software. Its encryption and sync design has not
been reviewed by anyone outside the project. Don't rely on it yet for notes
that would cause harm if they leaked or were lost.

## Reporting a problem

Please don't open a public issue. Use **Report a vulnerability** on this
repository's **Security** tab, which opens a private report. Say what you did,
what happened, and which commit you were on.

Only the latest commit on `main` is supported.

## What is protected, and what is not

- Notes travel between devices over encrypted connections (iroh). Relays cannot
  read them.
- An always-on peer stores only encrypted records. It can see how many notes
  there are, the size and timing of changes, and which device sent them.
- A pairing code gives a device everything, and a share code gives read and
  write access to that page. Treat both like passwords.
- Removing a device stops your other devices from calling it. It does **not**
  revoke the secret that device already has.
- On your own devices, notes are stored as plain, unencrypted files.
- An always-on peer keeps every record it has ever received.

The design is described in [docs/sync.md](docs/sync.md).
