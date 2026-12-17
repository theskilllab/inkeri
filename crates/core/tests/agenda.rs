use inkeri_core::org::{Date, Document, TodoKeywords};
use inkeri_core::{AgendaKind, AgendaOptions, agenda, open_todos};

fn fixture() -> String {
    include_str!("fixtures/sample.org").to_owned()
}

fn date(year: i32, month: u8, day: u8) -> Date {
    Date::new(year, month, day).unwrap()
}

#[test]
fn agenda_is_sorted_and_filtered() {
    let document = Document::parse(&fixture());
    let keywords = TodoKeywords::default();
    let entries = agenda(
        &document,
        &keywords,
        &AgendaOptions {
            from: Some(date(2026, 11, 9)),
            to: Some(date(2026, 11, 15)),
            include_closed: false,
        },
    );

    let summary: Vec<(AgendaKind, &str)> = entries
        .iter()
        .map(|entry| (entry.kind, entry.heading.title.as_str()))
        .collect();
    assert_eq!(
        summary,
        vec![
            (AgendaKind::Scheduled, "Ship the walking skeleton"),
            (AgendaKind::Scheduled, "Wire the sync queue"),
            (AgendaKind::Deadline, "Ship the walking skeleton"),
        ]
    );
}

#[test]
fn closed_headings_are_opt_in() {
    let document = Document::parse(&fixture());
    let keywords = TodoKeywords::default();
    let options = AgendaOptions {
        from: Some(date(2026, 11, 1)),
        to: Some(date(2026, 11, 30)),
        include_closed: true,
    };
    let entries = agenda(&document, &keywords, &options);
    assert!(
        entries
            .iter()
            .any(|entry| entry.heading.title == "Choose the client shell")
    );
    assert!(
        entries
            .iter()
            .any(|entry| entry.heading.title == "Old PWA fallback")
    );
}

#[test]
fn open_todos_excludes_done_and_cancelled() {
    let document = Document::parse(&fixture());
    let keywords = TodoKeywords::default();
    let todos = open_todos(&document, &keywords);
    let titles: Vec<&str> = todos
        .iter()
        .map(|(_, heading)| heading.title.as_str())
        .collect();
    assert_eq!(
        titles,
        vec![
            "Ship the walking skeleton",
            "Wire the sync queue",
            "Run the multi-device demo",
        ]
    );
}

#[test]
fn agenda_handles_headings_without_planning() {
    let document =
        Document::parse("* TODO no dates\nbody\n* NEXT later\nSCHEDULED: <2026-11-09 Mon>\n");
    let keywords = TodoKeywords::default();
    let entries = agenda(&document, &keywords, &AgendaOptions::default());
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].heading.title, "later");
    assert_eq!(open_todos(&document, &keywords).len(), 2);
}

#[test]
fn dates_in_titles_and_text_count_but_not_in_code() {
    let document = Document::parse(
        "Preamble <2026-12-01 Tue>\n\
         * Meet <2026-12-02 Wed 10:00>\nSCHEDULED: <2026-12-03 Thu>\n\
         :PROPERTIES:\n:ID: x\n:END:\n\
         Text *with <2026-12-04 Fri>* and =<2026-12-05 Sat>= and [2026-12-06 Sun]\n\
         - item <2026-12-07 Mon>\n\
         | a | <2026-12-08 Tue> |\n\
         #+begin_src org\n<2026-12-09 Wed>\n#+end_src\n\
         #+begin_quote\n<2026-12-10 Thu>\n#+end_quote\n\
         # <2026-12-11 Fri>\n",
    );
    let days: Vec<(AgendaKind, u8)> = agenda(
        &document,
        &TodoKeywords::default(),
        &AgendaOptions::default(),
    )
    .iter()
    .map(|entry| (entry.kind, entry.timestamp.date.day))
    .collect();
    assert_eq!(
        days,
        vec![
            (AgendaKind::Timestamp, 2),
            (AgendaKind::Scheduled, 3),
            (AgendaKind::Timestamp, 4),
            (AgendaKind::Timestamp, 7),
            (AgendaKind::Timestamp, 8),
            (AgendaKind::Timestamp, 10),
        ]
    );
}
