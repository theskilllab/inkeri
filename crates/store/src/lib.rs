//! Where the desktop app keeps its pages.
//!
//! [`PageStore`] is one SQLite file. It holds the org text of every page and
//! an index made from that text, which answers the agenda, search and link
//! questions. Nothing here uses the network: carrying pages to other devices
//! is the job of `crates/p2p`, through the app.

mod export;
mod files;
mod index;
mod query;
mod store;

pub use export::{ExportEntry, export_zip};
pub use files::{atomic_write, atomic_write_bytes, write_chosen_file};
pub use query::{AgendaItem, AgendaQuery, Backlink, LinkResolution, SearchHit};
pub use store::{PageDoc, PageKind, PageStore, PageSummary};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("page not found: {0}")]
    NotFound(String),
    #[error("not a date (expected YYYY-MM-DD): '{0}'")]
    NotADate(String),
    #[error("page store: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("{0}")]
    Other(String),
}

pub type Result<T> = std::result::Result<T, StoreError>;
