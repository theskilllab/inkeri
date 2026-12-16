use inkeri_core::org::{
    ClockTime, Date, Document, Timestamp, TimestampEnd, TimestampKind, TodoKeywords, TodoState,
    Weekday, scan_timestamps,
};

fn fixture() -> String {
    include_str!("fixtures/sample.org").to_owned()
}

#[test]
fn raw_projection_round_trips_the_fixture_exactly() {
    let source = fixture();
    let document = Document::parse(&source);
    assert_eq!(document.to_org(), source);
    assert!(document.ends_with_newline);
}

#[test]
fn raw_projection_handles_missing_final_newline_and_empty_input() {
    let source = "* TODO one\nbody";
    let document = Document::parse(source);
    assert_eq!(document.to_org(), source);
    assert_eq!(Document::parse("").to_org(), "");
    assert_eq!(Document::parse("\n").to_org(), "\n");
    assert_eq!(Document::parse("\n\n").to_org(), "\n\n");
}

#[test]
fn parses_heading_structure() {
    let document = Document::parse(&fixture());
    assert_eq!(document.headings.len(), 5);

    let skeleton = &document.headings[0];
    assert_eq!(skeleton.level, 1);
    assert_eq!(skeleton.keyword.as_deref(), Some("TODO"));
    assert_eq!(skeleton.title, "Ship the walking skeleton");
    assert_eq!(skeleton.tags, ["work", "phase0"]);
    assert_eq!(
        skeleton.planning.scheduled.as_ref().unwrap().date,
        date(2026, 11, 9)
    );
    assert_eq!(
        skeleton.planning.deadline.as_ref().unwrap().time,
        Some(ClockTime::new(17, 0).unwrap())
    );
    assert_eq!(
        skeleton.properties.get("ID").map(String::as_str),
        Some("6f1b2c")
    );
    assert_eq!(
        skeleton.properties.get("OWNER").map(String::as_str),
        Some("someone")
    );

    let wire = &document.headings[1];
    assert_eq!(wire.level, 2);
    assert_eq!(wire.keyword.as_deref(), Some("NEXT"));
    assert_eq!(wire.tags, ["sync"]);
    let range = &wire.planning.scheduled.as_ref().unwrap().end;
    assert_eq!(
        range,
        &Some(TimestampEnd::Time(ClockTime::new(11, 0).unwrap()))
    );

    let demo = &document.headings[3];
    let scheduled = demo.planning.scheduled.as_ref().unwrap();
    assert_eq!(scheduled.repeater.unwrap().to_string(), "+1w");
    assert_eq!(scheduled.warning.unwrap().to_string(), "-1d");
    let deadline = demo.planning.deadline.as_ref();
    assert!(deadline.is_none());
}

#[test]
fn parses_todo_states_and_priority() {
    let keywords = TodoKeywords::default();
    let document = Document::parse(&fixture());
    assert_eq!(
        document.headings[0].todo_state(&keywords),
        Some(TodoState::Open)
    );
    assert_eq!(
        document.headings[2].todo_state(&keywords),
        Some(TodoState::Done)
    );
    assert_eq!(
        document.headings[4].todo_state(&keywords),
        Some(TodoState::Cancelled)
    );
    assert!(document.headings[2].is_closed(&keywords));
    assert!(document.headings[1].is_open(&keywords));

    let keywords = TodoKeywords {
        open: vec!["WAITING".to_owned()],
        done: vec!["DONE".to_owned()],
    };
    let custom = Document::parse_with("* WAITING [#A] Review\n", &keywords);
    assert_eq!(custom.headings[0].keyword.as_deref(), Some("WAITING"));
    assert_eq!(custom.headings[0].priority, Some('A'));
    assert_eq!(custom.headings[0].title, "Review");
    assert_eq!(
        custom.headings[0].todo_state(&keywords),
        Some(TodoState::Open)
    );
}

#[test]
fn parses_links_inside_heading_content() {
    let document = Document::parse(&fixture());
    let links = document.headings[1].links();
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].target, "https://example.com/spec");
    assert_eq!(links[0].description.as_deref(), Some("the sync spec"));
    assert_eq!(links[1].target, "file:notes/agenda.org");
    assert_eq!(document.links().len(), 2);
}

#[test]
fn canonical_projection_is_stable_and_preserves_semantics() {
    let source = fixture();
    let parsed = Document::parse(&source);
    let canonical = parsed.canonical_org();
    let reparsed = Document::parse(&canonical);

    assert_eq!(reparsed.canonical_org(), canonical);
    assert!(parsed.semantic_eq(&reparsed));
}

#[test]
fn canonical_projection_keeps_blank_line_separators() {
    let source = "* one\n\n* two\nbody\n\n\n** child\n";
    let document = Document::parse(source);
    assert_eq!(document.canonical_org(), source);

    // Same shapes without the final newline: the separator before the end of
    // the file is zero blank lines, not one.
    let source = "* one\n\n* two\nbody\n\n\n** child";
    let document = Document::parse(source);
    assert_eq!(document.to_org(), source);
    assert_eq!(document.canonical_org(), source);
}

#[test]
fn canonical_projection_rebuilds_supported_constructs() {
    let source = "* TODO [#B] Title :a:b:\nSCHEDULED: <2026-11-09 Mon> DEADLINE: <2026-11-10 Tue>\n:PROPERTIES:\n:ID: x1\n:END:\nbody\n";
    let document = Document::parse(source);
    let canonical = document.canonical_org();
    assert!(canonical.contains("* TODO [#B] Title :a:b:"));
    assert!(canonical.contains("SCHEDULED: <2026-11-09 Mon> DEADLINE: <2026-11-10 Tue>"));
    assert!(canonical.contains(":PROPERTIES:\n:ID: x1\n:END:"));
    assert!(Document::parse(&canonical).semantic_eq(&document));
}

#[test]
fn crlf_is_normalized_and_reported() {
    let document = Document::parse("intro\r\n* TODO one\r\nbody\r\n");
    assert_eq!(document.to_org(), "intro\n* TODO one\nbody\n");
    assert_eq!(document.headings.len(), 1);
    assert!(
        document
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "crlf_normalized")
    );
}

#[test]
fn malformed_planning_is_reported_but_content_is_kept() {
    let source = "* TODO broken\nSCHEDULED: <2026-02-30 Mon>\nbody\n";
    let document = Document::parse(source);
    let heading = &document.headings[0];
    assert!(heading.planning.scheduled.is_none());
    assert_eq!(heading.content, "SCHEDULED: <2026-02-30 Mon>\nbody");
    assert!(
        document
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "invalid_timestamp")
    );
    assert_eq!(document.to_org(), source);
}

#[test]
fn unterminated_property_drawer_is_kept_in_content() {
    let source = "* TODO item\n:PROPERTIES:\n:ID: abc\nbody\n";
    let document = Document::parse(source);
    let heading = &document.headings[0];
    assert!(heading.properties.is_empty());
    assert!(heading.content.starts_with(":PROPERTIES:"));
    assert!(
        document
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "unterminated_properties")
    );
}

#[test]
fn timestamps_parse_and_format() {
    let active: Timestamp = "<2026-11-03 Tue>".parse().unwrap();
    assert_eq!(active.kind, TimestampKind::Active);
    assert_eq!(active.date, date(2026, 11, 3));
    assert_eq!(active.date.weekday(), Weekday::Tue);
    assert_eq!(active.to_string(), "<2026-11-03 Tue>");

    let inactive: Timestamp = "[2026-11-03 Tue 14:30]".parse().unwrap();
    assert_eq!(inactive.kind, TimestampKind::Inactive);
    assert_eq!(inactive.time, Some(ClockTime::new(14, 30).unwrap()));
    assert_eq!(inactive.to_string(), "[2026-11-03 Tue 14:30]");

    let time_range: Timestamp = "<2026-11-03 Tue 09:30-11:00>".parse().unwrap();
    assert_eq!(
        time_range.end,
        Some(TimestampEnd::Time(ClockTime::new(11, 0).unwrap()))
    );
    assert_eq!(time_range.to_string(), "<2026-11-03 Tue 09:30-11:00>");

    let date_range: Timestamp = "<2026-11-03 Tue>--<2026-11-05 Thu>".parse().unwrap();
    assert_eq!(
        date_range.end,
        Some(TimestampEnd::Date {
            kind: TimestampKind::Active,
            date: date(2026, 11, 5),
            time: None,
        })
    );
    assert_eq!(date_range.to_string(), "<2026-11-03 Tue>--<2026-11-05 Thu>");

    let repeated: Timestamp = "<2026-11-03 Tue +1w -2d>".parse().unwrap();
    assert_eq!(repeated.repeater.unwrap().to_string(), "+1w");
    assert_eq!(repeated.warning.unwrap().to_string(), "-2d");
    assert_eq!(repeated.to_string(), "<2026-11-03 Tue +1w -2d>");

    let catch_up: Timestamp = "<2026-11-03 Tue ++2d>".parse().unwrap();
    assert_eq!(catch_up.repeater.unwrap().to_string(), "++2d");

    let restart: Timestamp = "<2026-11-03 Tue .+3w>".parse().unwrap();
    assert_eq!(restart.repeater.unwrap().to_string(), ".+3w");
}

#[test]
fn timestamp_parser_rejects_invalid_values() {
    assert!("<2026-02-29 Mon>".parse::<Timestamp>().is_err());
    assert!("<2026-13-01 Thu>".parse::<Timestamp>().is_err());
    assert!("<2026-11-03 Tue 25:00>".parse::<Timestamp>().is_err());
    assert!("<2026-11-03 Funday>".parse::<Timestamp>().is_err());
    assert!("<2026-11-03 Tue +0d>".parse::<Timestamp>().is_err());
    assert!("<2026-11-03 Tue> trailing".parse::<Timestamp>().is_err());
}

#[test]
fn scans_only_valid_timestamps() {
    let text = "note [fn:1] and [[link]] then <2026-11-03 Tue> and [2026-11-04 Wed]";
    let found = scan_timestamps(text);
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].1.date, date(2026, 11, 3));
    assert_eq!(found[1].1.kind, TimestampKind::Inactive);
}

#[test]
fn date_arithmetic_and_weekdays() {
    assert_eq!(date(1970, 1, 1).weekday(), Weekday::Thu);
    assert_eq!(date(2000, 2, 29).weekday(), Weekday::Tue);
    assert_eq!(date(2026, 11, 3).weekday(), Weekday::Tue);
    assert_eq!(date(2024, 2, 28).add_days(1), date(2024, 2, 29));
    assert_eq!(date(2026, 2, 28).add_days(1), date(2026, 3, 1));
    assert_eq!(date(2026, 11, 3).days_until(date(2026, 11, 10)), 7);
    assert_eq!(
        Date::from_epoch_day(date(2026, 11, 3).to_epoch_day()),
        date(2026, 11, 3)
    );
    assert!(Date::new(2026, 2, 29).is_err());
    assert!(Date::new(2024, 2, 29).is_ok());
}

fn date(year: i32, month: u8, day: u8) -> Date {
    Date::new(year, month, day).unwrap()
}

#[test]
fn heading_lines_inside_a_source_block_become_body_content() {
    let source = "* One\nbefore\n#+begin_src bash\n* Inside\nls -al\n#+end_src\nafter\n* Two\n";
    let document = Document::parse(source);
    assert_eq!(document.headings.len(), 2);
    assert_eq!(document.headings[0].title, "One");
    assert_eq!(
        document.headings[0].content,
        "before\n#+begin_src bash\n* Inside\nls -al\n#+end_src\nafter"
    );
    assert_eq!(document.headings[1].title, "Two");
    assert_eq!(document.to_org(), source);
    assert_eq!(document.canonical_org(), source);
}

#[test]
fn heading_lines_inside_uppercase_and_other_block_types_are_body_too() {
    let source = "* A\n#+BEGIN_EXAMPLE\n* One\nin example\n#+END_EXAMPLE\n* B\n#+begin_src text\n** Deep\nx\n#+END_SRC\nafter\n";
    let document = Document::parse(source);
    assert_eq!(
        document
            .headings
            .iter()
            .map(|h| h.title.as_str())
            .collect::<Vec<_>>(),
        ["A", "B"]
    );
    assert!(
        document.diagnostics.is_empty(),
        "unexpected diagnostics: {:?}",
        document.diagnostics
    );
    assert_eq!(document.to_org(), source);
}

#[test]
fn an_indented_block_like_the_rough_notes_is_recognised() {
    let source = "* Run this\n  #+begin_src bash\n* Inside\n  ls -al\n  #+end_src\n";
    let document = Document::parse(source);
    assert_eq!(document.headings.len(), 1);
    assert_eq!(
        document.headings[0].content,
        "  #+begin_src bash\n* Inside\n  ls -al\n  #+end_src"
    );
    assert!(document.diagnostics.is_empty());
    assert_eq!(document.to_org(), source);
}

#[test]
fn a_block_in_the_preamble_stays_in_the_preamble() {
    let source = "#+begin_src org\n* Pseudo\n#+end_src\n* Real\n";
    let document = Document::parse(source);
    assert_eq!(document.headings.len(), 1);
    assert_eq!(
        document.preamble,
        ["#+begin_src org", "* Pseudo", "#+end_src"]
    );
    assert_eq!(document.to_org(), source);
}

#[test]
fn a_nested_end_quote_closes_a_src_block_early() {
    let source = "* One\nbefore\n#+BEGIN_SRC org\n#+BEGIN_QUOTE\nnote\n#+END_QUOTE\n* Pseudo heading\nstill block body\n#+END_SRC\nafter\n* Real\n";
    let document = Document::parse(source);
    assert_eq!(document.headings.len(), 3);
    assert_eq!(document.headings[0].title, "One");
    assert_eq!(
        document.headings[0].content,
        "before\n#+BEGIN_SRC org\n#+BEGIN_QUOTE\nnote\n#+END_QUOTE"
    );
    assert_eq!(document.headings[1].title, "Pseudo heading");
    assert_eq!(
        document.headings[1].content,
        "still block body\n#+END_SRC\nafter"
    );
    assert!(
        document
            .diagnostics
            .iter()
            .any(|d| d.code == "block_end_mismatch"
                && d.line == 6
                && d.message.contains("#+end_quote")
                && d.message.contains("#+begin_src"))
    );
    assert_eq!(document.diagnostics.len(), 1);
    assert_eq!(document.to_org(), source);
    assert_eq!(document.canonical_org(), source);
}

#[test]
fn editing_another_heading_leaves_block_bytes_untouched() {
    let source = "* One\n#+BEGIN_SRC bash\n* Not a heading\nx+y\n#+END_SRC\n* Two\n  old\n";
    let mut document = Document::parse(source);
    document.headings[1].title = "Renamed".to_owned();
    let rendered = document.canonical_org();
    assert_eq!(
        rendered
            .split_once("#+BEGIN_SRC")
            .unwrap()
            .1
            .split_once("#+END_SRC")
            .unwrap()
            .0,
        " bash\n* Not a heading\nx+y\n"
    );
    assert!(rendered.contains("* Renamed\n  old"));
}

#[test]
fn an_unterminated_block_reports_and_keeps_the_content() {
    let source = "* One\n#+begin_src bash\n* Inside\nnever closed\n";
    let document = Document::parse(source);
    assert_eq!(document.headings.len(), 1);
    assert_eq!(
        document.headings[0].content,
        "#+begin_src bash\n* Inside\nnever closed"
    );
    assert_eq!(document.to_org(), source);
    assert!(
        document
            .diagnostics
            .iter()
            .any(|d| d.code == "unterminated_block"
                && d.line == 2
                && d.message.contains("#+begin_src")
                && d.message.contains("no `#+end_` line"))
    );
}

#[test]
fn a_mismatched_block_end_is_reported_but_content_is_kept() {
    let source = "* One\n#+BEGIN_SRC bash\nls\n#+END_QUOTE\nafter\n";
    let document = Document::parse(source);
    assert!(
        document
            .diagnostics
            .iter()
            .any(|d| d.code == "block_end_mismatch")
    );
    assert_eq!(document.to_org(), source);
    assert_eq!(
        document.headings[0].content,
        "#+BEGIN_SRC bash\nls\n#+END_QUOTE\nafter"
    );
}
