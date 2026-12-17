//! Body block model.
//!
//! A heading's body (`Heading::content`) is split into blocks, and paragraphs
//! carry inline marks, so an editor can show the body as formatted text while
//! the file stays clean org.
//!
//! The model is lossless by construction:
//!
//! - Every [`Block`] keeps the exact source text it was parsed from, and
//!   [`Body::to_org`] joins those sources. Loading and saving a body that was
//!   not edited is therefore byte-identical for any input.
//! - Inline parsing never drops or rewrites a character: text stays text, and a
//!   mark is only recognised when its opening and closing markers are both
//!   present. [`render_inlines`] of [`parse_inlines`] reproduces the input.
//! - An edit re-renders only the block it touches. Every other block keeps its
//!   original bytes (dirty-only canonicalisation).
//! - Every edit passes a reparse gate. If the rendered text would not parse
//!   back to the same blocks, the edit is refused and the body is unchanged.
//!   The editor then keeps that block as raw text.
//!
//! Everything that is not a paragraph (lists, tables, `#+begin_` blocks,
//! drawers, keywords, rules, fixed-width lines) is an opaque block: it is
//! preserved and shown, but edited only as raw source.
//!
//! Inline grammar follows Org's emphasis rules (`org-emphasis-regexp-components`
//! defaults) with these simplifications: no `\`-style escapes, verbatim and
//! code content is literal, link descriptions are plain text, and a mark may
//! span at most one newline.

use std::fmt;
use std::ops::Range;

use super::model::{Document, Heading};
use super::parser::block_keyword;
use super::timestamp::{Timestamp, TimestampKind, scan_timestamps};

/// Emphasis that can nest. Declaration order is the canonical nesting order
/// used when a paragraph is rebuilt after a toggle (outermost first).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum MarkKind {
    Bold,
    Italic,
    Underline,
    Strike,
}

impl MarkKind {
    pub const ALL: [MarkKind; 4] = [
        MarkKind::Bold,
        MarkKind::Italic,
        MarkKind::Underline,
        MarkKind::Strike,
    ];

    pub fn marker(self) -> char {
        match self {
            MarkKind::Bold => '*',
            MarkKind::Italic => '/',
            MarkKind::Underline => '_',
            MarkKind::Strike => '+',
        }
    }

    fn bit(self) -> u8 {
        1 << (self as u8)
    }
}

/// Emphasis whose content is literal (no nested marks).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum LiteralKind {
    Code,
    Verbatim,
}

impl LiteralKind {
    pub fn marker(self) -> char {
        match self {
            LiteralKind::Code => '~',
            LiteralKind::Verbatim => '=',
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum Inline {
    Text(String),
    Mark {
        kind: MarkKind,
        children: Vec<Inline>,
    },
    Literal {
        kind: LiteralKind,
        text: String,
    },
    Link {
        target: String,
        description: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum OpaqueKind {
    Table,
    Drawer,
    /// A `#+begin_NAME` … `#+end_NAME` region; carries `NAME` as written.
    Block(String),
    Keyword,
    Rule,
    FixedWidth,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum BlockKind {
    /// A run of blank lines.
    Blank,
    Paragraph(Vec<Inline>),
    /// A list. Item text carries inline marks; bullets, counters, checkboxes
    /// and description tags are kept as raw prefixes.
    List(Vec<ListLine>),
    Opaque(OpaqueKind),
}

/// One source line of a list block: a raw `prefix` (indent, bullet, counter,
/// checkbox, description tag) followed by the item text. Lines that are not
/// editable text (nested blocks, tables inside an item) have no inlines.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct ListLine {
    prefix: String,
    inlines: Vec<Inline>,
    editable: bool,
}

impl ListLine {
    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    pub fn inlines(&self) -> &[Inline] {
        &self.inlines
    }

    /// The item text a reader sees (prefix not included).
    pub fn plain_text(&self) -> String {
        plain_text(&self.inlines)
    }

    /// True for item lines and plain continuation text; false for lines kept
    /// raw (a nested `#+begin_` region, table or keyword inside an item).
    fn is_editable(&self) -> bool {
        self.editable
    }

    fn render(&self) -> String {
        format!("{}{}", self.prefix, render_inlines(&self.inlines))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Block {
    kind: BlockKind,
    source: String,
    dirty: bool,
}

impl Block {
    pub fn kind(&self) -> &BlockKind {
        &self.kind
    }

    /// The exact text of this block (lines joined by `\n`, no trailing newline).
    pub fn source(&self) -> &str {
        &self.source
    }

    /// True once an edit re-rendered this block.
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn inlines(&self) -> Option<&[Inline]> {
        match &self.kind {
            BlockKind::Paragraph(inlines) => Some(inlines),
            _ => None,
        }
    }

    /// The lines of a list block.
    pub fn list_lines(&self) -> Option<&[ListLine]> {
        match &self.kind {
            BlockKind::List(lines) => Some(lines),
            _ => None,
        }
    }

    /// The text a reader sees: marks and link syntax removed.
    pub fn plain_text(&self) -> String {
        match &self.kind {
            BlockKind::Paragraph(inlines) => plain_text(inlines),
            BlockKind::List(lines) => lines
                .iter()
                .map(|line| format!("{}{}", line.prefix, plain_text(&line.inlines)))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => self.source.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyError {
    /// The block index is out of range.
    NoSuchBlock,
    /// The operation needs a paragraph block (or a list block for list ops).
    NotParagraph,
    /// The line index is out of range, or the line has no editable text.
    NoSuchLine,
    /// The character range is outside the paragraph's visible text.
    OutOfRange,
    /// The edit would not parse back to the same blocks, so it was refused.
    /// The body is unchanged; keep the block as raw text.
    NotRepresentable,
}

impl fmt::Display for BodyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            BodyError::NoSuchBlock => "no such block",
            BodyError::NotParagraph => "block is not a paragraph",
            BodyError::NoSuchLine => "no such editable list line",
            BodyError::OutOfRange => "range is outside the paragraph text",
            BodyError::NotRepresentable => "edit cannot be written as org without changing it",
        })
    }
}

impl std::error::Error for BodyError {}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Body {
    blocks: Vec<Block>,
}

impl Body {
    /// Splits `content` into blocks. Never fails and never loses a byte:
    /// `Body::parse(content).to_org() == content` for every input.
    pub fn parse(content: &str) -> Self {
        Self {
            blocks: split_blocks(content),
        }
    }

    pub fn to_org(&self) -> String {
        self.blocks
            .iter()
            .map(|block| block.source.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn blocks(&self) -> &[Block] {
        &self.blocks
    }

    /// Indices of blocks an edit re-rendered.
    pub fn dirty_blocks(&self) -> Vec<usize> {
        self.blocks
            .iter()
            .enumerate()
            .filter(|(_, block)| block.dirty)
            .map(|(index, _)| index)
            .collect()
    }

    /// Byte range of block `index` within [`Body::to_org`].
    pub fn block_span(&self, index: usize) -> Option<Range<usize>> {
        let block = self.blocks.get(index)?;
        let start: usize = self.blocks[..index]
            .iter()
            .map(|block| block.source.len() + 1)
            .sum();
        Some(start..start + block.source.len())
    }

    /// Replaces the inlines of paragraph `index`.
    ///
    /// The new inlines are normalised (adjacent text merged, empty text
    /// dropped) and rendered. The edit is accepted only if the whole body,
    /// reparsed from the result, has exactly the same blocks. Otherwise the
    /// body is unchanged and [`BodyError::NotRepresentable`] is returned.
    /// Writing the same bytes back is a no-op and leaves the block clean.
    pub fn replace_inlines(&mut self, index: usize, inlines: Vec<Inline>) -> Result<(), BodyError> {
        let block = self.blocks.get(index).ok_or(BodyError::NoSuchBlock)?;
        if !matches!(block.kind, BlockKind::Paragraph(_)) {
            return Err(BodyError::NotParagraph);
        }
        let inlines = normalise(inlines);
        let source = render_inlines(&inlines);
        if source == block.source {
            return Ok(());
        }
        let mut candidate = self.clone();
        candidate.blocks[index] = Block {
            kind: BlockKind::Paragraph(inlines),
            source,
            dirty: true,
        };
        candidate.verify()?;
        *self = candidate;
        Ok(())
    }

    /// Toggles `kind` on the visible-text character range `range` of
    /// paragraph `index` (offsets into [`Block::plain_text`]). Leading and trailing whitespace is excluded from the
    /// range (Org marks cannot start or end on whitespace). If every
    /// character in the range already has the mark it is removed, otherwise
    /// it is added. An empty range is a no-op.
    ///
    /// The paragraph's mark nesting is rebuilt in canonical order; no other
    /// block changes. A result Org cannot represent (for example a mark in
    /// the middle of a word) is refused with [`BodyError::NotRepresentable`].
    pub fn toggle_mark(
        &mut self,
        index: usize,
        range: Range<usize>,
        kind: MarkKind,
    ) -> Result<(), BodyError> {
        let block = self.blocks.get(index).ok_or(BodyError::NoSuchBlock)?;
        let BlockKind::Paragraph(inlines) = &block.kind else {
            return Err(BodyError::NotParagraph);
        };
        match toggled(inlines, range, kind)? {
            Some(inlines) => self.replace_inlines(index, inlines),
            None => Ok(()),
        }
    }

    /// Replaces the inlines of list line `line` of list block `index`. Same
    /// gate as [`Body::replace_inlines`]: only that one block is re-rendered.
    pub fn replace_list_line_inlines(
        &mut self,
        index: usize,
        line: usize,
        inlines: Vec<Inline>,
    ) -> Result<(), BodyError> {
        let block = self.blocks.get(index).ok_or(BodyError::NoSuchBlock)?;
        let BlockKind::List(lines) = &block.kind else {
            return Err(BodyError::NotParagraph);
        };
        let current = lines.get(line).ok_or(BodyError::NoSuchLine)?;
        if !current.is_editable() {
            return Err(BodyError::NoSuchLine);
        }
        let mut lines = lines.clone();
        lines[line].inlines = normalise(inlines);
        let source = lines
            .iter()
            .map(ListLine::render)
            .collect::<Vec<_>>()
            .join("\n");
        if source == block.source {
            return Ok(());
        }
        let mut candidate = self.clone();
        candidate.blocks[index] = Block {
            kind: BlockKind::List(lines),
            source,
            dirty: true,
        };
        candidate.verify()?;
        *self = candidate;
        Ok(())
    }

    /// [`Body::toggle_mark`] for the text of one list line. `range` is in
    /// visible-character offsets into that line's item text (the prefix is
    /// not counted).
    pub fn toggle_list_mark(
        &mut self,
        index: usize,
        line: usize,
        range: Range<usize>,
        kind: MarkKind,
    ) -> Result<(), BodyError> {
        let block = self.blocks.get(index).ok_or(BodyError::NoSuchBlock)?;
        let BlockKind::List(lines) = &block.kind else {
            return Err(BodyError::NotParagraph);
        };
        let current = lines.get(line).ok_or(BodyError::NoSuchLine)?;
        if !current.is_editable() {
            return Err(BodyError::NoSuchLine);
        }
        match toggled(&current.inlines, range, kind)? {
            Some(inlines) => self.replace_list_line_inlines(index, line, inlines),
            None => Ok(()),
        }
    }

    /// Raw-text fallback: replaces block `index` with `text`, parsed into one
    /// or more fresh blocks that are all marked dirty. The bytes of every
    /// other block are untouched. Block structure is re-derived the next time
    /// the body is loaded; the bytes are what is saved.
    pub fn replace_block_source(&mut self, index: usize, text: &str) -> Result<(), BodyError> {
        if index >= self.blocks.len() {
            return Err(BodyError::NoSuchBlock);
        }
        let mut replacement = split_blocks(text);
        for block in &mut replacement {
            block.dirty = true;
        }
        self.blocks.splice(index..=index, replacement);
        Ok(())
    }

    /// The reparse gate: the blocks must survive a render and reparse.
    fn verify(&self) -> Result<(), BodyError> {
        let reparsed = Body::parse(&self.to_org());
        let same = reparsed.blocks.len() == self.blocks.len()
            && reparsed
                .blocks
                .iter()
                .zip(&self.blocks)
                .all(|(left, right)| left.kind == right.kind && left.source == right.source);
        if same {
            Ok(())
        } else {
            Err(BodyError::NotRepresentable)
        }
    }
}

/// Widens a selection (character offsets into visible text) to whole words:
/// the start moves left and the end moves right to the nearest whitespace or
/// text edge. Org cannot write a mark that starts or ends inside a word, so
/// the editor snaps a selection with this before calling a toggle. The range
/// is clamped to the text; an empty or all-whitespace range is left as it is.
pub fn snap_to_words(text: &str, range: Range<usize>) -> Range<usize> {
    let chars: Vec<char> = text.chars().collect();
    let end = range.end.min(chars.len());
    let start = range.start.min(end);
    if chars[start..end].iter().all(|c| c.is_whitespace()) {
        return start..end;
    }
    let mut start = start;
    while start > 0 && !chars[start - 1].is_whitespace() {
        start -= 1;
    }
    let mut end = end;
    while end < chars.len() && !chars[end].is_whitespace() {
        end += 1;
    }
    start..end
}

/// The marks edit shared by paragraphs and list lines: the new inlines, or
/// `None` when the range selects nothing to mark.
fn toggled(
    inlines: &[Inline],
    range: Range<usize>,
    kind: MarkKind,
) -> Result<Option<Vec<Inline>>, BodyError> {
    let mut units = Vec::new();
    flatten(inlines, 0, &mut units);
    let total: usize = units.iter().map(Unit::width).sum();
    if range.start > range.end || range.end > total {
        return Err(BodyError::OutOfRange);
    }
    // Map visible-character offsets to units. A literal or link is one
    // unit, so a selection edge inside one takes in the whole thing.
    let mut offset = 0;
    let mut start = units.len();
    let mut end = 0;
    for (position, unit) in units.iter().enumerate() {
        let (from, to) = (offset, offset + unit.width());
        offset = to;
        if to > range.start && from < range.end {
            start = start.min(position);
            end = position + 1;
        }
    }
    if start >= end {
        return Ok(None);
    }
    while start < end && units[start].is_whitespace() {
        start += 1;
    }
    while end > start && units[end - 1].is_whitespace() {
        end -= 1;
    }
    if start == end {
        return Ok(None);
    }
    let all_marked = units[start..end]
        .iter()
        .all(|unit| unit.marks & kind.bit() != 0);
    for unit in &mut units[start..end] {
        if all_marked {
            unit.marks &= !kind.bit();
        } else {
            unit.marks |= kind.bit();
        }
    }
    Ok(Some(build(&units, 0)))
}

/// Blocks whose content is not read as org text.
const VERBATIM_BLOCKS: [&str; 4] = ["src", "example", "export", "comment"];

impl Heading {
    /// The active timestamps written in the title and the text, in order:
    /// `<2026-12-20 Sun>`, with a time, a repeater or a range. Not the
    /// planning line, and not what only looks like a date in code.
    pub fn plain_timestamps(&self) -> Vec<Timestamp> {
        let mut text = without_literals(&parse_inlines(&self.title));
        for block in self.body().blocks() {
            text.push('\n');
            match block.kind() {
                BlockKind::Paragraph(inlines) => text.push_str(&without_literals(inlines)),
                BlockKind::List(lines) => {
                    for line in lines.iter().filter(|line| line.is_editable()) {
                        text.push_str(line.prefix());
                        text.push_str(&without_literals(line.inlines()));
                        text.push('\n');
                    }
                }
                BlockKind::Opaque(OpaqueKind::Block(name)) => {
                    if !VERBATIM_BLOCKS
                        .iter()
                        .any(|verbatim| name.eq_ignore_ascii_case(verbatim))
                    {
                        text.push_str(block.source());
                    }
                }
                BlockKind::Opaque(OpaqueKind::Table | OpaqueKind::Drawer) => {
                    text.push_str(block.source());
                }
                BlockKind::Blank | BlockKind::Opaque(_) => {}
            }
        }
        scan_timestamps(&text)
            .into_iter()
            .map(|(_, timestamp)| timestamp)
            .filter(|timestamp| timestamp.kind == TimestampKind::Active)
            .collect()
    }
}

/// The text as written, with a placeholder for code and links.
fn without_literals(inlines: &[Inline]) -> String {
    inlines
        .iter()
        .map(|inline| match inline {
            Inline::Text(text) => text.clone(),
            Inline::Mark { kind, children } => {
                let marker = kind.marker();
                format!("{marker}{}{marker}", without_literals(children))
            }
            Inline::Literal { .. } | Inline::Link { .. } => '\u{fffc}'.to_string(),
        })
        .collect()
}

impl Heading {
    pub fn body(&self) -> Body {
        Body::parse(&self.content)
    }
}

impl Document {
    /// Writes `body` back into heading `index`'s content. Returns false when
    /// there is no such heading.
    pub fn set_heading_body(&mut self, index: usize, body: &Body) -> bool {
        match self.headings.get_mut(index) {
            Some(heading) => {
                heading.content = body.to_org();
                true
            }
            None => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Block splitting

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineClass {
    Blank,
    BlockBegin,
    DrawerOpen,
    ListItem,
    Table,
    Rule,
    Keyword,
    FixedWidth,
    Text,
}

pub(super) fn indent_of(line: &str) -> usize {
    line.chars()
        .take_while(|character| matches!(character, ' ' | '\t'))
        .count()
}

fn classify(line: &str) -> LineClass {
    let trimmed = line.trim_start_matches([' ', '\t']);
    if line.trim().is_empty() {
        LineClass::Blank
    } else if block_keyword(line, "#+begin_").is_some() {
        LineClass::BlockBegin
    } else if is_drawer_open(trimmed) {
        LineClass::DrawerOpen
    } else if trimmed.trim_end().len() >= 5 && trimmed.trim_end().bytes().all(|byte| byte == b'-') {
        LineClass::Rule
    } else if is_list_item(trimmed) {
        LineClass::ListItem
    } else if trimmed.starts_with('|') {
        LineClass::Table
    } else if trimmed.starts_with("#+") || trimmed == "#" || trimmed.starts_with("# ") {
        LineClass::Keyword
    } else if trimmed == ":" || trimmed.starts_with(": ") {
        LineClass::FixedWidth
    } else {
        LineClass::Text
    }
}

pub(super) fn is_drawer_open(trimmed: &str) -> bool {
    let trimmed = trimmed.trim_end();
    let Some(name) = trimmed
        .strip_prefix(':')
        .and_then(|rest| rest.strip_suffix(':'))
    else {
        return false;
    };
    !name.is_empty()
        && !name.eq_ignore_ascii_case("end")
        && name
            .chars()
            .all(|character| character.is_alphanumeric() || matches!(character, '_' | '-'))
}

pub(super) fn is_drawer_end(line: &str) -> bool {
    line.trim().eq_ignore_ascii_case(":END:")
}

pub(super) fn is_list_item(trimmed: &str) -> bool {
    let after_bullet = if let Some(rest) = trimmed.strip_prefix(['-', '+', '*']) {
        rest
    } else {
        let digits = trimmed
            .bytes()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if digits == 0 {
            return false;
        }
        match trimmed[digits..].strip_prefix(['.', ')']) {
            Some(rest) => rest,
            None => return false,
        }
    };
    after_bullet.is_empty() || after_bullet.starts_with([' ', '\t'])
}

fn split_blocks(content: &str) -> Vec<Block> {
    if content.is_empty() {
        return Vec::new();
    }
    let lines: Vec<&str> = content.split('\n').collect();
    let count = lines.len();

    // A `:NAME:` line only opens a drawer when an `:END:` follows it.
    let mut end_follows = vec![false; count];
    let mut seen_end = false;
    for index in (0..count).rev() {
        end_follows[index] = seen_end;
        if is_drawer_end(lines[index]) {
            seen_end = true;
        }
    }
    let classes: Vec<LineClass> = lines
        .iter()
        .enumerate()
        .map(|(index, line)| match classify(line) {
            LineClass::DrawerOpen if !end_follows[index] => LineClass::Text,
            class => class,
        })
        .collect();

    let mut blocks = Vec::new();
    let mut index = 0;
    while index < count {
        let start = index;
        let (kind, end) = match classes[index] {
            LineClass::Blank => (BlockKind::Blank, run(&classes, index, LineClass::Blank)),
            LineClass::BlockBegin => {
                let name = block_keyword(lines[index], "#+begin_")
                    .unwrap_or_default()
                    .to_owned();
                let end = lines[index + 1..]
                    .iter()
                    .position(|line| block_keyword(line, "#+end_").is_some())
                    .map_or(count, |offset| index + 2 + offset);
                (BlockKind::Opaque(OpaqueKind::Block(name)), end)
            }
            LineClass::DrawerOpen => {
                let end = lines[index + 1..]
                    .iter()
                    .position(|line| is_drawer_end(line))
                    .map_or(count, |offset| index + 2 + offset);
                (BlockKind::Opaque(OpaqueKind::Drawer), end)
            }
            LineClass::ListItem => {
                let base = indent_of(lines[index]);
                let mut end = index + 1;
                while end < count
                    && classes[end] != LineClass::Blank
                    && (classes[end] == LineClass::ListItem || indent_of(lines[end]) > base)
                {
                    end += 1;
                }
                (BlockKind::List(parse_list(&lines[index..end])), end)
            }
            LineClass::Table => (
                BlockKind::Opaque(OpaqueKind::Table),
                run(&classes, index, LineClass::Table),
            ),
            LineClass::Keyword => (
                BlockKind::Opaque(OpaqueKind::Keyword),
                run(&classes, index, LineClass::Keyword),
            ),
            LineClass::Rule => (BlockKind::Opaque(OpaqueKind::Rule), index + 1),
            LineClass::FixedWidth => (
                BlockKind::Opaque(OpaqueKind::FixedWidth),
                run(&classes, index, LineClass::FixedWidth),
            ),
            LineClass::Text => {
                let end = run(&classes, index, LineClass::Text);
                let source = lines[index..end].join("\n");
                let inlines = parse_inlines(&source);
                blocks.push(Block {
                    kind: BlockKind::Paragraph(inlines),
                    source,
                    dirty: false,
                });
                index = end;
                continue;
            }
        };
        blocks.push(Block {
            kind,
            source: lines[start..end].join("\n"),
            dirty: false,
        });
        index = end;
    }
    blocks
}

/// Splits list source lines into a raw prefix and parsed item text. A line
/// inside a nested `#+begin_` region, or any non-text line, stays raw.
fn parse_list(lines: &[&str]) -> Vec<ListLine> {
    let mut in_region = false;
    lines
        .iter()
        .map(|line| {
            let is_begin = block_keyword(line, "#+begin_").is_some();
            let is_end = block_keyword(line, "#+end_").is_some();
            let raw = in_region || is_begin || is_end;
            if is_begin {
                in_region = true;
            } else if is_end {
                in_region = false;
            }
            let trimmed = line.trim_start_matches([' ', '\t']);
            let prefix_len = if raw {
                None
            } else if is_list_item(trimmed) {
                Some(item_prefix_len(line))
            } else if classify(line) == LineClass::Text {
                Some(line.len() - trimmed.len())
            } else {
                None
            };
            match prefix_len {
                Some(length) => ListLine {
                    prefix: line[..length].to_owned(),
                    inlines: parse_inlines(&line[length..]),
                    editable: true,
                },
                None => ListLine {
                    prefix: (*line).to_owned(),
                    inlines: Vec::new(),
                    editable: false,
                },
            }
        })
        .collect()
}

/// Byte length of an item line's raw prefix: indent, bullet, spaces, then an
/// optional `[@N]` counter, `[ ]`/`[X]`/`[-]` checkbox and `tag ::` separator.
fn item_prefix_len(line: &str) -> usize {
    let bytes = line.as_bytes();
    let mut at = indent_of(line);
    if matches!(bytes.get(at), Some(b'-' | b'+' | b'*')) {
        at += 1;
    } else {
        while bytes.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        at += 1; // `.` or `)`
    }
    let skip_spaces = |mut at: usize| {
        while matches!(bytes.get(at), Some(b' ' | b'\t')) {
            at += 1;
        }
        at
    };
    at = skip_spaces(at);
    if let Some(close) = line[at..]
        .strip_prefix("[@")
        .and_then(|rest| rest.find(']'))
    {
        let digits = &line[at + 2..at + 2 + close];
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_alphanumeric()) {
            at = skip_spaces(at + 3 + close);
        }
    }
    if line[at..].get(..3).is_some_and(|mark| {
        matches!(mark, "[ ]" | "[X]" | "[x]" | "[-]")
            && matches!(bytes.get(at + 3), None | Some(b' ' | b'\t'))
    }) {
        at = skip_spaces(at + 3);
    }
    if let Some(tag) = line[at..].find(" :: ") {
        at = skip_spaces(at + tag + 4);
    }
    at
}

fn run(classes: &[LineClass], start: usize, class: LineClass) -> usize {
    let mut end = start;
    while end < classes.len() && classes[end] == class {
        end += 1;
    }
    end
}

// ---------------------------------------------------------------------------
// Inline parsing and rendering

fn pre_ok(chars: &[char], index: usize) -> bool {
    index == 0
        || chars[index - 1].is_whitespace()
        || matches!(chars[index - 1], '-' | '(' | '{' | '\'' | '"')
}

fn post_ok(next: Option<&char>) -> bool {
    match next {
        None => true,
        Some(character) => {
            character.is_whitespace()
                || matches!(
                    character,
                    '-' | '.' | ',' | ':' | '!' | '?' | ';' | '\'' | '"' | ')' | '}' | '\\' | '['
                )
        }
    }
}

enum Close {
    At(usize),
    /// No closer anywhere in the rest of the text. Any later opener of the
    /// same marker cannot have one either, so the caller can skip the scan.
    Exhausted,
    /// No closer within the newline budget.
    Blocked,
}

fn find_close(chars: &[char], open: usize) -> Close {
    let marker = chars[open];
    if chars.get(open + 1).is_none_or(|next| next.is_whitespace()) {
        return Close::Blocked;
    }
    let mut newlines = 0;
    for index in open + 1..chars.len() {
        if chars[index] == '\n' {
            newlines += 1;
            if newlines > 1 {
                return Close::Blocked;
            }
        }
        if chars[index] == marker
            && index > open + 1
            && !chars[index - 1].is_whitespace()
            && post_ok(chars.get(index + 1))
        {
            return Close::At(index);
        }
    }
    Close::Exhausted
}

/// `Err(true)` means there is no `]]` anywhere after `open`, so no later link
/// can close either; `Err(false)` means this opener is not a link.
fn scan_link(chars: &[char], open: usize) -> Result<(Inline, usize), bool> {
    let mut close = open + 2;
    while close + 1 < chars.len() {
        if chars[close] == ']' && chars[close + 1] == ']' {
            let inner: String = chars[open + 2..close].iter().collect();
            let (target, description) = match inner.split_once("][") {
                Some((target, description)) => (target, Some(description.to_owned())),
                None => (inner.as_str(), None),
            };
            if target.is_empty() {
                return Err(false);
            }
            return Ok((
                Inline::Link {
                    target: target.to_owned(),
                    description,
                },
                close + 2,
            ));
        }
        close += 1;
    }
    Err(true)
}

/// Parses inline marks and links. Total and lossless:
/// `render_inlines(&parse_inlines(s)) == s` for every `s`.
pub fn parse_inlines(source: &str) -> Vec<Inline> {
    let chars: Vec<char> = source.chars().collect();
    parse_chars(&chars)
}

fn parse_chars(chars: &[char]) -> Vec<Inline> {
    let mut output = Vec::new();
    let mut text = String::new();
    let mut exhausted: Vec<char> = Vec::new();
    let mut links_exhausted = false;
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        if character == '[' && chars.get(index + 1) == Some(&'[') {
            if !links_exhausted {
                match scan_link(chars, index) {
                    Ok((link, next)) => {
                        flush_text(&mut output, &mut text);
                        output.push(link);
                        index = next;
                        continue;
                    }
                    Err(exhausted) => links_exhausted = exhausted,
                }
            }
        } else if let Some(marker) = mark_for(character)
            && pre_ok(chars, index)
            && !exhausted.contains(&character)
        {
            match find_close(chars, index) {
                Close::At(close) => {
                    let inner = &chars[index + 1..close];
                    flush_text(&mut output, &mut text);
                    output.push(match marker {
                        Marker::Mark(kind) => Inline::Mark {
                            kind,
                            children: parse_chars(inner),
                        },
                        Marker::Literal(kind) => Inline::Literal {
                            kind,
                            text: inner.iter().collect(),
                        },
                    });
                    index = close + 1;
                    continue;
                }
                Close::Exhausted => exhausted.push(character),
                Close::Blocked => {}
            }
        }
        text.push(character);
        index += 1;
    }
    flush_text(&mut output, &mut text);
    output
}

enum Marker {
    Mark(MarkKind),
    Literal(LiteralKind),
}

fn mark_for(character: char) -> Option<Marker> {
    match character {
        '*' => Some(Marker::Mark(MarkKind::Bold)),
        '/' => Some(Marker::Mark(MarkKind::Italic)),
        '_' => Some(Marker::Mark(MarkKind::Underline)),
        '+' => Some(Marker::Mark(MarkKind::Strike)),
        '~' => Some(Marker::Literal(LiteralKind::Code)),
        '=' => Some(Marker::Literal(LiteralKind::Verbatim)),
        _ => None,
    }
}

fn flush_text(output: &mut Vec<Inline>, text: &mut String) {
    if !text.is_empty() {
        output.push(Inline::Text(std::mem::take(text)));
    }
}

pub fn render_inlines(inlines: &[Inline]) -> String {
    let mut output = String::new();
    render_into(inlines, &mut output);
    output
}

fn render_into(inlines: &[Inline], output: &mut String) {
    for inline in inlines {
        match inline {
            Inline::Text(text) => output.push_str(text),
            Inline::Mark { kind, children } => {
                output.push(kind.marker());
                render_into(children, output);
                output.push(kind.marker());
            }
            Inline::Literal { kind, text } => {
                output.push(kind.marker());
                output.push_str(text);
                output.push(kind.marker());
            }
            Inline::Link {
                target,
                description,
            } => {
                output.push_str("[[");
                output.push_str(target);
                if let Some(description) = description {
                    output.push_str("][");
                    output.push_str(description);
                }
                output.push_str("]]");
            }
        }
    }
}

/// Merges adjacent text, drops empty text and empty marks.
fn normalise(inlines: Vec<Inline>) -> Vec<Inline> {
    let mut output: Vec<Inline> = Vec::with_capacity(inlines.len());
    for inline in inlines {
        let inline = match inline {
            Inline::Mark { kind, children } => {
                let children = normalise(children);
                if children.is_empty() {
                    continue;
                }
                Inline::Mark { kind, children }
            }
            other => other,
        };
        match (output.last_mut(), inline) {
            (_, Inline::Text(text)) if text.is_empty() => {}
            (Some(Inline::Text(previous)), Inline::Text(text)) => previous.push_str(&text),
            (_, inline) => output.push(inline),
        }
    }
    output
}

fn plain_text(inlines: &[Inline]) -> String {
    let mut output = String::new();
    for inline in inlines {
        match inline {
            Inline::Text(text) | Inline::Literal { text, .. } => output.push_str(text),
            Inline::Mark { children, .. } => output.push_str(&plain_text(children)),
            Inline::Link {
                target,
                description,
            } => output.push_str(description.as_deref().unwrap_or(target)),
        }
    }
    output
}

// ---------------------------------------------------------------------------
// Flat unit view, used to toggle marks over a character range

/// One visible character (or one atom: a literal or a link) with the set of
/// marks that cover it.
#[derive(Debug, Clone)]
struct Unit {
    content: UnitContent,
    marks: u8,
}

#[derive(Debug, Clone)]
enum UnitContent {
    Char(char),
    Atom(Inline),
}

impl Unit {
    /// Visible characters this unit covers.
    fn width(&self) -> usize {
        match &self.content {
            UnitContent::Char(_) => 1,
            UnitContent::Atom(atom) => plain_text(std::slice::from_ref(atom)).chars().count(),
        }
    }

    fn is_whitespace(&self) -> bool {
        matches!(self.content, UnitContent::Char(character) if character.is_whitespace())
    }
}

fn flatten(inlines: &[Inline], marks: u8, output: &mut Vec<Unit>) {
    for inline in inlines {
        match inline {
            Inline::Text(text) => output.extend(text.chars().map(|character| Unit {
                content: UnitContent::Char(character),
                marks,
            })),
            Inline::Mark { kind, children } => flatten(children, marks | kind.bit(), output),
            atom @ (Inline::Literal { .. } | Inline::Link { .. }) => output.push(Unit {
                content: UnitContent::Atom(atom.clone()),
                marks,
            }),
        }
    }
}

/// Rebuilds the inline tree from units, nesting marks in canonical order.
fn build(units: &[Unit], level: usize) -> Vec<Inline> {
    let Some(&kind) = MarkKind::ALL.get(level) else {
        let mut output = Vec::new();
        let mut text = String::new();
        for unit in units {
            match &unit.content {
                UnitContent::Char(character) => text.push(*character),
                UnitContent::Atom(atom) => {
                    flush_text(&mut output, &mut text);
                    output.push(atom.clone());
                }
            }
        }
        flush_text(&mut output, &mut text);
        return output;
    };
    let mut output = Vec::new();
    let mut start = 0;
    while start < units.len() {
        let marked = units[start].marks & kind.bit() != 0;
        let mut end = start;
        while end < units.len() && (units[end].marks & kind.bit() != 0) == marked {
            end += 1;
        }
        let children = build(&units[start..end], level + 1);
        if marked {
            output.push(Inline::Mark { kind, children });
        } else {
            output.extend(children);
        }
        start = end;
    }
    normalise(output)
}
