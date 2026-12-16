use std::borrow::Cow;
use std::collections::BTreeMap;

use super::model::{Diagnostic, Document, Heading, Planning, Severity, TodoKeywords};
use super::timestamp::Timestamp;

impl Document {
    pub fn parse(source: &str) -> Self {
        Self::parse_with(source, &TodoKeywords::default())
    }

    pub fn parse_with(source: &str, keywords: &TodoKeywords) -> Self {
        let mut diagnostics = Vec::new();
        let source_keywords = TodoKeywords::from_source(source);
        let keywords = source_keywords.as_ref().unwrap_or(keywords);
        let had_crlf = source.contains("\r\n");
        let source: Cow<'_, str> = if had_crlf {
            Cow::Owned(source.replace("\r\n", "\n"))
        } else {
            Cow::Borrowed(source)
        };
        let ends_with_newline = source.ends_with('\n');
        let body = source.strip_suffix('\n').unwrap_or(&source);
        let lines: Vec<String> = if body.is_empty() {
            Vec::new()
        } else {
            body.split('\n').map(str::to_owned).collect()
        };

        let heading_starts = block_aware_heading_starts(&lines, &mut diagnostics);

        let first_heading = heading_starts.first().copied().unwrap_or(lines.len());
        let preamble = lines[..first_heading].to_vec();
        let mut headings = Vec::with_capacity(heading_starts.len());
        let mut separators = Vec::with_capacity(heading_starts.len());

        for (position, start) in heading_starts.iter().copied().enumerate() {
            let end = heading_starts
                .get(position + 1)
                .copied()
                .unwrap_or(lines.len());
            let block = &lines[start..end];
            separators.push(
                block
                    .iter()
                    .rev()
                    .take_while(|line| line.is_empty())
                    .count(),
            );
            headings.push(parse_heading_block(
                block,
                start + 1,
                keywords,
                &mut diagnostics,
            ));
        }

        if had_crlf {
            diagnostics.push(Diagnostic {
                line: 1,
                severity: Severity::Info,
                code: "crlf_normalized",
                message: "CRLF line endings were normalized to LF".to_owned(),
            });
        }

        Self {
            preamble,
            headings,
            separators,
            diagnostics,
            ends_with_newline,
        }
    }

    pub fn to_org(&self) -> String {
        let mut lines = self.preamble.clone();
        for heading in &self.headings {
            lines.extend(heading.raw_lines.iter().cloned());
        }
        let mut output = lines.join("\n");
        if self.ends_with_newline {
            output.push('\n');
        }
        output
    }

    pub fn canonical_org(&self) -> String {
        let mut lines = self.preamble.clone();
        for (index, heading) in self.headings.iter().enumerate() {
            match self.separators.get(index) {
                Some(&blanks) => {
                    lines.extend(positioned_canonical_lines(heading, blanks));
                }
                None => lines.extend(canonical_heading_lines(heading)),
            }
        }
        let mut output = lines.join("\n");
        if self.ends_with_newline {
            output.push('\n');
        }
        output
    }
}

/// Line indices (zero-based) that start a heading, ignoring candidates inside
/// block regions. A line whose first non-blank characters open a `#+BEGIN_*`
/// block (any keyword, case-insensitive, leading indent allowed) starts a
/// region that only its matching `#+END_*` line closes; every line inside the
/// region belongs to the surrounding heading's body content and is never
/// scanned as a heading candidate. Byte content is untouched by this — only
/// which lines can open headings changes.
fn block_aware_heading_starts(lines: &[String], diagnostics: &mut Vec<Diagnostic>) -> Vec<usize> {
    let mut starts = Vec::new();
    let mut open: Option<(&str, usize)> = None;
    for (index, line) in lines.iter().enumerate() {
        if let Some((keyword, _)) = open {
            match block_keyword(line, "#+end_") {
                Some(end) => {
                    if !end.eq_ignore_ascii_case(keyword) {
                        let end = end.to_ascii_lowercase();
                        let keyword = keyword.to_ascii_lowercase();
                        diagnostics.push(Diagnostic {
                            line: index + 1,
                            severity: Severity::Warning,
                            code: "block_end_mismatch",
                            message: format!(
                                "`#+end_{end}` closes the open `#+begin_{keyword}` block"
                            ),
                        });
                    }
                    open = None;
                }
                None => continue,
            }
        } else if let Some(keyword) = block_keyword(line, "#+begin_") {
            open = Some((keyword, index + 1));
        } else if heading_level(line).is_some() {
            starts.push(index);
        }
    }
    if let Some((keyword, opener_line)) = open {
        let keyword = keyword.to_ascii_lowercase();
        diagnostics.push(Diagnostic {
            line: opener_line,
            severity: Severity::Warning,
            code: "unterminated_block",
            message: format!("`#+begin_{keyword}` block has no `#+end_` line"),
        });
    }
    starts
}

/// Recognises a `#+begin_…` / `#+end_…` line terminated by whitespace or end
/// of line, returning the block keyword as written (for example `"src"`).
/// The prefix is matched case-insensitively. Returns `None` for any other
/// line.
pub(super) fn block_keyword<'a>(line: &'a str, prefix: &'a str) -> Option<&'a str> {
    let rest = line.trim_start();
    let matched = rest
        .as_bytes()
        .get(..prefix.len())?
        .eq_ignore_ascii_case(prefix.as_bytes());
    if !matched {
        return None;
    }
    let rest = &rest[prefix.len()..];
    let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    let keyword = &rest[..end];
    keyword
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        .then_some(keyword)
}

pub(super) fn heading_level(line: &str) -> Option<u8> {
    let stars = line.bytes().take_while(|byte| *byte == b'*').count();
    if stars == 0 {
        return None;
    }
    let rest = &line[stars..];
    if rest.is_empty() || rest.starts_with([' ', '\t']) {
        Some(u8::try_from(stars).unwrap_or(u8::MAX))
    } else {
        None
    }
}

fn parse_heading_block(
    block: &[String],
    line_number: usize,
    keywords: &TodoKeywords,
    diagnostics: &mut Vec<Diagnostic>,
) -> Heading {
    let first_line = block.first().map_or("", String::as_str);
    let level = heading_level(first_line).unwrap_or(1);
    let mut heading = parse_heading_line(first_line, level, keywords, line_number);
    let mut index = 1;

    if let Some(line) = block.get(index)
        && is_planning_line(line)
    {
        let (planning, consumed) = parse_planning_line(line, line_number + index, diagnostics);
        if consumed {
            heading.planning = planning;
            index += 1;
        }
    }

    if block
        .get(index)
        .is_some_and(|line| line.trim() == ":PROPERTIES:")
    {
        let (properties, next_index) =
            parse_property_drawer(block, index, line_number, diagnostics);
        if let Some(properties) = properties {
            heading.properties = properties;
            index = next_index;
        }
    }

    heading.content = block.get(index..).unwrap_or_default().join("\n");
    heading.raw_lines = block.to_vec();
    heading
}

fn parse_heading_line(
    line: &str,
    level: u8,
    keywords: &TodoKeywords,
    line_number: usize,
) -> Heading {
    let rest = line.get(level as usize..).unwrap_or_default().trim_start();
    let (without_tags, tags) = split_tags(rest);
    let mut cursor = without_tags.trim();
    let mut keyword = None;
    let mut priority = None;

    if let Some((first, remainder)) = split_first_word(cursor)
        && keywords.recognises(first)
    {
        keyword = Some(first.to_owned());
        cursor = remainder.trim_start();
    }

    if let Some(inner) = cursor.strip_prefix("[#")
        && let Some(close) = inner.find(']')
    {
        let value = &inner[..close];
        if value.len() == 1
            && value
                .chars()
                .all(|character| character.is_ascii_uppercase())
        {
            priority = value.chars().next();
            cursor = inner[close + 1..].trim_start();
        }
    }

    let _ = line_number;

    Heading {
        level,
        keyword,
        priority,
        title: cursor.trim_end().to_owned(),
        tags,
        planning: Planning::default(),
        properties: BTreeMap::new(),
        content: String::new(),
        raw_lines: Vec::new(),
        line: line_number,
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

pub(super) fn split_tags(value: &str) -> (String, Vec<String>) {
    let trimmed = value.trim_end();
    let token_start = trimmed
        .char_indices()
        .rev()
        .find(|(_, character)| character.is_whitespace())
        .map_or(0, |(index, character)| index + character.len_utf8());
    let token = &trimmed[token_start..];
    if token.len() < 3 || !token.starts_with(':') || !token.ends_with(':') {
        return (trimmed.to_owned(), Vec::new());
    }
    let inner = &token[1..token.len() - 1];
    if inner.is_empty() {
        return (trimmed.to_owned(), Vec::new());
    }
    let mut tags = Vec::new();
    for tag in inner.split(':') {
        if tag.is_empty()
            || !tag
                .chars()
                .all(|character| character.is_alphanumeric() || "_@#%".contains(character))
        {
            return (trimmed.to_owned(), Vec::new());
        }
        tags.push(tag.to_owned());
    }
    let title = trimmed[..token_start].trim_end().to_owned();
    (title, tags)
}

impl Planning {
    /// Parses a standalone planning line such as
    /// `SCHEDULED: <2026-11-05 Thu> DEADLINE: <2026-11-07 Sat>`.
    ///
    /// Returns `None` when the line carries no recognisable planning
    /// timestamp. This is the editor's entry point for a planning line that
    /// was typed or edited as text.
    pub fn parse_line(line: &str) -> Option<Self> {
        let mut diagnostics = Vec::new();
        let (planning, parsed) = parse_planning_line(line, 0, &mut diagnostics);
        parsed.then_some(planning)
    }
}

pub(super) fn is_planning_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("SCHEDULED:")
        || trimmed.starts_with("DEADLINE:")
        || trimmed.starts_with("CLOSED:")
}

fn parse_planning_line(
    line: &str,
    line_number: usize,
    diagnostics: &mut Vec<Diagnostic>,
) -> (Planning, bool) {
    let mut planning = Planning::default();
    let mut parsed_any = false;
    let mut rest = line.trim_start();

    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        let mut matched = None;
        for key in ["SCHEDULED:", "DEADLINE:", "CLOSED:"] {
            if let Some(after) = rest.strip_prefix(key) {
                matched = Some((key, after));
                break;
            }
        }
        let Some((key, after)) = matched else {
            diagnostics.push(Diagnostic {
                line: line_number,
                severity: Severity::Warning,
                code: "planning_trailing",
                message: format!("unrecognised planning content: {rest:?}"),
            });
            break;
        };
        let after = after.trim_start();
        match Timestamp::parse_prefix(after) {
            Ok((timestamp, consumed)) => {
                match key {
                    "SCHEDULED:" => planning.scheduled = Some(timestamp),
                    "DEADLINE:" => planning.deadline = Some(timestamp),
                    _ => planning.closed = Some(timestamp),
                }
                parsed_any = true;
                rest = &after[consumed..];
            }
            Err(error) => {
                diagnostics.push(Diagnostic {
                    line: line_number,
                    severity: Severity::Warning,
                    code: "invalid_timestamp",
                    message: format!("{key} {error}"),
                });
                break;
            }
        }
    }

    (planning, parsed_any)
}

fn parse_property_drawer(
    block: &[String],
    start: usize,
    line_number: usize,
    diagnostics: &mut Vec<Diagnostic>,
) -> (Option<BTreeMap<String, String>>, usize) {
    let mut properties = BTreeMap::new();
    let mut index = start + 1;
    while let Some(line) = block.get(index) {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case(":END:") {
            return (Some(properties), index + 1);
        }
        if let Some(inner) = trimmed.strip_prefix(':')
            && let Some((key, value)) = inner.split_once(':')
        {
            let key = key.trim();
            if !key.is_empty() {
                properties.insert(key.to_owned(), value.trim().to_owned());
            }
        }
        index += 1;
    }
    diagnostics.push(Diagnostic {
        line: line_number,
        severity: Severity::Warning,
        code: "unterminated_properties",
        message: "property drawer has no :END: line".to_owned(),
    });
    (None, start)
}

fn canonical_heading_top_lines(heading: &Heading) -> Vec<String> {
    let stars = "*".repeat(usize::from(heading.level));
    let mut parts = Vec::new();
    if let Some(keyword) = &heading.keyword {
        parts.push(keyword.clone());
    }
    if let Some(priority) = heading.priority {
        parts.push(format!("[#{priority}]"));
    }
    if !heading.title.is_empty() {
        parts.push(heading.title.clone());
    }
    let mut line = if parts.is_empty() {
        stars
    } else {
        format!("{stars} {}", parts.join(" "))
    };
    if !heading.tags.is_empty() {
        line.push_str(&format!(" :{}:", heading.tags.join(":")));
    }

    let mut lines = vec![line];
    if let Some(planning) = heading.planning.to_org_line() {
        lines.push(planning);
    }
    if !heading.properties.is_empty() {
        lines.push(":PROPERTIES:".to_owned());
        for (key, value) in &heading.properties {
            lines.push(format!(":{key}: {value}").trim_end().to_owned());
        }
        lines.push(":END:".to_owned());
    }
    lines
}

/// Canonical lines for a document that carries no separator information
/// (built outside [`Document::parse`]). The blank lines still travel with the
/// heading block: they are absorbed by the content, or replayed from
/// `raw_lines` when the content is empty.
fn canonical_heading_lines(heading: &Heading) -> Vec<String> {
    let mut lines = canonical_heading_top_lines(heading);
    if !heading.content.is_empty() {
        lines.extend(heading.content.split('\n').map(str::to_owned));
    } else {
        lines.extend(std::iter::repeat_n(
            String::new(),
            trailing_blank_lines(heading),
        ));
    }
    lines
}

/// Canonical lines for a heading whose separator count comes from the outline
/// position. Trailing blank lines inside the content are separators, not body
/// text, so they are detached here and re-emitted after the heading from the
/// stored position.
fn positioned_canonical_lines(heading: &Heading, blanks: usize) -> Vec<String> {
    let mut lines = canonical_heading_top_lines(heading);
    if !heading.content.is_empty() {
        let content_lines: Vec<&str> = heading.content.split('\n').collect();
        let content_end = content_lines
            .iter()
            .rposition(|line| !line.is_empty())
            .map_or(0, |position| position + 1);
        lines.extend(
            content_lines[..content_end]
                .iter()
                .map(|line| line.to_string()),
        );
    }
    lines.extend(std::iter::repeat_n(String::new(), blanks));
    lines
}

fn trailing_blank_lines(heading: &Heading) -> usize {
    heading
        .raw_lines
        .iter()
        .rev()
        .take_while(|line| line.trim().is_empty())
        .count()
}
