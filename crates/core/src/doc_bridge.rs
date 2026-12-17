//! JSON for the continuous editor's `doc_*` bridge ops.
//!
//! Nodes cross the bridge in the editor's own document JSON, so the
//! TypeScript side builds editor nodes straight from a response and sends
//! back `node.toJSON()` unchanged:
//!
//! ```json
//! { "type": "heading",
//!   "attrs": { "level": 2, "keyword": "TODO", "priority": null,
//!              "tags": ["work"], "pre": "** TODO ", "post": " :work:" },
//!   "content": [{ "type": "text", "text": "Ship",
//!                 "marks": [{ "type": "bold", "attrs": { "n": null } }] }] }
//! ```
//!
//! | Op | Request | Response |
//! | --- | --- | --- |
//! | `doc_parse` | `source` | `nodes`, `eol` |
//! | `doc_edit` | `source`, `keep_prefix`, `keep_suffix`, `nodes`, `carets` | `source`, `prefix`, `suffix`, `nodes`, `carets` |
//! | `doc_diff` | `source`, `next` | `prefix`, `suffix`, `nodes` |
//! | `doc_places` | `source`, `offsets`, `carets` | `carets` at the offsets, and `offsets` of the carets |
//!
//! A timestamp in a line's text is a node of its own, `stamp`. Its `src` is
//! the text as written; the rest of its attributes say what to show and are
//! not read back.
//!
//! Caret offsets are UTF-16 code units into a node's content, where a `stamp`
//! counts as one: what the editor counts in. Offsets into the source are UTF-16
//! code units as well.

use serde_json::{Map, Value, json};

use crate::org::{
    Atom, Caret, DocNode, RawRole, Run, Timestamp, TimestampEnd, TimestampKind, TodoKeywords,
    apply_window, caret_at, caret_position, diff_docs, parse_doc, scan_timestamps,
};

const MARK_NAMES: [&str; 4] = ["bold", "italic", "underline", "strike"];

pub(crate) fn handle(op: &str, request: &Value) -> Result<Value, String> {
    let keywords = keywords_of(request);
    let source = text(request, "source");
    match op {
        "doc_parse" => {
            let view = parse_doc(source, &keywords);
            Ok(json!({
                "ok": true,
                "nodes": view.nodes.iter().map(node_json).collect::<Vec<_>>(),
                "eol": view.eol,
            }))
        }
        "doc_edit" => {
            let sent = request
                .get("nodes")
                .and_then(Value::as_array)
                .ok_or("doc_edit requires nodes")?;
            let window = sent.iter().map(node_from).collect::<Result<Vec<_>, _>>()?;
            let carets: Vec<Option<Caret>> = request
                .get("carets")
                .and_then(Value::as_array)
                .map(|carets| {
                    let place = |caret| {
                        let (node, offset) = caret_from(caret)?;
                        let offset = sent
                            .get(node)
                            .map_or(offset, |node| text_offset(node, offset));
                        Some((node, offset))
                    };
                    carets.iter().map(place).collect()
                })
                .unwrap_or_default();
            let change = apply_window(
                source,
                count(request, "keep_prefix"),
                count(request, "keep_suffix"),
                &window,
                &carets,
                &keywords,
            )
            .map_err(|error| error.to_string())?;
            let shown: Vec<Value> = change.nodes.iter().map(node_json).collect();
            // A caret can also be in a line next to the ones that changed.
            let place = |(index, offset): Caret| {
                let offset = match index
                    .checked_sub(change.prefix)
                    .and_then(|at| shown.get(at))
                {
                    Some(node) => shown_offset(node, offset),
                    None => parse_doc(&change.source, &keywords)
                        .nodes
                        .get(index)
                        .map_or(offset, |node| shown_offset(&node_json(node), offset)),
                };
                (index, offset)
            };
            let carets: Vec<Value> = change
                .carets
                .iter()
                .map(|caret| caret_json(&caret.map(place)))
                .collect();
            Ok(json!({
                "ok": true,
                "source": change.source,
                "prefix": change.prefix,
                "suffix": change.suffix,
                "nodes": shown,
                "carets": carets,
            }))
        }
        "doc_diff" => {
            let change = diff_docs(source, text(request, "next"), &keywords);
            Ok(json!({
                "ok": true,
                "prefix": change.prefix,
                "suffix": change.suffix,
                "nodes": change.nodes.iter().map(node_json).collect::<Vec<_>>(),
            }))
        }
        "doc_places" => {
            let view = parse_doc(source, &keywords);
            let list = |name: &str| {
                request
                    .get(name)
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            };
            let carets: Vec<Value> = list("offsets")
                .map(|offset| {
                    let offset = usize::try_from(offset.as_u64()?).ok()?;
                    let (node, inside) = caret_at(&view, source, byte_at(source, offset));
                    Some((node, shown_offset(&node_json(&view.nodes[node]), inside)))
                })
                .map(|caret| caret_json(&caret))
                .collect();
            let in_file = TodoKeywords::from_source(source).unwrap_or_else(|| keywords.clone());
            let offsets: Vec<Option<usize>> = list("carets")
                .map(|caret| {
                    let (node, inside) = caret_from(caret)?;
                    let inside = text_offset(&node_json(view.nodes.get(node)?), inside);
                    let position = caret_position(&view, (node, inside), &in_file)?;
                    Some(source.get(..position)?.encode_utf16().count())
                })
                .collect();
            Ok(json!({ "ok": true, "carets": carets, "offsets": offsets }))
        }
        other => Err(format!("unknown operation {other:?}")),
    }
}

fn keywords_of(request: &Value) -> TodoKeywords {
    let list = |name: &str| -> Option<Vec<String>> {
        Some(
            request
                .get("keywords")?
                .get(name)?
                .as_array()?
                .iter()
                .filter_map(|value| value.as_str().map(str::to_owned))
                .collect(),
        )
    };
    match (list("open"), list("done")) {
        (Some(open), Some(done)) => TodoKeywords { open, done },
        _ => TodoKeywords::default(),
    }
}

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn count(value: &Value, name: &str) -> usize {
    value
        .get(name)
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .unwrap_or_default()
}

/// The byte position of a UTF-16 offset into `text`; the end when past it.
fn byte_at(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (at, character) in text.char_indices() {
        if seen >= units {
            return at;
        }
        seen += character.len_utf16();
    }
    text.len()
}

fn caret_from(value: &Value) -> Option<Caret> {
    Some((
        usize::try_from(value.get("node")?.as_u64()?).ok()?,
        usize::try_from(value.get("offset")?.as_u64()?).ok()?,
    ))
}

fn caret_json(caret: &Option<Caret>) -> Value {
    match caret {
        Some((node, offset)) => json!({ "node": node, "offset": offset }),
        None => Value::Null,
    }
}

/// The text a piece of a line's content stands for: a `stamp` has it in an
/// attribute.
fn source_text(child: &Value) -> &str {
    match text(child, "type") {
        "stamp" => child.get("attrs").map_or("", |attrs| text(attrs, "src")),
        _ => text(child, "text"),
    }
}

/// How long each piece of a line is in its text and in the editor.
fn lengths(node: &Value) -> impl Iterator<Item = (usize, usize)> {
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|child| {
            let long = source_text(child).encode_utf16().count();
            (
                long,
                if text(child, "type") == "stamp" {
                    1
                } else {
                    long
                },
            )
        })
}

/// The editor's offset in a line as an offset in its text.
fn text_offset(node: &Value, offset: usize) -> usize {
    let (mut inside, mut left) = (0, offset);
    for (long, shown) in lengths(node) {
        if left < shown {
            break;
        }
        inside += long;
        left -= shown;
    }
    inside + left
}

/// The other way around. A place inside a stamp is the one after it.
fn shown_offset(node: &Value, offset: usize) -> usize {
    let (mut inside, mut left) = (0, offset);
    for (long, shown) in lengths(node) {
        if left == 0 {
            break;
        }
        if left < long {
            return inside + left.min(shown);
        }
        inside += shown;
        left -= long;
    }
    inside + left
}

fn stamp_json(src: &str, stamp: &Timestamp, marks: &[Value]) -> Value {
    let (end_date, end_time) = match &stamp.end {
        Some(TimestampEnd::Time(time)) => (None, Some(*time)),
        Some(TimestampEnd::Date { date, time, .. }) => (Some(*date), *time),
        None => (None, None),
    };
    let mut value = json!({
        "type": "stamp",
        "attrs": {
            "src": src,
            "active": stamp.kind == TimestampKind::Active,
            "date": stamp.date.to_string(),
            "time": stamp.time.map(|time| time.to_string()),
            "endDate": end_date.map(|date| date.to_string()),
            "endTime": end_time.map(|time| time.to_string()),
            "repeat": stamp.repeater.map(|repeater| repeater.to_string()),
        },
    });
    if !marks.is_empty() {
        value["marks"] = json!(marks);
    }
    value
}

fn text_json(content: &str, marks: &[Value]) -> Value {
    let mut value = json!({ "type": "text", "text": content });
    if !marks.is_empty() {
        value["marks"] = json!(marks);
    }
    value
}

fn run_json(run: &Run) -> Vec<Value> {
    let mut marks = Vec::new();
    for (level, name) in MARK_NAMES.iter().enumerate() {
        let on = [run.bold, run.italic, run.underline, run.strike][level];
        if on {
            let order = run
                .nest
                .iter()
                .position(|entry| usize::from(*entry) == level);
            marks.push(json!({ "type": name, "attrs": { "n": order } }));
        }
    }
    match &run.atom {
        Atom::None => {}
        Atom::Code => marks.push(json!({ "type": "code" })),
        Atom::Verbatim => marks.push(json!({ "type": "verbatim" })),
        Atom::Link { target, bare } => {
            marks.push(json!({ "type": "link", "attrs": { "target": target, "bare": bare } }));
        }
    }
    // What looks like a date in code or a link is not one.
    if run.atom != Atom::None {
        return vec![text_json(&run.text, &marks)];
    }
    let mut pieces = Vec::new();
    let mut done = 0;
    for (start, _) in scan_timestamps(&run.text) {
        let Ok((stamp, length)) = Timestamp::parse_prefix(&run.text[start..]) else {
            continue;
        };
        if start > done {
            pieces.push(text_json(&run.text[done..start], &marks));
        }
        done = start + length;
        pieces.push(stamp_json(&run.text[start..done], &stamp, &marks));
    }
    if done < run.text.len() {
        pieces.push(text_json(&run.text[done..], &marks));
    }
    pieces
}

fn runs_json(runs: &[Run]) -> Vec<Value> {
    runs.iter().flat_map(run_json).collect()
}

fn plain_json(content: &str) -> Vec<Value> {
    if content.is_empty() {
        Vec::new()
    } else {
        vec![json!({ "type": "text", "text": content })]
    }
}

fn with_content(kind: &str, attrs: Value, content: Vec<Value>) -> Value {
    let mut value = Map::new();
    value.insert("type".to_owned(), json!(kind));
    value.insert("attrs".to_owned(), attrs);
    if !content.is_empty() {
        value.insert("content".to_owned(), Value::Array(content));
    }
    Value::Object(value)
}

pub(crate) fn node_json(node: &DocNode) -> Value {
    match node {
        DocNode::Heading {
            level,
            keyword,
            priority,
            tags,
            pre,
            post,
            runs,
        } => with_content(
            "heading",
            json!({
                "level": level,
                "keyword": keyword,
                "priority": priority.map(String::from),
                "tags": tags,
                "pre": pre,
                "post": post,
            }),
            runs_json(runs),
        ),
        DocNode::Planning {
            src,
            scheduled,
            deadline,
            closed,
        } => with_content(
            "planning",
            json!({
                "src": src,
                "scheduled": scheduled,
                "deadline": deadline,
                "closed": closed,
            }),
            Vec::new(),
        ),
        DocNode::Keyword {
            key,
            pre,
            text: value,
        } => with_content(
            "keyword",
            json!({ "key": key, "pre": pre }),
            plain_json(value),
        ),
        DocNode::Item {
            indent,
            bullet,
            checkbox,
            pre,
            runs,
        } => with_content(
            "item",
            json!({
                "indent": indent,
                "bullet": bullet,
                "checkbox": checkbox.map(String::from),
                "pre": pre,
            }),
            runs_json(runs),
        ),
        DocNode::Paragraph { indent, runs } => {
            with_content("paragraph", json!({ "indent": indent }), runs_json(runs))
        }
        DocNode::Block {
            name,
            lang,
            begin,
            end,
            bare,
            text: body,
        } => with_content(
            "region",
            json!({ "name": name, "lang": lang, "begin": begin, "end": end, "bare": bare }),
            plain_json(body),
        ),
        DocNode::Raw { role, text: body } => {
            with_content("raw", json!({ "role": role.name() }), plain_json(body))
        }
    }
}

fn run_from(value: &Value) -> Run {
    let mut run = Run::plain(source_text(value));
    let mut order: Vec<(u64, u8)> = Vec::new();
    for mark in value
        .get("marks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let attrs = mark.get("attrs").unwrap_or(&Value::Null);
        let kind = text(mark, "type");
        if let Some(level) = MARK_NAMES.iter().position(|name| *name == kind) {
            match level {
                0 => run.bold = true,
                1 => run.italic = true,
                2 => run.underline = true,
                _ => run.strike = true,
            }
            if let Some(n) = attrs.get("n").and_then(Value::as_u64) {
                order.push((n, level as u8));
            }
            continue;
        }
        match kind {
            "code" => run.atom = Atom::Code,
            "verbatim" => run.atom = Atom::Verbatim,
            "link" => {
                run.atom = Atom::Link {
                    target: text(attrs, "target").to_owned(),
                    bare: attrs.get("bare").and_then(Value::as_bool).unwrap_or(false),
                };
            }
            _ => {}
        }
    }
    order.sort_unstable();
    run.nest = order.into_iter().map(|(_, level)| level).collect();
    run
}

fn runs_from(node: &Value) -> Vec<Run> {
    let mut runs: Vec<Run> = Vec::new();
    let mut after_stamp = false;
    for child in node
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let run = run_from(child);
        let stamp = text(child, "type") == "stamp";
        // A stamp splits the text it stands in only for the editor.
        match runs.last_mut() {
            Some(last) if (stamp || after_stamp) && last.same_marks(&run) => {
                last.text.push_str(&run.text);
            }
            _ => runs.push(run),
        }
        after_stamp = stamp;
    }
    runs
}

fn plain_from(node: &Value) -> String {
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(source_text)
        .collect()
}

fn first_char(value: &Value, name: &str) -> Option<char> {
    value.get(name)?.as_str()?.chars().next()
}

pub(crate) fn node_from(node: &Value) -> Result<DocNode, String> {
    let attrs = node.get("attrs").unwrap_or(&Value::Null);
    let owned = |name: &str| text(attrs, name).to_owned();
    Ok(match text(node, "type") {
        "heading" => DocNode::Heading {
            level: u8::try_from(count(attrs, "level").clamp(1, 255)).unwrap_or(1),
            keyword: attrs
                .get("keyword")
                .and_then(Value::as_str)
                .filter(|keyword| !keyword.is_empty())
                .map(str::to_owned),
            priority: first_char(attrs, "priority"),
            tags: attrs
                .get("tags")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|tag| tag.as_str().map(str::to_owned))
                .collect(),
            pre: owned("pre"),
            post: owned("post"),
            runs: runs_from(node),
        },
        "planning" => DocNode::Planning {
            src: owned("src"),
            scheduled: None,
            deadline: None,
            closed: None,
        },
        "keyword" => DocNode::Keyword {
            key: owned("key"),
            pre: owned("pre"),
            text: plain_from(node),
        },
        "item" => DocNode::Item {
            indent: count(attrs, "indent"),
            bullet: owned("bullet"),
            checkbox: first_char(attrs, "checkbox"),
            pre: owned("pre"),
            runs: runs_from(node),
        },
        "paragraph" => DocNode::Paragraph {
            indent: owned("indent"),
            runs: runs_from(node),
        },
        "region" => DocNode::Block {
            name: owned("name"),
            lang: owned("lang"),
            begin: owned("begin"),
            end: owned("end"),
            bare: attrs.get("bare").and_then(Value::as_bool).unwrap_or(false),
            text: plain_from(node),
        },
        "raw" => DocNode::Raw {
            role: RawRole::from_name(text(attrs, "role")),
            text: plain_from(node),
        },
        other => return Err(format!("unknown node type {other:?}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::dispatch;

    fn call(request: Value) -> Value {
        serde_json::from_str(&dispatch(&request.to_string())).expect("json")
    }

    #[test]
    fn nodes_survive_the_json_round_trip() {
        let source = include_str!("../tests/fixtures/literate.org");
        let parsed = call(json!({ "op": "doc_parse", "source": source }));
        assert_eq!(parsed["ok"], true);
        let keywords = TodoKeywords::default();
        let view = parse_doc(source, &keywords);
        let back: Vec<DocNode> = parsed["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node_from(node).unwrap())
            .collect();
        // Planning dates are derived, so they are not read back.
        for (sent, parsed) in back.iter().zip(&view.nodes) {
            match (sent, parsed) {
                (DocNode::Planning { src: a, .. }, DocNode::Planning { src: b, .. }) => {
                    assert_eq!(a, b);
                }
                _ => assert_eq!(sent, parsed),
            }
        }
        assert_eq!(back.len(), view.nodes.len());
    }

    #[test]
    fn resending_every_node_changes_nothing() {
        let source = include_str!("../tests/fixtures/literate.org");
        let parsed = call(json!({ "op": "doc_parse", "source": source }));
        let edited = call(json!({
            "op": "doc_edit",
            "source": source,
            "keep_prefix": 0,
            "keep_suffix": 0,
            "nodes": parsed["nodes"],
            "carets": [],
        }));
        assert_eq!(edited["source"], source);
        assert_eq!(edited["nodes"], parsed["nodes"]);
    }

    #[test]
    fn an_edit_reports_the_new_caret() {
        let edited = call(json!({
            "op": "doc_edit",
            "source": "one\ntwo\n",
            "keep_prefix": 1,
            "keep_suffix": 0,
            "nodes": [{ "type": "paragraph", "attrs": { "indent": "" },
                        "content": [{ "type": "text", "text": "- two" }] }],
            "carets": [{ "node": 0, "offset": 2 }, null],
        }));
        assert_eq!(edited["ok"], true);
        assert_eq!(edited["source"], "one\n- two\n");
        assert_eq!(edited["prefix"], 1);
        assert_eq!(edited["nodes"][0]["type"], "item");
        assert_eq!(edited["carets"], json!([{ "node": 1, "offset": 0 }, null]));
    }

    #[test]
    fn a_date_in_the_text_is_a_node_with_its_text_kept() {
        let source = "On <2026-12-18 Fri 09:30-11:00 +1w> *or <2026-12-20>--<2026-12-22> so*, not =<2026-12-18>=\n* Party [2026-12-24 Thu]\n";
        let parsed = call(json!({ "op": "doc_parse", "source": source }));
        let line = &parsed["nodes"][0]["content"];
        assert_eq!(
            line[1],
            json!({ "type": "stamp", "attrs": {
                "src": "<2026-12-18 Fri 09:30-11:00 +1w>", "active": true,
                "date": "2026-12-18", "time": "09:30", "endDate": null, "endTime": "11:00",
                "repeat": "+1w",
            } })
        );
        assert_eq!(line[4]["attrs"]["src"], "<2026-12-20>--<2026-12-22>");
        assert_eq!(line[4]["attrs"]["endDate"], "2026-12-22");
        assert_eq!(line[4]["marks"][0]["type"], "bold");
        assert_eq!(line[7]["text"], "<2026-12-18>");
        assert_eq!(parsed["nodes"][1]["content"][1]["attrs"]["active"], false);
        let edited = call(json!({
            "op": "doc_edit", "source": source, "keep_prefix": 0, "keep_suffix": 0,
            "nodes": parsed["nodes"], "carets": [],
        }));
        assert_eq!(edited["source"], source);
        assert_eq!(edited["nodes"], parsed["nodes"]);
    }

    #[test]
    fn carets_count_a_date_as_one() {
        let typed = |content: Value, offset: usize| {
            call(json!({
                "op": "doc_edit", "source": "x", "keep_prefix": 0, "keep_suffix": 0,
                "nodes": [{ "type": "paragraph", "attrs": { "indent": "" }, "content": content }],
                "carets": [{ "node": 0, "offset": offset }],
            }))
        };
        // Typing the last character of a date makes it one, caret after it.
        let made = typed(json!([{ "type": "text", "text": "é <2026-12-18> b" }]), 14);
        assert_eq!(made["carets"][0]["offset"], 3);
        let content = made["nodes"][0]["content"].clone();
        for offset in 0..=5 {
            let same = typed(content.clone(), offset);
            assert_eq!(same["carets"][0]["offset"], offset);
            assert_eq!(same["source"], "é <2026-12-18> b");
        }
    }

    #[test]
    fn diff_names_the_changed_nodes() {
        let diff = call(json!({ "op": "doc_diff", "source": "a\nb\nc\n", "next": "a\nB\nc\n" }));
        assert_eq!(
            (diff["prefix"].as_u64(), diff["suffix"].as_u64()),
            (Some(1), Some(1))
        );
        assert_eq!(diff["nodes"][0]["content"][0]["text"], "B");
    }

    #[test]
    fn places_in_the_text_and_in_the_editor_match() {
        let source = "#+TITLE: T\n* TODO Ship *it* 🎉 now :work:\n- [ ] on <2026-12-17 Thu> ok\n\n#+begin_src sh\nls -l\n#+end_src\nend";
        let nodes = call(json!({ "op": "doc_parse", "source": source }))["nodes"].clone();
        let mut carets = Vec::new();
        for (index, node) in nodes.as_array().unwrap().iter().enumerate() {
            let shown: usize = lengths(node).map(|(_, shown)| shown).sum();
            carets.extend((0..=shown).map(|offset| json!({ "node": index, "offset": offset })));
        }
        let there = call(json!({ "op": "doc_places", "source": source, "carets": carets }));
        let back = call(json!({
            "op": "doc_places", "source": source, "offsets": there["offsets"],
        }));
        // One inside the emoji, where no caret can be, comes out behind it.
        let inside = carets
            .iter()
            .position(|caret| *caret == json!({ "node": 1, "offset": 9 }))
            .unwrap();
        carets[inside]["offset"] = json!(10);
        assert_eq!(back["carets"], json!(carets));

        // Before "now": past the marks of "it" and the two units of the emoji.
        let units = |text: &str| source[..source.find(text).unwrap()].encode_utf16().count();
        let places = call(json!({
            "op": "doc_places", "source": source,
            "offsets": [units("now"), units(" ok"), units("ls"), 10_000],
            "carets": [{ "node": 1, "offset": 11 }, { "node": 99, "offset": 0 }],
        }));
        assert_eq!(
            places["carets"],
            json!([
                { "node": 1, "offset": 11 },
                { "node": 2, "offset": 4 },
                { "node": 4, "offset": 0 },
                { "node": 5, "offset": 3 },
            ])
        );
        assert_eq!(places["offsets"], json!([units("now"), null]));
    }

    #[test]
    fn a_stale_window_is_an_error() {
        let edited = call(json!({
            "op": "doc_edit", "source": "a\n", "keep_prefix": 3, "keep_suffix": 0, "nodes": [],
        }));
        assert_eq!(edited["ok"], false);
        assert_eq!(edited["error"], "desync");
    }
}
