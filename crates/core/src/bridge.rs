//! JSON bridge shared by the Tauri shell and the WebAssembly editor bundle.
//!
//! The TypeScript layer never parses or renders org source. It sends a request
//! document here and receives structured data plus the canonical source. Keeping
//! one implementation means the browser version and the desktop app agree on
//! what org text means.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::agenda::{AgendaOptions, agenda, open_todos};
use crate::org::recur::advance_planning;
use crate::org::{
    BlockKind, Body, BodyError, Date, Document, Heading, MarkKind, Planning, PromoteError,
    PromoteOptions, PromoteTarget, Timestamp, TodoKeywords, TodoState, line_states, promote_line,
    snap_to_words,
};

#[derive(Debug, Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    source: String,
    /// The full ordered outline the editor sends on render. Some means render
    /// with it (an explicit empty list is a legitimate delete-every-heading
    /// save); none is a protocol error, not a silent wipe of the outline.
    #[serde(default)]
    edits: Option<Vec<HeadingEdit>>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    include_closed: bool,
    #[serde(default)]
    keywords: Option<KeywordsInput>,
    /// A heading body (`Heading::content`) for the `body_*` ops.
    #[serde(default)]
    body: String,
    /// Block index in the body, and for a list block the line index.
    #[serde(default)]
    block: Option<usize>,
    #[serde(default)]
    line: Option<usize>,
    /// Selection in visible-text offsets (characters), and the mark to toggle.
    #[serde(default)]
    start: usize,
    #[serde(default)]
    end: usize,
    #[serde(default)]
    mark: Option<String>,
    /// Snap the selection to whole words first (default true).
    #[serde(default = "default_true")]
    snap: bool,
    /// Replacement text for `body_replace_block`.
    #[serde(default)]
    text: Option<String>,
    /// Target line for `promote_line`.
    #[serde(default)]
    target: Option<PromoteTargetInput>,
    /// Planning kind (`scheduled` or `deadline`) for the Schedule popover.
    #[serde(default)]
    kind: Option<String>,
    /// Local date (`YYYY-MM-DD`) for planning edits, `CLOSED:` and `todo_update`.
    #[serde(default)]
    date: Option<String>,
    /// Local date for `CLOSED:` when a checked list item becomes DONE.
    #[serde(default)]
    closed: Option<String>,
    /// Existing planning line for `planning_update`.
    #[serde(default)]
    planning_line: Option<String>,
    /// Heading index for `todo_update`.
    #[serde(default)]
    heading: Option<usize>,
    /// `done` or `open` for `todo_update`.
    #[serde(default)]
    state: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum PromoteTargetInput {
    Body { heading: usize, line: usize },
    Preamble { line: usize },
}

impl From<PromoteTargetInput> for PromoteTarget {
    fn from(value: PromoteTargetInput) -> Self {
        match value {
            PromoteTargetInput::Body { heading, line } => Self::Body { heading, line },
            PromoteTargetInput::Preamble { line } => Self::Preamble { line },
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct KeywordsInput {
    open: Vec<String>,
    done: Vec<String>,
}

/// One entry of the ordered outline edit list the editor sends on render.
///
/// The editor sends the complete state of a heading rather than a diff, so the
/// bridge does not have to interpret partial updates. The list itself is the
/// new outline, in order: an entry with an [`HeadingEdit::index`] rebases the
/// original heading at that index with the sent fields, an entry without one
/// creates a fresh heading, and an original heading left out of the list is
/// deleted. Adding, reordering, and deleting all reduce to changes to this
/// ordered list; there are no separate index-based mutations.
#[derive(Debug, Deserialize)]
pub struct HeadingEdit {
    /// Index of the original heading this entry rebases, or `None` for a
    /// heading that did not exist in the source.
    #[serde(default)]
    pub index: Option<usize>,
    pub level: u8,
    #[serde(default)]
    pub keyword: Option<String>,
    #[serde(default)]
    pub priority: Option<char>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub planning: Option<String>,
    #[serde(default)]
    pub properties: BTreeMap<String, String>,
    #[serde(default)]
    pub content: String,
}

/// Handles one JSON request and returns one JSON response.
pub fn dispatch(request: &str) -> String {
    // The continuous editor's `doc_*` ops carry editor nodes, so they are read
    // as loose JSON instead of through `Request`.
    if let Ok(value) = serde_json::from_str::<Value>(request)
        && let Some(op) = value.get("op").and_then(Value::as_str)
        && op.starts_with("doc_")
    {
        return crate::doc_bridge::handle(op, &value)
            .unwrap_or_else(error_value)
            .to_string();
    }
    let response = match serde_json::from_str::<Request>(request) {
        Ok(request) => handle(request).unwrap_or_else(error_value),
        Err(error) => error_value(format!("invalid request: {error}")),
    };
    response.to_string()
}

fn handle(request: Request) -> Result<Value, String> {
    let requested_keywords = request
        .keywords
        .as_ref()
        .map(|input| TodoKeywords {
            open: input.open.clone(),
            done: input.done.clone(),
        })
        .unwrap_or_default();
    let keywords = effective_keywords(&request.source, &requested_keywords);

    match request.op.as_str() {
        "parse" => {
            let document = Document::parse_with(&request.source, &keywords);
            Ok(json!({ "ok": true, "document": document_json(&document, &keywords) }))
        }
        "render" => {
            let edits = request.edits.ok_or_else(|| {
                String::from(
                    "render requires an edits list: the ordered outline to save as, \
                     with an explicit empty list meaning \"delete every heading\"",
                )
            })?;
            let mut document = Document::parse_with(&request.source, &keywords);
            apply_edits(&mut document, &edits)?;
            let source = document.canonical_org();
            let parsed_keywords = effective_keywords(&source, &keywords);
            let parsed = Document::parse_with(&source, &parsed_keywords);
            Ok(json!({
                "ok": true,
                "source": source,
                "document": document_json(&parsed, &parsed_keywords),
            }))
        }
        "agenda" => {
            let document = Document::parse_with(&request.source, &keywords);
            let options = AgendaOptions {
                from: parse_date(&request.from)?,
                to: parse_date(&request.to)?,
                include_closed: request.include_closed,
            };
            let entries: Vec<Value> = agenda(&document, &keywords, &options)
                .into_iter()
                .map(|entry| {
                    json!({
                        "headingIndex": entry.heading_index,
                        "kind": entry.kind.label(),
                        "date": entry.timestamp.date.to_string(),
                        "time": entry.timestamp.time.map(|time| time.to_string()),
                        "title": entry.heading.title,
                        "keyword": entry.heading.keyword,
                        "state": state_label(entry.heading.todo_state(&keywords)),
                    })
                })
                .collect();
            let todos: Vec<Value> = open_todos(&document, &keywords)
                .into_iter()
                .map(|(index, heading)| {
                    json!({
                        "headingIndex": index,
                        "title": heading.title,
                        "keyword": heading.keyword,
                        "scheduled": heading.planning.scheduled.as_ref().map(|value| value.date.to_string()),
                        "deadline": heading.planning.deadline.as_ref().map(|value| value.date.to_string()),
                    })
                })
                .collect();
            Ok(json!({ "ok": true, "entries": entries, "openTodos": todos }))
        }
        "todo_update" => {
            let index = request.heading.ok_or("todo_update requires heading")?;
            let done = match request.state.as_deref() {
                Some("done") => true,
                Some("open") => false,
                Some(other) => return Err(format!("unknown todo state {other:?}")),
                None => return Err("todo_update requires state".into()),
            };
            let mut document = Document::parse_with(&request.source, &keywords);
            let heading = document
                .headings
                .get_mut(index)
                .ok_or_else(|| format!("heading {index} is out of range"))?;
            if done {
                let day = parse_date(&request.date)?
                    .ok_or("todo_update needs a date to mark a heading done")?;
                heading.keyword = Some("DONE".into());
                heading.planning.closed = Some(Timestamp::active(day));
                advance_planning(&mut heading.planning, day);
            } else {
                heading.keyword = Some(
                    keywords
                        .open
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "TODO".to_owned()),
                );
                heading.planning.closed = None;
            }
            Ok(json!({ "ok": true, "source": document.canonical_org() }))
        }
        "body_parse" => Ok(body_value(&Body::parse(&request.body), true)),
        "body_toggle_mark" => body_toggle_mark(&request),
        "planning_update" => {
            let kind = request
                .kind
                .as_deref()
                .ok_or("planning_update requires kind")?;
            let mut planning = request
                .planning_line
                .as_deref()
                .and_then(Planning::parse_line)
                .unwrap_or_default();
            let date = parse_date(&request.date)?;
            match kind {
                "scheduled" => planning.scheduled = with_date(planning.scheduled, date),
                "deadline" => planning.deadline = with_date(planning.deadline, date),
                "closed" => planning.closed = with_date(planning.closed, date),
                other => return Err(format!("unknown planning kind {other:?}")),
            }
            Ok(json!({
                "ok": true,
                "planningLine": planning.to_org_line(),
                "planning": planning,
            }))
        }
        "promote_line" => {
            let target = request.target.ok_or("promote_line requires target")?.into();
            let planning = planning_choice(request.kind.as_deref(), request.date.as_deref())?;
            let closed = parse_date(&request.closed)?;
            let options = PromoteOptions { planning, closed };
            match promote_line(&request.source, target, &options, &keywords) {
                Ok(result) => {
                    let parsed = Document::parse_with(&result.source, &keywords);
                    Ok(json!({
                        "ok": true,
                        "source": result.source,
                        "document": document_json(&parsed, &keywords),
                        "heading": result.heading,
                        "movedLines": result.moved_lines,
                        "title": result.title,
                    }))
                }
                Err(PromoteError::NotEligible(reason)) => Ok(json!({
                    "ok": false,
                    "error": "not_eligible",
                    "reason": reason,
                })),
                Err(error) => Err(error.to_string()),
            }
        }
        "body_replace_block" => {
            let index = request.block.ok_or("body_replace_block requires block")?;
            let text = request
                .text
                .as_deref()
                .ok_or("body_replace_block requires text")?;
            let mut body = Body::parse(&request.body);
            body.replace_block_source(index, text)
                .map_err(|error| error.to_string())?;
            Ok(body_value(&body, true))
        }
        other => Err(format!("unknown op {other:?}")),
    }
}

/// The body as the editor needs it: the saved text, every block, the indices
/// of blocks an edit re-rendered, and each block's byte span in `body`.
fn body_value(body: &Body, ok: bool) -> Value {
    let spans: Vec<Value> = (0..body.blocks().len())
        .filter_map(|index| body.block_span(index))
        .map(|span| json!([span.start, span.end]))
        .collect();
    json!({
        "ok": ok,
        "body": body.to_org(),
        "blocks": body.blocks(),
        "dirty": body.dirty_blocks(),
        "spans": spans,
    })
}

fn body_toggle_mark(request: &Request) -> Result<Value, String> {
    let index = request.block.ok_or("body_toggle_mark requires block")?;
    let kind = match request.mark.as_deref() {
        Some("bold") => MarkKind::Bold,
        Some("italic") => MarkKind::Italic,
        Some("underline") => MarkKind::Underline,
        Some("strike") => MarkKind::Strike,
        other => return Err(format!("unknown mark {other:?}")),
    };
    let mut body = Body::parse(&request.body);
    let block = body.blocks().get(index).ok_or("no such block")?;
    let text = match (block.kind(), request.line) {
        (BlockKind::List(lines), Some(line)) => lines
            .get(line)
            .map(|line| line.plain_text())
            .ok_or("no such editable list line")?,
        (BlockKind::List(_), None) => return Err("body_toggle_mark on a list requires line".into()),
        _ => block.plain_text(),
    };
    let range = if request.snap {
        snap_to_words(&text, request.start..request.end)
    } else {
        request.start..request.end
    };
    let result = match request.line {
        Some(line) => body.toggle_list_mark(index, line, range, kind),
        None => body.toggle_mark(index, range, kind),
    };
    match result {
        Ok(()) => Ok(body_value(&body, true)),
        // The edit cannot be written as org: nothing changed, keep raw text.
        Err(BodyError::NotRepresentable) => {
            let mut value = body_value(&body, false);
            value["error"] = json!("not_representable");
            Ok(value)
        }
        Err(error) => Err(error.to_string()),
    }
}

fn apply_edits(document: &mut Document, edits: &[HeadingEdit]) -> Result<(), String> {
    let originals = std::mem::take(&mut document.headings);
    let old_separators = std::mem::take(&mut document.separators);
    let mut rebuilt = Vec::with_capacity(edits.len());
    let mut separators = Vec::with_capacity(edits.len());
    let mut seen = std::collections::BTreeSet::new();

    for (position, edit) in edits.iter().enumerate() {
        let (mut heading, label) = match edit.index {
            Some(index) => {
                if !seen.insert(index) {
                    return Err(format!(
                        "heading index {index} appears more than once in the edit list"
                    ));
                }
                let original = originals
                    .get(index)
                    .ok_or_else(|| format!("heading index {index} is out of range"))?
                    .clone();
                let label = format!("heading {index}");
                (original, label)
            }
            None => (Heading::default(), "new heading".to_owned()),
        };

        // Separators belong to the outline position, not to the heading: a
        // heading moved into position n keeps the blank-line run that
        // position n had before the edit. Positions beyond the original
        // outline (new captures at the end) get the org-standard single
        // blank line.
        separators.push(if position < old_separators.len() {
            old_separators[position]
        } else {
            1
        });
        heading.raw_lines = strip_terminal_blanks(&heading.raw_lines).to_vec();

        if edit.level == 0 {
            return Err(format!("{label} has level 0"));
        }

        heading.level = edit.level;
        heading.keyword = edit.keyword.clone().filter(|keyword| !keyword.is_empty());
        heading.priority = edit.priority;
        heading.title = edit.title.clone();
        heading.tags = edit.tags.clone();
        heading.planning = match edit.planning.as_deref() {
            Some(line) if !line.trim().is_empty() => Planning::parse_line(line)
                .ok_or_else(|| format!("invalid planning line for {label}: {line:?}"))?,
            _ => Planning::default(),
        };
        heading.properties = edit.properties.clone();
        heading.content = edit.content.clone();
        rebuilt.push(heading);
    }

    document.headings = rebuilt;
    document.separators = separators;
    Ok(())
}

fn strip_terminal_blanks(lines: &[String]) -> &[String] {
    let end = lines
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |position| position + 1);
    &lines[..end]
}

fn parse_date(value: &Option<String>) -> Result<Option<Date>, String> {
    match value {
        Some(value) if !value.trim().is_empty() => value
            .parse::<Date>()
            .map(Some)
            .map_err(|error| format!("invalid date {value:?}: {error}")),
        _ => Ok(None),
    }
}

fn state_label(state: Option<TodoState>) -> Option<&'static str> {
    match state {
        Some(TodoState::Open) => Some("open"),
        Some(TodoState::Done) => Some("done"),
        Some(TodoState::Cancelled) => Some("cancelled"),
        None => None,
    }
}

/// Editor-facing projection. It adds the rendered planning line and the raw
/// heading block, so the UI never has to render org syntax itself.
fn document_json(document: &Document, keywords: &TodoKeywords) -> Value {
    let headings: Vec<Value> = document
        .headings
        .iter()
        .map(|heading| {
            let body_lines: Vec<Value> = line_states(&heading.content)
                .into_iter()
                .enumerate()
                .map(|(line, state)| {
                    json!({
                        "line": line,
                        "eligible": state.eligible,
                        "reason": state.reason,
                    })
                })
                .collect();
            json!({
                "level": heading.level,
                "keyword": heading.keyword,
                "priority": heading.priority.map(|value| value.to_string()),
                "title": heading.title,
                "tags": heading.tags,
                "planning": heading.planning,
                "planningLine": heading.planning.to_org_line(),
                "properties": heading.properties,
                "content": heading.content,
                "raw": heading.raw(),
                "line": heading.line,
                "bodyLines": body_lines,
            })
        })
        .collect();
    json!({
        "preamble": document.preamble,
        "headings": headings,
        "diagnostics": document.diagnostics,
        "endsWithNewline": document.ends_with_newline,
        "todoKeywords": keywords,
    })
}

fn effective_keywords(source: &str, fallback: &TodoKeywords) -> TodoKeywords {
    TodoKeywords::from_source(source).unwrap_or_else(|| fallback.clone())
}

/// Changes only the date of an existing timestamp; time, repeater, warning and
/// range end stay as they were.
fn with_date(timestamp: Option<Timestamp>, date: Option<Date>) -> Option<Timestamp> {
    match (timestamp, date) {
        (Some(mut timestamp), Some(date)) => {
            timestamp.date = date;
            Some(timestamp)
        }
        (Some(_), None) => None,
        (None, Some(date)) => Some(Timestamp::active(date)),
        (None, None) => None,
    }
}

fn planning_choice(kind: Option<&str>, date: Option<&str>) -> Result<Planning, String> {
    let Some(kind) = kind else {
        return Ok(Planning::default());
    };
    let date = date.ok_or("planning choice requires date")?;
    let date = date
        .parse::<Date>()
        .map_err(|error| format!("invalid date {date:?}: {error}"))?;
    let stamp = Some(Timestamp::active(date));
    match kind {
        "scheduled" => Ok(Planning {
            scheduled: stamp,
            ..Planning::default()
        }),
        "deadline" => Ok(Planning {
            deadline: stamp,
            ..Planning::default()
        }),
        other => Err(format!("unknown planning kind {other:?}")),
    }
}

fn error_value(message: String) -> Value {
    json!({ "ok": false, "error": message })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
#+TITLE: Sample

* First heading

Keep this line.

* Second heading
SCHEDULED: <2026-11-05 Thu>
Second body.
";

    fn request(value: Value) -> Value {
        serde_json::from_str(&dispatch(&value.to_string())).expect("bridge returns JSON")
    }

    /// One full edit entry for an original heading, with per-field overrides.
    fn edit(index: usize, overrides: &Value) -> Value {
        let mut base = json!({
            "index": index,
            "level": 1,
            "title": "",
            "tags": [],
            "properties": {},
            "content": "",
        });
        merge_edits(&mut base, overrides);
        base
    }

    /// One full edit entry for a newly created heading.
    fn new_edit(overrides: &Value) -> Value {
        let mut base = json!({
            "level": 1,
            "title": "",
            "tags": [],
            "properties": {},
            "content": "",
        });
        merge_edits(&mut base, overrides);
        base
    }

    fn merge_edits(base: &mut Value, overrides: &Value) {
        let map = base.as_object_mut().unwrap();
        for (key, value) in overrides.as_object().expect("overrides are an object") {
            map.insert(key.clone(), value.clone());
        }
    }

    /// The edit list editor.ts sends for a source: one entry per parsed
    /// heading with every field round-tripped from the parse.
    fn edits_for_source(source: &str) -> Vec<Value> {
        let document = Document::parse_with(source, &TodoKeywords::default());
        document
            .headings
            .iter()
            .enumerate()
            .map(|(index, heading)| {
                json!({
                    "index": index,
                    "level": heading.level,
                    "keyword": heading.keyword,
                    "priority": heading.priority.map(|value| value.to_string()),
                    "title": heading.title,
                    "tags": heading.tags,
                    "planning": heading.planning.to_org_line(),
                    "properties": heading.properties,
                    "content": heading.content,
                })
            })
            .collect()
    }

    #[test]
    fn parse_returns_structured_headings() {
        let response = request(json!({ "op": "parse", "source": SAMPLE }));
        assert_eq!(response["ok"], true);
        let headings = response["document"]["headings"].as_array().unwrap();
        assert_eq!(headings.len(), 2);
        assert_eq!(headings[0]["title"], "First heading");
        assert_eq!(headings[1]["planning"]["scheduled"]["date"]["day"], 5);
    }

    #[test]
    fn render_applies_an_edit_and_leaves_other_bytes_alone() {
        let source = SAMPLE.to_owned();
        let payload = json!({
            "op": "render",
            "source": source,
            "edits": [
                edit(0, &json!({
                    "title": "Renamed heading",
                    "content": "Keep this line.\n",
                })),
                edit(1, &json!({
                    "title": "Second heading",
                    "planning": "SCHEDULED: <2026-11-05 Thu>",
                    "content": "Second body.\n",
                })),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        let rendered = response["source"].as_str().unwrap();
        assert!(rendered.contains("* Renamed heading"));
        assert!(rendered.contains("Keep this line."));
        assert!(rendered.contains("* Second heading\nSCHEDULED: <2026-11-05 Thu>\nSecond body.\n"));
        assert!(!rendered.contains("* First heading"));
    }

    #[test]
    fn render_saves_a_body_block_edit_without_touching_other_blocks() {
        use crate::org::MarkKind;

        const NOTE: &str = "\
* Plan
Ship the walking skeleton.

- keep /this/ list
  as it is

| a | b |
";
        let document = Document::parse(NOTE);
        let mut body = document.headings[0].body();
        // Bold "walking" (visible characters 9..16 of the first paragraph).
        body.toggle_mark(0, 9..16, MarkKind::Bold).unwrap();
        assert_eq!(body.dirty_blocks(), [0]);

        let response = request(json!({
            "op": "render",
            "source": NOTE,
            "edits": [edit(0, &json!({"title": "Plan", "content": body.to_org()}))],
        }));
        assert_eq!(response["ok"], true);
        let saved = response["source"].as_str().unwrap();
        assert_eq!(
            saved,
            NOTE.replace("the walking skeleton", "the *walking* skeleton")
        );
        // The reparsed note exposes the mark and the untouched blocks.
        let reloaded = Document::parse(saved).headings[0].body();
        assert_eq!(reloaded.blocks()[2].source(), body.blocks()[2].source());
        assert_eq!(reloaded.blocks()[4].source(), "| a | b |");
        assert!(reloaded.dirty_blocks().is_empty());
    }

    #[test]
    fn render_rejects_invalid_planning() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [
                edit(0, &json!({
                    "title": "First heading",
                    "planning": "SCHEDULED: tomorrow",
                })),
                edit(1, &json!({"title": "Second heading"})),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], false);
        assert!(
            response["error"]
                .as_str()
                .unwrap()
                .contains("invalid planning line")
        );
    }

    #[test]
    fn render_reorders_headings() {
        // Same fields, swapped order; the outline order alone changes the file.
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [
                edit(1, &json!({
                    "title": "Second heading",
                    "planning": "SCHEDULED: <2026-11-05 Thu>",
                    "content": "Second body.\n",
                })),
                edit(0, &json!({
                    "title": "First heading",
                    "content": "\nKeep this line.\n",
                })),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        let rendered = response["source"].as_str().unwrap();
        let second = rendered.find("* Second heading").unwrap();
        let first = rendered.find("* First heading").unwrap();
        assert!(second < first, "second heading must now come first");
        assert!(rendered.contains("* Second heading\nSCHEDULED: <2026-11-05 Thu>\nSecond body.\n"));
        assert!(rendered.contains("* First heading\n\nKeep this line.\n"));
    }

    #[test]
    fn render_deletes_a_heading_left_out_of_the_list() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [
                edit(0, &json!({
                    "title": "First heading",
                    "content": "\nKeep this line.\n",
                })),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        let rendered = response["source"].as_str().unwrap();
        assert!(rendered.contains("* First heading"));
        assert!(rendered.contains("Keep this line."));
        assert!(!rendered.contains("* Second heading"));
    }

    #[test]
    fn render_adds_and_interleaves_new_headings() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [
                edit(0, &json!({
                    "title": "First heading",
                    "content": "Keep this line.\n",
                })),
                new_edit(&json!({"title": "Fresh capture"})),
                edit(1, &json!({
                    "title": "Second heading",
                    "planning": "SCHEDULED: <2026-11-05 Thu>",
                    "content": "Second body.\n",
                })),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        let rendered = response["source"].as_str().unwrap();
        assert!(rendered.contains("* First heading"));
        assert!(rendered.contains("* Fresh capture"));
        assert!(rendered.contains("* Second heading"));
        let first = rendered.find("* First heading").unwrap();
        let fresh = rendered.find("* Fresh capture").unwrap();
        let second = rendered.find("* Second heading").unwrap();
        assert!(first < fresh && fresh < second);
    }

    #[test]
    fn render_new_heading_with_planning_lands_in_the_agenda() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [new_edit(&json!({
                "title": "Planned capture",
                "planning": "DEADLINE: <2026-11-20 Fri>",
            }))]
        });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        let rendered = response["source"].as_str().unwrap();
        assert!(rendered.contains("* Planned capture\nDEADLINE: <2026-11-20 Fri>"));
        let agenda = request(json!({ "op": "agenda", "source": rendered }));
        let entries = agenda["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["kind"], "DEADLINE");
        assert_eq!(entries[0]["title"], "Planned capture");
    }

    #[test]
    fn render_rejects_a_missing_edit_list() {
        // An omitted edits list must fail loudly instead of silently wiping
        // the outline; an explicit empty list remains the delete-everything
        // instruction. See the render_with_an_explicit_empty_edit_list case.
        let response = request(json!({ "op": "render", "source": SAMPLE }));
        assert_eq!(response["ok"], false);
        let error = response["error"].as_str().unwrap();
        assert!(error.contains("edits list"), "error was: {error}");
    }

    #[test]
    fn render_with_an_explicit_empty_edit_list_deletes_every_heading() {
        let response = request(json!({ "op": "render", "source": SAMPLE, "edits": [] }));
        assert_eq!(response["ok"], true);
        assert!(!response["source"].as_str().unwrap().contains("* First"));
    }

    #[test]
    fn render_rejects_a_duplicate_index() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [
                edit(0, &json!({"title": "First heading"})),
                edit(0, &json!({"title": "First heading again"})),
            ]
        });
        let response = request(payload);
        assert_eq!(response["ok"], false);
        assert!(
            response["error"]
                .as_str()
                .unwrap()
                .contains("appears more than once")
        );
    }

    #[test]
    fn render_rejects_an_out_of_range_index() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [edit(7, &json!({"title": "Nope"}))]
        });
        let response = request(payload);
        assert_eq!(response["ok"], false);
        assert!(response["error"].as_str().unwrap().contains("out of range"));
    }

    #[test]
    fn render_rejects_a_level_zero_new_heading() {
        let payload = json!({
            "op": "render",
            "source": SAMPLE,
            "edits": [new_edit(&json!({"level": 0, "title": "Nope"}))]
        });
        let response = request(payload);
        assert_eq!(response["ok"], false);
        assert!(response["error"].as_str().unwrap().contains("level 0"));
    }

    #[test]
    fn render_with_an_unedited_full_outline_is_byte_identical() {
        // The editor always sends the complete ordered outline. Saving with
        // every heading carrying its parsed fields must not change a byte.
        let source = include_str!("../tests/fixtures/rough_notes.org");
        let document = Document::parse_with(source, &TodoKeywords::default());
        let edits: Vec<Value> = document
            .headings
            .iter()
            .enumerate()
            .map(|(index, heading)| {
                json!({
                    "index": index,
                    "level": heading.level,
                    "keyword": heading.keyword,
                    "priority": heading.priority.map(|value| value.to_string()),
                    "title": heading.title,
                    "tags": heading.tags,
                    "planning": heading.planning.to_org_line(),
                    "properties": heading.properties,
                    "content": heading.content,
                })
            })
            .collect();
        let payload = json!({ "op": "render", "source": source, "edits": edits });
        let response = request(payload);
        assert_eq!(response["ok"], true);
        assert_eq!(response["source"].as_str().unwrap(), source);
    }

    #[test]
    fn render_reorder_round_trips_byte_identically_with_a_final_newline() {
        let source = "* A\nbody a\n\n* B\nbody b\n";
        let edits = edits_for_source(source);
        let swapped = vec![edits[1].clone(), edits[0].clone()];
        let response = request(json!({ "op": "render", "source": source, "edits": swapped }));
        assert_eq!(response["ok"], true);
        // The blank line stays in the gap between positions 0 and 1 instead
        // of travelling with heading A to the end of the file.
        let first_pass = response["source"].as_str().unwrap();
        assert_eq!(first_pass, "* B\nbody b\n\n* A\nbody a\n");

        let edits_back = edits_for_source(first_pass);
        let original = vec![edits_back[1].clone(), edits_back[0].clone()];
        let response = request(json!({ "op": "render", "source": first_pass, "edits": original }));
        assert_eq!(response["ok"], true);
        assert_eq!(response["source"].as_str().unwrap(), source);
    }

    #[test]
    fn render_reorder_round_trips_byte_identically_without_a_final_newline() {
        let source = "* A\nbody a\n\n* B\nbody b";
        let edits = edits_for_source(source);
        let swapped = vec![edits[1].clone(), edits[0].clone()];
        let response = request(json!({ "op": "render", "source": source, "edits": swapped }));
        assert_eq!(response["ok"], true);
        // No separator reloads before the end of the file and no final
        // newline appears out of nowhere; the swap is fully reversible.
        let first_pass = response["source"].as_str().unwrap();
        assert_eq!(first_pass, "* B\nbody b\n\n* A\nbody a");

        let edits_back = edits_for_source(first_pass);
        let original = vec![edits_back[1].clone(), edits_back[0].clone()];
        let response = request(json!({ "op": "render", "source": first_pass, "edits": original }));
        assert_eq!(response["ok"], true);
        assert_eq!(response["source"].as_str().unwrap(), source);
    }

    #[test]
    fn agenda_uses_planning_lines_only() {
        let response = request(json!({ "op": "agenda", "source": SAMPLE }));
        assert_eq!(response["ok"], true);
        let entries = response["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["kind"], "SCHEDULED");
        assert_eq!(entries[0]["date"], "2026-11-05");
        assert_eq!(entries[0]["title"], "Second heading");
    }

    #[test]
    fn unknown_op_is_an_error() {
        let response = request(json!({ "op": "explode" }));
        assert_eq!(response["ok"], false);
    }

    const BODY: &str = "intro words here\n\n- one two\n- three four\n\n| a | b |";

    #[test]
    fn body_parse_returns_blocks_and_spans() {
        let response = request(json!({ "op": "body_parse", "body": BODY }));
        assert_eq!(response["ok"], true);
        assert_eq!(response["body"], BODY);
        assert_eq!(response["blocks"].as_array().unwrap().len(), 5);
        assert_eq!(response["dirty"], json!([]));
        assert_eq!(response["spans"][0], json!([0, 16]));
    }

    #[test]
    fn body_toggle_mark_snaps_and_reports_only_the_dirty_block() {
        // 7..9 is mid-word ("or" in "words"); snapping widens it to the word.
        let response = request(json!({
            "op": "body_toggle_mark", "body": BODY, "block": 0, "start": 7, "end": 9, "mark": "bold",
        }));
        assert_eq!(response["ok"], true);
        assert_eq!(response["body"], BODY.replace("words", "*words*"));
        assert_eq!(response["dirty"], json!([0]));

        let list = request(json!({
            "op": "body_toggle_mark", "body": BODY, "block": 2, "line": 1,
            "start": 0, "end": 5, "mark": "italic",
        }));
        assert_eq!(list["body"], BODY.replace("three four", "/three/ four"));
        assert_eq!(list["dirty"], json!([2]));
    }

    #[test]
    fn body_toggle_mark_refusal_leaves_the_body_alone() {
        let response = request(json!({
            "op": "body_toggle_mark", "body": BODY, "block": 0, "start": 7, "end": 9,
            "mark": "bold", "snap": false,
        }));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"], "not_representable");
        assert_eq!(response["body"], BODY);
        assert_eq!(response["dirty"], json!([]));
    }

    #[test]
    fn body_ops_reject_bad_requests() {
        for payload in [
            json!({ "op": "body_toggle_mark", "body": BODY, "mark": "bold" }),
            json!({ "op": "body_toggle_mark", "body": BODY, "block": 0, "mark": "glow" }),
            json!({ "op": "body_toggle_mark", "body": BODY, "block": 2, "mark": "bold" }),
            json!({ "op": "body_toggle_mark", "body": BODY, "block": 9, "mark": "bold" }),
            json!({ "op": "body_replace_block", "body": BODY, "block": 0 }),
        ] {
            let response = request(payload.clone());
            assert_eq!(response["ok"], false, "{payload}");
            assert_ne!(response["error"], "not_representable", "{payload}");
        }
    }

    #[test]
    fn promote_line_op_moves_the_lines_below_into_the_new_heading() {
        let source = "* Today\n- one\n- two\n- three\n* Tomorrow\n";
        let response = request(json!({
            "op": "promote_line",
            "source": source,
            "target": { "kind": "body", "heading": 0, "line": 1 },
            "kind": "scheduled",
            "date": "2026-11-12",
        }));
        assert_eq!(response["ok"], true, "{response}");
        assert_eq!(response["heading"], 1);
        assert_eq!(response["movedLines"], 1);
        assert_eq!(response["title"], "two");
        assert_eq!(
            response["source"].as_str().unwrap(),
            "* Today\n- one\n** TODO two\nSCHEDULED: <2026-11-12 Thu>\n- three\n* Tomorrow\n"
        );
        assert_eq!(
            response["document"]["headings"][1]["bodyLines"][0]["eligible"],
            true
        );
    }

    #[test]
    fn promote_line_op_reports_an_ineligible_line() {
        let response = request(json!({
            "op": "promote_line",
            "source": "* Today\none\n\ntwo\n* Tomorrow\n",
            "target": { "kind": "body", "heading": 0, "line": 1 },
            "kind": "scheduled",
            "date": "2026-11-12",
        }));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"], "not_eligible");
        assert_eq!(response["reason"], "blank");
    }

    #[test]
    fn planning_update_changes_only_the_date_and_keeps_the_time() {
        let response = request(json!({
            "op": "planning_update",
            "planning_line": "SCHEDULED: <2026-11-05 Thu 09:00 +1w -2d>",
            "kind": "scheduled",
            "date": "2026-11-12",
        }));
        assert_eq!(response["ok"], true);
        assert_eq!(
            response["planningLine"],
            "SCHEDULED: <2026-11-12 Thu 09:00 +1w -2d>"
        );
        assert_eq!(response["planning"]["scheduled"]["time"]["hour"], 9);
    }

    #[test]
    fn parse_exposes_file_keywords_and_per_line_eligibility() {
        let response = request(json!({
            "op": "parse",
            "source": "#+TODO: NEXT WAIT | DONE\n* NEXT Task\nline\n| a |\n",
        }));
        assert_eq!(
            response["document"]["todoKeywords"]["open"],
            json!(["NEXT", "WAIT"])
        );
        assert_eq!(
            response["document"]["todoKeywords"]["done"],
            json!(["DONE"])
        );
        assert_eq!(response["document"]["headings"][0]["keyword"], "NEXT");
        assert_eq!(
            response["document"]["headings"][0]["bodyLines"][0]["eligible"],
            true
        );
        assert_eq!(
            response["document"]["headings"][0]["bodyLines"][1]["eligible"],
            false
        );
        assert_eq!(
            response["document"]["headings"][0]["bodyLines"][1]["reason"],
            "table"
        );
    }

    #[test]
    fn body_replace_block_is_the_raw_fallback() {
        let response = request(json!({
            "op": "body_replace_block", "body": BODY, "block": 0, "text": "raw *text",
        }));
        assert_eq!(response["ok"], true);
        assert_eq!(
            response["body"],
            BODY.replace("intro words here", "raw *text")
        );
        assert_eq!(response["dirty"], json!([0]));
    }

    #[test]
    fn todo_update_writes_closed_and_advances_a_repeater() {
        const NOTE: &str = "\
* TODO Water the plants :home:
SCHEDULED: <2026-11-02 Mon 09:00 +1w -1d>
";
        let done = request(json!({
            "op": "todo_update", "source": NOTE, "heading": 0,
            "state": "done", "date": "2026-11-11",
        }));
        assert_eq!(done["ok"], true);
        let saved = done["source"].as_str().unwrap();
        assert!(saved.contains("* DONE Water the plants :home:"), "{saved}");
        assert!(
            saved.contains("SCHEDULED: <2026-11-16 Mon 09:00 +1w -1d> CLOSED: <2026-11-11 Wed>"),
            "{saved}"
        );

        let reopened = request(json!({
            "op": "todo_update", "source": saved, "heading": 0,
            "state": "open", "date": "2026-11-11",
        }));
        assert_eq!(reopened["ok"], true);
        let saved = reopened["source"].as_str().unwrap();
        assert!(saved.contains("* TODO Water the plants :home:"), "{saved}");
        assert!(!saved.contains("CLOSED:"), "{saved}");
    }

    #[test]
    fn todo_update_rejects_a_bad_heading_or_state() {
        for payload in [
            json!({ "op": "todo_update", "source": SAMPLE, "heading": 9, "state": "done", "date": "2026-11-11" }),
            json!({ "op": "todo_update", "source": SAMPLE, "heading": 0, "state": "later" }),
            json!({ "op": "todo_update", "source": SAMPLE, "heading": 0, "state": "done" }),
        ] {
            let response = request(payload.clone());
            assert_eq!(response["ok"], false, "{payload}");
        }
    }
}
