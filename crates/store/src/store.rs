//! The pages themselves: the SQLite file and everything that changes it.

use std::path::Path;
use std::str::FromStr;
use std::sync::{Arc, Mutex, MutexGuard};

use inkeri_core::{Date, page_title, set_page_title};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use uuid::Uuid;

use crate::{Result, StoreError, index};

/// Set on every connection: a write-ahead log, so a crash cannot damage the
/// file, and a bounded wait when another process has it open.
const CONNECTION_PRAGMAS: &str = "
    pragma busy_timeout = 5000;
    pragma journal_mode = WAL;
    pragma synchronous = NORMAL;
";

/// The version of the tables, kept in SQLite's `user_version`.
///
/// 1: pages and an index. 2: the index has the dates written in the text.
const LAYOUT: i64 = 2;

/// `journal_date` is set for a journal day and empty for an ordinary page.
/// Times are Unix seconds.
const PAGES: &str = "
create table pages (
    note_id      text primary key,
    source       text not null,
    journal_date text unique,
    created_at   integer not null,
    updated_at   integer not null
);
";

/// Takes the pages over from a file made before the layout had a version.
const TAKE_OVER: &str = "
insert into pages (note_id, source, journal_date, created_at, updated_at)
    select note_id, local_source, journal_date, coalesce(created_at, updated_at), updated_at
    from notes;
";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PageKind {
    Page,
    Journal,
}

/// One row of the page list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub note_id: String,
    pub title: String,
    pub folder: Option<String>,
    pub kind: PageKind,
    /// `YYYY-MM-DD`, for a journal day.
    pub journal_date: Option<String>,
    pub updated_at: i64,
    pub created_at: i64,
}

/// One page with its text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageDoc {
    pub note_id: String,
    pub title: String,
    pub source: String,
    pub updated_at: i64,
}

/// The open store. Clones share one connection, so calls take turns.
///
/// It is the only copy of a page this device has until the device is paired.
#[derive(Clone)]
pub struct PageStore {
    conn: Arc<Mutex<Connection>>,
}

impl PageStore {
    /// Opens the store at `path`, creating it when it does not exist.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::prepare(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::prepare(Connection::open_in_memory()?)
    }

    fn prepare(mut conn: Connection) -> Result<Self> {
        conn.execute_batch(CONNECTION_PRAGMAS)?;
        let layout: i64 = conn.query_row("pragma user_version", [], |row| row.get(0))?;
        if layout > LAYOUT {
            return Err(StoreError::Other(
                "these pages were saved by a newer version of Inkeri; please update".to_owned(),
            ));
        }
        if layout < LAYOUT {
            let tx = conn.transaction()?;
            let earlier = tables(&tx)?;
            // From layout 1 on, `pages` is where the notes are. Everything but
            // the notes is made from them again; those tables may differ.
            let notes = if layout == 0 { "notes" } else { "pages" };
            for table in &earlier {
                if table != notes {
                    tx.execute_batch(&format!("drop table if exists \"{table}\";"))?;
                }
            }
            if layout == 0 {
                tx.execute_batch(PAGES)?;
                tx.execute_batch(index::TABLES)?;
                if earlier.iter().any(|table| table == "notes") {
                    tx.execute_batch(TAKE_OVER)?;
                    tx.execute_batch("drop table notes;")?;
                }
            } else {
                // These stayed with `pages`.
                tx.execute_batch(index::DROP_TRIGGERS)?;
                tx.execute_batch(index::TABLES)?;
                tx.execute_batch("insert into dirty_notes (note_id) select note_id from pages;")?;
            }
            tx.pragma_update(None, "user_version", LAYOUT)?;
            tx.commit()?;
        }
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub(crate) fn conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| StoreError::Other("the page store stopped after an error".to_owned()))
    }

    /// Every page, most recently edited first.
    pub fn list_pages(&self) -> Result<Vec<PageSummary>> {
        let conn = self.indexed()?;
        let mut statement = conn.prepare(
            "select p.note_id, i.title, i.folder, p.journal_date, p.updated_at, p.created_at \
             from pages p join pages_idx i on i.note_id = p.note_id \
             order by p.updated_at desc, p.note_id",
        )?;
        let rows = statement.query_map([], |row| {
            let journal_date: Option<String> = row.get(3)?;
            Ok(PageSummary {
                note_id: row.get(0)?,
                title: row.get(1)?,
                folder: row.get(2)?,
                kind: if journal_date.is_some() {
                    PageKind::Journal
                } else {
                    PageKind::Page
                },
                journal_date,
                updated_at: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// One page with its text, or `None` for an id that is not here.
    pub fn open_page(&self, note_id: &str) -> Result<Option<PageDoc>> {
        let conn = self.conn()?;
        page_where(&conn, "note_id", note_id)
    }

    /// The journal page of `date` (`YYYY-MM-DD`), `None` until that day is
    /// first saved.
    pub fn journal_page(&self, date: &str) -> Result<Option<PageDoc>> {
        let day = parse_day(date)?.to_string();
        let conn = self.conn()?;
        page_where(&conn, "journal_date", &day)
    }

    /// Makes the page of a journal day. A day that has a page already is left
    /// as it is and returned: the caller did not know its text, so writing
    /// would destroy it. Editing a day is [`PageStore::save_page`].
    pub fn create_journal(&self, date: &str, source: &str, now: i64) -> Result<PageDoc> {
        let day = parse_day(date)?.to_string();
        let conn = self.conn()?;
        conn.execute(
            "insert into pages (note_id, source, journal_date, created_at, updated_at) \
             values (?1, ?2, ?3, ?4, ?4) \
             on conflict (journal_date) do nothing",
            params![Uuid::new_v4().to_string(), source, day, now],
        )?;
        page_where(&conn, "journal_date", &day)?.ok_or(StoreError::NotFound(day))
    }

    /// Saves the text of a page that exists.
    pub fn save_page(&self, note_id: &str, source: &str, now: i64) -> Result<PageDoc> {
        let conn = self.conn()?;
        save(&conn, note_id, source, now)
    }

    /// Makes a page with an id of its own.
    pub fn create_page(&self, source: &str, now: i64) -> Result<PageDoc> {
        let note_id = Uuid::new_v4().to_string();
        self.conn()?.execute(
            "insert into pages (note_id, source, created_at, updated_at) values (?1, ?2, ?3, ?3)",
            params![note_id, source, now],
        )?;
        Ok(doc(note_id, source.to_owned(), now))
    }

    /// Renames a page by editing its `#+TITLE:` line.
    pub fn rename_page(&self, note_id: &str, title: &str, now: i64) -> Result<PageDoc> {
        let conn = self.conn()?;
        let page = page_where(&conn, "note_id", note_id)?
            .ok_or_else(|| StoreError::NotFound(note_id.to_owned()))?;
        save(&conn, note_id, &set_page_title(&page.source, title), now)
    }

    /// Deletes a page. One that is not here is not an error, so a deletion
    /// that arrives twice is harmless.
    pub fn delete_page(&self, note_id: &str) -> Result<()> {
        self.conn()?
            .execute("delete from pages where note_id = ?1", params![note_id])?;
        Ok(())
    }
}

fn doc(note_id: String, source: String, updated_at: i64) -> PageDoc {
    PageDoc {
        note_id,
        title: page_title(&source),
        source,
        updated_at,
    }
}

fn page_where(conn: &Connection, column: &str, value: &str) -> Result<Option<PageDoc>> {
    Ok(conn
        .query_row(
            &format!("select note_id, source, updated_at from pages where {column} = ?1"),
            params![value],
            |row| Ok(doc(row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

fn save(conn: &Connection, note_id: &str, source: &str, now: i64) -> Result<PageDoc> {
    let changed = conn.execute(
        "update pages set source = ?1, updated_at = ?2 where note_id = ?3",
        params![source, now, note_id],
    )?;
    if changed == 0 {
        return Err(StoreError::NotFound(note_id.to_owned()));
    }
    Ok(doc(note_id.to_owned(), source.to_owned(), now))
}

/// The tables in the file, without the ones SQLite keeps for itself and the
/// ones that belong to the search index and go away with it.
fn tables(conn: &Connection) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "select name from sqlite_master where type = 'table' \
         and name not like 'sqlite\\_%' escape '\\' and name not like 'search\\_idx\\_%' escape '\\'",
    )?;
    let rows = statement.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn parse_day(raw: &str) -> Result<Date> {
    Date::from_str(raw.trim()).map_err(|_| StoreError::NotADate(raw.to_owned()))
}
