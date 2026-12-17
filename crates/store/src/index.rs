//! The index behind agenda, search and links.
//!
//! It is made from the text of the pages alone and may be dropped at any
//! time. Triggers on `pages` mark what changed, so no write has to remember
//! the index; [`PageStore::indexed`] brings it up to date before a question
//! is answered, in small transactions. If that is cut short, the pages not
//! done yet are still marked and the next question continues with them.

use std::sync::MutexGuard;

use rusqlite::{Connection, OptionalExtension, params};

use crate::Result;
use crate::store::PageStore;

/// Pages indexed per transaction.
const BATCH: usize = 100;

pub(crate) const TABLES: &str = r#"
create table dirty_notes (
    note_id text primary key
);

create table pages_idx (
    note_id      text primary key,
    title        text not null,
    title_key    text not null,
    folder       text
);
create index pages_idx_by_title on pages_idx (title_key);

create table headings_idx (
    note_id        text not null,
    pos            integer not null,
    level          integer not null,
    keyword        text,
    todo_state     text,
    priority       text,
    title          text not null,
    tags           text not null,
    scheduled_date text,
    scheduled_time text,
    scheduled_repeat text,
    deadline_date  text,
    deadline_time  text,
    deadline_repeat  text,
    closed_date    text,
    closed_time    text,
    primary key (note_id, pos)
);
create index headings_idx_scheduled
    on headings_idx (scheduled_date) where scheduled_date is not null;
create index headings_idx_deadline
    on headings_idx (deadline_date) where deadline_date is not null;
create index headings_idx_open
    on headings_idx (note_id) where todo_state = 'open';

-- Dates written in a heading's title or text; `ord` counts them.
create table dates_idx (
    note_id  text not null,
    pos      integer not null,
    ord      integer not null,
    date     text not null,
    time     text,
    repeat   text,
    end_date text,
    primary key (note_id, pos, ord)
);

create table links_idx (
    src_note_id     text not null,
    src_heading_pos integer,
    kind            text not null,
    target          text not null,
    target_key      text,
    description     text
);
create index links_idx_by_src on links_idx (src_note_id);
create index links_idx_by_target on links_idx (kind, target_key);

create table ids_idx (
    id_value     text not null,
    note_id      text not null,
    heading_pos  integer
);
create index ids_idx_by_value on ids_idx (id_value);
create index ids_idx_by_note on ids_idx (note_id);

create virtual table search_idx using fts5(
    title, body,
    note_id unindexed, heading_pos unindexed
);

create trigger pages_index_insert after insert on pages
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;

create trigger pages_index_update after update of source on pages
when old.source is not new.source
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;

create trigger pages_index_delete after delete on pages
begin
    insert into dirty_notes (note_id) values (old.note_id) on conflict (note_id) do nothing;
end;
"#;

pub(crate) const DROP_TRIGGERS: &str = "
drop trigger if exists pages_index_insert;
drop trigger if exists pages_index_update;
drop trigger if exists pages_index_delete;
";

/// The key a title is matched by: trimmed, upper and lower case the same.
pub(crate) fn fold_title(title: &str) -> String {
    title.trim().to_lowercase()
}

impl PageStore {
    /// The connection, with the index up to date for as long as it is held.
    pub(crate) fn indexed(&self) -> Result<MutexGuard<'_, Connection>> {
        let conn = self.conn()?;
        loop {
            let batch: Vec<String> = {
                let mut statement =
                    conn.prepare("select note_id from dirty_notes order by note_id limit ?1")?;
                let rows = statement.query_map(params![BATCH as i64], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            if batch.is_empty() {
                return Ok(conn);
            }
            let tx = conn.unchecked_transaction()?;
            for note_id in &batch {
                index_note(&tx, note_id)?;
                tx.execute(
                    "delete from dirty_notes where note_id = ?1",
                    params![note_id],
                )?;
            }
            tx.commit()?;
        }
    }

    /// Empties the index; the next question makes it again.
    #[doc(hidden)]
    pub fn drop_index(&self) -> Result<()> {
        self.conn()?.execute_batch(
            "delete from pages_idx; delete from headings_idx; delete from dates_idx; \
             delete from links_idx; \
             delete from ids_idx; delete from search_idx; \
             insert or ignore into dirty_notes (note_id) select note_id from pages;",
        )?;
        Ok(())
    }

    /// A deterministic dump of every derived row, for tests that compare an
    /// incremental drain with a rebuild.
    #[doc(hidden)]
    pub fn index_dump(&self) -> Result<Vec<String>> {
        let conn = self.indexed()?;
        let mut out = Vec::new();
        for (name, query) in [
            (
                "pages",
                "select note_id||'|'||title||'|'||title_key||'|'||coalesce(folder,'-') \
                 from pages_idx order by note_id",
            ),
            (
                "headings",
                "select note_id||'|'||pos||'|'||level||'|'||coalesce(keyword,'-')||'|'|| \
                 coalesce(todo_state,'-')||'|'||coalesce(priority,'-')||'|'||title||'|'||tags||'|'|| \
                 coalesce(scheduled_date,'-')||'|'||coalesce(scheduled_time,'-')||'|'|| \
                 coalesce(scheduled_repeat,'-')||'|'|| \
                 coalesce(deadline_date,'-')||'|'||coalesce(deadline_time,'-')||'|'|| \
                 coalesce(deadline_repeat,'-')||'|'|| \
                 coalesce(closed_date,'-')||'|'||coalesce(closed_time,'-') \
                 from headings_idx order by note_id, pos",
            ),
            (
                "dates",
                "select note_id||'|'||pos||'|'||ord||'|'||date||'|'||coalesce(time,'-')||'|'|| \
                 coalesce(repeat,'-')||'|'||coalesce(end_date,'-') \
                 from dates_idx order by note_id, pos, ord",
            ),
            (
                "links",
                "select src_note_id||'|'||coalesce(src_heading_pos,-1)||'|'||kind||'|'||target||'|'|| \
                 coalesce(target_key,'-')||'|'||coalesce(description,'-') \
                 from links_idx order by src_note_id, rowid",
            ),
            (
                "ids",
                "select note_id||'|'||id_value||'|'||coalesce(heading_pos,-1) from ids_idx \
                 order by note_id, id_value, coalesce(heading_pos,-1)",
            ),
            (
                "search",
                "select note_id||'|'||coalesce(heading_pos,-1)||'|'||title||'|'||body from search_idx \
                 order by note_id, coalesce(heading_pos,-1)",
            ),
        ] {
            let mut statement = conn.prepare(query)?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            for row in rows {
                out.push(format!("{name}: {}", row?));
            }
        }
        Ok(out)
    }
}

/// Replace one note's derived rows with those of its current local text.
fn index_note(conn: &Connection, note_id: &str) -> Result<()> {
    for table in ["pages_idx", "headings_idx", "dates_idx", "ids_idx"] {
        conn.execute(
            &format!("delete from {table} where note_id = ?1"),
            params![note_id],
        )?;
    }
    conn.execute(
        "delete from links_idx where src_note_id = ?1",
        params![note_id],
    )?;
    conn.execute(
        "delete from search_idx where note_id = ?1",
        params![note_id],
    )?;

    let source: Option<String> = conn
        .query_row(
            "select source from pages where note_id = ?1",
            params![note_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(source) = source else {
        return Ok(());
    };
    let projection = inkeri_core::project(&source);

    conn.execute(
        "insert into pages_idx (note_id, title, title_key, folder) \
         values (?1, ?2, ?3, ?4)",
        params![
            note_id,
            projection.meta.title,
            fold_title(&projection.meta.title),
            projection.meta.folder
        ],
    )?;
    conn.execute(
        "insert into search_idx (title, body, note_id, heading_pos) \
         values (?1, ?2, ?3, null)",
        params![projection.meta.title, projection.preamble, note_id],
    )?;
    for heading in &projection.headings {
        let tags = if heading.tags.is_empty() {
            String::new()
        } else {
            format!(",{},", heading.tags.join(","))
        };
        let stamp = |stamp: &Option<inkeri_core::ProjectedStamp>| {
            (
                stamp.as_ref().map(|stamp| stamp.date.clone()),
                stamp.as_ref().and_then(|stamp| stamp.time.clone()),
            )
        };
        let (scheduled_date, scheduled_time) = stamp(&heading.scheduled);
        let (deadline_date, deadline_time) = stamp(&heading.deadline);
        let (closed_date, closed_time) = stamp(&heading.closed);
        conn.execute(
            "insert into headings_idx (note_id, pos, level, keyword, todo_state, \
             priority, title, tags, scheduled_date, scheduled_time, scheduled_repeat, \
             deadline_date, deadline_time, deadline_repeat, closed_date, closed_time) \
             values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                note_id,
                heading.pos as i64,
                i64::from(heading.level),
                heading.keyword,
                heading.todo_state,
                heading.priority.map(|c| c.to_string()),
                heading.title,
                tags,
                scheduled_date,
                scheduled_time,
                heading.scheduled_repeat,
                deadline_date,
                deadline_time,
                heading.deadline_repeat,
                closed_date,
                closed_time,
            ],
        )?;
        for (ord, date) in heading.dates.iter().enumerate() {
            conn.execute(
                "insert into dates_idx (note_id, pos, ord, date, time, repeat, end_date) \
                 values (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    note_id,
                    heading.pos as i64,
                    ord as i64,
                    date.stamp.date,
                    date.stamp.time,
                    date.repeat,
                    date.end,
                ],
            )?;
        }
        conn.execute(
            "insert into search_idx (title, body, note_id, heading_pos) \
             values (?1, ?2, ?3, ?4)",
            params![heading.title, heading.text, note_id, heading.pos as i64],
        )?;
    }
    for link in &projection.links {
        let target_key = match link.kind {
            inkeri_core::LinkKind::Id => {
                inkeri_core::link_id_value(&link.target).map(str::to_lowercase)
            }
            inkeri_core::LinkKind::Bare => Some(fold_title(&link.target)),
            _ => None,
        };
        conn.execute(
            "insert into links_idx (src_note_id, src_heading_pos, kind, target, \
             target_key, description) values (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                note_id,
                link.src_heading_pos.map(|pos| pos as i64),
                link.kind.as_str(),
                link.target,
                target_key,
                link.description,
            ],
        )?;
    }
    for id in &projection.ids {
        conn.execute(
            "insert into ids_idx (id_value, note_id, heading_pos) \
             values (?1, ?2, ?3)",
            params![
                id.value.to_lowercase(),
                note_id,
                id.heading_pos.map(|pos| pos as i64)
            ],
        )?;
    }
    Ok(())
}
