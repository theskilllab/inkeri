//! Pages, and what the index answers about them.

use std::path::PathBuf;

use inkeri_store::{AgendaQuery, LinkResolution, PageKind, PageStore};

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("inkeri-store-{label}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn pages_are_made_edited_renamed_and_deleted() {
    let store = PageStore::open_in_memory().unwrap();
    let page = store
        .create_page("#+TITLE: Alpha\n#+FOLDER: Work\n* One\n", 10)
        .unwrap();
    store.create_page("no title\n", 20).unwrap();

    let listed = store.list_pages().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(
        (listed[0].title.as_str(), listed[0].kind),
        ("Untitled", PageKind::Page)
    );
    assert_eq!(listed[1].folder.as_deref(), Some("Work"));

    let saved = store
        .save_page(&page.note_id, "#+TITLE: Beta\n", 30)
        .unwrap();
    assert_eq!(saved.title, "Beta");
    assert_eq!(
        store.list_pages().unwrap()[0].title,
        "Beta",
        "the newest edit comes first"
    );
    assert_eq!(store.list_pages().unwrap()[0].created_at, 10);
    let renamed = store.rename_page(&page.note_id, "Gamma", 40).unwrap();
    assert_eq!(renamed.source, "#+TITLE: Gamma\n");

    store.delete_page(&page.note_id).unwrap();
    store.delete_page(&page.note_id).unwrap();
    assert_eq!(store.open_page(&page.note_id).unwrap(), None);
    assert!(store.search("gamma", None).unwrap().is_empty());
    assert!(store.save_page(&page.note_id, "x", 50).is_err());
    assert!(store.rename_page(&page.note_id, "x", 50).is_err());
}

#[test]
fn a_journal_day_has_one_page() {
    let store = PageStore::open_in_memory().unwrap();
    assert_eq!(store.journal_page("2026-12-16").unwrap(), None);
    assert!(
        store.list_pages().unwrap().is_empty(),
        "looking at a day makes nothing"
    );

    let first = store
        .create_journal("2026-12-16", "#+TITLE: 2026-12-16\n* Morning\n", 10)
        .unwrap();
    let second = store
        .create_journal("2026-12-16", "#+TITLE: 2026-12-16\n* Evening\n", 20)
        .unwrap();
    assert_eq!(first, second, "a day that exists is not overwritten");
    assert_eq!(store.journal_page("2026-12-16").unwrap(), Some(second));
    let listed = store.list_pages().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].kind, PageKind::Journal);
    assert_eq!(listed[0].journal_date.as_deref(), Some("2026-12-16"));

    for wrong in ["", "yesterday", "2026-13-01", "2026-02-30"] {
        let error = store.create_journal(wrong, "x", 30).unwrap_err();
        assert!(error.to_string().starts_with("not a date"), "{error}");
    }
}

#[test]
fn pages_are_there_when_the_file_is_opened_again() {
    let path = temp_dir("again").join("local.sqlite3");
    let page = PageStore::open(&path)
        .unwrap()
        .create_page("#+TITLE: Kept\n", 1)
        .unwrap();
    let store = PageStore::open(&path).unwrap();
    assert_eq!(store.open_page(&page.note_id).unwrap(), Some(page));
    assert_eq!(store.search("kept", None).unwrap().len(), 1);
}

#[test]
fn a_store_from_before_the_layout_had_a_version_keeps_its_pages() {
    let path = temp_dir("earlier").join("local.sqlite3");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(include_str!("fixtures/earlier-store.sql"))
        .unwrap();

    // Twice: the second time there is nothing left to take over.
    for _ in 0..2 {
        let store = PageStore::open(&path).unwrap();
        let listed = store.list_pages().unwrap();
        let found: Vec<_> = listed
            .iter()
            .map(|page| {
                (
                    page.title.as_str(),
                    page.kind,
                    page.created_at,
                    page.updated_at,
                )
            })
            .collect();
        assert_eq!(
            found,
            vec![
                ("First note", PageKind::Page, 100, 400),
                ("2026-12-16", PageKind::Journal, 300, 300),
                ("Kitchen", PageKind::Page, 200, 200),
            ]
        );
        // Ids stay: paired devices know the pages by them.
        assert_eq!(listed[0].note_id, "88277a4b-971f-464e-9362-f92c8f1e56bf");
        assert_eq!(
            store.open_page(&listed[0].note_id).unwrap().unwrap().source,
            "#+TITLE: First note\n\nEdited later\n"
        );
        assert_eq!(
            store.journal_page("2026-12-16").unwrap().unwrap().note_id,
            listed[1].note_id
        );
        assert_eq!(store.search("beans", None).unwrap().len(), 1);
        assert_eq!(store.backlinks(&listed[2].note_id).unwrap().len(), 1);
    }
    let left: i64 = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row(
            "select count(*) from sqlite_master where name in \
             ('notes', 'queued_writes', 'conflicts', 'page_creates', 'meta')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn a_store_with_the_first_layout_keeps_its_pages_and_gets_a_new_index() {
    let path = temp_dir("layout-1").join("local.sqlite3");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(include_str!("fixtures/layout-1.sql"))
        .unwrap();

    for _ in 0..2 {
        let store = PageStore::open(&path).unwrap();
        let listed = store.list_pages().unwrap();
        let titles: Vec<_> = listed
            .iter()
            .map(|page| (page.title.as_str(), page.kind, page.created_at))
            .collect();
        assert_eq!(
            titles,
            vec![
                ("Beds", PageKind::Page, 100),
                ("2026-12-16", PageKind::Journal, 300),
            ]
        );
        assert_eq!(
            store.open_page(&listed[0].note_id).unwrap().unwrap().source,
            "#+TITLE: Beds\n* Sowing\nOn <2026-12-20 Sun> we sow.\n"
        );
        let kinds: Vec<_> = store
            .agenda(&AgendaQuery::default())
            .unwrap()
            .into_iter()
            .map(|item| (item.date, item.kind))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("2026-12-18".to_owned(), "scheduled".to_owned()),
                ("2026-12-20".to_owned(), "timestamp".to_owned()),
            ]
        );
    }
    // The triggers are there once: an edit is seen.
    let store = PageStore::open(&path).unwrap();
    let id = "11111111-1111-4111-8111-111111111111";
    store.save_page(id, "#+TITLE: Beds\n", 500).unwrap();
    assert_eq!(store.agenda(&AgendaQuery::default()).unwrap().len(), 1);
}

#[test]
fn dates_in_the_text_are_in_the_agenda_from_today_on() {
    let store = PageStore::open_in_memory().unwrap();
    store
        .create_page(
            "Before any heading <2026-12-20 Sun>\n\
             * Dentist <2026-12-18 Fri 09:30>\n\
             * Trip\n- leave <2026-12-30 Wed>--<2027-01-02 Sat>\n\
             * Choir\nEvery week <2026-12-03 Thu +1w>, not [2026-12-19 Sat]\n\
             * Past <2026-12-01 Tue>\n\
             * DONE Over <2026-12-19 Sat>\n",
            1,
        )
        .unwrap();
    let list = |query: &AgendaQuery| -> Vec<String> {
        store
            .agenda(query)
            .unwrap()
            .into_iter()
            .map(|item| {
                assert_eq!((item.kind.as_str(), item.stamp), ("timestamp", Some(0)));
                format!("{} {}", item.date, item.title.split(' ').next().unwrap())
            })
            .collect()
    };
    let day = |day: &str| Some(day.to_owned());
    // Once each, as the agenda page asks. Not the one in the past, but as in
    // org the one whose heading is done.
    assert_eq!(
        list(&AgendaQuery {
            today: day("2026-12-17"),
            collapse: true,
            ..AgendaQuery::default()
        }),
        vec![
            "2026-12-17 Choir",
            "2026-12-18 Dentist",
            "2026-12-19 Over",
            "2026-12-30 Trip",
        ]
    );
    // Every day of a range that is under way.
    assert_eq!(
        list(&AgendaQuery {
            from: day("2026-12-31"),
            to: day("2027-01-07"),
            ..AgendaQuery::default()
        }),
        vec![
            "2026-12-31 Trip",
            "2026-12-31 Choir",
            "2027-01-01 Trip",
            "2027-01-02 Trip",
            "2027-01-07 Choir",
        ]
    );
}

#[test]
fn a_store_from_a_newer_version_is_left_alone() {
    let path = temp_dir("newer").join("local.sqlite3");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("create table notes (body text); pragma user_version = 99;")
        .unwrap();
    let error = PageStore::open(&path).err().unwrap();
    assert!(error.to_string().contains("newer version"), "{error}");
    conn.execute_batch("select body from notes").unwrap();
}

/// A small deterministic generator, so the property test needs no crate.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[(self.next() as usize) % items.len()]
    }
}

fn random_source(rng: &mut Lcg) -> String {
    let mut text = String::new();
    if rng.next().is_multiple_of(3) {
        text.push_str(&format!(
            "#+TITLE: {}\n",
            rng.pick(&["Alpha", "beta", "Gamma ß"])
        ));
    }
    if rng.next().is_multiple_of(5) {
        text.push_str(":PROPERTIES:\n:ID: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n:END:\n");
    }
    for _ in 0..(rng.next() % 4) {
        text.push_str(rng.pick(&[
            "plain line\n",
            "see [[Alpha]] and [[id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa][a]]\n",
            "[[https://example.com][web]]\n",
            "",
        ]));
    }
    for _ in 0..(rng.next() % 4) {
        text.push_str(rng.pick(&[
            "* TODO Plan :work:\n",
            "* DONE Shipped\n",
            "** Sub heading [[beta]]\n",
            "* Notes\n",
        ]));
        text.push_str(rng.pick(&[
            "",
            "SCHEDULED: <2026-11-10 Tue 09:30>\n",
            "DEADLINE: <2026-12-01 Tue>\n",
            "some body words\n",
            "at <2026-11-14 Sat 10:00 +1w> and <2026-11-20 Fri>--<2026-11-22 Sun>\n",
            ":PROPERTIES:\n:ID: bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb\n:END:\n",
        ]));
    }
    text
}

#[test]
fn dropping_and_rebuilding_the_index_equals_the_incremental_drain() {
    for seed in 1..=40u64 {
        let mut rng = Lcg(seed);
        let store = PageStore::open_in_memory().unwrap();
        let mut ids: Vec<String> = Vec::new();
        for step in 0..30 {
            match rng.next() % 5 {
                0 | 1 => ids.push(
                    store
                        .create_page(&random_source(&mut rng), step)
                        .unwrap()
                        .note_id,
                ),
                2 | 3 if !ids.is_empty() => {
                    let id = ids[(rng.next() as usize) % ids.len()].clone();
                    store
                        .save_page(&id, &random_source(&mut rng), step)
                        .unwrap();
                }
                _ if !ids.is_empty() => {
                    let id = ids.remove((rng.next() as usize) % ids.len());
                    store.delete_page(&id).unwrap();
                }
                _ => {}
            }
            // Drain at irregular points so batches of every size occur.
            if rng.next().is_multiple_of(3) {
                store.list_pages().unwrap();
            }
        }
        let incremental = store.index_dump().unwrap();
        store.drop_index().unwrap();
        let rebuilt = store.index_dump().unwrap();
        assert_eq!(incremental, rebuilt, "seed {seed}");
    }
}

const AGENDA_PAGE: &str = "#+TITLE: Work\n\
* TODO Write report :work:\nSCHEDULED: <2026-11-10 Tue 09:30>\n\
* TODO Pay invoice\nDEADLINE: <2026-11-12 Thu>\n\
* DONE Old task\nSCHEDULED: <2026-11-09 Mon>\n\
* TODO Someday\n";

#[test]
fn agenda_and_todos_are_computed_locally_and_show_edits_at_once() {
    let store = PageStore::open_in_memory().unwrap();
    let id = store.create_page(AGENDA_PAGE, 1).unwrap().note_id;

    let all = store.agenda(&AgendaQuery::default()).unwrap();
    let dates: Vec<_> = all
        .iter()
        .map(|item| (item.date.as_str(), item.kind.as_str()))
        .collect();
    assert_eq!(
        dates,
        vec![("2026-11-10", "scheduled"), ("2026-11-12", "deadline")]
    );
    assert_eq!(all[0].title, "Write report");
    assert_eq!(all[0].time.as_deref(), Some("09:30"));
    assert_eq!(all[0].tags, vec!["work"]);
    assert_eq!(all[0].note_title, "Work");

    let with_closed = store
        .agenda(&AgendaQuery {
            include_closed: true,
            ..AgendaQuery::default()
        })
        .unwrap();
    assert_eq!(with_closed.len(), 3);
    let ranged = store
        .agenda(&AgendaQuery {
            from: Some("2026-11-11".to_owned()),
            to: Some("2026-11-30".to_owned()),
            ..AgendaQuery::default()
        })
        .unwrap();
    assert_eq!(ranged.len(), 1);

    let todos: Vec<_> = store
        .open_todos(None, Some(10))
        .unwrap()
        .into_iter()
        .map(|t| t.title)
        .collect();
    assert_eq!(todos, vec!["Write report", "Pay invoice", "Someday"]);

    // An edit is in the index at once.
    store
        .save_page(&id, &AGENDA_PAGE.replace("TODO Someday", "DONE Someday"), 2)
        .unwrap();
    assert_eq!(store.open_todos(None, Some(10)).unwrap().len(), 2);
}

const REPEAT_PAGE: &str = "#+TITLE: Habits\n\
* TODO Water the plants\nSCHEDULED: <2026-11-02 Mon +1w>\n\
* DONE Old task\nCLOSED: [2026-11-08 Sun 10:00]\n\
* TODO Later one\nDEADLINE: <2026-11-20 Fri>\n";

#[test]
fn agenda_expands_repeaters_from_today_and_lists_recently_done() {
    let store = PageStore::open_in_memory().unwrap();
    store.create_page(REPEAT_PAGE, 1).unwrap();

    // The anchor is in the past; the agenda starts at the next occurrence.
    let upcoming = store
        .agenda(&AgendaQuery {
            from: Some("2026-11-11".to_owned()),
            to: Some("2026-11-30".to_owned()),
            today: Some("2026-11-11".to_owned()),
            ..AgendaQuery::default()
        })
        .unwrap();
    let repeats: Vec<_> = upcoming
        .iter()
        .filter(|item| item.title == "Water the plants")
        .map(|item| item.date.as_str())
        .collect();
    assert_eq!(repeats, vec!["2026-11-16", "2026-11-23", "2026-11-30"]);
    assert!(upcoming.iter().any(|item| item.date == "2026-11-20"));

    // The to-do list reports the next occurrence, never the stale anchor.
    let todos: Vec<_> = store.open_todos(Some("2026-11-11"), Some(10)).unwrap();
    assert_eq!(todos[0].title, "Water the plants");
    assert_eq!(todos[0].date, "2026-11-16");
    assert_eq!(todos[0].repeat.as_deref(), Some("+1w"));
    assert_eq!(todos[1].title, "Later one");

    // Recently done is newest CLOSED first and never lists CANCELLED.
    let done = store.recently_done(Some(8)).unwrap();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].title, "Old task");
    assert_eq!(done[0].state.as_deref(), Some("done"));
    assert_eq!(done[0].closed_date.as_deref(), Some("2026-11-08"));
    assert_eq!(done[0].closed_time.as_deref(), Some("10:00"));
}

#[test]
fn search_finds_titles_and_headings_and_treats_the_query_as_words() {
    let store = PageStore::open_in_memory().unwrap();
    let report = store
        .create_page(
            "#+TITLE: Quarterly planning\n* Budget review\nnumbers and forecasts\n",
            1,
        )
        .unwrap()
        .note_id;
    store
        .create_page("#+TITLE: Groceries\n* Fruit\napples\n", 2)
        .unwrap();

    let hits = store.search("forecast", Some(10)).unwrap();
    assert_eq!(hits.len(), 1, "prefix match on the heading text");
    assert_eq!(hits[0].note_id, report);
    assert_eq!(hits[0].heading_title.as_deref(), Some("Budget review"));
    assert!(
        hits[0].snippet.contains("[forecasts]"),
        "{}",
        hits[0].snippet
    );

    assert_eq!(
        store.search("quarterly", Some(10)).unwrap()[0].heading_pos,
        None
    );
    assert!(store.search("zzz", Some(10)).unwrap().is_empty());
    // FTS syntax characters in the query are plain text, not an error.
    for query in [
        "\"",
        "apples AND",
        "a OR (",
        "col:umn",
        "*",
        "NEAR(",
        "-fruit",
        "",
    ] {
        store
            .search(query, Some(10))
            .unwrap_or_else(|error| panic!("{query:?}: {error}"));
    }
}

#[test]
fn links_resolve_at_query_time_by_id_title_and_survive_a_rename() {
    let store = PageStore::open_in_memory().unwrap();
    let target = store
        .create_page("#+TITLE: Meeting notes\n", 1)
        .unwrap()
        .note_id;
    let id_link = format!("[[id:{target}][Meeting notes]]");
    let by_id = store
        .create_page(&format!("#+TITLE: Hub\n* Planning\nsee {id_link}\n"), 2)
        .unwrap()
        .note_id;
    let by_title = store
        .create_page("#+TITLE: Diary\n* Today\nmet in [[meeting NOTES]]\n", 3)
        .unwrap()
        .note_id;

    assert_eq!(
        store.resolve_link(&format!("id:{target}")).unwrap(),
        LinkResolution::Page {
            note_id: target.clone(),
            heading_pos: None,
            ambiguous: false
        }
    );
    let backlinks = store.backlinks(&target).unwrap();
    let sources: Vec<_> = backlinks
        .iter()
        .map(|b| (b.note_id.as_str(), b.heading_title.as_deref()))
        .collect();
    assert_eq!(
        sources,
        vec![
            (by_id.as_str(), Some("Planning")),
            (by_title.as_str(), Some("Today"))
        ]
    );

    // A rename: the id link still resolves, the bare title link goes missing.
    store.rename_page(&target, "Standup notes", 4).unwrap();
    let after = store.backlinks(&target).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].note_id, by_id);
    assert_eq!(
        store.resolve_link("meeting notes").unwrap(),
        LinkResolution::Missing
    );
    // Not page links.
    assert_eq!(
        store.resolve_link("https://x.y").unwrap(),
        LinkResolution::NotAPage
    );
    assert_eq!(
        store.resolve_link("file:a.org").unwrap(),
        LinkResolution::NotAPage
    );
}

#[test]
fn ambiguous_ids_and_titles_resolve_to_a_preferred_page_and_say_so() {
    let store = PageStore::open_in_memory().unwrap();

    // Two pages with the same title: the oldest wins, flagged ambiguous.
    let old = store.create_page("#+TITLE: Same\n", 10).unwrap().note_id;
    let _new = store.create_page("#+TITLE: Same\n", 20).unwrap().note_id;
    assert_eq!(
        store.resolve_link("same").unwrap(),
        LinkResolution::Page {
            note_id: old.clone(),
            heading_pos: None,
            ambiguous: true
        }
    );

    // Two pages claim one :ID:. The page whose note id equals it wins; with no
    // such page, the oldest does.
    let claimed = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let first = store
        .create_page(
            &format!(":PROPERTIES:\n:ID: {claimed}\n:END:\n#+TITLE: First\n"),
            5,
        )
        .unwrap()
        .note_id;
    let _second = store
        .create_page(
            &format!(":PROPERTIES:\n:ID: {claimed}\n:END:\n#+TITLE: Second\n"),
            6,
        )
        .unwrap()
        .note_id;
    assert_eq!(
        store.resolve_link(&format!("id:{claimed}")).unwrap(),
        LinkResolution::Page {
            note_id: first,
            heading_pos: None,
            ambiguous: true
        }
    );
    // A heading :ID: resolves to the heading.
    let heading_id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    let holder = store
        .create_page(
            &format!("* Anchor\n:PROPERTIES:\n:ID: {heading_id}\n:END:\n"),
            7,
        )
        .unwrap()
        .note_id;
    assert_eq!(
        store.resolve_link(&format!("id:{heading_id}")).unwrap(),
        LinkResolution::Page {
            note_id: holder,
            heading_pos: Some(0),
            ambiguous: false
        }
    );
}
