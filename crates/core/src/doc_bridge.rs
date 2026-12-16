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
//!
//! Caret offsets are UTF-16 code units into a node's content, which is what
//! the editor counts in.

use serde_json::{Map, Value, json};

use crate::org::{
    Atom, Caret, DocNode, RawRole, Run, TodoKeywords, apply_window, diff_docs, parse_doc,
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
            let window = request
                .get("nodes")
                .and_then(Value::as_array)
                .ok_or("doc_edit requires nodes")?
                .iter()
                .map(node_from)
                .collect::<Result<Vec<_>, _>>()?;
            let carets: Vec<Option<Caret>> = request
                .get("carets")
                .and_then(Value::as_array)
                .map(|carets| carets.iter().map(caret_from).collect())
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
            Ok(json!({
                "ok": true,
                "source": change.source,
                "prefix": change.prefix,
                "suffix": change.suffix,
                "nodes": change.nodes.iter().map(node_json).collect::<Vec<_>>(),
                "carets": change.carets.iter().map(caret_json).collect::<Vec<_>>(),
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

fn run_json(run: &Run) -> Value {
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
    let mut value = Map::new();
    value.insert("type".to_owned(), json!("text"));
    value.insert("text".to_owned(), json!(run.text));
    if !marks.is_empty() {
        value.insert("marks".to_owned(), Value::Array(marks));
    }
    Value::Object(value)
}

fn runs_json(runs: &[Run]) -> Vec<Value> {
    runs.iter().map(run_json).collect()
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
    let mut run = Run::plain(text(value, "text"));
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
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(run_from)
        .collect()
}

fn plain_from(node: &Value) -> String {
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|child| text(child, "text"))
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
    fn diff_names_the_changed_nodes() {
        let diff = call(json!({ "op": "doc_diff", "source": "a\nb\nc\n", "next": "a\nB\nc\n" }));
        assert_eq!(
            (diff["prefix"].as_u64(), diff["suffix"].as_u64()),
            (Some(1), Some(1))
        );
        assert_eq!(diff["nodes"][0]["content"][0]["text"], "B");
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
