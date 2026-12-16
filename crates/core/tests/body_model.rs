//! Pass criteria for the body block model.
//!
//! 1. Load and save is byte-identical on the existing corpus plus 50
//!    adversarial snippets.
//! 2. Editing one block changes only that block.
//! 3. 10,000 random mark cases reparse identically (property tests).

use std::ops::Range;

use inkeri_core::org::{
    Block, BlockKind, Body, BodyError, Document, Inline, LiteralKind, MarkKind, OpaqueKind,
    parse_inlines, render_inlines, snap_to_words,
};

// ---------------------------------------------------------------------------
// Corpus

fn corpus() -> Vec<(&'static str, String)> {
    vec![
        (
            "core/fixtures/rough_notes.org",
            include_str!("fixtures/rough_notes.org").to_owned(),
        ),
        (
            "core/fixtures/sample.org",
            include_str!("fixtures/sample.org").to_owned(),
        ),
        (
            "core/fixtures/body_rich.org",
            include_str!("fixtures/body_rich.org").to_owned(),
        ),
    ]
}

/// 50 adversarial body texts. Each is a standalone body and is also wrapped
/// as the body of a heading (`* H`) for the document-level check.
fn adversarial() -> Vec<(&'static str, String)> {
    let long_line = "word ".repeat(1000);
    let many_openers = "*a ".repeat(2000);
    let snippets: Vec<(&'static str, String)> = vec![
        ("unterminated bold", "*abc".into()),
        ("lone markers", "* / _ + = ~ [ ] [[ ]]".into()),
        ("bold without post boundary", "*bold*text".into()),
        ("mid-word mark", "a*b*c and un_der_score".into()),
        ("double markers", "**double** and //x// and __y__".into()),
        ("nested both orders", "*/a/* and /*b*/ and _+c+_".into()),
        ("one newline inside a mark", "*a\nb* tail".into()),
        ("two newlines inside a mark", "*a\nb\nc* tail".into()),
        ("verbatim shields marks", "=verbatim *not bold*= after".into()),
        ("code shields marks", "~code /not italic/~ after".into()),
        (
            "links",
            "[[https://x.org][desc *bold*]] [[file:a.org]] [[unterminated [[a]]] [[]] [[a][]]"
                .into(),
        ),
        ("unicode text", "日本語 *café* /naïve/ 😀 _ünï_ e\u{301}".into()),
        ("zero width and bidi", "a\u{200b}*b*\u{200b}c \u{202e}*x*".into()),
        ("tabs and trailing space", "\ttab *a*  \nspace   \n\t".into()),
        ("lone carriage returns", "a\rb *c*\r d".into()),
        ("nul byte", "a\0b *c*".into()),
        ("byte order mark", "\u{feff}*bom*".into()),
        ("long line", format!("{long_line}*bold* end")),
        (
            "src block hides headings",
            "#+begin_src rust\n* not a heading\n:PROPERTIES:\n*x*\n#+end_src\nafter".into(),
        ),
        (
            "unterminated block",
            "before\n#+begin_example\nnever closed\n*x*".into(),
        ),
        (
            "mismatched block end",
            "#+begin_quote\nq\n#+end_src\n*after*".into(),
        ),
        (
            "drawer",
            ":LOGBOOK:\nCLOCK: [2026-11-05 Thu 10:00]\n:END:\nafter *x*".into(),
        ),
        ("unterminated drawer", ":LOGBOOK:\nno end\n*x*".into()),
        (
            "nested lists",
            "- one *a*\n  continued\n  - two\n    1. three\n    2) four\n+ plus\n- [ ] todo".into(),
        ),
        ("table", "| a | *b* |\n|---+---|\n| 1 | 2 |".into()),
        ("horizontal rule and short rule", "-----\n----\ntext".into()),
        (": fixed width", ": fixed *x*\n:\n: more".into()),
        ("comments and keywords", "# comment *x*\n#+KEY: value\n#".into()),
        ("footnotes", "see [fn:1] and [1] and [fn:name:def]".into()),
        (
            "timestamps in body",
            "<2026-11-05 Thu> [2026-11-05 Thu] <2026-11-05 Thu +1w>\nSCHEDULED: <2026-11-05 Thu>"
                .into(),
        ),
        (
            "properties drawer inside body",
            "text\n:PROPERTIES:\n:ID: 1\n:END:\n*x*".into(),
        ),
        ("blank line heavy", "\n\n\n*a*\n\n\n".into()),
        ("whitespace only lines", "   \n\t\n  ".into()),
        ("backslash line breaks", "a\\\\\nb \\*not bold\\*".into()),
        ("latex and dollars", "\\(x*y*z\\) $a*b*c$ \\alpha".into()),
        ("arithmetic and identifiers", "2*3*4 a_b_c snake_case_name 1/2 and 3/4".into()),
        (
            "urls and paths",
            "https://example.com/a_b/c*d*/e /path/to/file/ ~/home/dir".into(),
        ),
        (
            "babel and export snippets",
            "src_python{print(1)} call_foo() @@html:<b>@@ {{{macro(a)}}}".into(),
        ),
        ("indented star", "  * indented star\n    more".into()),
        ("strike and signs", "+a+ +1 for this+ -1 +2 - 3".into()),
        ("adjacent marks", "*a**b* *a*/b/_c_ *a* *b* *c*".into()),
        ("bold around link", "*[[x][y]]* and *[[z]]*".into()),
        ("deep nesting", "*/_+deep+_/* and */_+a b+_/*".into()),
        ("empty marks", "** // __ ++ == ~~ *** //// ====".into()),
        ("border whitespace", "* a * /b / _ c_ + d +".into()),
        ("close without post boundary", "*a*b /c/d =e=f".into()),
        ("quotes and brackets", "\"*a*\" (*b*) '*c*' {*d*} -*e*- [*f*]".into()),
        ("indented code-ish", "    four spaces *x*\n        eight".into()),
        ("many unmatched openers", many_openers),
        (
            "everything at once",
            "*a* /b/ _c_ +d+ =e= ~f~ [[g][h]]\n- item\n| t |\n#+begin_src\n#+end_src\n:D:\n:END:\n-----\n: x\n# c\nend"
                .into(),
        ),
    ];
    assert_eq!(snippets.len(), 50);
    snippets
}

// ---------------------------------------------------------------------------
// Helpers

fn all_blocks_clean(body: &Body) -> bool {
    body.blocks().iter().all(|block| !block.is_dirty())
}

fn assert_same_blocks(left: &Body, right: &Body, context: &str) {
    assert_eq!(
        left.blocks().len(),
        right.blocks().len(),
        "{context}: block count"
    );
    for (index, (a, b)) in left.blocks().iter().zip(right.blocks()).enumerate() {
        assert_eq!(a.kind(), b.kind(), "{context}: kind of block {index}");
        assert_eq!(a.source(), b.source(), "{context}: source of block {index}");
    }
}

/// The byte range where `before` and `after` differ, found by trimming the
/// common prefix and suffix. Returned as ranges into each string.
fn changed_region(before: &str, after: &str) -> (Range<usize>, Range<usize>) {
    let prefix = before
        .bytes()
        .zip(after.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = before.as_bytes()[prefix..]
        .iter()
        .rev()
        .zip(after.as_bytes()[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    (prefix..before.len() - suffix, prefix..after.len() - suffix)
}

fn is_char_boundary_range(text: &str, range: &Range<usize>) -> bool {
    text.is_char_boundary(range.start) && text.is_char_boundary(range.end)
}

// ---------------------------------------------------------------------------
// Criterion 1: byte-identical load and save

#[test]
fn corpus_loads_and_saves_byte_identical() {
    let mut headings = 0;
    let mut blocks = 0;
    for (name, source) in corpus() {
        let document = Document::parse(&source);
        let mut rebuilt = document.clone();
        for (index, heading) in document.headings.iter().enumerate() {
            let body = heading.body();
            assert_eq!(body.to_org(), heading.content, "{name}: heading {index}");
            assert!(all_blocks_clean(&body), "{name}: load must not dirty");
            assert!(rebuilt.set_heading_body(index, &body));
            headings += 1;
            blocks += body.blocks().len();
        }
        assert_eq!(rebuilt.canonical_org(), source, "{name}: saved bytes");
        assert_eq!(
            rebuilt.canonical_org(),
            document.canonical_org(),
            "{name}: same as the existing save path"
        );
        assert!(
            Document::parse(&rebuilt.canonical_org()).semantic_eq(&document),
            "{name}: reparse"
        );
    }
    eprintln!("criterion 1 (corpus): {headings} headings, {blocks} blocks, all byte-identical");
}

#[test]
fn adversarial_snippets_load_and_save_byte_identical() {
    let mut checked = 0;
    for (name, text) in adversarial() {
        // Standalone: the body model alone, for any input.
        let body = Body::parse(&text);
        assert_eq!(body.to_org(), text, "{name}: standalone body");
        assert!(all_blocks_clean(&body), "{name}");
        // Inline parsing is lossless for every paragraph.
        for block in body.blocks() {
            if let Some(inlines) = block.inlines() {
                assert_eq!(render_inlines(inlines), block.source(), "{name}: inlines");
            }
        }
        // Whole-document path, as a heading body.
        let source = format!("* H\n{text}\n");
        let document = Document::parse(&source);
        let baseline = document.canonical_org();
        let mut rebuilt = document.clone();
        for (index, heading) in document.headings.iter().enumerate() {
            let body = heading.body();
            assert_eq!(body.to_org(), heading.content, "{name}: heading {index}");
            assert!(rebuilt.set_heading_body(index, &body));
        }
        assert_eq!(
            rebuilt.canonical_org(),
            baseline,
            "{name}: matches old path"
        );
        assert_eq!(rebuilt.canonical_org(), source, "{name}: document bytes");
        checked += 1;
    }
    assert_eq!(checked, 50);
    eprintln!("criterion 1 (adversarial): {checked}/50 snippets byte-identical");
}

#[test]
fn crlf_is_the_only_normalisation_and_it_is_the_existing_one() {
    // Not part of the body model: Document::parse normalises CRLF to LF and
    // says so with a diagnostic. The body model never sees a CR before LF.
    let document = Document::parse("* H\r\nbody *a*\r\n");
    assert!(
        document
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "crlf_normalized")
    );
    assert_eq!(document.canonical_org(), "* H\nbody *a*\n");
    // A body handed over directly keeps its CRs.
    let body = Body::parse("a *b*\r\nc\r\n");
    assert_eq!(body.to_org(), "a *b*\r\nc\r\n");
}

#[test]
fn large_adversarial_input_parses_in_reasonable_time() {
    for (name, text) in [
        ("unmatched bold openers", "*a ".repeat(30_000)),
        ("unmatched link openers", "[[a ".repeat(30_000)),
        (
            "one-line marks that never close",
            "/a *b _c +d ".repeat(10_000),
        ),
        ("short lines of openers", "*a /b\n".repeat(20_000)),
    ] {
        let started = std::time::Instant::now();
        let body = Body::parse(&text);
        assert_eq!(body.to_org(), text, "{name}");
        let elapsed = started.elapsed();
        eprintln!("perf: {name}: {} chars parsed in {elapsed:?}", text.len());
        assert!(elapsed < std::time::Duration::from_secs(10), "{name}");
    }
}

// ---------------------------------------------------------------------------
// Block structure

fn kinds(body: &Body) -> Vec<String> {
    body.blocks()
        .iter()
        .map(|block| match block.kind() {
            BlockKind::Blank => "blank".to_owned(),
            BlockKind::Paragraph(_) => "para".to_owned(),
            BlockKind::List(_) => "list".to_owned(),
            BlockKind::Opaque(OpaqueKind::Block(name)) => format!("block:{name}"),
            BlockKind::Opaque(other) => format!("{other:?}").to_lowercase(),
        })
        .collect()
}

#[test]
fn splits_a_rich_body_into_blocks() {
    let body = Body::parse(
        "Intro *bold* text\nsecond line\n\n- a\n  - b\n\n| x | y |\n#+begin_src rust\nfn main() {}\n#+end_src\n:LOGBOOK:\nx\n:END:\n-----\n: fixed\n#+KEY: v\ntail",
    );
    assert_eq!(
        kinds(&body),
        [
            "para",
            "blank",
            "list",
            "blank",
            "table",
            "block:src",
            "drawer",
            "rule",
            "fixedwidth",
            "keyword",
            "para"
        ]
    );
}

#[test]
fn empty_and_blank_bodies_round_trip() {
    assert!(Body::parse("").blocks().is_empty());
    assert_eq!(Body::parse("").to_org(), "");
    assert_eq!(kinds(&Body::parse("\n")), ["blank"]);
    assert_eq!(Body::parse("\n\n").to_org(), "\n\n");
}

#[test]
fn parses_marks_and_links() {
    let inlines = parse_inlines("a *b /c/* ~d~ [[t][u]] e");
    assert_eq!(
        inlines,
        vec![
            Inline::Text("a ".into()),
            Inline::Mark {
                kind: MarkKind::Bold,
                children: vec![
                    Inline::Text("b ".into()),
                    Inline::Mark {
                        kind: MarkKind::Italic,
                        children: vec![Inline::Text("c".into())],
                    },
                ],
            },
            Inline::Text(" ".into()),
            Inline::Literal {
                kind: LiteralKind::Code,
                text: "d".into(),
            },
            Inline::Text(" ".into()),
            Inline::Link {
                target: "t".into(),
                description: Some("u".into()),
            },
            Inline::Text(" e".into()),
        ]
    );
}

// ---------------------------------------------------------------------------
// Criterion 2: editing one block changes only that block

/// Applies one mark toggle to the first word of each paragraph, one block at a
/// time, and checks that only that block's bytes moved.
fn check_dirty_only(name: &str, content: &str, stats: &mut Stats) {
    let original = Body::parse(content);
    for (index, block) in original.blocks().iter().enumerate() {
        if !matches!(block.kind(), BlockKind::Paragraph(_)) {
            continue;
        }
        let units: Vec<char> = block.plain_text().chars().collect();
        let Some(first) = units.iter().position(|c| !c.is_whitespace()) else {
            continue;
        };
        let last = units[first..]
            .iter()
            .position(|c| c.is_whitespace())
            .map_or(units.len(), |offset| first + offset);
        for kind in MarkKind::ALL {
            let mut body = original.clone();
            match body.toggle_mark(index, first..last, kind) {
                Ok(()) => {}
                Err(BodyError::NotRepresentable) => {
                    assert_same_blocks(&body, &original, &format!("{name}: refused edit"));
                    assert!(all_blocks_clean(&body));
                    stats.refused += 1;
                    continue;
                }
                Err(error) => panic!("{name}: unexpected error {error}"),
            }
            if body.dirty_blocks().is_empty() {
                // The toggle wrote the same bytes (for example it removed a
                // mark that the text itself spells out): nothing to save.
                assert_eq!(body, original, "{name}: no-op must not change the body");
                stats.no_ops += 1;
                continue;
            }
            stats.applied += 1;
            assert_eq!(body.dirty_blocks(), [index], "{name}: only one dirty block");
            for (other, (a, b)) in original.blocks().iter().zip(body.blocks()).enumerate() {
                if other != index {
                    assert_eq!(a, b, "{name}: block {other} must be untouched");
                }
            }
            // Byte-level: the changed region lies inside the edited block.
            let before = original.to_org();
            let after = body.to_org();
            let span = original.block_span(index).unwrap();
            let new_span = body.block_span(index).unwrap();
            assert_eq!(before[..span.start], after[..new_span.start], "{name}");
            assert_eq!(before[span.end..], after[new_span.end..], "{name}");
            // The visible text is unchanged by a mark toggle.
            assert_eq!(
                block.plain_text(),
                body.blocks()[index].plain_text(),
                "{name}: text preserved"
            );
            let (b_region, a_region) = changed_region(&before, &after);
            assert!(span.start <= b_region.start && b_region.end <= span.end);
            assert!(new_span.start <= a_region.start && a_region.end <= new_span.end);
            assert!(is_char_boundary_range(&before, &b_region));
        }
    }
}

#[derive(Default)]
struct Stats {
    applied: usize,
    refused: usize,
    no_ops: usize,
}

#[test]
fn editing_one_block_changes_only_that_block_in_the_corpus() {
    let mut stats = Stats::default();
    for (name, source) in corpus() {
        let document = Document::parse(&source);
        for (heading_index, heading) in document.headings.iter().enumerate() {
            check_dirty_only(
                &format!("{name} heading {heading_index}"),
                &heading.content,
                &mut stats,
            );
        }
    }
    for (name, text) in adversarial() {
        check_dirty_only(name, &text, &mut stats);
    }
    assert!(
        stats.applied > 20,
        "expected real edits, got {}",
        stats.applied
    );
    eprintln!(
        "criterion 2 (body level): {} single-block edits applied, {} refused by the gate, {} wrote identical bytes; every one touched only its block",
        stats.applied, stats.refused, stats.no_ops
    );
}

#[test]
fn editing_one_block_changes_only_that_block_in_the_saved_document() {
    let source = include_str!("fixtures/body_rich.org");
    let document = Document::parse(source);
    let baseline = document.canonical_org();
    assert_eq!(baseline, source);
    let mut edits = 0;
    for (heading_index, heading) in document.headings.iter().enumerate() {
        let original = heading.body();
        for (block_index, block) in original.blocks().iter().enumerate() {
            if !matches!(block.kind(), BlockKind::Paragraph(_)) {
                continue;
            }
            let text: Vec<char> = block.plain_text().chars().collect();
            let Some(first) = text.iter().position(|c| !c.is_whitespace()) else {
                continue;
            };
            let last = text[first..]
                .iter()
                .position(|c| c.is_whitespace())
                .map_or(text.len(), |offset| first + offset);
            // Bold the first word.
            let mut body = original.clone();
            if body
                .toggle_mark(block_index, first..last, MarkKind::Bold)
                .is_err()
                || body.dirty_blocks().is_empty()
            {
                continue;
            }
            let mut edited = document.clone();
            assert!(edited.set_heading_body(heading_index, &body));
            let saved = edited.canonical_org();
            let (before, after) = changed_region(&baseline, &saved);
            // Locate the block in the saved document.
            let heading_start = baseline
                .match_indices(&heading.content)
                .map(|(at, _)| at)
                .find(|&at| baseline[at..].starts_with(&heading.content) && at > 0)
                .expect("heading content is in the file");
            let old_span = original.block_span(block_index).unwrap();
            let new_span = body.block_span(block_index).unwrap();
            assert!(
                heading_start + old_span.start <= before.start
                    && before.end <= heading_start + old_span.end,
                "heading {heading_index} block {block_index}: change {before:?} outside block"
            );
            assert!(
                heading_start + new_span.start <= after.start
                    && after.end <= heading_start + new_span.end
            );
            // Every other heading is byte-identical.
            for (other, other_heading) in edited.headings.iter().enumerate() {
                if other != heading_index {
                    assert_eq!(other_heading, &document.headings[other]);
                }
            }
            edits += 1;
        }
    }
    assert!(edits >= 3, "expected several edits, got {edits}");
    eprintln!("criterion 2 (document level): {edits} edits, each changed only its block");
}

#[test]
fn a_refused_edit_leaves_everything_untouched() {
    let mut body = Body::parse("one two\n- item");
    let before = body.clone();
    // Mid-word bold ("o*ne*"): Org cannot write this without changing it.
    assert_eq!(
        body.toggle_mark(0, 1..3, MarkKind::Bold),
        Err(BodyError::NotRepresentable)
    );
    assert_eq!(body, before);
    assert_eq!(
        body.toggle_mark(1, 0..1, MarkKind::Bold),
        Err(BodyError::NotParagraph)
    );
    assert_eq!(
        body.toggle_mark(0, 0..99, MarkKind::Bold),
        Err(BodyError::OutOfRange)
    );
    assert_eq!(
        body.toggle_mark(9, 0..1, MarkKind::Bold),
        Err(BodyError::NoSuchBlock)
    );
    assert_eq!(body, before);
}

#[test]
fn a_no_op_edit_keeps_the_block_clean() {
    let mut body = Body::parse("one two");
    body.toggle_mark(0, 0..0, MarkKind::Bold).unwrap();
    body.toggle_mark(0, 3..4, MarkKind::Bold).unwrap(); // whitespace only
    assert!(all_blocks_clean(&body));
    // Toggle on then off restores the exact bytes.
    body.toggle_mark(0, 0..3, MarkKind::Bold).unwrap();
    assert_eq!(body.to_org(), "*one* two");
    body.toggle_mark(0, 0..3, MarkKind::Bold).unwrap();
    assert_eq!(body.to_org(), "one two");
}

#[test]
fn toggling_marks_edits_only_the_selected_words() {
    let mut body = Body::parse("Plan: ship the *walking* skeleton\n\n- keep this list");
    body.toggle_mark(0, 6..10, MarkKind::Italic).unwrap();
    assert_eq!(
        body.to_org(),
        "Plan: /ship/ the *walking* skeleton\n\n- keep this list"
    );
    assert_eq!(body.dirty_blocks(), [0]);
    assert_eq!(body.blocks()[2].source(), "- keep this list");
    // Overlapping marks nest in canonical order (bold outside italic).
    body.toggle_mark(0, 6..21, MarkKind::Bold).unwrap();
    assert_eq!(
        body.to_org(),
        "Plan: */ship/ the walking* skeleton\n\n- keep this list"
    );
}

#[test]
fn replace_block_source_is_the_raw_fallback() {
    let mut body = Body::parse("keep\n\nedit me *x*\n\nkeep too");
    let untouched = body.blocks()[0].clone();
    body.replace_block_source(2, "- now\n- a list").unwrap();
    assert_eq!(body.to_org(), "keep\n\n- now\n- a list\n\nkeep too");
    assert_eq!(body.blocks()[0], untouched);
    assert_eq!(body.dirty_blocks(), [2]);
}

// ---------------------------------------------------------------------------
// Criterion 3: property tests (10,000 cases each)

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }

    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

const CASES: usize = 10_000;

/// P1: parsing is lossless for arbitrary text, at the inline level and the
/// block level.
#[test]
fn property_arbitrary_text_round_trips() {
    let alphabet: Vec<&str> = vec![
        "*",
        "/",
        "_",
        "+",
        "=",
        "~",
        "[[",
        "]]",
        "][",
        "[",
        "]",
        " ",
        " ",
        "\n",
        "-",
        ".",
        ",",
        "(",
        ")",
        "\"",
        "'",
        ":",
        "#",
        "|",
        "1",
        "2.",
        "a",
        "b",
        "word",
        "é",
        "😀",
        "\t",
        "\r",
        "#+begin_src",
        "#+end_src",
        ":END:",
        ":LOG:",
        "-----",
        "SCHEDULED:",
    ];
    let mut rng = Rng::new(0x5eed_0001);
    for case in 0..CASES {
        let length = rng.below(40);
        let text: String = (0..length).map(|_| *rng.pick(&alphabet)).collect();
        let body = Body::parse(&text);
        assert_eq!(
            body.to_org(),
            text,
            "case {case}: block round trip {text:?}"
        );
        let inlines = parse_inlines(&text);
        assert_eq!(
            render_inlines(&inlines),
            text,
            "case {case}: inline round trip {text:?}"
        );
        // The block model survives its own output.
        let again = Body::parse(&body.to_org());
        assert_same_blocks(&body, &again, &format!("case {case} {text:?}"));
    }
    eprintln!("criterion 3 / P1: {CASES} random strings round-trip byte-identically");
}

/// A random inline tree that is representable in Org by construction: words
/// separated by spaces, marks that never directly nest their own kind, literal
/// and link content free of their delimiters.
fn random_words(rng: &mut Rng, kinds_in_use: u8, depth: usize) -> Vec<Inline> {
    let words = [
        "a", "bb", "ccc", "d1", "e", "naïve", "日本", "x2", "F", "z9",
    ];
    let count = 1 + rng.below(3);
    let mut output = Vec::new();
    for position in 0..count {
        if position > 0 {
            output.push(Inline::Text(" ".to_owned()));
        }
        let roll = rng.below(100);
        if depth < 2 && roll < 35 {
            let available: Vec<MarkKind> = MarkKind::ALL
                .into_iter()
                .filter(|kind| kinds_in_use & kind.bit_for_test() == 0)
                .collect();
            if !available.is_empty() {
                let kind = *rng.pick(&available);
                output.push(Inline::Mark {
                    kind,
                    children: random_words(rng, kinds_in_use | kind.bit_for_test(), depth + 1),
                });
                continue;
            }
        }
        if roll < 45 {
            output.push(Inline::Literal {
                kind: *rng.pick(&[LiteralKind::Code, LiteralKind::Verbatim]),
                text: format!(
                    "{}{}",
                    rng.pick(&words),
                    if rng.chance(50) { " z" } else { "" }
                ),
            });
        } else if roll < 55 {
            output.push(Inline::Link {
                target: format!("https://x.org/{}", rng.pick(&words)),
                description: rng.chance(60).then(|| format!("{} d", rng.pick(&words))),
            });
        } else {
            output.push(Inline::Text((*rng.pick(&words)).to_owned()));
        }
    }
    output
}

trait BitForTest {
    fn bit_for_test(self) -> u8;
}

impl BitForTest for MarkKind {
    fn bit_for_test(self) -> u8 {
        1 << (self as u8)
    }
}

/// Joins top-level items with a space or a single newline, optionally
/// following an item with punctuation that Org accepts after a closing mark.
fn random_paragraph(rng: &mut Rng) -> Vec<Inline> {
    let mut output = Vec::new();
    for position in 0..1 + rng.below(4) {
        if position > 0 {
            output.push(Inline::Text(
                if rng.chance(15) { "\n" } else { " " }.to_owned(),
            ));
        }
        output.extend(random_words(rng, 0, 0));
        if rng.chance(20) {
            output.push(Inline::Text(
                rng.pick(&[".", ",", ";", ":", "!", "?", ")"]).to_string(),
            ));
        }
    }
    output
}

fn normalised(inlines: Vec<Inline>) -> Vec<Inline> {
    // Same normal form the model uses: merge adjacent text.
    let mut output: Vec<Inline> = Vec::new();
    for inline in inlines {
        let inline = match inline {
            Inline::Mark { kind, children } => Inline::Mark {
                kind,
                children: normalised(children),
            },
            other => other,
        };
        match (output.last_mut(), inline) {
            (Some(Inline::Text(previous)), Inline::Text(text)) => previous.push_str(&text),
            (_, inline) => output.push(inline),
        }
    }
    output
}

/// P2: random representable trees reparse identically.
#[test]
fn property_random_mark_trees_reparse_identically() {
    let mut rng = Rng::new(0x5eed_0002);
    let mut with_marks = 0;
    for case in 0..CASES {
        let tree = normalised(random_paragraph(&mut rng));
        let source = render_inlines(&tree);
        assert_eq!(parse_inlines(&source), tree, "case {case}: {source:?}");
        let body = Body::parse(&source);
        assert_eq!(body.blocks().len(), 1, "case {case}: {source:?}");
        assert_eq!(
            body.blocks()[0].inlines(),
            Some(tree.as_slice()),
            "case {case}: {source:?}"
        );
        assert_eq!(body.to_org(), source);
        if tree.iter().any(|inline| !matches!(inline, Inline::Text(_))) {
            with_marks += 1;
        }
    }
    assert!(with_marks > CASES / 2);
    eprintln!(
        "criterion 3 / P2: {CASES} random trees ({with_marks} with marks/links) reparse identically"
    );
}

/// P3: random edit sequences through the public API. Every accepted edit must
/// reparse to exactly the in-memory blocks and keep the visible text; every
/// refused edit must leave the body untouched.
#[test]
fn property_random_toggle_sequences_reparse_identically() {
    let words = [
        "alpha", "beta", "gamma", "d", "e5", "ünï", "x_y", "a/b", "2*3", "(paren)", "end.", "-",
        "+", "~tilde", "=eq", "[br]", "[[l][d]]", "*", "/", "_",
    ];
    let mut rng = Rng::new(0x5eed_0003);
    let (mut accepted, mut refused) = (0usize, 0usize);
    for case in 0..CASES {
        let word_count = 1 + rng.below(8);
        let mut text = String::new();
        for position in 0..word_count {
            if position > 0 {
                text.push_str(if rng.chance(10) { "\n" } else { " " });
            }
            text.push_str(rng.pick(&words));
        }
        // Surround with context blocks so neighbours are checked too.
        let before = if rng.chance(50) { "- item\n\n" } else { "" };
        let after = if rng.chance(50) { "\n\n| t |" } else { "" };
        let mut body = Body::parse(&format!("{before}{text}{after}"));
        let target = body
            .blocks()
            .iter()
            .position(|block| matches!(block.kind(), BlockKind::Paragraph(_)));
        let Some(target) = target else { continue };
        let original_text = body.blocks()[target].plain_text();
        let length = original_text.chars().count();
        for _ in 0..1 + rng.below(4) {
            let start = rng.below(length + 1);
            let end = start + rng.below(length - start + 1);
            let kind = *rng.pick(&MarkKind::ALL);
            let snapshot = body.clone();
            match body.toggle_mark(target, start..end, kind) {
                Ok(()) => {
                    accepted += 1;
                    let reparsed = Body::parse(&body.to_org());
                    assert_same_blocks(&body, &reparsed, &format!("case {case}"));
                    assert_eq!(
                        body.blocks()[target].plain_text(),
                        original_text,
                        "case {case}: text preserved"
                    );
                    for (index, (a, b)) in snapshot.blocks().iter().zip(body.blocks()).enumerate() {
                        if index != target {
                            assert_eq!(a, b, "case {case}: neighbour {index}");
                        }
                    }
                }
                Err(BodyError::NotRepresentable) => {
                    refused += 1;
                    assert_eq!(body, snapshot, "case {case}: refused edit changed the body");
                }
                Err(error) => panic!("case {case}: unexpected {error}"),
            }
        }
    }
    assert!(accepted > CASES / 4, "too few accepted edits: {accepted}");
    eprintln!(
        "criterion 3 / P3: {CASES} random paragraphs, {accepted} edits accepted and reparsed identically, {refused} refused by the gate and left untouched"
    );
}

/// The bridge contract: `Block` is exported and its text is what is saved.
#[test]
fn blocks_expose_their_source() {
    let body = Body::parse("a *b*");
    let block: &Block = &body.blocks()[0];
    assert_eq!(block.source(), "a *b*");
    assert_eq!(block.plain_text(), "a b");
    assert!(!block.is_dirty());
}

// ---------------------------------------------------------------------------
// Inline marks inside list items

#[test]
fn list_items_carry_marks_and_keep_their_prefixes() {
    let source =
        "- one two\n  - [X] done item\n3. [@3] counted\n- term :: the *def* here\n  continued text";
    let body = Body::parse(source);
    assert_eq!(body.to_org(), source);
    assert_eq!(kinds(&body), vec!["list"]);
    let lines = body.blocks()[0].list_lines().unwrap();
    let prefixes: Vec<&str> = lines.iter().map(|line| line.prefix()).collect();
    assert_eq!(
        prefixes,
        vec!["- ", "  - [X] ", "3. [@3] ", "- term :: ", "  "]
    );
    assert_eq!(lines[3].inlines().len(), 3);
}

#[test]
fn toggling_a_mark_in_one_list_item_changes_only_that_line() {
    let source = "intro\n\n- one two\n- three four\n- five";
    let mut body = Body::parse(source);
    body.toggle_list_mark(2, 1, 0..5, MarkKind::Bold).unwrap();
    assert_eq!(body.to_org(), "intro\n\n- one two\n- *three* four\n- five");
    assert_eq!(body.dirty_blocks(), vec![2]);
    // The mark is read back after a reparse and toggles off again.
    let mut again = Body::parse(&body.to_org());
    again.toggle_list_mark(2, 1, 0..5, MarkKind::Bold).unwrap();
    assert_eq!(again.to_org(), source);
}

#[test]
fn list_mark_refusals_leave_the_list_untouched() {
    let source = "- one two\n  #+begin_src\n  *x*\n  #+end_src\n- t";
    let mut body = Body::parse(source);
    assert_eq!(
        body.toggle_list_mark(0, 2, 0..1, MarkKind::Bold),
        Err(BodyError::NoSuchLine)
    );
    assert_eq!(
        body.toggle_list_mark(0, 9, 0..1, MarkKind::Bold),
        Err(BodyError::NoSuchLine)
    );
    assert_eq!(
        body.toggle_list_mark(0, 0, 0..99, MarkKind::Bold),
        Err(BodyError::OutOfRange)
    );
    // A mark in the middle of a word cannot be written in org.
    assert_eq!(
        body.toggle_list_mark(0, 0, 1..2, MarkKind::Bold),
        Err(BodyError::NotRepresentable)
    );
    assert_eq!(body.to_org(), source);
    assert!(body.dirty_blocks().is_empty());
}

#[test]
fn list_blocks_round_trip_over_the_corpus_and_snippets() {
    for (name, content) in corpus().into_iter().chain(adversarial()) {
        let body = Body::parse(&content);
        assert_eq!(body.to_org(), content, "{name}");
        for block in body.blocks() {
            if let Some(lines) = block.list_lines() {
                let rebuilt: Vec<String> = lines
                    .iter()
                    .map(|line| format!("{}{}", line.prefix(), render_inlines(line.inlines())))
                    .collect();
                assert_eq!(rebuilt.join("\n"), block.source(), "{name}");
            }
        }
    }
}

#[test]
fn a_list_item_edit_changes_only_its_line_in_the_saved_document() {
    let source = include_str!("fixtures/body_rich.org");
    let document = Document::parse(source);
    let baseline = document.canonical_org();
    let mut edits = 0;
    for (heading_index, heading) in document.headings.iter().enumerate() {
        let original = heading.body();
        for (block_index, block) in original.blocks().iter().enumerate() {
            let Some(lines) = block.list_lines() else {
                continue;
            };
            for (line_index, line) in lines.iter().enumerate() {
                let text = line
                    .inlines()
                    .iter()
                    .map(|inline| match inline {
                        Inline::Text(text) => text.clone(),
                        _ => String::new(),
                    })
                    .collect::<String>();
                let word = text.chars().take_while(|c| !c.is_whitespace()).count();
                if word == 0 || !matches!(line.inlines().first(), Some(Inline::Text(_))) {
                    continue;
                }
                let mut body = original.clone();
                if body
                    .toggle_list_mark(block_index, line_index, 0..word, MarkKind::Bold)
                    .is_err()
                    || body.dirty_blocks() != vec![block_index]
                {
                    continue;
                }
                let mut edited = document.clone();
                assert!(edited.set_heading_body(heading_index, &body));
                let saved = edited.canonical_org();
                let (before, after) = changed_region(&baseline, &saved);
                let heading_start = baseline.find(&heading.content).expect("content in file");
                let old_span = original.block_span(block_index).unwrap();
                let new_span = body.block_span(block_index).unwrap();
                assert!(
                    heading_start + old_span.start <= before.start
                        && before.end <= heading_start + old_span.end
                );
                assert!(
                    heading_start + new_span.start <= after.start
                        && after.end <= heading_start + new_span.end
                );
                edits += 1;
            }
        }
    }
    assert!(
        edits >= 2,
        "expected list edits in the fixture, got {edits}"
    );
    eprintln!("criterion 2 (list items): {edits} edits, each changed only its list block");
}

// ---------------------------------------------------------------------------
// Selection snapping

#[test]
fn snap_to_words_widens_to_whole_words() {
    let text = "one two  three";
    assert_eq!(snap_to_words(text, 5..6), 4..7);
    assert_eq!(snap_to_words(text, 1..9), 0..14);
    assert_eq!(snap_to_words(text, 3..4), 3..4);
    assert_eq!(snap_to_words(text, 5..5), 5..5);
    assert_eq!(snap_to_words(text, 2..99), 0..14);
    assert_eq!(snap_to_words("ünï ok", 1..2), 0..3);
}

/// Snapping fixes the mid-word refusals the spike measured: on plain prose
/// every snapped toggle is accepted, where raw random selections were refused
/// about half the time.
#[test]
fn snapped_toggles_on_prose_are_accepted() {
    let words = ["alpha", "beta", "gamma", "delta", "ünï", "e5"];
    let mut rng = Rng::new(0x5eed_0004);
    let (mut raw_refused, mut snapped_refused, mut cases) = (0usize, 0usize, 0usize);
    for _ in 0..CASES {
        let text = (0..1 + rng.below(8))
            .map(|_| *rng.pick(&words))
            .collect::<Vec<_>>()
            .join(" ");
        let length = text.chars().count();
        let start = rng.below(length + 1);
        let end = start + rng.below(length - start + 1);
        let kind = *rng.pick(&MarkKind::ALL);
        let mut body = Body::parse(&text);
        if body.toggle_mark(0, start..end, kind) == Err(BodyError::NotRepresentable) {
            raw_refused += 1;
        }
        let range = snap_to_words(&text, start..end);
        let mut body = Body::parse(&text);
        if body.toggle_mark(0, range, kind) == Err(BodyError::NotRepresentable) {
            snapped_refused += 1;
        }
        cases += 1;
    }
    assert_eq!(snapped_refused, 0, "snapped toggles refused");
    eprintln!("snap: {cases} cases, raw refused {raw_refused}, snapped refused {snapped_refused}");
}
