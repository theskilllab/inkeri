# Body block model

`crates/core/src/org/body.rs` is a block model for a
heading's body with inline marks, so the editor can show the body as formatted
text while the file stays clean org. The editor uses its inline marks and line rules
through `crates/core/src/org/doc.rs`; the block model itself is not used yet.

## Design

- **Lossless by construction.** A `Body` is a list of blocks. Each block keeps the
  exact text it was parsed from and `Body::to_org` joins those texts, so an edited-free
  load and save is byte-identical for any input.
- **Blocks:** blank runs and paragraphs, plus *opaque* blocks (lists, tables,
  `#+begin_` regions, drawers, keywords, rules, fixed-width lines). Opaque blocks are
  preserved and shown, and edited only as raw text (`replace_block_source`).
- **Inline marks** in paragraphs: `*bold*`, `/italic/`, `_underline_`, `+strike+`,
  `=verbatim=`, `~code~` and `[[links]]`, following Org's emphasis boundary rules.
  Parsing never drops a character: a mark is recognised only when both markers are
  present, so `render_inlines(parse_inlines(s)) == s` for every string.
- **Dirty-only canonicalisation.** An edit (`toggle_mark`, `replace_inlines`)
  re-renders only the paragraph it touches; every other block keeps its bytes.
  `Body::dirty_blocks` and `block_span` tell the caller what changed and where.
- **Reparse gate.** Every edit is rendered, the whole body is reparsed, and the edit
  is accepted only if the blocks come back identical. Otherwise the body is unchanged
  and the call returns `BodyError::NotRepresentable`. This is the "ship fewer marks"
  fallback, built in: whatever Org cannot write unambiguously stays as raw text.

## Result

| Criterion | Result |
| --- | --- |
| 1. Byte-identical load and save | 5 corpus files (41 headings, 49 body blocks) and 50 adversarial snippets: all identical, as standalone bodies and as heading bodies through `Document::canonical_org` |
| 2. Editing one block changes only that block | 227 single-block edits over the corpus and snippets plus 5 document-level saves: only the edited block's bytes moved |
| 3. 10,000 random mark cases reparse identically | Three property tests of 10,000 cases each (arbitrary text, random mark trees, random toggle sequences): all pass |

Run them with `cargo test -p inkeri-core --test body_model -- --nocapture`.

## What the spike found

- **Mid-word marks cannot be written in Org.** `o*ne*` reparses as plain text, so the
  gate refuses it. On random selections about 54% of toggles were refused (10,116
  accepted, 11,995 refused); the editor should snap selections to word boundaries.
- **A mark directly inside the same mark is ambiguous** (`*a *b* c*` closes at the
  inner `*`). `toggle_mark` cannot produce it, and `replace_inlines` refuses it.
- **A toggle rebuilds the paragraph's mark nesting in canonical order** (bold
  outside italic outside underline outside strike). Bytes in that one paragraph can
  change even where the visible text and marks are the same.
- **Text that looks like a list starts a list.** A paragraph line beginning `9. ` is
  a list item, so such an edit is refused rather than silently turning into a list.
- **Parsing was quadratic** on a long line of unmatched openers (1.6 s for 15k
  characters). Fixed by remembering that a marker has no closer; 120k characters now
  parse in under 70 ms.
- **CRLF files are saved with LF.** This already happens in `Document::parse` (it
  reports `crlf_normalized`) and is not part of the body model.

## Later additions

- **Marks in list items.** A list is a `BlockKind::List` of lines. Each line is a raw
  prefix (indent, bullet, counter, checkbox, description tag) plus parsed item text.
  `toggle_list_mark` and `replace_list_line_inlines` use the same reparse gate and
  dirty only that list block. Lines inside a nested `#+begin_` region, and other
  non-text lines, stay raw (`BodyError::NoSuchLine`).
- **Selection snapping.** `snap_to_words(text, range)` widens a selection to whole
  words. On 10,000 random prose selections, 6,793 plain toggles were refused and
  0 snapped toggles were.
- **Document-level saves.** Covered for paragraphs and for list items: an edit moves
  only the bytes of its own block, and every other heading is unchanged.

## Bridge ops

Stateless, like the existing ops: each request carries the heading body (`body`).

| Op | Request | Response |
| --- | --- | --- |
| `body_parse` | `body` | `body`, `blocks`, `dirty`, `spans` |
| `body_toggle_mark` | `body`, `block`, optional `line` (lists), `start`, `end`, `mark` (`bold`/`italic`/`underline`/`strike`), `snap` (default true) | same, with the edit applied |
| `body_replace_block` | `body`, `block`, `text` | same, with the block replaced by raw text |

`dirty` lists the block indices an edit re-rendered; `spans` gives each block's byte
range in `body`. Save with the existing `render` op, passing `body` as the heading's
`content`. A mark Org cannot write comes back as `{ok: false, error: "not_representable"}`
with the body unchanged: the caller keeps that block as raw text. Bad requests return
`{ok: false, error: <message>}`.

## Not covered

Tables and drawers are opaque. Link descriptions are plain text. The editor does not call these ops yet.
