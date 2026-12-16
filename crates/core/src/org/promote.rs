//! Promote a body line to a task heading.
//!
//! The editor can schedule any line. Org can date only headings, so a plain
//! line or list item becomes a heading in place: the line keeps its text, the
//! lines below it (up to the next heading) become its notes, and the heading
//! sits one level below its parent (level 1 with no parent, capped at 6).
//!
//! This module owns the whole structural edit so the TypeScript layer never
//! writes org syntax. The result is re-parsed through the normal parser before
//! it is returned, so the operation cannot disagree with the parser's own
//! rules.

use std::fmt;

use super::model::{Document, Heading, Planning, TodoKeywords};
use super::parser::{block_keyword, split_tags};
use super::timestamp::{Date, Timestamp};

/// Whether one source line may be turned into a task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct LineState {
    pub eligible: bool,
    /// Why the line is not eligible. `None` for an eligible line.
    pub reason: Option<&'static str>,
}

impl LineState {
    const ELIGIBLE: Self = Self {
        eligible: true,
        reason: None,
    };

    const fn blocked(reason: &'static str) -> Self {
        Self {
            eligible: false,
            reason: Some(reason),
        }
    }
}

/// The line the user asked to promote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromoteTarget {
    /// Zero-based line in the document preamble (before the first heading).
    Preamble { line: usize },
    /// Zero-based line in the body (`Heading::content`) of a heading.
    Body { heading: usize, line: usize },
}

/// Planning and closing information from the Schedule popover.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PromoteOptions {
    /// The date choice (Scheduled or Deadline).
    pub planning: Planning,
    /// The device-local date used for `CLOSED:` when a checked list item
    /// becomes DONE.
    pub closed: Option<Date>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromoteResult {
    pub source: String,
    /// Index of the new heading in the reparsed document.
    pub heading: usize,
    /// Non-blank lines that moved under the new heading (the toast count).
    pub moved_lines: usize,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PromoteError {
    NoSuchLine,
    NotEligible(&'static str),
}

impl fmt::Display for PromoteError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoSuchLine => formatter.write_str("no such line"),
            Self::NotEligible(reason) => write!(formatter, "line cannot be scheduled: {reason}"),
        }
    }
}

impl std::error::Error for PromoteError {}

/// Classifies every line of `source`. Offsets are zero-based.
pub fn line_states(source: &str) -> Vec<LineState> {
    let body = source.strip_suffix('\n').unwrap_or(source);
    let lines: Vec<&str> = if body.is_empty() {
        Vec::new()
    } else {
        body.split('\n').collect()
    };
    classify_lines(&lines)
}

fn classify_lines(lines: &[&str]) -> Vec<LineState> {
    let mut states = Vec::with_capacity(lines.len());
    let mut block: Option<String> = None;
    let mut drawer = false;

    for line in lines {
        let trimmed = line.trim();
        if let Some(open) = block.as_deref() {
            let closed =
                block_keyword(line, "#+end_").is_some_and(|end| end.eq_ignore_ascii_case(open));
            if closed {
                block = None;
            }
            states.push(LineState::blocked("block"));
            continue;
        }
        if let Some(open) = block_keyword(line, "#+begin_") {
            block = Some(open.to_owned());
            states.push(LineState::blocked("block"));
            continue;
        }
        if drawer {
            if trimmed.eq_ignore_ascii_case(":END:") {
                drawer = false;
            }
            states.push(LineState::blocked("drawer"));
            continue;
        }
        if is_drawer_start(trimmed) {
            drawer = true;
            states.push(LineState::blocked("drawer"));
            continue;
        }
        if trimmed.is_empty() {
            states.push(LineState::blocked("blank"));
            continue;
        }
        if trimmed.starts_with('|') {
            states.push(LineState::blocked("table"));
            continue;
        }
        if trimmed.starts_with("#+") || is_comment_line(trimmed) {
            states.push(LineState::blocked("keyword"));
            continue;
        }
        if is_planning_line(trimmed) {
            states.push(LineState::blocked("planning"));
            continue;
        }
        if is_conflict_marker(trimmed) {
            states.push(LineState::blocked("conflict"));
            continue;
        }
        if is_heading_line(line) {
            states.push(LineState::blocked("heading"));
            continue;
        }
        states.push(LineState::ELIGIBLE);
    }

    states
}

fn is_heading_line(line: &str) -> bool {
    let stars = line.bytes().take_while(|byte| *byte == b'*').count();
    if stars == 0 {
        return false;
    }
    let rest = &line[stars..];
    rest.is_empty() || rest.starts_with([' ', '\t'])
}

fn is_comment_line(trimmed: &str) -> bool {
    trimmed == "#" || trimmed.starts_with("# ") || trimmed.starts_with("#\t")
}

fn is_drawer_start(trimmed: &str) -> bool {
    trimmed.len() > 2
        && trimmed.starts_with(':')
        && trimmed.ends_with(':')
        && trimmed[1..trimmed.len() - 1]
            .chars()
            .all(|character| character.is_alphanumeric() || matches!(character, '_' | '-'))
}

fn is_planning_line(trimmed: &str) -> bool {
    trimmed.starts_with("SCHEDULED:")
        || trimmed.starts_with("DEADLINE:")
        || trimmed.starts_with("CLOSED:")
}

fn is_conflict_marker(trimmed: &str) -> bool {
    trimmed.starts_with("<<<<<<<")
        || trimmed.starts_with("=======")
        || trimmed.starts_with(">>>>>>>")
}

/// Turns one body line into a TODO heading in place.
///
/// The line must be eligible per [`line_states`]. The edit is built as a
/// [`Document`], rendered with the canonical writer, and parsed again before
/// it is returned.
pub fn promote_line(
    source: &str,
    target: PromoteTarget,
    options: &PromoteOptions,
    keywords: &TodoKeywords,
) -> Result<PromoteResult, PromoteError> {
    let mut document = Document::parse_with(source, keywords);
    // The parser reads the file's `#+TODO:` line in preference to the caller's
    // fallback; derive the new heading from the same keyword set.
    let source_keywords = TodoKeywords::from_source(source);
    let keywords = source_keywords.as_ref().unwrap_or(keywords);
    let states = line_states(source);

    let (preamble, insertion, old_level, content_lines, line_in_content) = match target {
        PromoteTarget::Preamble { line } => {
            if line >= document.preamble.len() {
                return Err(PromoteError::NoSuchLine);
            }
            let state = states.get(line).ok_or(PromoteError::NoSuchLine)?;
            if !state.eligible {
                return Err(PromoteError::NotEligible(state.reason.unwrap_or("line")));
            }
            (true, line, 0, document.preamble.clone(), line)
        }
        PromoteTarget::Body { heading, line } => {
            let parsed = document
                .headings
                .get(heading)
                .ok_or(PromoteError::NoSuchLine)?;
            if parsed.content.is_empty() {
                return Err(PromoteError::NoSuchLine);
            }
            let lines: Vec<String> = parsed.content.split('\n').map(str::to_owned).collect();
            if line >= lines.len() {
                return Err(PromoteError::NoSuchLine);
            }
            let top_lines = parsed.raw_lines.len().saturating_sub(lines.len());
            let absolute = (parsed.line - 1) + top_lines + line;
            let state = states.get(absolute).ok_or(PromoteError::NoSuchLine)?;
            if !state.eligible {
                return Err(PromoteError::NotEligible(state.reason.unwrap_or("line")));
            }
            let level = parsed.level;
            (false, heading, level, lines, line)
        }
    };

    let raw_line = content_lines
        .get(line_in_content)
        .ok_or(PromoteError::NoSuchLine)?;
    let derived = derive_heading(raw_line, keywords);
    if derived.title.is_empty() {
        return Err(PromoteError::NotEligible("blank"));
    }

    let level = if old_level == 0 {
        1
    } else {
        (old_level + 1).min(6)
    };

    let mut planning = options.planning.clone();
    if derived.checked == Some(true) && derived_keyword_is_done(&derived.keyword, keywords) {
        planning.closed = options.closed.map(Timestamp::active);
    }

    let before = &content_lines[..line_in_content];
    let after = &content_lines[line_in_content + 1..];
    let moved_lines = after.iter().filter(|line| !line.trim().is_empty()).count();

    let mut heading = Heading {
        level,
        keyword: Some(derived.keyword.clone()),
        title: derived.title.clone(),
        tags: derived.tags.clone(),
        planning,
        ..Heading::default()
    };
    heading.content = after.join("\n");

    if preamble {
        let new_separator = trailing_blanks(after);
        document.preamble = before.to_vec();
        document.headings.insert(0, heading);
        document.separators.insert(0, new_separator);
    } else {
        let old_separator = document.separators.get(insertion).copied().unwrap_or(0);
        let blanks_before_line = trailing_blanks(before);
        let new_separator = old_separator;
        if let Some(parsed) = document.headings.get_mut(insertion) {
            parsed.content = before.join("\n");
        }
        if let Some(separator) = document.separators.get_mut(insertion) {
            *separator = blanks_before_line;
        }
        document.headings.insert(insertion + 1, heading);
        document.separators.insert(insertion + 1, new_separator);
    }

    let rendered = document.canonical_org();
    // Reparse so the returned index and source match the parser exactly.
    let parsed = Document::parse_with(&rendered, keywords);
    let new_index = if preamble { 0 } else { insertion + 1 };
    if parsed
        .headings
        .get(new_index)
        .is_none_or(|heading| heading.title != derived.title)
    {
        return Err(PromoteError::NotEligible("unsupported"));
    }

    Ok(PromoteResult {
        source: rendered,
        heading: new_index,
        moved_lines,
        title: derived.title,
    })
}

struct DerivedHeading {
    title: String,
    keyword: String,
    tags: Vec<String>,
    /// `Some(true)` for a checked `[X]` item, `Some(false)` for an open one.
    checked: Option<bool>,
}

fn derived_keyword_is_done(keyword: &str, keywords: &TodoKeywords) -> bool {
    keywords
        .classify(keyword)
        .is_some_and(|state| state == super::model::TodoState::Done)
}

fn derive_heading(line: &str, keywords: &TodoKeywords) -> DerivedHeading {
    let mut rest = line.trim();
    if let Some(after_marker) = strip_list_marker(rest) {
        rest = after_marker.trim_start();
    }

    let mut checked = None;
    if let Some((mark, after)) = strip_checkbox(rest) {
        checked = Some(matches!(mark, 'x' | 'X'));
        rest = after.trim_start();
    }

    let mut keyword = if checked == Some(true) {
        first_keyword(&keywords.done, "DONE")
    } else {
        first_keyword(&keywords.open, "TODO")
    };

    if let Some((first, remainder)) = split_first_word(rest)
        && keywords.recognises(first)
    {
        keyword = first.to_owned();
        rest = remainder.trim_start();
    }

    let (rest, tags) = split_tags(rest);
    let title = rest.trim().to_owned();

    DerivedHeading {
        title,
        keyword,
        tags,
        checked,
    }
}

fn first_keyword(list: &[String], fallback: &str) -> String {
    list.first().cloned().unwrap_or_else(|| fallback.to_owned())
}

fn strip_list_marker(value: &str) -> Option<&str> {
    let mut characters = value.char_indices();
    let (_, first) = characters.next()?;
    if matches!(first, '-' | '+' | '*') {
        let rest = &value[first.len_utf8()..];
        return rest.starts_with([' ', '\t']).then_some(rest);
    }
    if first.is_ascii_digit() {
        for (index, character) in value.char_indices().skip(1) {
            if character.is_ascii_digit() {
                continue;
            }
            if matches!(character, '.' | ')') {
                let rest = &value[index + character.len_utf8()..];
                return rest.starts_with([' ', '\t']).then_some(rest);
            }
            break;
        }
    }
    None
}

fn strip_checkbox(value: &str) -> Option<(char, &str)> {
    let bytes = value.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'[' || bytes[2] != b']' {
        return None;
    }
    let mark = bytes[1] as char;
    if !matches!(mark, ' ' | '-' | 'x' | 'X') {
        return None;
    }
    let rest = &value[3..];
    if rest.is_empty() || rest.starts_with([' ', '\t']) {
        Some((mark, rest))
    } else {
        None
    }
}

fn split_first_word(value: &str) -> Option<(&str, &str)> {
    if value.is_empty() {
        return None;
    }
    match value.find(char::is_whitespace) {
        Some(index) => Some((&value[..index], &value[index..])),
        None => Some((value, "")),
    }
}

fn trailing_blanks(lines: &[String]) -> usize {
    lines
        .iter()
        .rev()
        .take_while(|line| line.trim().is_empty())
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::org::TodoState;

    fn default_keywords() -> TodoKeywords {
        TodoKeywords::default()
    }

    fn schedule(day: u8) -> PromoteOptions {
        PromoteOptions {
            planning: Planning {
                scheduled: Some(Timestamp::active(Date::new(2026, 11, day).unwrap())),
                ..Planning::default()
            },
            closed: None,
        }
    }

    fn body(source: &str, heading: usize, line: usize, options: &PromoteOptions) -> String {
        promote_line(
            source,
            PromoteTarget::Body { heading, line },
            options,
            &default_keywords(),
        )
        .expect("promotes")
        .source
    }

    #[test]
    fn plain_line_becomes_a_level_two_task_and_moves_the_lines_below() {
        let source = "\
* 09:41 Log
Standup moved to 10:30.
Call Sam about the invoice
Ask for the PO number.
Check the March figures.
* 14:00 Planning
";
        let promoted = body(source, 0, 1, &schedule(12));
        assert_eq!(
            promoted,
            "\
* 09:41 Log
Standup moved to 10:30.
** TODO Call Sam about the invoice
SCHEDULED: <2026-11-12 Thu>
Ask for the PO number.
Check the March figures.
* 14:00 Planning
"
        );
    }

    #[test]
    fn preamble_line_becomes_a_level_one_task() {
        let source = "#+TITLE: Journal\nCall Sam\nAsk for the PO.\n";
        let promoted = promote_line(
            source,
            PromoteTarget::Preamble { line: 1 },
            &schedule(12),
            &default_keywords(),
        )
        .expect("promotes");
        assert_eq!(promoted.heading, 0);
        assert_eq!(promoted.moved_lines, 1);
        assert_eq!(
            promoted.source,
            "#+TITLE: Journal\n* TODO Call Sam\nSCHEDULED: <2026-11-12 Thu>\nAsk for the PO.\n"
        );
    }

    #[test]
    fn list_item_drops_its_marker_and_takes_the_rest_of_the_list_as_notes() {
        let source = "* Today\n- one\n- two\n- three\n* Tomorrow\n";
        let promoted = body(source, 0, 1, &schedule(12));
        assert_eq!(
            promoted,
            "* Today\n- one\n** TODO two\nSCHEDULED: <2026-11-12 Thu>\n- three\n* Tomorrow\n"
        );
    }

    #[test]
    fn checkbox_picks_the_keyword_and_checked_items_get_closed() {
        let options = PromoteOptions {
            planning: Planning::default(),
            closed: Some(Date::new(2026, 11, 12).unwrap()),
        };
        let open = body("* Day\n- [ ] call\n* Next\n", 0, 0, &options);
        assert!(open.contains("** TODO call"));
        assert!(!open.contains("CLOSED:"));

        let done = body("* Day\n- [X] call\n* Next\n", 0, 0, &options);
        assert!(done.contains("** DONE call"));
        assert!(done.contains("CLOSED: <2026-11-12 Thu>"));
    }

    #[test]
    fn a_leading_keyword_is_adopted_not_doubled() {
        let promoted = body("* Day\nNEXT call\n* Next\n", 0, 0, &schedule(12));
        assert!(promoted.contains("** NEXT call"));
        assert!(!promoted.contains("** TODO NEXT call"));
    }

    #[test]
    fn file_keywords_choose_the_first_open_keyword() {
        let keywords = TodoKeywords {
            open: vec!["NEXT".to_owned()],
            done: vec!["DONE".to_owned()],
        };
        let promoted = promote_line(
            "* Day\ncall\n",
            PromoteTarget::Body {
                heading: 0,
                line: 0,
            },
            &schedule(12),
            &keywords,
        )
        .expect("promotes");
        assert!(promoted.source.contains("** NEXT call"));
    }

    #[test]
    fn trailing_tag_becomes_a_heading_tag() {
        let promoted = body("* Day\nCall Sam :phone:\n* Next\n", 0, 0, &schedule(12));
        assert!(promoted.contains("** TODO Call Sam :phone:"));
    }

    #[test]
    fn the_level_is_capped_at_six() {
        let mut source = String::new();
        for level in 1..=6 {
            source.push_str(&"*".repeat(level));
            source.push_str(&format!(" H{level}\nline {level}\n"));
        }
        let promoted = body(&source, 5, 0, &schedule(12));
        assert!(promoted.contains("****** TODO line 6"));
    }

    #[test]
    fn ineligible_lines_are_refused_with_a_reason() {
        let cases: &[(&str, PromoteTarget, &str)] = &[
            (
                "* Day\nline\n\nline2\n* Next\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 1,
                },
                "blank",
            ),
            (
                "* Day\n#+BEGIN_SRC rust\nfn main() {}\n#+END_SRC\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 1,
                },
                "block",
            ),
            (
                "* Day\n| a | b |\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 0,
                },
                "table",
            ),
            (
                "* Day\n#+TITLE: x\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 0,
                },
                "keyword",
            ),
            (
                "* Day\nline\nSCHEDULED: <2026-11-12 Thu>\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 1,
                },
                "planning",
            ),
            (
                "* Day\nline\n:PROPERTIES:\n:ID: x\n:END:\n",
                PromoteTarget::Body {
                    heading: 0,
                    line: 2,
                },
                "drawer",
            ),
        ];
        for (source, target, reason) in cases {
            let error = promote_line(source, *target, &schedule(12), &default_keywords())
                .expect_err("refused");
            assert_eq!(error, PromoteError::NotEligible(reason), "{source}");
        }
    }

    #[test]
    fn line_states_report_eligibility_per_line() {
        let states = line_states("* Day\ntext\n| t |\n#+END:\n");
        assert!(states[1].eligible);
        assert_eq!(states[2].reason, Some("table"));
        assert_eq!(states[3].reason, Some("keyword"));
    }

    #[test]
    fn a_promoted_line_uses_the_files_todo_line() {
        let source = "#+TODO: NEXT WAIT | DONE\n* Day\ncall\n";
        let promoted = promote_line(
            source,
            PromoteTarget::Body {
                heading: 0,
                line: 0,
            },
            &schedule(12),
            &default_keywords(),
        )
        .expect("promotes");
        assert!(
            promoted.source.contains("** NEXT call"),
            "{}",
            promoted.source
        );
    }

    #[test]
    fn source_keywords_come_from_the_todo_line() {
        let keywords =
            TodoKeywords::from_source("#+TODO: NEXT WAIT | DONE\n* A\n").expect("keyword line");
        assert_eq!(keywords.open, vec!["NEXT", "WAIT"]);
        assert_eq!(keywords.done, vec!["DONE"]);
        assert_eq!(keywords.classify("WAIT"), Some(TodoState::Open));
    }
}
