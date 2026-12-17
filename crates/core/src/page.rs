//! What a note is as a *page*: its title, its folder, and the rows the index
//! is made of.
//!
//! Everything here is a pure function of the text, so there is one answer to
//! "what is this page called" for every part that asks.

use crate::org::{Document, Heading, Timestamp, TodoKeywords, TodoState, scan_links};

/// The title of a page that has none.
pub const UNTITLED: &str = "Untitled";

/// A title is cut at this many characters so a list payload stays bounded.
pub const MAX_TITLE_CHARS: usize = 255;

/// Page-level metadata read from the preamble (the lines before the first
/// heading). Always read from the text, so the text is the only place to change it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageMeta {
    pub title: String,
    /// `#+FOLDER:` value. This only reads it.
    pub folder: Option<String>,
}

/// The title of a page: the first non-empty `#+TITLE:` in the preamble, else
/// the title of the first heading that has one, else [`UNTITLED`].
pub fn page_title(source: &str) -> String {
    page_meta(source).title
}

pub fn page_meta(source: &str) -> PageMeta {
    meta_of(&Document::parse(source))
}

fn meta_of(document: &Document) -> PageMeta {
    let title = preamble_keyword(&document.preamble, "title")
        .or_else(|| {
            document
                .headings
                .iter()
                .map(|heading| heading.title.trim())
                .find(|title| !title.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| UNTITLED.to_owned());
    PageMeta {
        title: truncate_chars(&title, MAX_TITLE_CHARS),
        folder: preamble_keyword(&document.preamble, "folder"),
    }
}

/// First non-empty value of `#+<name>:` in the preamble, keyword matched
/// case-insensitively, value trimmed.
fn preamble_keyword(preamble: &[String], name: &str) -> Option<String> {
    preamble.iter().find_map(|line| {
        let rest = line.trim_start().strip_prefix("#+")?;
        let (key, value) = rest.split_once(':')?;
        if !key.trim_end().eq_ignore_ascii_case(name) {
            return None;
        }
        let value = value.trim();
        (!value.is_empty()).then(|| value.to_owned())
    })
}

fn truncate_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((index, _)) => text[..index].to_owned(),
        None => text.to_owned(),
    }
}

/// How a link target is read. Which page it points at is worked out when asked
/// and never stored, because pages come, go and change their titles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    /// `id:<uuid>`: a page or heading `:ID:` here, else a note id.
    Id,
    /// `file:` and `attachment:`: not a page link.
    File,
    /// `http:`, `https:`, `mailto:`.
    Web,
    /// `*Heading` and `#custom-id`: an in-file target in org.
    Internal,
    /// No scheme: `[[Title]]`, read as a page title (the fallback).
    Bare,
    /// Any other scheme: kept, never resolved to a page.
    Other,
}

impl LinkKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::File => "file",
            Self::Web => "web",
            Self::Internal => "internal",
            Self::Bare => "bare",
            Self::Other => "other",
        }
    }
}

pub fn classify_link(target: &str) -> LinkKind {
    let target = target.trim();
    if target.starts_with('*') || target.starts_with('#') {
        return LinkKind::Internal;
    }
    match scheme_of(target) {
        Some("id") => LinkKind::Id,
        Some("file" | "attachment") => LinkKind::File,
        Some("http" | "https" | "mailto") => LinkKind::Web,
        Some(_) => LinkKind::Other,
        None => LinkKind::Bare,
    }
}

/// The value of an `id:` link target, without the scheme.
pub fn link_id_value(target: &str) -> Option<&str> {
    let target = target.trim();
    let (scheme, value) = target.split_once(':')?;
    scheme
        .eq_ignore_ascii_case("id")
        .then(|| value.trim())
        .filter(|value| !value.is_empty())
}

fn scheme_of(target: &str) -> Option<&str> {
    let (scheme, rest) = target.split_once(':')?;
    // "Re: plans" is a title with a colon, not a scheme.
    if rest.is_empty() || rest.starts_with(char::is_whitespace) {
        return None;
    }
    let mut chars = scheme.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid.then_some(scheme)
}

/// A planning timestamp reduced to what the index stores: ISO date and an
/// optional `HH:MM` clock time. There is no time zone: org timestamps have none,
/// so 09:30 stays 09:30 wherever the user is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedStamp {
    pub date: String,
    pub time: Option<String>,
}

impl ProjectedStamp {
    fn of(timestamp: &Timestamp) -> Self {
        Self {
            date: format!(
                "{:04}-{:02}-{:02}",
                timestamp.date.year, timestamp.date.month, timestamp.date.day
            ),
            time: timestamp
                .time
                .map(|clock| format!("{:02}:{:02}", clock.hour, clock.minute)),
        }
    }
}

/// A date written in a heading's title or text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedDate {
    pub stamp: ProjectedStamp,
    pub repeat: Option<String>,
    /// The last day of a range, as `YYYY-MM-DD`.
    pub end: Option<String>,
}

impl ProjectedDate {
    fn of(timestamp: &Timestamp) -> Self {
        Self {
            stamp: ProjectedStamp::of(timestamp),
            repeat: timestamp.repeater.map(|repeater| repeater.to_string()),
            end: (timestamp.end_date() > timestamp.date).then(|| timestamp.end_date().to_string()),
        }
    }
}

/// One heading as the index stores it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedHeading {
    /// Zero-based position among the page's headings.
    pub pos: usize,
    pub level: u8,
    pub keyword: Option<String>,
    /// `open`, `done` or `cancelled`.
    pub todo_state: Option<&'static str>,
    pub priority: Option<char>,
    pub title: String,
    pub tags: Vec<String>,
    pub scheduled: Option<ProjectedStamp>,
    /// The repeater attached to `scheduled`, e.g. `+1w` (no repeater is `None`).
    pub scheduled_repeat: Option<String>,
    pub deadline: Option<ProjectedStamp>,
    /// The repeater attached to `deadline`, e.g. `+1w`.
    pub deadline_repeat: Option<String>,
    pub closed: Option<ProjectedStamp>,
    /// The active dates in the title and the text, in order.
    pub dates: Vec<ProjectedDate>,
    /// The heading's `:ID:` property, if any.
    pub id: Option<String>,
    /// The heading's raw org text, for search.
    pub text: String,
}

/// One link found in a page, not yet resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedLink {
    /// `None` for a link in the preamble.
    pub src_heading_pos: Option<usize>,
    pub kind: LinkKind,
    /// The target as written (`id:…`, `Title`, `https://…`).
    pub target: String,
    pub description: Option<String>,
}

/// One `:ID:` a page claims.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedId {
    pub value: String,
    /// `None` for the file-level drawer.
    pub heading_pos: Option<usize>,
}

/// Everything the local index derives from one source text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Projection {
    pub meta: PageMeta,
    /// The preamble text, for search.
    pub preamble: String,
    pub headings: Vec<ProjectedHeading>,
    pub links: Vec<ProjectedLink>,
    pub ids: Vec<ProjectedId>,
}

/// Fill the derived rows for `source`. The single function behind the local
/// index.
pub fn project(source: &str) -> Projection {
    let keywords = TodoKeywords::default();
    let document = Document::parse_with(source, &keywords);
    let mut links = Vec::new();
    let mut ids = Vec::new();

    let preamble = document.preamble.join("\n");
    push_links(&mut links, None, &preamble);
    if let Some(value) = file_level_id(&document.preamble) {
        ids.push(ProjectedId {
            value,
            heading_pos: None,
        });
    }

    let mut headings = Vec::with_capacity(document.headings.len());
    for (pos, heading) in document.headings.iter().enumerate() {
        push_links(&mut links, Some(pos), &heading.title);
        push_links(&mut links, Some(pos), &heading.content);
        let id = heading_id(heading);
        if let Some(value) = &id {
            ids.push(ProjectedId {
                value: value.clone(),
                heading_pos: Some(pos),
            });
        }
        headings.push(ProjectedHeading {
            pos,
            level: heading.level,
            keyword: heading.keyword.clone(),
            todo_state: heading.todo_state(&keywords).map(|state| match state {
                TodoState::Open => "open",
                TodoState::Done => "done",
                TodoState::Cancelled => "cancelled",
            }),
            priority: heading.priority,
            title: heading.title.clone(),
            tags: heading.tags.clone(),
            scheduled: heading.planning.scheduled.as_ref().map(ProjectedStamp::of),
            scheduled_repeat: heading
                .planning
                .scheduled
                .as_ref()
                .and_then(|stamp| stamp.repeater)
                .map(|repeater| repeater.to_string()),
            deadline: heading.planning.deadline.as_ref().map(ProjectedStamp::of),
            deadline_repeat: heading
                .planning
                .deadline
                .as_ref()
                .and_then(|stamp| stamp.repeater)
                .map(|repeater| repeater.to_string()),
            closed: heading.planning.closed.as_ref().map(ProjectedStamp::of),
            dates: heading
                .plain_timestamps()
                .iter()
                .map(ProjectedDate::of)
                .collect(),
            id,
            text: heading.raw(),
        });
    }

    Projection {
        meta: meta_of(&document),
        preamble,
        headings,
        links,
        ids,
    }
}

fn push_links(out: &mut Vec<ProjectedLink>, src_heading_pos: Option<usize>, text: &str) {
    for link in scan_links(text) {
        out.push(ProjectedLink {
            src_heading_pos,
            kind: classify_link(&link.target),
            target: link.target,
            description: link.description,
        });
    }
}

fn heading_id(heading: &Heading) -> Option<String> {
    heading
        .properties
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("id"))
        .map(|(_, value)| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// The `:ID:` in a file-level `:PROPERTIES:` drawer at the top of the
/// preamble.
fn file_level_id(preamble: &[String]) -> Option<String> {
    let mut lines = preamble.iter().map(|line| line.trim());
    lines
        .by_ref()
        .find(|line| line.eq_ignore_ascii_case(":PROPERTIES:"))?;
    for line in lines {
        if line.eq_ignore_ascii_case(":END:") {
            return None;
        }
        if let Some(rest) = line.strip_prefix(':')
            && let Some((key, value)) = rest.split_once(':')
            && key.eq_ignore_ascii_case("id")
        {
            let value = value.trim();
            return (!value.is_empty()).then(|| value.to_owned());
        }
    }
    None
}

/// `source` with its title set to `title` by editing the `#+TITLE:` line.
/// The first `#+TITLE:` keyword in the preamble is
/// replaced; a page with none gets one at the top of the preamble, below a
/// file-level `:PROPERTIES:` drawer if there is one. Newlines in `title` are
/// folded to spaces so the value stays on one line.
pub fn set_page_title(source: &str, title: &str) -> String {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let line = format!("#+TITLE: {title}");
    let mut lines: Vec<&str> = if source.is_empty() {
        Vec::new()
    } else {
        source.split('\n').collect()
    };
    let trailing_newline = source.ends_with('\n');
    if trailing_newline {
        lines.pop();
    }
    let preamble_end = preamble_len(source);
    let existing = lines[..preamble_end.min(lines.len())]
        .iter()
        .position(|text| {
            text.trim_start()
                .strip_prefix("#+")
                .and_then(|rest| rest.split_once(':'))
                .is_some_and(|(key, _)| key.trim_end().eq_ignore_ascii_case("title"))
        });
    let mut out: Vec<String> = lines.iter().map(|text| (*text).to_owned()).collect();
    match existing {
        Some(index) => out[index] = line,
        None => out.insert(drawer_end(&lines), line),
    }
    let mut result = out.join("\n");
    if trailing_newline || source.is_empty() {
        result.push('\n');
    }
    result
}

/// How many lines before the first heading, by the parser's own rules.
fn preamble_len(source: &str) -> usize {
    Document::parse(source).preamble.len()
}

/// Index just past a file-level `:PROPERTIES:` drawer at the top of the file,
/// or 0 when there is none.
fn drawer_end(lines: &[&str]) -> usize {
    let first = lines.iter().position(|line| !line.trim().is_empty());
    let Some(first) = first else { return 0 };
    if !lines[first].trim().eq_ignore_ascii_case(":PROPERTIES:") {
        return 0;
    }
    lines[first..]
        .iter()
        .position(|line| line.trim().eq_ignore_ascii_case(":END:"))
        .map_or(0, |end| first + end + 1)
}
