//! Questions answered from the index: agenda, to-dos, search and links.

use std::str::FromStr;

use inkeri_core::{Date, LinkKind, classify_link, link_id_value};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};

use crate::Result;
use crate::index::fold_title;
use crate::store::{PageStore, parse_day};

const AGENDA_LIMIT: usize = 500;
const TODO_LIMIT: usize = 500;
const SEARCH_LIMIT: usize = 50;

fn limit_or(limit: Option<usize>, most: usize) -> usize {
    limit.map_or(most, |limit| limit.clamp(1, most))
}

/// Which dated headings to list. Days are `YYYY-MM-DD` and inclusive.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgendaQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    /// The day it is for the user. Repeating items start at their first
    /// occurrence on or after it.
    pub today: Option<String>,
    pub include_closed: bool,
    /// List a repeating item once, at its next occurrence.
    pub collapse: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgendaItem {
    pub note_id: String,
    pub note_title: String,
    pub heading_pos: i64,
    pub level: i64,
    pub title: String,
    pub keyword: Option<String>,
    pub tags: Vec<String>,
    /// `open`, `done` or `cancelled`.
    pub state: Option<String>,
    /// `scheduled`, `deadline`, `timestamp` for a date written in the title or
    /// text, or `closed` for an undated done row.
    pub kind: String,
    /// Which of the heading's written dates a `timestamp` is.
    pub stamp: Option<i64>,
    /// The occurrence date this row belongs to; empty for an unscheduled to-do.
    pub date: String,
    pub time: Option<String>,
    /// The timestamp's repeater (`+1w`), when it repeats.
    pub repeat: Option<String>,
    pub closed_date: Option<String>,
    pub closed_time: Option<String>,
}

/// One indexed timestamp: its base date, time and repeater.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AgendaStamp {
    date: String,
    time: Option<String>,
    repeat: Option<String>,
}

impl AgendaStamp {
    /// Every occurrence in the range, from the reference date when repeating.
    fn occurrences(
        &self,
        from: Option<Date>,
        reference: Option<Date>,
        to: Option<Date>,
        limit: usize,
    ) -> Vec<Date> {
        let Ok(base) = inkeri_core::Date::from_str(&self.date) else {
            return Vec::new();
        };
        // A plain timestamp keeps its date even when it is in the past; only a
        // repeater starts at the reference day (today when no `from` is set).
        let repeats = self
            .repeat
            .as_deref()
            .and_then(|text| text.parse::<inkeri_core::Interval>().ok())
            .filter(|interval| interval.unit != inkeri_core::IntervalUnit::Hour);
        let Some(interval) = repeats else {
            let after_start = from.is_none_or(|start| base >= start);
            let before_end = to.is_none_or(|end| base <= end);
            return if after_start && before_end {
                vec![base]
            } else {
                Vec::new()
            };
        };
        let mut timestamp = inkeri_core::Timestamp::new(inkeri_core::TimestampKind::Active, base);
        timestamp.repeater = Some(interval);
        inkeri_core::occurrences(&timestamp, reference.or(from), to, limit)
    }

    /// Every day of a range that ends on `end`.
    fn days_until(
        &self,
        end: Date,
        from: Option<Date>,
        to: Option<Date>,
        limit: usize,
    ) -> Vec<Date> {
        let Ok(base) = Date::from_str(&self.date) else {
            return Vec::new();
        };
        let first = from.map_or(base, |from| from.max(base));
        let last = to.map_or(end, |to| to.min(end));
        (0..limit as i64)
            .map(|offset| first.add_days(offset))
            .take_while(|day| *day <= last)
            .collect()
    }

    /// The date to show for an open item: the anchor when it does not repeat,
    /// otherwise the next occurrence on or after `today`.
    fn next(&self, today: Option<Date>) -> Option<String> {
        let Ok(base) = inkeri_core::Date::from_str(&self.date) else {
            return None;
        };
        match (self.repeat.as_deref(), today) {
            (Some(_), Some(today)) => {
                let timestamp = agenda_timestamp(base, self.repeat.as_deref());
                inkeri_core::occurrences(&timestamp, Some(today), None, 1)
                    .first()
                    .map(ToString::to_string)
            }
            _ => Some(self.date.clone()),
        }
    }
}

fn agenda_timestamp(base: Date, repeat: Option<&str>) -> inkeri_core::Timestamp {
    let mut timestamp = inkeri_core::Timestamp::new(inkeri_core::TimestampKind::Active, base);
    timestamp.repeater = repeat.and_then(|text| text.parse().ok());
    timestamp
}

struct AgendaRow {
    note_id: String,
    note_title: String,
    heading_pos: i64,
    level: i64,
    title: String,
    keyword: Option<String>,
    state: Option<String>,
    tags: Vec<String>,
    scheduled: Option<AgendaStamp>,
    deadline: Option<AgendaStamp>,
    closed: Option<String>,
    closed_time: Option<String>,
}

impl AgendaRow {
    fn item(&self, kind: &str, date: &str) -> AgendaItem {
        let (repeat, time) = match kind {
            "scheduled" => self.scheduled.as_ref().map_or((None, None), |stamp| {
                (stamp.repeat.clone(), stamp.time.clone())
            }),
            "deadline" => self.deadline.as_ref().map_or((None, None), |stamp| {
                (stamp.repeat.clone(), stamp.time.clone())
            }),
            _ => (None, None),
        };
        AgendaItem {
            note_id: self.note_id.clone(),
            note_title: self.note_title.clone(),
            heading_pos: self.heading_pos,
            level: self.level,
            title: self.title.clone(),
            keyword: self.keyword.clone(),
            tags: self.tags.clone(),
            state: self.state.clone(),
            kind: kind.to_owned(),
            stamp: None,
            date: date.to_owned(),
            time,
            repeat,
            closed_date: self.closed.clone(),
            closed_time: self.closed_time.clone(),
        }
    }
}

fn read_agenda_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgendaRow> {
    let stamp = |date: Option<String>, time: Option<String>, repeat: Option<String>| {
        date.map(|date| AgendaStamp { date, time, repeat })
    };
    Ok(AgendaRow {
        note_id: row.get(0)?,
        note_title: row.get(1)?,
        heading_pos: row.get(2)?,
        level: row.get(3)?,
        title: row.get(4)?,
        keyword: row.get(5)?,
        state: row.get(6)?,
        tags: split_tags(&row.get::<_, String>(7)?),
        scheduled: stamp(row.get(8)?, row.get(9)?, row.get(10)?),
        deadline: stamp(row.get(11)?, row.get(12)?, row.get(13)?),
        closed: row.get(14)?,
        closed_time: row.get(15)?,
    })
}

fn agenda_kind_rank(kind: &str) -> u8 {
    match kind {
        "scheduled" => 0,
        "deadline" => 1,
        _ => 2,
    }
}

fn finish_agenda(mut items: Vec<AgendaItem>, limit: usize) -> Vec<AgendaItem> {
    items.sort_by(|left, right| {
        (
            left.date.as_str(),
            left.time.as_deref().unwrap_or(""),
            left.note_title.as_str(),
            left.heading_pos,
            left.kind.as_str(),
        )
            .cmp(&(
                right.date.as_str(),
                right.time.as_deref().unwrap_or(""),
                right.note_title.as_str(),
                right.heading_pos,
                right.kind.as_str(),
            ))
    });
    items.truncate(limit);
    items
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub note_id: String,
    pub page_title: String,
    /// `None` for a match in the page title or its preamble.
    pub heading_pos: Option<i64>,
    pub heading_title: Option<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub note_id: String,
    pub page_title: String,
    pub heading_pos: Option<i64>,
    pub heading_title: Option<String>,
    pub description: Option<String>,
}

/// What a link target points at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LinkResolution {
    Page {
        note_id: String,
        /// The heading that claims the `:ID:`, for an `id:` link to a heading.
        heading_pos: Option<i64>,
        /// Several pages claim the target; the preferred one is returned.
        ambiguous: bool,
    },
    /// No page matches: shown as a "missing page".
    Missing,
    /// `file:`, `http:`, in-file targets and other schemes are not page links.
    NotAPage,
}

impl PageStore {
    // ---- agenda ----------------------------------------------------------

    /// Headings with a scheduled or deadline date or a date in their text, by
    /// date. A repeating item shows its occurrences in the range and is never
    /// overdue because its first date is old. A date in the text is when
    /// something happens, not a task: it is never overdue either, so without
    /// `from` those start at `today`.
    pub fn agenda(&self, query: &AgendaQuery) -> Result<Vec<AgendaItem>> {
        let day = |raw: &Option<String>| raw.as_deref().map(parse_day).transpose();
        let (from, to, today) = (day(&query.from)?, day(&query.to)?, day(&query.today)?);
        let limit = limit_or(query.limit, AGENDA_LIMIT);
        let conn = self.indexed()?;
        let mut statement = conn.prepare(
            "select h.note_id, p.title, h.pos, h.level, h.title, h.keyword, h.todo_state, h.tags, \
                    h.scheduled_date, h.scheduled_time, h.scheduled_repeat, \
                    h.deadline_date, h.deadline_time, h.deadline_repeat, \
                    h.closed_date, h.closed_time \
             from headings_idx h join pages_idx p on p.note_id = h.note_id \
             where (h.scheduled_date is not null or h.deadline_date is not null) \
               and (?1 or h.todo_state is null or h.todo_state = 'open') \
             order by h.note_id, h.pos",
        )?;
        let rows = statement.query_map(params![query.include_closed], read_agenda_row)?;
        let start = from.or(today);
        let mut items = Vec::new();
        for row in rows {
            let row = row?;
            for (kind, stamp) in [("scheduled", &row.scheduled), ("deadline", &row.deadline)] {
                let Some(stamp) = stamp else { continue };
                let cap = if query.collapse { 1 } else { limit };
                for date in stamp.occurrences(from, start, to, cap) {
                    items.push(row.item(kind, &date.to_string()));
                }
            }
        }
        let mut statement = conn.prepare(
            "select h.note_id, p.title, h.pos, h.level, h.title, h.keyword, h.todo_state, h.tags, \
                    d.date, d.time, d.repeat, null, null, null, \
                    h.closed_date, h.closed_time, d.ord, d.end_date \
             from dates_idx d \
             join headings_idx h on h.note_id = d.note_id and h.pos = d.pos \
             join pages_idx p on p.note_id = d.note_id \
             where (?1 or h.todo_state is null or h.todo_state = 'open') \
               and (?2 is null or d.date <= ?2) \
               and (?3 is null or d.repeat is not null or coalesce(d.end_date, d.date) >= ?3) \
             order by d.note_id, d.pos, d.ord",
        )?;
        let rows = statement.query_map(
            params![
                query.include_closed,
                to.map(|day| day.to_string()),
                start.map(|day| day.to_string())
            ],
            |row| {
                Ok((
                    read_agenda_row(row)?,
                    row.get::<_, i64>(16)?,
                    row.get::<_, Option<String>>(17)?,
                ))
            },
        )?;
        for row in rows {
            let (row, ord, end) = row?;
            let Some(stamp) = &row.scheduled else {
                continue;
            };
            let cap = if query.collapse { 1 } else { limit };
            let dates = match end.as_deref().map(Date::from_str) {
                Some(Ok(end)) => stamp.days_until(end, start, to, cap),
                _ => stamp.occurrences(start, start, to, cap),
            };
            for date in dates {
                items.push(AgendaItem {
                    kind: "timestamp".to_owned(),
                    stamp: Some(ord),
                    ..row.item("scheduled", &date.to_string())
                });
            }
        }
        Ok(finish_agenda(items, limit))
    }

    /// Open to-do headings, scheduled ones first. A repeating item reports its
    /// next occurrence, not its old anchor.
    pub fn open_todos(&self, today: Option<&str>, limit: Option<usize>) -> Result<Vec<AgendaItem>> {
        let today = today.map(parse_day).transpose()?;
        let conn = self.indexed()?;
        let mut statement = conn.prepare(
            "select h.note_id, p.title, h.pos, h.level, h.title, h.keyword, h.todo_state, h.tags, \
                    h.scheduled_date, h.scheduled_time, h.scheduled_repeat, \
                    h.deadline_date, h.deadline_time, h.deadline_repeat, \
                    h.closed_date, h.closed_time \
             from headings_idx h join pages_idx p on p.note_id = h.note_id \
             where h.todo_state = 'open' \
             order by h.note_id, h.pos",
        )?;
        let rows = statement.query_map([], read_agenda_row)?;
        let mut items = Vec::new();
        for row in rows {
            let row = row?;
            let scheduled = row.scheduled.as_ref().and_then(|stamp| stamp.next(today));
            let deadline = row.deadline.as_ref().and_then(|stamp| stamp.next(today));
            let (kind, date) = match (&scheduled, &deadline) {
                (Some(date), _) => ("scheduled", date.clone()),
                (None, Some(date)) => ("deadline", date.clone()),
                (None, None) => ("scheduled", String::new()),
            };
            items.push(row.item(kind, &date));
        }
        // Scheduled items first, then deadlines, then undated to-dos; within a
        // group the earliest date wins.
        items.sort_by(|left, right| {
            (
                left.date.is_empty(),
                agenda_kind_rank(&left.kind),
                left.date.as_str(),
                left.time.as_deref().unwrap_or(""),
                left.note_title.as_str(),
                left.heading_pos,
            )
                .cmp(&(
                    right.date.is_empty(),
                    agenda_kind_rank(&right.kind),
                    right.date.as_str(),
                    right.time.as_deref().unwrap_or(""),
                    right.note_title.as_str(),
                    right.heading_pos,
                ))
        });
        items.truncate(limit_or(limit, TODO_LIMIT));
        Ok(items)
    }

    /// DONE headings, newest `CLOSED:` first. Cancelled headings never appear.
    pub fn recently_done(&self, limit: Option<usize>) -> Result<Vec<AgendaItem>> {
        let conn = self.indexed()?;
        let mut statement = conn.prepare(
            "select h.note_id, p.title, h.pos, h.level, h.title, h.keyword, h.todo_state, h.tags, \
                    h.scheduled_date, h.scheduled_time, h.scheduled_repeat, \
                    h.deadline_date, h.deadline_time, h.deadline_repeat, \
                    h.closed_date, h.closed_time \
             from headings_idx h join pages_idx p on p.note_id = h.note_id \
             where h.todo_state = 'done' \
             order by h.closed_date is null, h.closed_date desc, h.closed_time desc, \
                      p.title, h.pos",
        )?;
        let rows = statement.query_map([], read_agenda_row)?;
        let mut items = Vec::new();
        for row in rows {
            let row = row?;
            let (kind, date) = match (&row.scheduled, &row.deadline, &row.closed) {
                (Some(stamp), _, _) => ("scheduled", stamp.date.clone()),
                (None, Some(stamp), _) => ("deadline", stamp.date.clone()),
                (None, None, Some(date)) => ("closed", date.clone()),
                (None, None, None) => ("closed", String::new()),
            };
            items.push(row.item(kind, &date));
        }
        items.truncate(limit_or(limit, TODO_LIMIT));
        Ok(items)
    }
    // ---- search ----------------------------------------------------------

    /// Full-text search over page titles, preambles and headings. Every word
    /// is matched as a prefix; the query is never read as FTS syntax.
    pub fn search(&self, query: &str, limit: Option<usize>) -> Result<Vec<SearchHit>> {
        let Some(pattern) = fts_pattern(query) else {
            return Ok(Vec::new());
        };
        let conn = self.indexed()?;
        let mut statement = conn.prepare(
            "select search_idx.note_id, p.title, search_idx.heading_pos, h.title, \
                    snippet(search_idx, -1, '[', ']', '…', 12) \
             from search_idx \
             join pages_idx p on p.note_id = search_idx.note_id \
             left join headings_idx h \
               on h.note_id = search_idx.note_id and h.pos = search_idx.heading_pos \
             where search_idx match ?1 order by rank limit ?2",
        )?;
        let rows = statement.query_map(
            params![pattern, limit_or(limit, SEARCH_LIMIT) as i64],
            |row| {
                Ok(SearchHit {
                    note_id: row.get(0)?,
                    page_title: row.get(1)?,
                    heading_pos: row.get(2)?,
                    heading_title: row.get(3)?,
                    snippet: row.get(4)?,
                })
            },
        )?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    // ---- links -----------------------------------------------------------

    /// Which page a link target as written (`id:…`, a title, `https:…`)
    /// points at. Answered when asked and never stored, so a page that
    /// arrives late or is renamed leaves nothing stale.
    pub fn resolve_link(&self, target: &str) -> Result<LinkResolution> {
        resolve(&*self.indexed()?, classify_link(target), target)
    }

    /// Links in other pages that point at `note_id`, with
    /// the heading they sit under as context.
    pub fn backlinks(&self, note_id: &str) -> Result<Vec<Backlink>> {
        let conn = self.indexed()?;
        let (key, claimed): (String, Vec<String>) = {
            let key: Option<String> = conn
                .query_row(
                    "select title_key from pages_idx where note_id = ?1",
                    params![note_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(key) = key else {
                return Ok(Vec::new());
            };
            let mut statement = conn.prepare("select id_value from ids_idx where note_id = ?1")?;
            let mut claimed: Vec<String> = statement
                .query_map(params![note_id], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            claimed.push(note_id.to_lowercase());
            (key, claimed)
        };

        struct Candidate {
            src_note_id: String,
            src_heading_pos: Option<i64>,
            kind: String,
            target: String,
            description: Option<String>,
        }
        let candidates: Vec<Candidate> = {
            let placeholders = (3..3 + claimed.len())
                .map(|index| format!("?{index}"))
                .collect::<Vec<_>>()
                .join(",");
            let mut statement = conn.prepare(&format!(
                "select l.src_note_id, l.src_heading_pos, l.kind, l.target, l.description \
                 from links_idx l join pages n on n.note_id = l.src_note_id \
                 where l.src_note_id != ?1 \
                   and ((l.kind = 'id' and l.target_key in ({placeholders})) \
                        or (l.kind = 'bare' and l.target_key = ?2)) \
                 order by n.created_at, l.src_note_id, l.rowid"
            ))?;
            let mut ordered = vec![note_id.to_owned(), key];
            ordered.extend(claimed);
            let rows = statement.query_map(params_from_iter(ordered.iter()), |row| {
                Ok(Candidate {
                    src_note_id: row.get(0)?,
                    src_heading_pos: row.get(1)?,
                    kind: row.get(2)?,
                    target: row.get(3)?,
                    description: row.get(4)?,
                })
            })?;
            rows.collect::<std::result::Result<_, _>>()?
        };

        let mut backlinks = Vec::new();
        for candidate in candidates {
            let kind = if candidate.kind == "id" {
                LinkKind::Id
            } else {
                LinkKind::Bare
            };
            let LinkResolution::Page {
                note_id: target, ..
            } = resolve(&conn, kind, &candidate.target)?
            else {
                continue;
            };
            if target != note_id {
                continue;
            }
            let page_title: String = conn
                .query_row(
                    "select title from pages_idx where note_id = ?1",
                    params![candidate.src_note_id],
                    |row| row.get(0),
                )
                .optional()?
                .unwrap_or_default();
            let heading_title: Option<String> = match candidate.src_heading_pos {
                Some(pos) => conn
                    .query_row(
                        "select title from headings_idx where note_id = ?1 and pos = ?2",
                        params![candidate.src_note_id, pos],
                        |row| row.get(0),
                    )
                    .optional()?,
                None => None,
            };
            backlinks.push(Backlink {
                note_id: candidate.src_note_id,
                page_title,
                heading_pos: candidate.src_heading_pos,
                heading_title,
                description: candidate.description,
            });
        }
        Ok(backlinks)
    }
}

fn resolve(conn: &Connection, kind: LinkKind, target: &str) -> Result<LinkResolution> {
    match kind {
        LinkKind::Id => {
            let Some(value) = link_id_value(target).map(str::to_lowercase) else {
                return Ok(LinkResolution::Missing);
            };
            // 1. a page or heading :ID: here.
            let mut statement = conn.prepare(
                "select i.note_id, i.heading_pos from ids_idx i \
                     join pages n on n.note_id = i.note_id \
                     where i.id_value = ?1 \
                     order by n.created_at, i.note_id, i.heading_pos",
            )?;
            let claims: Vec<(String, Option<i64>)> = statement
                .query_map(params![value], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<std::result::Result<_, _>>()?;
            if !claims.is_empty() {
                let mut notes: Vec<&str> = claims.iter().map(|c| c.0.as_str()).collect();
                notes.dedup();
                let preferred = claims
                    .iter()
                    .find(|(note_id, _)| note_id.eq_ignore_ascii_case(&value))
                    .unwrap_or(&claims[0]);
                return Ok(LinkResolution::Page {
                    note_id: preferred.0.clone(),
                    heading_pos: preferred.1,
                    ambiguous: notes.len() > 1,
                });
            }
            // 2. the note id itself.
            let by_id: Option<String> = conn
                .query_row(
                    "select note_id from pages where lower(note_id) = ?1",
                    params![value],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(match by_id {
                Some(note_id) => LinkResolution::Page {
                    note_id,
                    heading_pos: None,
                    ambiguous: false,
                },
                None => LinkResolution::Missing,
            })
        }
        LinkKind::Bare => {
            let mut statement = conn.prepare(
                "select p.note_id from pages_idx p join pages n on n.note_id = p.note_id \
                     where p.title_key = ?1 \
                     order by n.created_at, p.note_id",
            )?;
            let matches: Vec<String> = statement
                .query_map(params![fold_title(target)], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            Ok(match matches.first() {
                Some(first) => LinkResolution::Page {
                    note_id: first.clone(),
                    heading_pos: None,
                    ambiguous: matches.len() > 1,
                },
                None => LinkResolution::Missing,
            })
        }
        _ => Ok(LinkResolution::NotAPage),
    }
}

fn split_tags(stored: &str) -> Vec<String> {
    stored
        .split(',')
        .filter(|tag| !tag.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Turn what the user typed into an FTS5 query that is only ever words:
/// each word quoted (so syntax characters are literal) and matched as a
/// prefix. `None` when there is no word.
fn fts_pattern(query: &str) -> Option<String> {
    let words: Vec<String> = query
        .split_whitespace()
        .map(|word| word.replace('"', ""))
        .filter(|word| !word.is_empty())
        .map(|word| format!("\"{word}\"*"))
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}
