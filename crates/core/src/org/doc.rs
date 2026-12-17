//! Line-level document view: the model behind the continuous editor.
//!
//! A whole org file is a flat list of [`DocNode`]s. Each node covers one or
//! more whole source lines, and the file is the nodes' text joined by `\n`.
//! The org text is the source of truth; the node list is only a view of it.
//!
//! - **Lossless.** Every node keeps the exact characters around its editable
//!   content (stars, keyword, spacing, tag gap, bullet, indent), so
//!   [`render_doc`] of [`parse_doc`] reproduces any input byte for byte.
//! - **Edits are adopted, not refused.** [`apply_window`] renders the nodes
//!   an editor changed, splices them into the old text and reparses. Whatever
//!   the new text parses to is the new view: typing `* ` at the start of a
//!   line makes a heading, typing a closing `*` makes bold, and a mark Org
//!   cannot write shows up as literal markers.
//! - **Small changes stay small.** The result names the unchanged prefix and
//!   suffix, so the editor replaces only the nodes whose text really changed.
//!
//! Differences from [`Document::parse`](super::model::Document::parse): a
//! `#+begin_NAME` line needs a `#+end_NAME` line with the same name after
//! it, otherwise it is an ordinary line here (it does not swallow the rest of
//! the file), and inline marks are parsed per line, so a mark cannot span a
//! line break.

use super::body::{
    Inline, LiteralKind, MarkKind, indent_of, is_drawer_end, is_drawer_open, is_list_item,
    parse_inlines,
};
use super::model::{Planning, TodoKeywords};
use super::parser::{block_keyword, heading_level as star_level, is_planning_line, split_tags};
use super::timestamp::Timestamp;

/// What a run of inline text is, beyond its emphasis marks.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Atom {
    #[default]
    None,
    /// `~code~`
    Code,
    /// `=verbatim=`
    Verbatim,
    /// `[[target][text]]`, or `[[text]]` when `bare`.
    Link { target: String, bare: bool },
}

/// A stretch of visible text with one set of marks.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Run {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
    /// The emphasis marks from outermost to innermost (0 bold, 1 italic,
    /// 2 underline, 3 strike), kept only when there are two or more so that
    /// `/*x*/` and `*/x/*` both render the way they were written.
    pub nest: Vec<u8>,
    pub atom: Atom,
}

impl Run {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            ..Self::default()
        }
    }

    fn bit(&self, level: usize) -> bool {
        match level {
            0 => self.bold,
            1 => self.italic,
            2 => self.underline,
            _ => self.strike,
        }
    }

    pub(crate) fn same_marks(&self, other: &Self) -> bool {
        self.bold == other.bold
            && self.italic == other.italic
            && self.underline == other.underline
            && self.strike == other.strike
            && self.nest == other.nest
            && self.atom == other.atom
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawRole {
    Drawer,
    Table,
    Rule,
    Fixed,
    /// Comments, `#+` lines that are not `#+KEY: value`, stray block markers.
    Meta,
}

impl RawRole {
    pub fn name(self) -> &'static str {
        match self {
            RawRole::Drawer => "drawer",
            RawRole::Table => "table",
            RawRole::Rule => "rule",
            RawRole::Fixed => "fixed",
            RawRole::Meta => "meta",
        }
    }

    pub fn from_name(name: &str) -> Self {
        match name {
            "drawer" => RawRole::Drawer,
            "table" => RawRole::Table,
            "rule" => RawRole::Rule,
            "fixed" => RawRole::Fixed,
            _ => RawRole::Meta,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocNode {
    /// `pre` is everything before the title and `post` everything after it,
    /// exactly as written. The parsed fields are what an editor changes; when
    /// they no longer match `pre`/`post`, rendering writes canonical text.
    Heading {
        level: u8,
        keyword: Option<String>,
        priority: Option<char>,
        tags: Vec<String>,
        pre: String,
        post: String,
        runs: Vec<Run>,
    },
    /// A `SCHEDULED:`/`DEADLINE:`/`CLOSED:` line directly under a heading.
    /// The dates are derived from `src` for display.
    Planning {
        src: String,
        scheduled: Option<String>,
        deadline: Option<String>,
        closed: Option<String>,
    },
    /// `#+KEY: value` at column zero. `pre` is `#+KEY:` plus its spacing.
    Keyword {
        key: String,
        pre: String,
        text: String,
    },
    /// One list item line. `pre` is indent, bullet, counter and checkbox.
    Item {
        indent: usize,
        bullet: String,
        checkbox: Option<char>,
        pre: String,
        runs: Vec<Run>,
    },
    /// One text line; a blank line is a paragraph with no runs.
    Paragraph { indent: String, runs: Vec<Run> },
    /// A `#+begin_NAME` … `#+end_NAME` region. `text` is the lines between,
    /// and `bare` marks a region with no lines between at all.
    Block {
        name: String,
        lang: String,
        begin: String,
        end: String,
        bare: bool,
        text: String,
    },
    /// Lines shown and edited as plain source.
    Raw { role: RawRole, text: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocView {
    pub nodes: Vec<DocNode>,
    /// Byte range of each node's lines in the source.
    pub spans: Vec<(usize, usize)>,
    /// Whether the source ends with a newline.
    pub eol: bool,
}

// ---------------------------------------------------------------------------
// Parsing

pub fn parse_doc(source: &str, fallback: &TodoKeywords) -> DocView {
    let from_source = TodoKeywords::from_source(source);
    let keywords = from_source.as_ref().unwrap_or(fallback);
    let eol = source.ends_with('\n');
    let body = source.strip_suffix('\n').unwrap_or(source);
    let lines: Vec<&str> = body.split('\n').collect();
    let mut starts = Vec::with_capacity(lines.len());
    let mut offset = 0;
    for line in &lines {
        starts.push(offset);
        offset += line.len() + 1;
    }
    let mut nodes = Vec::with_capacity(lines.len());
    let mut spans = Vec::with_capacity(lines.len());
    let mut index = 0;
    while index < lines.len() {
        let after_heading = matches!(nodes.last(), Some(DocNode::Heading { .. }));
        let (node, next) = take_node(&lines, index, after_heading, keywords);
        nodes.push(node);
        spans.push((starts[index], starts[next - 1] + lines[next - 1].len()));
        index = next;
    }
    DocView { nodes, spans, eol }
}

fn inline_runs(content: &str) -> Vec<Run> {
    runs_of(content).into_iter().map(|(run, _)| run).collect()
}

/// Reads the node that starts at line `index`; returns it with the index of
/// the line after it.
fn take_node(
    lines: &[&str],
    index: usize,
    after_heading: bool,
    keywords: &TodoKeywords,
) -> (DocNode, usize) {
    let count = lines.len();
    let line = lines[index];
    let raw = |role: RawRole, end: usize| {
        (
            DocNode::Raw {
                role,
                text: lines[index..end].join("\n"),
            },
            end,
        )
    };
    if heading_level(line).is_some() {
        return (parse_heading(line, keywords), index + 1);
    }
    if after_heading
        && is_planning_line(line)
        && let Some(planning) = Planning::parse_line(line)
    {
        return (planning_node(line, &planning), index + 1);
    }
    if let Some(name) = block_keyword(line, "#+begin_")
        && let Some(offset) = lines[index + 1..]
            .iter()
            .position(|candidate| closes(candidate, name))
    {
        let end = index + 1 + offset;
        let node = DocNode::Block {
            name: name.to_ascii_lowercase(),
            lang: block_lang(line, name),
            begin: line.to_owned(),
            end: lines[end].to_owned(),
            bare: end == index + 1,
            text: lines[index + 1..end].join("\n"),
        };
        return (node, end + 1);
    }
    let trimmed = line.trim_start_matches([' ', '\t']);
    if is_drawer_open(trimmed)
        && let Some(end) = drawer_end(lines, index)
    {
        return raw(RawRole::Drawer, end + 1);
    }
    if line.trim().is_empty() {
        let node = DocNode::Paragraph {
            indent: line.to_owned(),
            runs: Vec::new(),
        };
        return (node, index + 1);
    }
    if is_rule(trimmed) {
        return raw(RawRole::Rule, index + 1);
    }
    if is_list_item(trimmed)
        && let Some(prefix) = item_prefix(line)
    {
        let node = DocNode::Item {
            indent: prefix.indent,
            bullet: prefix.bullet,
            checkbox: prefix.checkbox,
            pre: line[..prefix.len].to_owned(),
            runs: inline_runs(&line[prefix.len..]),
        };
        return (node, index + 1);
    }
    if is_table(trimmed) {
        let mut end = index + 1;
        while end < count && is_table(lines[end].trim_start_matches([' ', '\t'])) {
            end += 1;
        }
        return raw(RawRole::Table, end);
    }
    if let Some((key, pre_len)) = keyword_line(line) {
        let node = DocNode::Keyword {
            key,
            pre: line[..pre_len].to_owned(),
            text: line[pre_len..].to_owned(),
        };
        return (node, index + 1);
    }
    if trimmed.starts_with("#+") || trimmed.trim_end() == "#" || trimmed.starts_with("# ") {
        return raw(RawRole::Meta, index + 1);
    }
    if is_fixed(trimmed) {
        let mut end = index + 1;
        while end < count && is_fixed(lines[end].trim_start_matches([' ', '\t'])) {
            end += 1;
        }
        return raw(RawRole::Fixed, end);
    }
    let indent = line.len() - trimmed.len();
    let node = DocNode::Paragraph {
        indent: line[..indent].to_owned(),
        runs: inline_runs(trimmed),
    };
    (node, index + 1)
}

/// A heading needs whitespace after its stars. A bare `*` or `**` is still
/// text, so the stars of a deeper heading can be typed one at a time.
fn heading_level(line: &str) -> Option<u8> {
    let level = star_level(line)?;
    (!line.trim_start_matches('*').is_empty()).then_some(level)
}

/// Whether `line` is the `#+end_NAME` that closes a `#+begin_NAME` block.
/// The names must match, so a half-typed `#+end_s` does not close a block.
fn closes(line: &str, name: &str) -> bool {
    block_keyword(line, "#+end_").is_some_and(|end| end.eq_ignore_ascii_case(name))
}

fn is_rule(trimmed: &str) -> bool {
    let trimmed = trimmed.trim_end();
    trimmed.len() >= 5 && trimmed.bytes().all(|byte| byte == b'-')
}

fn is_table(trimmed: &str) -> bool {
    trimmed.starts_with('|')
}

fn is_fixed(trimmed: &str) -> bool {
    trimmed.trim_end() == ":" || trimmed.starts_with(": ")
}

/// The `:END:` line that closes the drawer opened at `open`, if one comes
/// before the next heading.
fn drawer_end(lines: &[&str], open: usize) -> Option<usize> {
    for (offset, line) in lines[open + 1..].iter().enumerate() {
        if heading_level(line).is_some() {
            return None;
        }
        if is_drawer_end(line) {
            return Some(open + 1 + offset);
        }
    }
    None
}

fn block_lang(begin: &str, name: &str) -> String {
    if !name.eq_ignore_ascii_case("src") {
        return String::new();
    }
    let rest = begin.trim_start();
    rest.get("#+begin_".len() + name.len()..)
        .and_then(|rest| rest.split_whitespace().next())
        .unwrap_or_default()
        .to_owned()
}

/// `#+KEY:` at column zero. Returns the upper-cased key and the length of
/// `#+KEY:` plus the spacing after it.
fn keyword_line(line: &str) -> Option<(String, usize)> {
    let rest = line.strip_prefix("#+")?;
    let key_len = rest
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        .count();
    if key_len == 0 || rest.as_bytes().get(key_len) != Some(&b':') {
        return None;
    }
    let after = &rest[key_len + 1..];
    let spacing = after.len() - after.trim_start_matches([' ', '\t']).len();
    Some((
        rest[..key_len].to_ascii_uppercase(),
        2 + key_len + 1 + spacing,
    ))
}

fn iso(timestamp: &Option<Timestamp>) -> Option<String> {
    timestamp.as_ref().map(|stamp| {
        format!(
            "{:04}-{:02}-{:02}",
            stamp.date.year, stamp.date.month, stamp.date.day
        )
    })
}

fn planning_node(line: &str, planning: &Planning) -> DocNode {
    DocNode::Planning {
        src: line.to_owned(),
        scheduled: iso(&planning.scheduled),
        deadline: iso(&planning.deadline),
        closed: iso(&planning.closed),
    }
}

struct HeadingParts {
    level: u8,
    keyword: Option<String>,
    priority: Option<char>,
    tags: Vec<String>,
    /// Byte range of the title in the line.
    title: (usize, usize),
}

fn skip_blank(line: &str, mut at: usize) -> usize {
    while let Some(character) = line[at..].chars().next() {
        if !character.is_whitespace() {
            break;
        }
        at += character.len_utf8();
    }
    at
}

/// Splits a heading line. The title keeps its trailing whitespace: with tags
/// it runs up to the last whitespace character before them, otherwise to the
/// end of the line. That keeps a space typed at the end of a title in the
/// title, where the next character will follow it.
fn heading_parts(line: &str, keywords: &TodoKeywords) -> Option<HeadingParts> {
    let level = heading_level(line)?;
    let stars = line.bytes().take_while(|byte| *byte == b'*').count();
    let rest_start = skip_blank(line, stars);
    let rest = &line[rest_start..];
    let (_, tags) = split_tags(rest);
    let limit = if tags.is_empty() {
        line.len()
    } else {
        let trimmed = rest.trim_end();
        let token = trimmed
            .char_indices()
            .rev()
            .find(|(_, character)| character.is_whitespace())
            .map_or(0, |(index, character)| index + character.len_utf8());
        rest_start + token
    };

    let mut cursor = rest_start;
    let mut keyword = None;
    let mut priority = None;
    let region = &line[cursor..limit];
    let word_end = region.find(char::is_whitespace).unwrap_or(region.len());
    if word_end > 0 && keywords.recognises(&region[..word_end]) {
        keyword = Some(region[..word_end].to_owned());
        cursor = skip_blank(&line[..limit], cursor + word_end);
    }
    let region = &line[cursor..limit];
    if let Some(inner) = region.strip_prefix("[#")
        && let Some(letter) = inner.chars().next()
        && letter.is_ascii_uppercase()
        && inner[1..].starts_with(']')
    {
        priority = Some(letter);
        cursor = skip_blank(&line[..limit], cursor + 4);
    }

    let title_end = if tags.is_empty() {
        line.len()
    } else if limit > cursor {
        let gap = line[..limit].chars().next_back().map_or(0, char::len_utf8);
        (limit - gap).max(cursor)
    } else {
        cursor
    };
    Some(HeadingParts {
        level,
        keyword,
        priority,
        tags,
        title: (cursor, title_end),
    })
}

fn parse_heading(line: &str, keywords: &TodoKeywords) -> DocNode {
    let Some(parts) = heading_parts(line, keywords) else {
        return DocNode::Paragraph {
            indent: String::new(),
            runs: vec![Run::plain(line)],
        };
    };
    let (start, end) = parts.title;
    DocNode::Heading {
        level: parts.level,
        keyword: parts.keyword,
        priority: parts.priority,
        tags: parts.tags,
        pre: line[..start].to_owned(),
        post: line[end..].to_owned(),
        runs: inline_runs(&line[start..end]),
    }
}

struct ItemPrefix {
    len: usize,
    indent: usize,
    bullet: String,
    checkbox: Option<char>,
    /// Byte position of the character inside `[ ]`.
    checkbox_at: Option<usize>,
}

/// Indent, bullet, optional `[@N]` counter and optional checkbox, with the
/// spacing after each. A description tag (`term ::`) stays in the item text.
fn item_prefix(line: &str) -> Option<ItemPrefix> {
    let bytes = line.as_bytes();
    let indent = indent_of(line);
    let mut at = indent;
    if matches!(bytes.get(at), Some(b'-' | b'+' | b'*')) {
        at += 1;
    } else {
        let digits = bytes[at..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if digits == 0 || !matches!(bytes.get(at + digits), Some(b'.' | b')')) {
            return None;
        }
        at += digits + 1;
    }
    let bullet = line[indent..at].to_owned();
    if indent == 0 && bullet == "*" {
        // A star at column zero is heading syntax, never a bullet.
        return None;
    }
    if !matches!(bytes.get(at), None | Some(b' ' | b'\t')) {
        return None;
    }
    let skip = |mut at: usize| {
        while matches!(bytes.get(at), Some(b' ' | b'\t')) {
            at += 1;
        }
        at
    };
    at = skip(at);
    if let Some(close) = line[at..]
        .strip_prefix("[@")
        .and_then(|rest| rest.find(']'))
    {
        let value = &line[at + 2..at + 2 + close];
        if !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric()) {
            at = skip(at + 3 + close);
        }
    }
    let mut checkbox = None;
    let mut checkbox_at = None;
    if let Some(mark) = line[at..].get(..3)
        && matches!(mark, "[ ]" | "[X]" | "[x]" | "[-]")
        && matches!(bytes.get(at + 3), None | Some(b' ' | b'\t'))
    {
        checkbox = Some(match bytes[at + 1] {
            b'x' | b'X' => 'X',
            other => other as char,
        });
        checkbox_at = Some(at + 1);
        at = skip(at + 3);
    }
    Some(ItemPrefix {
        len: at,
        indent,
        bullet,
        checkbox,
        checkbox_at,
    })
}

/// Parses inline content into runs, each with the byte position of its text
/// in `content`. A link with an empty description stays literal text.
fn runs_of(content: &str) -> Vec<(Run, usize)> {
    fn walk(inlines: &[Inline], position: &mut usize, marks: &Run, output: &mut Vec<(Run, usize)>) {
        for inline in inlines {
            match inline {
                Inline::Text(text) => {
                    push(output, marks, text, Atom::None, *position);
                    *position += text.len();
                }
                Inline::Mark { kind, children } => {
                    let mut inner = marks.clone();
                    let (flag, level) = match kind {
                        MarkKind::Bold => (&mut inner.bold, 0),
                        MarkKind::Italic => (&mut inner.italic, 1),
                        MarkKind::Underline => (&mut inner.underline, 2),
                        MarkKind::Strike => (&mut inner.strike, 3),
                    };
                    inner.nest.push(level);
                    if std::mem::replace(flag, true) {
                        // Already inside this mark: runs are flat, so the
                        // inner markers stay as literal characters.
                        let marker = kind.marker().to_string();
                        push(output, marks, &marker, Atom::None, *position);
                        *position += 1;
                        walk(children, position, marks, output);
                        push(output, marks, &marker, Atom::None, *position);
                        *position += 1;
                    } else {
                        *position += 1;
                        walk(children, position, &inner, output);
                        *position += 1;
                    }
                }
                Inline::Literal { kind, text } => {
                    let atom = match kind {
                        LiteralKind::Code => Atom::Code,
                        LiteralKind::Verbatim => Atom::Verbatim,
                    };
                    push(output, marks, text, atom, *position + 1);
                    *position += text.len() + 2;
                }
                Inline::Link {
                    target,
                    description,
                } => match description {
                    None => {
                        let atom = Atom::Link {
                            target: target.clone(),
                            bare: true,
                        };
                        push(output, marks, target, atom, *position + 2);
                        *position += target.len() + 4;
                    }
                    Some(description) if !description.is_empty() => {
                        let atom = Atom::Link {
                            target: target.clone(),
                            bare: false,
                        };
                        push(
                            output,
                            marks,
                            description,
                            atom,
                            *position + target.len() + 4,
                        );
                        *position += target.len() + description.len() + 6;
                    }
                    Some(_) => {
                        let literal = format!("[[{target}][]]");
                        push(output, marks, &literal, Atom::None, *position);
                        *position += literal.len();
                    }
                },
            }
        }
    }

    fn push(output: &mut Vec<(Run, usize)>, marks: &Run, text: &str, atom: Atom, start: usize) {
        if text.is_empty() {
            return;
        }
        let mut run = Run {
            text: text.to_owned(),
            atom,
            ..marks.clone()
        };
        if run.nest.len() < 2 {
            run.nest.clear();
        }
        if let Some((previous, previous_start)) = output.last_mut()
            && previous.atom == Atom::None
            && run.atom == Atom::None
            && previous.same_marks(&run)
            && *previous_start + previous.text.len() == start
        {
            previous.text.push_str(&run.text);
            return;
        }
        output.push((run, start));
    }

    let mut output = Vec::new();
    let mut position = 0;
    walk(
        &parse_inlines(content),
        &mut position,
        &Run::default(),
        &mut output,
    );
    output
}

// ---------------------------------------------------------------------------
// Rendering

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Byte position in `text` after `units` UTF-16 code units.
fn byte_at_utf16(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (index, character) in text.char_indices() {
        if seen >= units {
            return index;
        }
        seen += character.len_utf16();
    }
    text.len()
}

/// UTF-16 length of `text[..byte]`, with `byte` clamped to a character start.
fn utf16_at_byte(text: &str, byte: usize) -> usize {
    let mut byte = byte.min(text.len());
    while !text.is_char_boundary(byte) {
        byte -= 1;
    }
    utf16_len(&text[..byte])
}

/// Whitespace at the edge of a marked run cannot sit inside Org markers, so
/// it is split off. The split piece keeps only the marks both neighbours
/// share, which leaves whitespace in the middle of a marked phrase marked.
fn peel(runs: &[Run]) -> Vec<Run> {
    let runs: Vec<&Run> = runs.iter().filter(|run| !run.text.is_empty()).collect();
    let shared = |a: Option<&&Run>, b: &Run| match a {
        Some(a) => Run {
            text: String::new(),
            bold: a.bold && b.bold,
            italic: a.italic && b.italic,
            underline: a.underline && b.underline,
            strike: a.strike && b.strike,
            nest: Vec::new(),
            atom: Atom::None,
        },
        None => Run::default(),
    };
    let mut output: Vec<Run> = Vec::with_capacity(runs.len());
    for (index, run) in runs.iter().enumerate() {
        let marked = run.bold
            || run.italic
            || run.underline
            || run.strike
            || matches!(run.atom, Atom::Code | Atom::Verbatim);
        let core = run.text.trim();
        if !marked || matches!(run.atom, Atom::Link { .. }) || core.len() == run.text.len() {
            output.push((*run).clone());
            continue;
        }
        let lead = run.text.len() - run.text.trim_start().len();
        let previous = index.checked_sub(1).and_then(|index| runs.get(index));
        let next = runs.get(index + 1);
        if core.is_empty() {
            // All whitespace: keep only what both sides share.
            let mut piece = shared(previous, run);
            let after = shared(next, run);
            piece.bold &= after.bold;
            piece.italic &= after.italic;
            piece.underline &= after.underline;
            piece.strike &= after.strike;
            piece.text = run.text.clone();
            output.push(piece);
            continue;
        }
        if lead > 0 {
            let mut piece = shared(previous, run);
            piece.text = run.text[..lead].to_owned();
            output.push(piece);
        }
        output.push(Run {
            text: core.to_owned(),
            ..(*run).clone()
        });
        if lead + core.len() < run.text.len() {
            let mut piece = shared(next, run);
            piece.text = run.text[lead + core.len()..].to_owned();
            output.push(piece);
        }
    }
    output
}

const MARKERS: [char; 4] = ['*', '/', '_', '+'];

fn emit_leaf(run: &Run, output: &mut String) -> usize {
    match &run.atom {
        Atom::None => {
            let start = output.len();
            output.push_str(&run.text);
            start
        }
        Atom::Code | Atom::Verbatim => {
            let marker = if run.atom == Atom::Code { '~' } else { '=' };
            output.push(marker);
            let start = output.len();
            output.push_str(&run.text);
            output.push(marker);
            start
        }
        Atom::Link { target, bare } => {
            output.push_str("[[");
            if !*bare {
                output.push_str(target);
                output.push_str("][");
            }
            let start = output.len();
            output.push_str(&run.text);
            output.push_str("]]");
            start
        }
    }
}

/// Writes runs with their markers. At each point the mark that stays on for
/// the longest stretch is opened first, which reproduces any proper nesting;
/// marks that cover the same stretch open in the run's recorded order.
fn emit(runs: &[Run], base: usize, open: u8, output: &mut String, starts: &mut [usize]) {
    let mut start = 0;
    while start < runs.len() {
        let run = &runs[start];
        let mut best: Option<(usize, usize)> = None;
        let order = run.nest.iter().map(|level| usize::from(*level)).chain(0..4);
        for level in order {
            if level >= MARKERS.len() || open & (1 << level) != 0 || !run.bit(level) {
                continue;
            }
            let mut end = start;
            while end < runs.len() && runs[end].bit(level) {
                end += 1;
            }
            if best.is_none_or(|(_, best_end)| end > best_end) {
                best = Some((level, end));
            }
        }
        match best {
            Some((level, end)) => {
                output.push(MARKERS[level]);
                emit(
                    &runs[start..end],
                    base + start,
                    open | (1 << level),
                    output,
                    starts,
                );
                output.push(MARKERS[level]);
                start = end;
            }
            None => {
                starts[base + start] = emit_leaf(run, output);
                start += 1;
            }
        }
    }
}

/// Appends the runs to `output` and returns, for each UTF-16 offset into
/// their visible text, the byte position it lands on in `output`.
fn render_runs(runs: &[Run], output: &mut String, offsets: &[usize]) -> Vec<usize> {
    let runs = peel(runs);
    let content_start = output.len();
    let mut starts = vec![0; runs.len()];
    emit(&runs, 0, 0, output, &mut starts);
    offsets
        .iter()
        .map(|&offset| {
            let mut seen = 0;
            for (index, run) in runs.iter().enumerate() {
                let length = utf16_len(&run.text);
                if offset <= seen + length {
                    return starts[index] + byte_at_utf16(&run.text, offset - seen);
                }
                seen += length;
            }
            runs.last()
                .map_or(content_start, |run| starts[runs.len() - 1] + run.text.len())
        })
        .collect()
}

fn canonical_heading_pre(level: u8, keyword: &Option<String>, priority: Option<char>) -> String {
    let mut pre = "*".repeat(usize::from(level.max(1)));
    pre.push(' ');
    if let Some(keyword) = keyword {
        pre.push_str(keyword);
        pre.push(' ');
    }
    if let Some(priority) = priority {
        pre.push_str(&format!("[#{priority}] "));
    }
    pre
}

fn heading_pre_matches(
    pre: &str,
    level: u8,
    keyword: &Option<String>,
    priority: Option<char>,
    keywords: &TodoKeywords,
) -> bool {
    let probe = format!("{pre}x");
    heading_parts(&probe, keywords).is_some_and(|parts| {
        parts.level == level
            && parts.keyword == *keyword
            && parts.priority == priority
            && parts.tags.is_empty()
            && parts.title == (pre.len(), probe.len())
    })
}

fn heading_post_matches(post: &str, tags: &[String], keywords: &TodoKeywords) -> bool {
    let probe = format!("* x{post}");
    heading_parts(&probe, keywords).is_some_and(|parts| parts.tags == tags && parts.title == (2, 3))
}

fn item_pre(indent: usize, bullet: &str, checkbox: Option<char>, pre: &str) -> String {
    let probe = format!("{pre}x");
    let parsed =
        if heading_level(&probe).is_none() && is_list_item(probe.trim_start_matches([' ', '\t'])) {
            item_prefix(&probe).filter(|prefix| prefix.len == pre.len())
        } else {
            None
        };
    if let Some(prefix) = parsed
        && prefix.indent == indent
        && prefix.bullet == bullet
    {
        if prefix.checkbox == checkbox {
            return pre.to_owned();
        }
        // Only the checkbox changed: rewrite that one character.
        if let (Some(at), Some(value)) = (prefix.checkbox_at, checkbox) {
            let mut patched = pre.to_owned();
            patched.replace_range(at..at + 1, &value.to_string());
            return patched;
        }
    }
    let mut canonical = " ".repeat(indent);
    canonical.push_str(if bullet.is_empty() { "-" } else { bullet });
    canonical.push(' ');
    if let Some(value) = checkbox {
        canonical.push_str(&format!("[{value}] "));
    }
    canonical
}

/// A rewritten prefix ends with a space. When the text after it already
/// starts with whitespace (the user just typed it), that one is enough.
fn trim_before(output: &mut String, content: &str) {
    if content.starts_with([' ', '\t']) && output.ends_with(' ') {
        output.pop();
    }
}

/// Renders one node. Also maps each UTF-16 offset into the node's editable
/// content to a byte position in the rendered text.
pub fn render_node(
    node: &DocNode,
    keywords: &TodoKeywords,
    offsets: &[usize],
) -> (String, Vec<usize>) {
    let mut output = String::new();
    let columns = match node {
        DocNode::Heading {
            level,
            keyword,
            priority,
            tags,
            pre,
            post,
            runs,
        } => {
            let mut title = String::new();
            let relative = render_runs(runs, &mut title, offsets);
            // First choice: the line exactly as written around the title.
            let exact = format!("{pre}{title}{post}");
            let fits = heading_parts(&exact, keywords).is_some_and(|parts| {
                parts.level == *level
                    && parts.keyword == *keyword
                    && parts.priority == *priority
                    && parts.tags == *tags
                    && parts.title == (pre.len(), pre.len() + title.len())
            });
            if fits || heading_pre_matches(pre, *level, keyword, *priority, keywords) {
                output.push_str(pre);
            } else {
                output.push_str(&canonical_heading_pre(*level, keyword, *priority));
                trim_before(&mut output, &title);
            }
            let start = output.len();
            output.push_str(&title);
            if fits || heading_post_matches(post, tags, keywords) {
                output.push_str(post);
            } else if !tags.is_empty() {
                output.push_str(&format!(" :{}:", tags.join(":")));
            }
            relative.into_iter().map(|column| start + column).collect()
        }
        DocNode::Planning { src, .. } => {
            output.push_str(src);
            vec![0; offsets.len()]
        }
        DocNode::Keyword { key, pre, text } => {
            if keyword_line(&format!("{pre}x")).is_some_and(|(_, length)| length == pre.len()) {
                output.push_str(pre);
            } else {
                output.push_str(&format!("#+{key}: "));
            }
            let start = output.len();
            output.push_str(text);
            offsets
                .iter()
                .map(|&offset| start + byte_at_utf16(text, offset))
                .collect()
        }
        DocNode::Item {
            indent,
            bullet,
            checkbox,
            pre,
            runs,
        } => {
            let mut text = String::new();
            let relative = render_runs(runs, &mut text, offsets);
            let exact = format!("{pre}{text}");
            let fits = heading_level(&exact).is_none()
                && is_list_item(exact.trim_start_matches([' ', '\t']))
                && item_prefix(&exact).is_some_and(|prefix| {
                    prefix.len == pre.len()
                        && prefix.indent == *indent
                        && prefix.bullet == *bullet
                        && prefix.checkbox == *checkbox
                });
            if fits {
                output.push_str(pre);
            } else {
                output.push_str(&item_pre(*indent, bullet, *checkbox, pre));
                trim_before(&mut output, &text);
            }
            let start = output.len();
            output.push_str(&text);
            relative.into_iter().map(|column| start + column).collect()
        }
        DocNode::Paragraph { indent, runs } => {
            output.push_str(indent);
            render_runs(runs, &mut output, offsets)
        }
        DocNode::Block {
            name,
            lang,
            begin,
            end,
            bare,
            text,
        } => {
            let name = if name.is_empty() { "src" } else { name };
            if block_keyword(begin, "#+begin_").is_some_and(|k| k.eq_ignore_ascii_case(name)) {
                output.push_str(begin);
            } else {
                output.push_str(&format!("#+begin_{name}"));
                if !lang.is_empty() {
                    output.push(' ');
                    output.push_str(lang);
                }
            }
            output.push('\n');
            let start = output.len();
            if !(*bare && text.is_empty()) {
                output.push_str(text);
                output.push('\n');
            }
            if closes(end, name) {
                output.push_str(end);
            } else {
                output.push_str(&format!("#+end_{name}"));
            }
            offsets
                .iter()
                .map(|&offset| start + byte_at_utf16(text, offset))
                .collect()
        }
        DocNode::Raw { text, .. } => {
            output.push_str(text);
            offsets
                .iter()
                .map(|&offset| byte_at_utf16(text, offset))
                .collect()
        }
    };
    (output, columns)
}

pub fn render_doc(view: &DocView, keywords: &TodoKeywords) -> String {
    let mut output = String::new();
    for (index, node) in view.nodes.iter().enumerate() {
        if index > 0 {
            output.push('\n');
        }
        output.push_str(&render_node(node, keywords, &[]).0);
    }
    if view.eol {
        output.push('\n');
    }
    output
}

/// Maps a byte position in a parsed node's text to a UTF-16 offset into its
/// editable content. Positions inside markup clamp to the nearest content.
fn node_offset(node: &DocNode, text: &str, column: usize) -> usize {
    let inline = |content_start: usize, content_end: usize| {
        let content = &text[content_start.min(text.len())..content_end.min(text.len())];
        let relative = column.saturating_sub(content_start).min(content.len());
        let mut offset = 0;
        let mut seen = 0;
        for (run, start) in runs_of(content) {
            if start > relative {
                break;
            }
            offset = seen + utf16_at_byte(&run.text, relative - start);
            seen += utf16_len(&run.text);
        }
        offset
    };
    match node {
        DocNode::Heading { pre, post, .. } => inline(pre.len(), text.len() - post.len()),
        DocNode::Item { pre, .. } => inline(pre.len(), text.len()),
        DocNode::Paragraph { indent, .. } => inline(indent.len(), text.len()),
        DocNode::Keyword {
            pre, text: value, ..
        } => utf16_at_byte(value, column.saturating_sub(pre.len())),
        DocNode::Block {
            begin, text: body, ..
        } => utf16_at_byte(body, column.saturating_sub(begin.len() + 1)),
        DocNode::Raw { text: body, .. } => utf16_at_byte(body, column),
        DocNode::Planning { .. } => 0,
    }
}

// ---------------------------------------------------------------------------
// Editing

/// A caret: a node index and a UTF-16 offset into that node's content.
pub type Caret = (usize, usize);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    /// The whole new source.
    pub source: String,
    /// Leading and trailing nodes that are the same as before.
    pub prefix: usize,
    pub suffix: usize,
    /// The new nodes between them.
    pub nodes: Vec<DocNode>,
    /// The carets passed in, as positions in the new node list.
    pub carets: Vec<Option<Caret>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocError {
    /// The editor's node count does not match the source it claims to hold.
    Desync,
}

impl std::fmt::Display for DocError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DocError::Desync => formatter.write_str("desync"),
        }
    }
}

impl std::error::Error for DocError {}

fn common(
    old: &[DocNode],
    new: &[DocNode],
    max_prefix: usize,
    max_suffix: usize,
) -> (usize, usize) {
    let mut prefix = 0;
    while prefix < max_prefix
        && prefix < old.len()
        && prefix < new.len()
        && old[prefix] == new[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < max_suffix
        && suffix < old.len() - prefix
        && suffix < new.len() - prefix
        && old[old.len() - 1 - suffix] == new[new.len() - 1 - suffix]
    {
        suffix += 1;
    }
    (prefix, suffix)
}

/// The caret at a byte position in the text `view` was parsed from.
pub fn caret_at(view: &DocView, source: &str, position: usize) -> Caret {
    let index = view
        .spans
        .iter()
        .position(|(_, end)| position <= *end)
        .unwrap_or(view.nodes.len() - 1);
    let (start, end) = view.spans[index];
    let column = position.saturating_sub(start);
    (
        index,
        node_offset(&view.nodes[index], &source[start..end], column),
    )
}

/// The other way around: the byte position of a caret. `None` when there is
/// no such node.
pub fn caret_position(view: &DocView, caret: Caret, keywords: &TodoKeywords) -> Option<usize> {
    let (index, offset) = caret;
    let (start, end) = *view.spans.get(index)?;
    let (_, columns) = render_node(view.nodes.get(index)?, keywords, &[offset]);
    Some((start + columns.first()?).min(end))
}

/// Applies an editor change. `old_source` is the text the editor last agreed
/// on; of its nodes the first `keep_prefix` and last `keep_suffix` are
/// untouched and `window` replaces whatever lay between. `carets` are
/// positions in `window`.
pub fn apply_window(
    old_source: &str,
    keep_prefix: usize,
    keep_suffix: usize,
    window: &[DocNode],
    carets: &[Option<Caret>],
    fallback: &TodoKeywords,
) -> Result<Change, DocError> {
    let keywords = TodoKeywords::from_source(old_source).unwrap_or_else(|| fallback.clone());
    let old = parse_doc(old_source, fallback);
    let count = old.nodes.len();
    if keep_prefix + keep_suffix > count {
        return Err(DocError::Desync);
    }

    // Untouched lines are copied from the old text, never re-rendered.
    let mut source = String::with_capacity(old_source.len() + 64);
    let mut pieces = 0;
    let mut push = |source: &mut String, text: &str| {
        if pieces > 0 {
            source.push('\n');
        }
        pieces += 1;
        let start = source.len();
        source.push_str(text);
        start
    };
    if keep_prefix > 0 {
        push(&mut source, &old_source[..old.spans[keep_prefix - 1].1]);
    }
    let mut positions: Vec<Option<usize>> = vec![None; carets.len()];
    for (index, node) in window.iter().enumerate() {
        let wanted: Vec<(usize, usize)> = carets
            .iter()
            .enumerate()
            .filter_map(|(slot, caret)| match caret {
                Some((at, offset)) if *at == index => Some((slot, *offset)),
                _ => None,
            })
            .collect();
        let offsets: Vec<usize> = wanted.iter().map(|(_, offset)| *offset).collect();
        let (text, columns) = render_node(node, &keywords, &offsets);
        let start = push(&mut source, &text);
        for ((slot, _), column) in wanted.iter().zip(columns) {
            positions[*slot] = Some(start + column);
        }
    }
    if keep_suffix > 0 {
        let from = old.spans[count - keep_suffix].0;
        let to = old.spans[count - 1].1;
        push(&mut source, &old_source[from..to]);
    }
    // An empty last line is only one with a line break of its own behind it.
    if old.eol || source.ends_with('\n') {
        source.push('\n');
    }

    let new = parse_doc(&source, fallback);
    let (prefix, suffix) = common(&old.nodes, &new.nodes, keep_prefix, keep_suffix);

    let mapped = positions
        .iter()
        .map(|position| Some(caret_at(&new, &source, (*position)?)))
        .collect();

    Ok(Change {
        source,
        prefix,
        suffix,
        nodes: new.nodes[prefix..new.nodes.len() - suffix].to_vec(),
        carets: mapped,
    })
}

/// The node-level difference between two sources, for a change that did not
/// come from the editor (a remote edit, or the source panel).
pub fn diff_docs(old_source: &str, new_source: &str, fallback: &TodoKeywords) -> Change {
    let old = parse_doc(old_source, fallback);
    let new = parse_doc(new_source, fallback);
    let (prefix, suffix) = common(&old.nodes, &new.nodes, usize::MAX, usize::MAX);
    Change {
        source: new_source.to_owned(),
        prefix,
        suffix,
        nodes: new.nodes[prefix..new.nodes.len() - suffix].to_vec(),
        carets: Vec::new(),
    }
}
