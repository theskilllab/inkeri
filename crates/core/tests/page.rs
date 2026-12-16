//! Titles, links and the rows the index is made of.

use inkeri_core::{
    LinkKind, MAX_TITLE_CHARS, UNTITLED, classify_link, link_id_value, page_meta, page_title,
    project,
};

#[test]
fn title_prefers_the_title_keyword_in_any_case() {
    assert_eq!(
        page_title("#+TITLE: Meeting notes\n* Agenda\n"),
        "Meeting notes"
    );
    assert_eq!(page_title("#+title:   spaced out  \n* H\n"), "spaced out");
    assert_eq!(page_title("#+Title: Mixed\n"), "Mixed");
}

#[test]
fn empty_and_repeated_title_keywords() {
    // An empty #+TITLE: counts as absent; the next non-empty one wins.
    assert_eq!(page_title("#+TITLE:\n#+TITLE: Second\n* H\n"), "Second");
    assert_eq!(page_title("#+TITLE: First\n#+TITLE: Second\n"), "First");
    assert_eq!(page_title("#+TITLE:   \n* From heading\n"), "From heading");
}

#[test]
fn falls_back_to_the_first_heading_without_keyword_priority_or_tags() {
    assert_eq!(page_title("* TODO [#A] Ship it :work:\nbody\n"), "Ship it");
    assert_eq!(page_title("* Plain heading\n** Child\n"), "Plain heading");
}

#[test]
fn untitled_when_there_is_nothing() {
    assert_eq!(page_title(""), UNTITLED);
    assert_eq!(page_title("just some text\n"), UNTITLED);
    assert_eq!(page_title("#+TITLE:\n"), UNTITLED);
}

#[test]
fn a_title_keyword_after_the_first_heading_is_ignored() {
    assert_eq!(page_title("* First\n#+TITLE: Late\n"), "First");
}

#[test]
fn title_is_cut_on_a_character_boundary() {
    let long = "é".repeat(MAX_TITLE_CHARS + 40);
    let title = page_title(&format!("#+TITLE: {long}\n"));
    assert_eq!(title.chars().count(), MAX_TITLE_CHARS);
    assert!(title.chars().all(|c| c == 'é'));
}

#[test]
fn folder_is_read_by_the_same_projection() {
    let meta = page_meta("#+TITLE: T\n#+FOLDER: Projects/Luxa\n* H\n");
    assert_eq!(meta.title, "T");
    assert_eq!(meta.folder.as_deref(), Some("Projects/Luxa"));
    assert_eq!(page_meta("* H\n").folder, None);
}

#[test]
fn link_classification_covers_every_row_of_the_table() {
    let uuid = "6f1c2a52-8d0e-4f7f-9a3e-0c5d1b7e2a10";
    assert_eq!(classify_link(&format!("id:{uuid}")), LinkKind::Id);
    assert_eq!(classify_link("file:notes.org"), LinkKind::File);
    assert_eq!(classify_link("attachment:a.png"), LinkKind::File);
    assert_eq!(classify_link("https://example.com/a:b"), LinkKind::Web);
    assert_eq!(classify_link("http://example.com"), LinkKind::Web);
    assert_eq!(classify_link("mailto:a@b.c"), LinkKind::Web);
    assert_eq!(classify_link("*Some heading"), LinkKind::Internal);
    assert_eq!(classify_link("#custom-id"), LinkKind::Internal);
    assert_eq!(classify_link("Meeting notes"), LinkKind::Bare);
    // A colon in a title does not make a scheme when it is not one.
    assert_eq!(classify_link("Re: plans"), LinkKind::Bare);
    assert_eq!(classify_link("roam:thing"), LinkKind::Other);
    assert_eq!(link_id_value(&format!("id:{uuid}")), Some(uuid));
    assert_eq!(link_id_value("file:x"), None);
}

#[test]
fn projection_collects_headings_links_and_ids() {
    let source = "\
:PROPERTIES:
:ID: 11111111-1111-4111-8111-111111111111
:END:
#+TITLE: Hub
See [[id:22222222-2222-4222-8222-222222222222][Other]] and [[Loose title]].

* TODO [#B] Plan :work:
SCHEDULED: <2026-11-10 Tue 09:30> DEADLINE: <2026-11-12 Thu>
:PROPERTIES:
:ID: 33333333-3333-4333-8333-333333333333
:END:
Read [[https://example.com][site]] and [[file:a.org]].
* DONE Shipped
CLOSED: [2026-11-01 Sun 10:00]
";
    let projection = project(source);
    assert_eq!(projection.meta.title, "Hub");
    assert_eq!(projection.headings.len(), 2);

    let plan = &projection.headings[0];
    assert_eq!(plan.title, "Plan");
    assert_eq!(plan.todo_state, Some("open"));
    assert_eq!(plan.tags, vec!["work"]);
    assert_eq!(plan.scheduled.as_ref().unwrap().date, "2026-11-10");
    assert_eq!(
        plan.scheduled.as_ref().unwrap().time.as_deref(),
        Some("09:30")
    );
    assert_eq!(plan.deadline.as_ref().unwrap().date, "2026-11-12");
    assert_eq!(
        plan.id.as_deref(),
        Some("33333333-3333-4333-8333-333333333333")
    );
    assert!(plan.text.contains("Read [[https://example.com]"));

    let done = &projection.headings[1];
    assert_eq!(done.todo_state, Some("done"));
    assert_eq!(done.closed.as_ref().unwrap().date, "2026-11-01");

    let kinds: Vec<(Option<usize>, LinkKind)> = projection
        .links
        .iter()
        .map(|link| (link.src_heading_pos, link.kind))
        .collect();
    assert_eq!(
        kinds,
        vec![
            (None, LinkKind::Id),
            (None, LinkKind::Bare),
            (Some(0), LinkKind::Web),
            (Some(0), LinkKind::File),
        ]
    );
    assert_eq!(projection.links[1].target, "Loose title");

    let ids: Vec<(String, Option<usize>)> = projection
        .ids
        .iter()
        .map(|id| (id.value.clone(), id.heading_pos))
        .collect();
    assert_eq!(
        ids,
        vec![
            ("11111111-1111-4111-8111-111111111111".to_owned(), None),
            ("33333333-3333-4333-8333-333333333333".to_owned(), Some(0)),
        ]
    );
}

#[test]
fn rename_replaces_the_title_keyword_or_inserts_one() {
    use inkeri_core::set_page_title;
    assert_eq!(
        set_page_title("#+TITLE: Old\n* H\n", "New"),
        "#+TITLE: New\n* H\n"
    );
    assert_eq!(
        set_page_title("#+title:\n* H\n", "New"),
        "#+TITLE: New\n* H\n"
    );
    // A legacy page with no keyword gets one on top of the preamble.
    assert_eq!(
        set_page_title("* H\nbody\n", "New"),
        "#+TITLE: New\n* H\nbody\n"
    );
    assert_eq!(set_page_title("", "New"), "#+TITLE: New\n");
    // Below a file-level drawer.
    let drawer = ":PROPERTIES:\n:ID: 11111111-1111-4111-8111-111111111111\n:END:\n* H\n";
    assert_eq!(
        set_page_title(drawer, "New"),
        ":PROPERTIES:\n:ID: 11111111-1111-4111-8111-111111111111\n:END:\n#+TITLE: New\n* H\n"
    );
    // The result reads back as the new title, and newlines are folded.
    let renamed = set_page_title("* Heading title\n", "A\nB  C");
    assert_eq!(page_title(&renamed), "A B C");
    // A rename never touches a keyword that sits after the first heading.
    assert_eq!(
        set_page_title("* H\n#+TITLE: Late\n", "New"),
        "#+TITLE: New\n* H\n#+TITLE: Late\n"
    );
    // No trailing newline stays without one when only replacing.
    assert_eq!(set_page_title("#+TITLE: Old", "New"), "#+TITLE: New");
}
