use inkeri_core::org::{Document, TodoKeywords};

fn fixture() -> String {
    include_str!("fixtures/rough_notes.org").to_owned()
}

#[test]
fn rough_notes_round_trip_byte_for_byte() {
    let source = fixture();
    let document = Document::parse(&source);
    assert_eq!(document.to_org(), source);
    assert!(document.ends_with_newline);
    assert!(document.diagnostics.is_empty());
}

#[test]
fn rough_notes_canonical_projection_is_byte_identical() {
    let source = fixture();
    let document = Document::parse(&source);
    assert_eq!(document.canonical_org(), source);
    assert!(Document::parse(&document.canonical_org()).semantic_eq(&document));
}

#[test]
fn rough_notes_keep_their_raw_outline() {
    let document = Document::parse(&fixture());
    let outline: Vec<(u8, &str)> = document
        .headings
        .iter()
        .map(|heading| (heading.level, heading.title.as_str()))
        .collect();

    assert_eq!(
        outline,
        [
            (1, "Opening a pottery studio"),
            (2, "Finding a place"),
            (1, "Sign the studio lease SCHEDULED: <2026-11-05 Thu>"),
            (2, "Equipment"),
            (1, "second-hand kiln"),
            (1, "limit: 12kw."),
            (1, "40/month for power."),
            (2, "Classes"),
            (1, "10% off for returning students"),
            (1, "beginner group 8."),
            (2, "Glazes"),
            (1, "Glazes - 4.5 kg per batch. 20 to start."),
            (1, "130 eur."),
            (1, "Run this"),
        ]
    );

    let setup = document.find_heading("Opening a pottery studio").unwrap();
    assert_eq!(
        setup.content,
        "\nThis is a rough list from a first planning call\n"
    );

    let glazes = document.find_heading("Glazes").unwrap();
    assert!(glazes.content.is_empty());

    let costs = document.find_heading("130 eur.").unwrap();
    assert_eq!(
        costs.content,
        "  * 2 things to bring: safety sheet and copy of ~~invoice~~.\n  * 2 weeks to get them delivered."
    );

    let run = document.find_heading("Run this").unwrap();
    assert_eq!(run.content, "  #+begin_src bash\n  ls -al\n  #+end_src");
}

#[test]
fn rough_notes_have_no_planning_rows() {
    let document = Document::parse(&fixture());
    let keywords = TodoKeywords::default();

    assert!(
        document
            .headings
            .iter()
            .all(|heading| heading.planning.is_empty())
    );
    assert!(
        document
            .headings
            .iter()
            .all(|heading| !heading.is_open(&keywords))
    );

    let scheduled = document
        .find_heading("Sign the studio lease SCHEDULED: <2026-11-05 Thu>")
        .expect("inline SCHEDULED text stays part of the title");
    assert_eq!(
        scheduled.title,
        "Sign the studio lease SCHEDULED: <2026-11-05 Thu>"
    );
}

#[test]
fn editing_one_heading_does_not_touch_the_rest_of_the_note() {
    let source = fixture();
    let mut document = Document::parse(&source);

    document
        .find_heading_mut("Opening a pottery studio")
        .unwrap()
        .content
        .push_str("Confirmed on 2026-11-04.\n");

    let expected = source.replace(
        "This is a rough list from a first planning call\n",
        "This is a rough list from a first planning call\nConfirmed on 2026-11-04.\n",
    );
    assert_eq!(document.canonical_org(), expected);

    let reparsed = Document::parse(&document.canonical_org());
    assert_eq!(reparsed.headings.len(), document.headings.len());
    for (before, after) in document.headings.iter().zip(&reparsed.headings) {
        assert!(before.semantic_eq(after));
    }
}
