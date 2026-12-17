//! Try the sync spike between two machines:
//!
//! ```text
//! machine A:  inkeri-p2p share notes.org
//! machine B:  inkeri-p2p join  notes.org <id printed by A>
//! ```
//!
//! To let a browser copy of the app sync, run the local service it connects
//! to; to keep notes available while your own devices are off, run a peer
//! on a machine that stays on:
//!
//! ```text
//! inkeri-p2p serve [--port 4455] [--data <folder>] [--lan] [--udp-port <port>]
//! inkeri-p2p peer  [--data <folder>] [--lan] [--udp-port <port>]
//! ```
//!
//! Each side keeps `notes.org` in step with the other: edit the file in any
//! editor and save, and the change appears in the other machine's file. Edits
//! made on both sides merge. Next to the file each side keeps
//! `notes.org.inkeri/`, holding the note's history and this device's key.

use std::path::{Path, PathBuf};
use std::time::Duration;

use automerge::ChangeHash;
use inkeri_p2p::blind::Keeper;
use inkeri_p2p::live::Hub;
use inkeri_p2p::net::{Peer, Reach};
use inkeri_p2p::note::Note;
use iroh::{EndpointId, SecretKey};

type Failure = Box<dyn std::error::Error + Send + Sync>;

const USAGE: &str = "usage:
  inkeri-p2p serve [--port 4455] [--data <folder>] [--lan] [--udp-port <port>]
      the sync service a browser copy of the app connects to
  inkeri-p2p peer [--data <folder>] [--lan] [--udp-port <port>]
      an always-on peer: keeps your devices' changes, encrypted so that it
      cannot read them, and passes them on when the devices are not online
      together
  inkeri-p2p share <file.org>
  inkeri-p2p join <file.org> <id>
      sync one plain file between two machines";

/// Options the `serve` and `peer` commands share.
struct Options {
    data: PathBuf,
    reach: Reach,
    /// The UDP port other devices reach this one on; random when not set.
    udp_port: Option<u16>,
    /// `serve`: the local port the app connects to.
    port: u16,
}

fn options(arguments: &[String], default_data: &str) -> Result<Options, Failure> {
    let variable = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let mut options = Options {
        data: match variable("INKERI_DATA") {
            Some(data) => PathBuf::from(data),
            None => PathBuf::from(std::env::var("HOME")?)
                .join(".inkeri")
                .join(default_data),
        },
        reach: Reach::Internet,
        udp_port: variable("INKERI_UDP_PORT")
            .map(|port| port.parse())
            .transpose()?,
        port: 4455,
    };
    let mut rest = arguments.iter();
    while let Some(argument) = rest.next() {
        let mut value = || rest.next().ok_or(USAGE);
        match argument.as_str() {
            "--port" => options.port = value()?.parse()?,
            "--data" => options.data = PathBuf::from(value()?),
            "--udp-port" => options.udp_port = Some(value()?.parse()?),
            // No relay and no lookup: codes carry this machine's addresses
            // and work on the local network only.
            "--lan" => options.reach = Reach::Direct,
            _ => return Err(USAGE.into()),
        }
    }
    Ok(options)
}

/// Resolves when the process is asked to stop (Ctrl-C, or `docker stop`).
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

/// Runs the service the app's editor connects to from a browser.
async fn serve(arguments: &[String]) -> Result<(), Failure> {
    let options = options(arguments, "live")?;
    // The port first: it is taken while another copy is using the folder.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", options.port)).await?;
    let hub = Hub::start_on(&options.data, options.reach, options.udp_port).await?;
    hub.look_nearby();
    println!("this device: {}", hub.id());
    println!("synced pages are kept in {}", options.data.display());
    println!("ready for the app on ws://127.0.0.1:{}", options.port);
    tokio::select! {
        () = stop_signal() => {}
        () = inkeri_p2p::ws::serve(hub.clone(), listener) => {}
    }
    hub.shutdown().await;
    Ok(())
}

/// Runs an always-on peer: devices leave their changes with it, encrypted,
/// and pick up each other's, so two devices that are never online together
/// still sync. It cannot read what it keeps; see [`inkeri_p2p::blind`].
async fn peer(arguments: &[String]) -> Result<(), Failure> {
    let options = options(arguments, "peer")?;
    if options.data.join("space.json").exists() {
        return Err(format!(
            "{} holds an earlier kind of peer, one that was paired like a device and kept \
             notes it could read. Start this peer on an empty folder (with Docker: remove \
             the old volume with `docker compose down -v`), then take the old one off your \
             devices' list.",
            options.data.display()
        )
        .into());
    }
    let keeper = Keeper::start(&options.data, options.reach, options.udp_port).await?;
    println!("this peer: {}", keeper.id());
    println!("what it keeps is in {}", options.data.display());
    if options.reach == Reach::Internet {
        keeper.online().await;
    }
    println!("To use it, open Settings, Devices on one of your paired devices and enter this code");
    println!("under \"Always-on peer\":");
    println!("  {}", keeper.code());
    println!("Anyone with this code can store notes here. Nobody, this peer included,");
    println!("can read them without one of your devices.");

    let mut last = (usize::MAX, 0, 0);
    let mut ticker = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            () = stop_signal() => break,
            _ = ticker.tick() => {}
        }
        let now = keeper.held();
        if now != last {
            let (spaces, notes, records) = now;
            println!(
                "keeping {records} encrypted records of {notes} notes, for {spaces} sets of devices"
            );
            last = now;
        }
    }
    keeper.shutdown().await;
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(".tmp");
    let temporary = PathBuf::from(temporary);
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, path)
}

fn device_key(directory: &Path) -> Result<SecretKey, Failure> {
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

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Failure> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    match arguments.first().map(String::as_str) {
        Some("serve") => return serve(&arguments[1..]).await,
        Some("peer") => return peer(&arguments[1..]).await,
        _ => {}
    }
    let (file, remote) = match arguments.as_slice() {
        [command, file] if command == "share" => (PathBuf::from(file), None),
        [command, file, id] if command == "join" => {
            (PathBuf::from(file), Some(id.parse::<EndpointId>()?))
        }
        _ => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };

    let mut directory = file.as_os_str().to_owned();
    directory.push(".inkeri");
    let directory = PathBuf::from(directory);
    std::fs::create_dir_all(&directory)?;
    let saved = directory.join("note.automerge");

    let note = match (std::fs::read(&saved), &remote) {
        (Ok(bytes), _) => Note::load(&bytes)?,
        (Err(_), None) => Note::create(&std::fs::read_to_string(&file)?)?,
        (Err(_), Some(_)) => {
            if file.exists() {
                return Err(format!(
                    "{} already exists; join into a new file name so nothing is overwritten",
                    file.display()
                )
                .into());
            }
            Note::empty()
        }
    };

    let peer = Peer::spawn_as(note, Reach::Internet, device_key(&directory)?).await?;
    println!("this device: {}", peer.id());
    peer.online().await;
    match remote {
        None => println!(
            "sharing {}\non the other machine run:\n  inkeri-p2p join <file.org> {}",
            file.display(),
            peer.id()
        ),
        Some(id) => {
            println!("connecting to {}…", id.fmt_short());
            peer.connect(id).await?;
            println!("connected");
        }
    }

    // The text this process last put in the file or read from it, with the
    // note version it corresponds to. Anything else found in the file is an
    // edit the user made to that copy.
    let mut on_disk: Option<(String, Vec<ChangeHash>)> = None;
    if peer.is_ready() {
        // The file may have been edited while this tool was not running.
        // Those edits were made to the note as it was last stored.
        let (text, heads) = peer.snapshot();
        on_disk = Some((text, heads));
    }

    let mut changes = peer.changes();
    let mut stored: Option<u64> = None;
    let mut ticker = tokio::time::interval(Duration::from_millis(300));
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => break,
            _ = ticker.tick() => {}
            changed = changes.changed() => {
                if changed.is_err() {
                    break;
                }
            }
        }
        if !peer.is_ready() {
            continue;
        }
        // Local edits first, applied against the copy they were made to, so
        // a change that arrived from the other side in the meantime is kept.
        if let Some((known, base)) = &on_disk
            && let Ok(text) = std::fs::read_to_string(&file)
            && &text != known
        {
            if peer.set_text_from(base, &text)? {
                println!("sent your edit ({} bytes)", text.len());
            }
            // The file now differs from the merged note only by what
            // arrived meanwhile; the write below brings it up to date.
            on_disk = Some((text, base.clone()));
        }
        let (merged, heads) = peer.snapshot();
        if on_disk.as_ref().map(|(text, _)| text.as_str()) != Some(merged.as_str()) {
            write_atomic(&file, merged.as_bytes())?;
            println!("wrote {} ({} bytes)", file.display(), merged.len());
        }
        on_disk = Some((merged, heads));
        // Store the history whenever the note moved on.
        let version = *changes.borrow_and_update();
        if stored != Some(version) {
            write_atomic(&saved, &peer.save())?;
            stored = Some(version);
        }
    }

    write_atomic(&saved, &peer.save())?;
    peer.shutdown().await;
    Ok(())
}
