use std::collections::BTreeMap;

use super::timestamp::Timestamp;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct TodoKeywords {
    pub open: Vec<String>,
    pub done: Vec<String>,
}

impl Default for TodoKeywords {
    fn default() -> Self {
        Self {
            open: vec!["TODO".to_owned(), "NEXT".to_owned(), "WAIT".to_owned()],
            done: vec!["DONE".to_owned(), "CANCELLED".to_owned()],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum TodoState {
    Open,
    Done,
    Cancelled,
}

impl TodoKeywords {
    /// Reads the file's `#+TODO:` / `#+SEQ_TODO:` keyword line, if present.
    ///
    /// Only the preamble is scanned: a `#+TODO:` line inside a body is data,
    /// not configuration. Later keyword lines replace earlier ones, which is
    /// how Org treats a repeated setup line.
    pub fn from_source(source: &str) -> Option<Self> {
        let mut found = None;
        for line in source.lines() {
            if is_heading_line(line) {
                break;
            }
            let trimmed = line.trim_start();
            let Some(rest) = strip_prefix_ci(trimmed, "#+TODO:")
                .or_else(|| strip_prefix_ci(trimmed, "#+SEQ_TODO:"))
            else {
                continue;
            };
            if let Some(keywords) = parse_keywords(rest) {
                found = Some(keywords);
            }
        }
        found
    }

    pub fn classify(&self, keyword: &str) -> Option<TodoState> {
        if self.done.iter().any(|value| value == keyword) {
            if keyword.eq_ignore_ascii_case("CANCELLED") {
                Some(TodoState::Cancelled)
            } else {
                Some(TodoState::Done)
            }
        } else if self.open.iter().any(|value| value == keyword) {
            Some(TodoState::Open)
        } else {
            None
        }
    }

    pub fn recognises(&self, keyword: &str) -> bool {
        self.classify(keyword).is_some()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Planning {
    pub scheduled: Option<Timestamp>,
    pub deadline: Option<Timestamp>,
    pub closed: Option<Timestamp>,
}

impl Planning {
    pub fn is_empty(&self) -> bool {
        self.scheduled.is_none() && self.deadline.is_none() && self.closed.is_none()
    }

    pub fn timestamps(&self) -> impl Iterator<Item = &Timestamp> {
        self.scheduled
            .iter()
            .chain(self.deadline.iter())
            .chain(self.closed.iter())
    }

    pub fn to_org_line(&self) -> Option<String> {
        let mut parts = Vec::new();
        if let Some(value) = &self.scheduled {
            parts.push(format!("SCHEDULED: {value}"));
        }
        if let Some(value) = &self.deadline {
            parts.push(format!("DEADLINE: {value}"));
        }
        if let Some(value) = &self.closed {
            parts.push(format!("CLOSED: {value}"));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(" "))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Link {
    pub target: String,
    pub description: Option<String>,
    pub raw: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum Severity {
    Info,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Diagnostic {
    pub line: usize,
    pub severity: Severity,
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Heading {
    pub level: u8,
    pub keyword: Option<String>,
    pub priority: Option<char>,
    pub title: String,
    pub tags: Vec<String>,
    pub planning: Planning,
    pub properties: BTreeMap<String, String>,
    pub content: String,
    pub raw_lines: Vec<String>,
    pub line: usize,
}

impl Heading {
    pub fn raw(&self) -> String {
        self.raw_lines.join("\n")
    }

    pub fn todo_state(&self, keywords: &TodoKeywords) -> Option<TodoState> {
        self.keyword
            .as_deref()
            .and_then(|keyword| keywords.classify(keyword))
    }

    pub fn is_open(&self, keywords: &TodoKeywords) -> bool {
        matches!(self.todo_state(keywords), Some(TodoState::Open))
    }

    pub fn is_closed(&self, keywords: &TodoKeywords) -> bool {
        matches!(
            self.todo_state(keywords),
            Some(TodoState::Done | TodoState::Cancelled)
        )
    }

    pub fn links(&self) -> Vec<Link> {
        scan_links(&self.content)
    }

    pub fn has_tag(&self, tag: &str) -> bool {
        self.tags.iter().any(|value| value == tag)
    }

    pub fn semantic_eq(&self, other: &Self) -> bool {
        self.level == other.level
            && self.keyword == other.keyword
            && self.priority == other.priority
            && self.title == other.title
            && self.tags == other.tags
            && self.planning == other.planning
            && self.properties == other.properties
            && self.content == other.content
    }
}

impl Default for Heading {
    fn default() -> Self {
        Self {
            level: 1,
            keyword: None,
            priority: None,
            title: String::new(),
            tags: Vec::new(),
            planning: Planning::default(),
            properties: BTreeMap::new(),
            content: String::new(),
            raw_lines: Vec::new(),
            line: 1,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Document {
    pub preamble: Vec<String>,
    pub headings: Vec<Heading>,
    /// Blank lines that follow each heading and precede the next one (or the
    /// end of the file for the last entry). Separators belong to the outline
    /// position, not to the heading, so reordering headings keeps the blank
    /// lines where they were instead of moving them with the heading.
    pub separators: Vec<usize>,
    pub diagnostics: Vec<Diagnostic>,
    pub ends_with_newline: bool,
}

impl Document {
    pub fn links(&self) -> Vec<Link> {
        self.headings.iter().flat_map(Heading::links).collect()
    }

    pub fn find_heading(&self, title: &str) -> Option<&Heading> {
        self.headings.iter().find(|heading| heading.title == title)
    }

    pub fn find_heading_mut(&mut self, title: &str) -> Option<&mut Heading> {
        self.headings
            .iter_mut()
            .find(|heading| heading.title == title)
    }

    pub fn semantic_eq(&self, other: &Self) -> bool {
        self.preamble == other.preamble
            && self.ends_with_newline == other.ends_with_newline
            && self.separators == other.separators
            && self.headings.len() == other.headings.len()
            && self
                .headings
                .iter()
                .zip(&other.headings)
                .all(|(left, right)| left.semantic_eq(right))
    }
}

pub fn scan_links(text: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let mut search_from = 0;
    while let Some(start_offset) = text[search_from..].find("[[") {
        let start = search_from + start_offset;
        let Some(end_offset) = text[start + 2..].find("]]") else {
            break;
        };
        let end = start + 2 + end_offset;
        let inner = &text[start + 2..end];
        let (target, description) = match inner.split_once("][") {
            Some((target, description)) => (target, Some(description.to_owned())),
            None => (inner, None),
        };
        links.push(Link {
            target: target.to_owned(),
            description,
            raw: text[start..end + 2].to_owned(),
        });
        search_from = end + 2;
    }
    links
}

fn is_heading_line(line: &str) -> bool {
    let stars = line.bytes().take_while(|byte| *byte == b'*').count();
    if stars == 0 {
        return false;
    }
    let rest = &line[stars..];
    rest.is_empty() || rest.starts_with([' ', '\t'])
}

fn strip_prefix_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    // Compared as bytes: `prefix.len()` may fall inside a multi-byte character.
    let head = value.as_bytes().get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix.as_bytes()) {
        value.get(prefix.len()..)
    } else {
        None
    }
}

fn parse_keywords(value: &str) -> Option<TodoKeywords> {
    let (open, done) = match value.split_once('|') {
        Some((open, done)) => (open, Some(done)),
        None => (value, None),
    };
    let mut open_keywords = clean_keywords(open);
    let mut done_keywords = done.map(clean_keywords).unwrap_or_default();
    if open_keywords.is_empty() && done_keywords.is_empty() {
        return None;
    }
    if open_keywords.is_empty() {
        open_keywords = done_keywords.clone();
        done_keywords.clear();
    }
    Some(TodoKeywords {
        open: open_keywords,
        done: done_keywords,
    })
}

fn clean_keywords(value: &str) -> Vec<String> {
    value
        .split_whitespace()
        .filter(|token| !token.is_empty() && !token.starts_with('('))
        .map(str::to_owned)
        .collect()
}
