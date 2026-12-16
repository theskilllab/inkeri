//! Crash-safe file writes.
//!
//! Anything the shell or store writes to disk goes through [`atomic_write`]:
//! a temp file in the target directory, fsynced, then renamed into place, so
//! a crash at any point leaves the previous file intact instead of a truncated
//! or half-written one.

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::{Result, StoreError};

static WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A per-write unique temp name: two concurrent writers to the same target
/// never share a temp file, so their writes cannot interleave.
fn temp_path(directory: &Path, name: &str) -> std::path::PathBuf {
    let unique = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = process::id();
    directory.join(format!(".{name}.{pid}.{unique}.tmp"))
}

/// Writes `contents` to `path` atomically: temp file in the same directory,
/// fsync, rename over the target, then a best-effort directory fsync.
///
/// Create/write/fsync of the temp file fail loudly. The directory fsync after
/// the rename is best effort because some platforms reject opening a
/// directory.
pub fn atomic_write(path: impl AsRef<Path>, contents: &str) -> Result<()> {
    atomic_write_bytes(path, contents.as_bytes())
}

/// The byte form of [`atomic_write`], for backups and other binary artifacts.
pub fn atomic_write_bytes(path: impl AsRef<Path>, contents: &[u8]) -> Result<()> {
    let path = path.as_ref();
    let directory = match path.parent() {
        Some(directory) if !directory.as_os_str().is_empty() => directory,
        _ => {
            return Err(StoreError::Other(format!(
                "cannot write {}: path has no parent directory",
                path.display()
            )));
        }
    };
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            StoreError::Other(format!(
                "cannot write {}: file name is not valid UTF-8",
                path.display()
            ))
        })?;
    let temporary = temp_path(directory, name);

    let mut file = fs::File::create(&temporary)
        .map_err(|error| StoreError::Other(format!("create {}: {error}", temporary.display())))?;
    file.write_all(contents)
        .and_then(|()| file.sync_all())
        .map_err(|error| StoreError::Other(format!("write {}: {error}", temporary.display())))?;
    drop(file);

    fs::rename(&temporary, path).map_err(|error| {
        StoreError::Other(format!(
            "rename {} -> {}: {error}",
            temporary.display(),
            path.display()
        ))
    })?;

    if let Ok(directory_file) = fs::File::open(directory) {
        let _ = directory_file.sync_all();
    }
    Ok(())
}

/// Writes a file the user chose in a save panel: like [`atomic_write_bytes`]
/// where possible, else straight into the chosen file.
///
/// Apple's sandbox lets an app write the file the user chose and nothing
/// beside it, so there the temp file cannot be made. A failed direct write
/// removes what it wrote rather than leave a truncated archive.
pub fn write_chosen_file(path: impl AsRef<Path>, contents: &[u8]) -> Result<()> {
    let path = path.as_ref();
    let beside = match (
        path.parent(),
        path.file_name().and_then(|name| name.to_str()),
    ) {
        (Some(directory), Some(name)) => temp_path(directory, name),
        _ => return atomic_write_bytes(path, contents),
    };
    match fs::File::create(&beside) {
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {}
        probe => {
            if probe.is_ok() {
                let _ = fs::remove_file(&beside);
            }
            return atomic_write_bytes(path, contents);
        }
    }
    let written = fs::File::create(path).and_then(|mut file| {
        file.write_all(contents)
            .and_then(|()| file.sync_all())
            .inspect_err(|_| {
                let _ = fs::remove_file(path);
            })
    });
    written.map_err(|error| StoreError::Other(format!("write {}: {error}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_chosen_file_is_written_where_nothing_may_be_put_beside_it() {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!("inkeri-chosen-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("export.zip");
        write_chosen_file(&path, b"first").unwrap();
        // As in Apple's sandbox: this file may be written, its folder not.
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o555)).unwrap();
        assert!(atomic_write_bytes(&path, b"no").is_err());
        let written = write_chosen_file(&path, b"second");
        let found = fs::read(&path).unwrap();
        let files = fs::read_dir(&directory).unwrap().count();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&directory).unwrap();
        written.unwrap();
        assert_eq!(found, b"second");
        assert_eq!(files, 1);
    }

    #[test]
    fn write_then_read_back_matches() {
        let directory = std::env::temp_dir().join("inkeri-atomic-write-basic");
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("note.org");
        atomic_write(&path, "first").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "first");
        // A second write replaces the previous contents in full.
        atomic_write(&path, "second").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        // The temp file never survives a completed write.
        let leftovers: Vec<_> = fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
    }

    #[test]
    fn write_fails_without_parent_directory() {
        // A bare relative file name has no parent directory; the error must be
        // reported before anything is created.
        let error = atomic_write("no-parent-at-all.org", "x").unwrap_err();
        assert!(error.to_string().contains("no parent directory"));
    }

    #[test]
    fn temp_names_are_unique_per_write() {
        let first = temp_path(Path::new("/tmp"), "note.org");
        let second = temp_path(Path::new("/tmp"), "note.org");
        assert_ne!(first, second, "two writes must not share a temp file");
    }

    #[test]
    fn failed_write_leaves_the_previous_file_intact() {
        let directory = std::env::temp_dir().join("inkeri-atomic-intact");
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("note.org");
        atomic_write(&path, "previous").unwrap();
        // The parent directory does not exist, so the write fails before any
        // rename happens; the only copy must stay untouched.
        let missing = directory.join("does-not-exist");
        let target = missing.join("note.org");
        assert!(atomic_write(&target, "replacement").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "previous");
    }
}
