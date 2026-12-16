//! The backup archive: every page as one `.org` file in a local zip.
//!
//! The UI owns the folder and file naming (it is the only place that knows a
//! page's derived title and `#+FOLDER:`), and hands the ready entries here.
//! Building the archive is a pure function so it tests without a store or a
//! window manager.

use std::io::{Cursor, Write};

use serde::{Deserialize, Serialize};

use crate::{Result, StoreError};

/// One file inside the backup archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportEntry {
    /// Relative path with `/` separators, e.g. `Work/Alpha.org` or
    /// `journal/2026/2026-11-09.org`.
    pub path: String,
    /// The page's org source.
    pub source: String,
}

fn store_error(message: impl std::fmt::Display) -> StoreError {
    StoreError::Other(format!("export archive: {message}"))
}

/// Rejects paths that would escape the archive or confuse extractors. The
/// naming code only makes relative paths, so a failure here means a bug.
pub fn validate_export_path(path: &str) -> Result<()> {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return Err(store_error(format!("unsafe archive path '{path}'")));
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(store_error(format!("unsafe archive path '{path}'")));
        }
    }
    Ok(())
}

/// Builds a zip archive from the entries. An empty list produces a valid,
/// empty zip (the UI disables export before that, but the writer is total).
/// Entries are deflated because org text shrinks many times over.
pub fn export_zip(entries: &[ExportEntry]) -> Result<Vec<u8>> {
    for entry in entries {
        validate_export_path(&entry.path)?;
    }
    let cursor = Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(cursor);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);
    for entry in entries {
        writer
            .start_file(entry.path.as_str(), options)
            .map_err(store_error)?;
        writer
            .write_all(entry.source.as_bytes())
            .map_err(store_error)?;
    }
    let cursor = writer.finish().map_err(store_error)?;
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    fn entry(path: &str, source: &str) -> ExportEntry {
        ExportEntry {
            path: path.to_owned(),
            source: source.to_owned(),
        }
    }

    #[test]
    fn every_entry_round_trips_with_its_path_and_text() {
        let entries = vec![
            entry("Work/Alpha.org", "#+TITLE: Alpha\n* One\n"),
            entry("journal/2026/2026-11-09.org", "#+TITLE: 2026-11-09\n"),
            entry("Ünicode & spaces.org", "#+TITLE: Ünicode & spaces\n"),
        ];
        let bytes = export_zip(&entries).unwrap();
        assert!(bytes.starts_with(b"PK\x03\x04"), "not a zip archive");
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(archive.len(), entries.len());
        for entry in entries {
            let mut file = archive.by_name(&entry.path).unwrap();
            let mut text = String::new();
            file.read_to_string(&mut text).unwrap();
            assert_eq!(text, entry.source, "text changed for {}", entry.path);
        }
    }

    #[test]
    fn an_empty_export_is_a_valid_empty_zip() {
        let bytes = export_zip(&[]).unwrap();
        let archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(archive.len(), 0);
    }

    #[test]
    fn unsafe_paths_are_refused() {
        for path in [
            "",
            "/absolute.org",
            "../escape.org",
            "Work/../../escape.org",
            "Work\\Alpha.org",
            "Work//Alpha.org",
            "Work/./Alpha.org",
        ] {
            let error = export_zip(&[entry(path, "x")]).unwrap_err();
            assert!(
                error.to_string().contains("unsafe archive path"),
                "{path}: {error}"
            );
        }
    }
}
