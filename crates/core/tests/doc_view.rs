//! The line-level document view behind the continuous editor.
//!
//! 1. Parsing then rendering any text is byte-identical.
//! 2. An edit is adopted from the reparse: the returned nodes are exactly what
//!    the new text parses to, and only the changed nodes are returned.
//! 3. Carets survive an edit that changes the markup around them.

use inkeri_core::org::{
    Atom, Change, DocNode, RawRole, Run, TodoKeywords, apply_window, diff_docs, parse_doc,
    render_doc,
};

fn keywords() -> TodoKeywords {
    TodoKeywords::default()
}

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
        (
            "core/fixtures/literate.org",
            include_str!("fixtures/literate.org").to_owned(),
        ),
    ]
}

fn round_trip(source: &str) -> String {
    render_doc(&parse_doc(source, &keywords()), &keywords())
}

/// Replaces the whole document with `nodes`, as an editor that touched
/// everything would.
fn replace_all(source: &str, nodes: &[DocNode]) -> Change {
    apply_window(source, 0, 0, nodes, &[], &keywords()).expect("no desync")
}

fn nodes(source: &str) -> Vec<DocNode> {
    parse_doc(source, &keywords()).nodes
}

fn runs_mut(node: &mut DocNode) -> &mut Vec<Run> {
    match node {
        DocNode::Heading { runs, .. }
        | DocNode::Item { runs, .. }
        | DocNode::Paragraph { runs, .. } => runs,
        other => panic!("no inline content in {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// 1. Lossless

#[test]
fn corpus_round_trips_byte_for_byte() {
    for (name, source) in corpus() {
        assert_eq!(round_trip(&source), source, "{name}");
    }
}

#[test]
fn edge_cases_round_trip() {
    let cases = [
        "",
        "\n",
        "\n\n",
        "no newline at end",
        "*",
        "* ",
        "*  TODO   [#A]   spaced    title        :a:b:   ",
        "* TODO",
        "* :lonely:",
        "* TODO :tag:",
        "* title :not a tag",
        "** DONE x\nCLOSED: [2026-11-01 Sun 10:00] SCHEDULED: <2026-11-02 Mon>\n",
        "SCHEDULED: <2026-11-02 Mon>\n",
        "* h\n:PROPERTIES:\n:ID: 1\n:END:\nbody\n",
        ":PROPERTIES:\nnever closed\n* h\n:END:\n",
        "#+TITLE: A title  \n#+FILETAGS: :a:b:\n#+begin_src\n",
        "#+TITLE:\n#+title:tight\n",
        "#+begin_src rust :tangle yes\n* not a heading\n\nfn main() {}\n#+end_src\n",
        "#+begin_src\n#+end_src",
        "#+begin_src\n\n#+end_src\n",
        "#+BEGIN_QUOTE\nq\n#+END_QUOTE\n",
        "#+end_src\n",
        "- a\n  - [ ] b\n  - [X] c\n  - [-] d\n1. one\n2) two\n- [@3] three\n- term :: definition\n-\n- \n",
        "  indented text\n\t tab\n   \n",
        "| a | b |\n|---+---|\n| 1 | 2 |\n\n-----\n: fixed\n: width\n# comment\n#\n",
        "*bold* /it/ _u_ +s+ =v= ~c~ [[t]] [[t][d]] [[t][]] *a /b/ c* o*ne* * x *\n",
        "crlf line\r\n* heading :tag:\r\n",
        "unicode: caf\u{e9} \u{1f600} *g\u{e4}ng* \u{3000}wide\n",
        "*\u{1f600}* tail",
    ];
    for case in cases {
        assert_eq!(round_trip(case), case, "{case:?}");
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[(self.next() % items.len() as u64) as usize]
    }
}

#[test]
fn random_documents_round_trip() {
    let pieces = [
        "*",
        "**",
        " ",
        "  ",
        "\t",
        "\n",
        "\n",
        "\n",
        "TODO",
        "DONE",
        "[#A]",
        ":tag:",
        ":a:b:",
        "word",
        "two words",
        "-",
        "+",
        "1.",
        "[ ]",
        "[X]",
        "#+",
        "#+begin_src",
        "#+end_src",
        "#+TITLE:",
        ":PROPERTIES:",
        ":END:",
        "SCHEDULED: <2026-11-02 Mon>",
        "|",
        "/",
        "_",
        "=",
        "~",
        "[[",
        "]]",
        "][",
        ":",
        "# ",
        "-----",
        "\u{e9}",
        "\u{1f600}",
        "\r",
    ];
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    for _ in 0..10_000 {
        let length = 1 + rng.next() % 40;
        let source: String = (0..length).map(|_| rng.pick(&pieces)).collect();
        assert_eq!(
            round_trip(&source),
            source,
            "{source:?}\n{:#?}",
            nodes(&source)
        );
        // An editor that re-sends every node must not change a byte either.
        let change = replace_all(&source, &nodes(&source));
        assert_eq!(change.source, source, "{source:?}");
        assert_eq!(change.nodes, nodes(&source), "{source:?}");
    }
}

// ---------------------------------------------------------------------------
// Parsing shape

#[test]
fn heading_fields_and_trivia() {
    let parsed = nodes("**  NEXT [#B] Plan the /trip/      :travel:home:\n");
    let DocNode::Heading {
        level,
        keyword,
        priority,
        tags,
        pre,
        post,
        runs,
    } = &parsed[0]
    else {
        panic!("{parsed:?}");
    };
    assert_eq!(*level, 2);
    assert_eq!(keyword.as_deref(), Some("NEXT"));
    assert_eq!(*priority, Some('B'));
    assert_eq!(tags, &["travel", "home"]);
    assert_eq!(pre, "**  NEXT [#B] ");
    assert_eq!(post, " :travel:home:");
    assert_eq!(runs[0].text, "Plan the ");
    assert!(runs[1].italic);
    assert_eq!(runs[1].text, "trip");
    // The alignment gap stays in the title, minus the last space.
    assert_eq!(runs[2].text, "     ");
}

#[test]
fn a_literate_file_keeps_headings_inside_blocks() {
    let source =
        "* Setup\n#+begin_src sh :tangle setup.sh\n* echo not a heading\n#+end_src\n* Next\n";
    let parsed = nodes(source);
    assert_eq!(parsed.len(), 3);
    let DocNode::Block {
        name, lang, text, ..
    } = &parsed[1]
    else {
        panic!("{parsed:?}");
    };
    assert_eq!((name.as_str(), lang.as_str()), ("src", "sh"));
    assert_eq!(text, "* echo not a heading");
}

#[test]
fn an_unterminated_block_does_not_swallow_the_file() {
    let parsed = nodes("#+begin_src sh\nline\n* Heading\n");
    assert!(matches!(
        parsed[0],
        DocNode::Raw {
            role: RawRole::Meta,
            ..
        }
    ));
    assert!(matches!(parsed[2], DocNode::Heading { .. }));
}

#[test]
fn planning_only_counts_directly_under_a_heading() {
    let parsed = nodes("* h\nSCHEDULED: <2026-11-02 Mon>\ntext\nDEADLINE: <2026-11-03 Tue>\n");
    let DocNode::Planning { scheduled, .. } = &parsed[1] else {
        panic!("{parsed:?}");
    };
    assert_eq!(scheduled.as_deref(), Some("2026-11-02"));
    assert!(matches!(parsed[3], DocNode::Paragraph { .. }));
}

// ---------------------------------------------------------------------------
// 2. Edits are adopted from the reparse

#[test]
fn typing_stars_and_a_space_makes_a_heading() {
    let source = "intro\nplain\noutro\n";
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![Run::plain("* plain")],
    }];
    let change = apply_window(source, 1, 1, &window, &[Some((0, 2))], &keywords()).unwrap();
    assert_eq!(change.source, "intro\n* plain\noutro\n");
    assert_eq!((change.prefix, change.suffix), (1, 1));
    assert!(matches!(
        &change.nodes[0],
        DocNode::Heading { level: 1, .. }
    ));
    // The caret sat after "* " and is now at the start of the title.
    assert_eq!(change.carets, vec![Some((1, 0))]);
}

#[test]
fn typing_a_closing_marker_makes_bold_and_keeps_the_caret() {
    let source = "say *hello\n";
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![Run::plain("say *hello*")],
    }];
    let change = apply_window(source, 0, 0, &window, &[Some((0, 11))], &keywords()).unwrap();
    let DocNode::Paragraph { runs, .. } = &change.nodes[0] else {
        panic!("{change:?}");
    };
    assert_eq!(runs[0].text, "say ");
    assert!(runs[1].bold);
    assert_eq!(runs[1].text, "hello");
    assert_eq!(change.carets, vec![Some((0, 9))]);
}

#[test]
fn a_mid_word_mark_comes_back_as_literal_markers() {
    let source = "one\n";
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![
            Run::plain("o"),
            Run {
                text: "ne".to_owned(),
                bold: true,
                ..Run::default()
            },
        ],
    }];
    let change = replace_all(source, &window);
    assert_eq!(change.source, "o*ne*\n");
    assert_eq!(runs_mut(&mut change.nodes[0].clone())[0].text, "o*ne*");
}

#[test]
fn whitespace_at_the_edge_of_a_mark_moves_outside_the_markers() {
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![
            Run::plain("a"),
            Run {
                text: " b ".to_owned(),
                bold: true,
                ..Run::default()
            },
            Run::plain("c"),
        ],
    }];
    assert_eq!(replace_all("x\n", &window).source, "a *b* c\n");
}

#[test]
fn editing_a_title_keeps_the_rest_of_the_line() {
    let source = "**  TODO   Old title        :a:b:\nbody\n";
    let mut window = nodes(source);
    window.truncate(1);
    runs_mut(&mut window[0])[0].text = "New title       ".to_owned();
    let change = apply_window(source, 0, 1, &window, &[], &keywords()).unwrap();
    assert_eq!(change.source, "**  TODO   New title        :a:b:\nbody\n");
    assert_eq!(change.suffix, 1);
}

#[test]
fn changing_the_keyword_rewrites_only_the_prefix() {
    let source = "* TODO Ship it   :work:\n";
    let mut window = nodes(source);
    let DocNode::Heading { keyword, .. } = &mut window[0] else {
        panic!();
    };
    *keyword = Some("DONE".to_owned());
    let change = replace_all(source, &window);
    assert_eq!(change.source, "* DONE Ship it   :work:\n");
    // The returned node carries the new prefix, so the editor can adopt it.
    let DocNode::Heading { pre, .. } = &change.nodes[0] else {
        panic!();
    };
    assert_eq!(pre, "* DONE ");
}

#[test]
fn ticking_a_checkbox_changes_one_character() {
    let source = "  - [@3] [ ] third thing\n";
    let mut window = nodes(source);
    let DocNode::Item { checkbox, .. } = &mut window[0] else {
        panic!();
    };
    *checkbox = Some('X');
    assert_eq!(
        replace_all(source, &window).source,
        "  - [@3] [X] third thing\n"
    );
}

#[test]
fn a_new_item_with_no_prefix_gets_a_canonical_one() {
    let window = [DocNode::Item {
        indent: 2,
        bullet: "-".to_owned(),
        checkbox: Some(' '),
        pre: String::new(),
        runs: vec![Run::plain("next")],
    }];
    assert_eq!(replace_all("x\n", &window).source, "  - [ ] next\n");
}

#[test]
fn closing_a_block_merges_its_lines_into_one_node() {
    let source = "#+begin_src sh\necho hi\n\nafter\n";
    let mut window = nodes(source);
    assert_eq!(window.len(), 4);
    window[2] = DocNode::Paragraph {
        indent: String::new(),
        runs: vec![Run::plain("#+end_src")],
    };
    let change = apply_window(source, 2, 1, &window[2..3], &[Some((0, 9))], &keywords()).unwrap();
    assert_eq!(change.source, "#+begin_src sh\necho hi\n#+end_src\nafter\n");
    // The lines above the edit changed meaning, so they are returned too.
    assert_eq!((change.prefix, change.suffix), (0, 1));
    assert_eq!(change.nodes.len(), 1);
    assert!(matches!(&change.nodes[0], DocNode::Block { text, .. } if text == "echo hi"));
    assert_eq!(change.carets, vec![Some((0, 7))]);
}

#[test]
fn a_new_block_with_default_fields_renders_markers() {
    let window = [DocNode::Block {
        name: "src".to_owned(),
        lang: "rust".to_owned(),
        begin: String::new(),
        end: String::new(),
        bare: false,
        text: "fn main() {}".to_owned(),
    }];
    assert_eq!(
        replace_all("x\n", &window).source,
        "#+begin_src rust\nfn main() {}\n#+end_src\n"
    );
}

#[test]
fn links_render_from_their_visible_text() {
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![
            Run {
                text: "the manual".to_owned(),
                atom: Atom::Link {
                    target: "https://orgmode.org".to_owned(),
                    bare: false,
                },
                ..Run::default()
            },
            Run::plain(" and "),
            Run {
                text: "Other page".to_owned(),
                atom: Atom::Link {
                    target: "stale".to_owned(),
                    bare: true,
                },
                ..Run::default()
            },
        ],
    }];
    assert_eq!(
        replace_all("x\n", &window).source,
        "[[https://orgmode.org][the manual]] and [[Other page]]\n"
    );
}

#[test]
fn only_the_touched_nodes_come_back() {
    let (_, source) = corpus().remove(1);
    let all = nodes(&source);
    let target = all
        .iter()
        .position(|node| matches!(node, DocNode::Paragraph { runs, .. } if !runs.is_empty()))
        .expect("a paragraph");
    let mut edited = all[target].clone();
    runs_mut(&mut edited).push(Run::plain(" more"));
    let change = apply_window(
        &source,
        target,
        all.len() - target - 1,
        &[edited],
        &[],
        &keywords(),
    )
    .unwrap();
    assert_eq!(change.prefix, target);
    assert_eq!(change.suffix, all.len() - target - 1);
    assert_eq!(change.nodes.len(), 1);
    assert_eq!(change.source.len(), source.len() + 5);
}

#[test]
fn a_stale_node_count_is_reported() {
    assert!(apply_window("one\n", 1, 1, &[], &[], &keywords()).is_err());
}

// ---------------------------------------------------------------------------
// 3. Carets

#[test]
fn carets_count_utf16_units() {
    let source = "x\n";
    let window = [DocNode::Paragraph {
        indent: String::new(),
        runs: vec![Run::plain("\u{1f600} *b*")],
    }];
    // After the emoji (2 units), the space, and the whole "*b*".
    let change = apply_window(source, 0, 0, &window, &[Some((0, 6))], &keywords()).unwrap();
    assert_eq!(change.carets, vec![Some((0, 4))]);
}

#[test]
fn a_caret_in_a_split_line_lands_in_the_right_node() {
    let window = [DocNode::Raw {
        role: RawRole::Meta,
        text: "first\nsecond".to_owned(),
    }];
    let change = apply_window("x\n", 0, 0, &window, &[Some((0, 8))], &keywords()).unwrap();
    assert_eq!(change.nodes.len(), 2);
    assert_eq!(change.carets, vec![Some((1, 2))]);
}

// ---------------------------------------------------------------------------
// External changes

#[test]
fn diff_returns_the_changed_middle() {
    let old = "a\n* h\nb\nc\n";
    let new = "a\n* h\nB changed\nextra\nc\n";
    let change = diff_docs(old, new, &keywords());
    assert_eq!((change.prefix, change.suffix), (2, 1));
    assert_eq!(change.nodes.len(), 2);
    assert_eq!(change.source, new);
}

#[test]
fn diff_handles_repeated_lines() {
    let change = diff_docs("a\na\n", "a\na\na\n", &keywords());
    assert_eq!(change.prefix + change.suffix, 2);
    assert_eq!(change.nodes.len(), 1);
}

// ---------------------------------------------------------------------------
// File keywords

#[test]
fn a_todo_line_after_other_preamble_lines_is_used() {
    let parsed = nodes("#+TITLE: x\n#+TODO: OPEN | SHUT\n* OPEN task\n* TODO not a keyword here\n");
    assert!(matches!(&parsed[2], DocNode::Heading { keyword: Some(k), .. } if k == "OPEN"));
    assert!(matches!(&parsed[3], DocNode::Heading { keyword: None, .. }));
}

#[test]
fn a_non_ascii_first_line_does_not_panic() {
    let source = "日本語のメモ\n* TODO 見出し\n";
    assert_eq!(round_trip(source), source);
}

#[test]
fn bare_stars_are_text_until_a_space_follows() {
    assert!(matches!(nodes("*")[0], DocNode::Paragraph { .. }));
    assert!(matches!(nodes("**")[0], DocNode::Paragraph { .. }));
    assert!(matches!(nodes("** ")[0], DocNode::Heading { level: 2, .. }));
}
