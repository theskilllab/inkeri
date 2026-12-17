//! One org file as an Automerge document.
//!
//! The document is a map with a single text object under `text`. The first
//! device creates it with [`Note::create`]; every other device starts from
//! [`Note::empty`] and receives it by syncing, so all devices share the one
//! text object and their edits merge instead of replacing each other.
//!
//! Notes that several devices may start independently (a journal day both
//! wrote before they met) begin from [`Note::seeded`] instead: every device
//! builds the same first changes from the note's name, so they again share
//! one text object without having to receive it first.
//!
//! Beside the text, the document's top level holds plain entries
//! ([`Note::put_entry`]). The list of a person's pages and devices is a note
//! used only for its entries.

use automerge::sync::{self, SyncDoc};
use automerge::transaction::{CommitOptions, Transactable};
use automerge::{
    ActorId, AutoCommit, AutomergeError, ChangeHash, Cursor, CursorPosition, ObjId, ObjType, ROOT,
    ReadDoc, ScalarValue, Value,
};

const TEXT: &str = "text";

#[derive(Debug, thiserror::Error)]
pub enum NoteError {
    /// This device has not received the note yet, so it has nothing to edit.
    #[error("the note has not been received from another device yet")]
    NotReceived,
    #[error("the edit is based on a version this device does not have")]
    UnknownVersion,
    #[error(transparent)]
    Automerge(#[from] AutomergeError),
    #[error("unreadable sync message: {0}")]
    Message(#[from] sync::ReadMessageError),
}

/// The result of [`Note::splice_from`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spliced {
    /// The version the editor's text stands for: its base plus this edit.
    pub own: Vec<ChangeHash>,
    /// The note's version after the edit was merged in.
    pub heads: Vec<ChangeHash>,
}

/// A version as text, for handing to an editor and getting back.
pub fn version_text(version: &[ChangeHash]) -> String {
    let parts: Vec<String> = version.iter().map(ToString::to_string).collect();
    parts.join(".")
}

/// Reads [`version_text`] back. `None` when it is not a version.
pub fn parse_version(text: &str) -> Option<Vec<ChangeHash>> {
    text.split('.')
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().ok())
        .collect()
}

/// Sixteen bytes that depend only on `text`, the same on every machine and
/// in every build (two rounds of the FNV-1a hash).
fn stable_bytes(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(16);
    for offset in [0xcbf2_9ce4_8422_2325_u64, 0x8422_2325_cbf2_9ce4_u64] {
        let mut hash = offset;
        for byte in text.bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        bytes.extend_from_slice(&hash.to_be_bytes());
    }
    bytes
}

/// The position, counted in characters, of the UTF-16 offset `units`. An
/// offset inside a character or past the end moves to the nearest boundary
/// before it.
fn scalar_index(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (index, character) in text.chars().enumerate() {
        if seen + character.len_utf16() > units {
            return index;
        }
        seen += character.len_utf16();
    }
    text.chars().count()
}

/// Turns the text into `next` by removing and adding whole lines.
fn replace_lines(doc: &mut AutoCommit, object: &ObjId, next: &str) -> Result<bool, AutomergeError> {
    let current = doc.text(object)?;
    if current == next {
        return Ok(false);
    }
    let diff = similar::TextDiff::from_lines(current.as_str(), next);
    let new_lines: Vec<&str> = diff.iter_new_slices().collect();
    // Where each old line starts, counted in characters.
    let mut starts = Vec::with_capacity(diff.old_len() + 1);
    let mut position = 0;
    for line in diff.iter_old_slices() {
        starts.push(position);
        position += line.chars().count();
    }
    starts.push(position);
    // Last change first, so earlier positions stay valid.
    for operation in diff.ops().iter().rev() {
        let (tag, old, new) = operation.as_tag_tuple();
        if tag == similar::DiffTag::Equal {
            continue;
        }
        let removed = isize::try_from(starts[old.end] - starts[old.start]).unwrap_or(isize::MAX);
        let added: String = new_lines[new].concat();
        doc.splice_text(object, starts[old.start], removed, &added)?;
    }
    Ok(true)
}

#[derive(Debug)]
pub struct Note {
    doc: AutoCommit,
}

impl Note {
    /// Starts a new note holding `text`. Call this on one device only.
    pub fn create(text: &str) -> Result<Self, NoteError> {
        let mut doc = AutoCommit::new();
        let object = doc.put_object(ROOT, TEXT, ObjType::Text)?;
        doc.update_text(&object, text)?;
        Ok(Self { doc })
    }

    /// A device that will receive the note from another one.
    pub fn empty() -> Self {
        Self {
            doc: AutoCommit::new(),
        }
    }

    /// A note that any device can start by itself and still merge with the
    /// same note started elsewhere.
    ///
    /// The text object and the `seed` text are written as two changes that
    /// depend only on `name` and `seed`: the same on every device, so
    /// Automerge sees one change, not two rival ones. Devices that pass
    /// different seeds still share the text object; they just each add
    /// their own seed.
    pub fn seeded(name: &str, seed: &str) -> Result<Self, NoteError> {
        let mut doc = AutoCommit::new().with_actor(ActorId::from(stable_bytes(name)));
        let object = doc.put_object(ROOT, TEXT, ObjType::Text)?;
        doc.commit_with(CommitOptions::default().with_time(0));
        if !seed.is_empty() {
            // The seed is written under a name of its own. Two devices with
            // different seeds then make two different, valid changes; under
            // one name they would be two versions of the same change, which
            // Automerge refuses.
            doc.set_actor(ActorId::from(stable_bytes(&format!("{name}\0{seed}"))));
            doc.splice_text(&object, 0, 0, seed)?;
            doc.commit_with(CommitOptions::default().with_time(0));
        }
        // Everything after this is this device's own.
        doc.set_actor(ActorId::random());
        Ok(Self { doc })
    }

    /// The version of [`Note::seeded`] before any device edited it.
    pub fn seed_version(name: &str, seed: &str) -> Result<Vec<ChangeHash>, NoteError> {
        Ok(Self::seeded(name, seed)?.heads())
    }

    /// Sets a top-level entry. Returns whether it changed.
    pub fn put_entry(&mut self, key: &str, value: &str) -> Result<bool, NoteError> {
        if self.entry(key).as_deref() == Some(value) {
            return Ok(false);
        }
        self.doc.put(ROOT, key, value)?;
        Ok(true)
    }

    pub fn entry(&self, key: &str) -> Option<String> {
        match self.doc.get(ROOT, key) {
            Ok(Some((Value::Scalar(value), _))) => match value.as_ref() {
                ScalarValue::Str(text) => Some(text.to_string()),
                _ => None,
            },
            _ => None,
        }
    }

    /// Every top-level entry, in key order.
    pub fn entries(&self) -> Vec<(String, String)> {
        self.doc
            .keys(ROOT)
            .filter_map(|key| {
                let value = self.entry(&key)?;
                Some((key, value))
            })
            .collect()
    }

    pub fn load(bytes: &[u8]) -> Result<Self, NoteError> {
        Ok(Self {
            doc: AutoCommit::load(bytes)?,
        })
    }

    /// The whole document, history included, for storing on disk.
    pub fn save(&mut self) -> Vec<u8> {
        self.doc.save()
    }

    fn object(&self) -> Option<ObjId> {
        match self.doc.get(ROOT, TEXT) {
            Ok(Some((_, object))) => Some(object),
            _ => None,
        }
    }

    /// Whether the note exists here (created or received).
    pub fn is_ready(&self) -> bool {
        self.object().is_some()
    }

    pub fn text(&self) -> String {
        self.object()
            .and_then(|object| self.doc.text(&object).ok())
            .unwrap_or_default()
    }

    /// The version of the note right now. Keep it with any copy of the text
    /// handed to an editor or written to a file; see [`Note::set_text_from`].
    pub fn heads(&mut self) -> Vec<ChangeHash> {
        self.doc.get_heads()
    }

    /// The text as it was at `version`.
    pub fn text_at(&self, version: &[ChangeHash]) -> Result<String, NoteError> {
        let object = self.object().ok_or(NoteError::NotReceived)?;
        Ok(self.doc.text_at(&object, version)?)
    }

    fn knows(&self, version: &[ChangeHash]) -> bool {
        version
            .iter()
            .all(|hash| self.doc.get_change_by_hash(hash).is_some())
    }

    /// Records one edit an editor made to the text it holds.
    ///
    /// The editor's text is the note as it was at `base`. The edit replaces
    /// `delete` UTF-16 units at `start` (the units JavaScript strings count
    /// in) with `insert`. It is recorded as made at `base`, so text other
    /// devices added since then is kept, and it is recorded exactly as typed,
    /// with no comparison of old and new text.
    ///
    /// Returns the version the editor's text now stands for and the note's
    /// current version; they differ when other devices' edits were merged.
    pub fn splice_from(
        &mut self,
        base: &[ChangeHash],
        start: usize,
        delete: usize,
        insert: &str,
    ) -> Result<Spliced, NoteError> {
        let object = self.object().ok_or(NoteError::NotReceived)?;
        if !self.knows(base) {
            return Err(NoteError::UnknownVersion);
        }
        self.doc.isolate(base);
        let outcome = (|| {
            if delete > 0 || !insert.is_empty() {
                let text = self.doc.text(&object)?;
                let from = scalar_index(&text, start);
                let to = scalar_index(&text, start.saturating_add(delete));
                let removed = isize::try_from(to - from).unwrap_or(isize::MAX);
                self.doc.splice_text(&object, from, removed, insert)?;
            }
            Ok::<_, AutomergeError>(self.doc.get_heads())
        })();
        self.doc.integrate();
        let own = outcome?;
        Ok(Spliced {
            own,
            heads: self.doc.get_heads(),
        })
    }

    /// Records an edit that was made to an older copy of the whole text,
    /// such as a file saved by another program.
    ///
    /// `text` is what the user turned the copy taken at `base` into. The
    /// difference between those two is what the user did, and only that is
    /// applied. Comparing `text` with the note as it is now would be wrong:
    /// whatever other devices added since `base` is missing from `text`, and
    /// would be recorded as the user deleting it.
    ///
    /// The comparison is by line: a changed line is recorded as that line
    /// removed and a new one added. Two devices that rewrite the same line
    /// then end up with both lines, not with their letters interleaved.
    pub fn set_text_from(&mut self, base: &[ChangeHash], text: &str) -> Result<bool, NoteError> {
        let before = self.heads();
        Ok(self.replace_from(base, text)?.heads != before)
    }

    /// [`Note::set_text_from`], also reporting the version `text` itself
    /// stands for, as [`Note::splice_from`] does.
    pub fn replace_from(&mut self, base: &[ChangeHash], text: &str) -> Result<Spliced, NoteError> {
        let object = self.object().ok_or(NoteError::NotReceived)?;
        if !self.knows(base) {
            return Err(NoteError::UnknownVersion);
        }
        self.doc.isolate(base);
        let outcome = replace_lines(&mut self.doc, &object, text).map(|_| self.doc.get_heads());
        self.doc.integrate();
        let own = outcome?;
        Ok(Spliced {
            own,
            heads: self.doc.get_heads(),
        })
    }

    /// Makes the note read `text`, for a caller that holds the current text.
    /// Only the changed lines are recorded. Returns whether anything changed.
    /// An edit to a copy that may be out of date must go through
    /// [`Note::set_text_from`] instead.
    pub fn set_text(&mut self, text: &str) -> Result<bool, NoteError> {
        let object = self.object().ok_or(NoteError::NotReceived)?;
        Ok(replace_lines(&mut self.doc, &object, text)?)
    }

    /// A place in the text as it was at `version`, given in UTF-16 units, as
    /// something every device can find again, also after edits around it; see
    /// [`Note::find_place`].
    pub fn place_at(&self, version: &[ChangeHash], units: usize) -> Option<String> {
        let object = self.object()?;
        if !self.knows(version) {
            return None;
        }
        let text = self.doc.text_at(&object, version).ok()?;
        let index = scalar_index(&text, units);
        let place = if index >= text.chars().count() {
            CursorPosition::End
        } else {
            CursorPosition::Index(index)
        };
        let cursor = self.doc.get_cursor(&object, place, Some(version)).ok()?;
        Some(cursor.to_string())
    }

    /// Where that place is now, in UTF-16 units. `None` if it is in text this
    /// device has not received yet, or no place at all.
    pub fn find_place(&self, place: &str) -> Option<usize> {
        let object = self.object()?;
        let cursor = Cursor::try_from(place).ok()?;
        let index = self.doc.get_cursor_position(&object, &cursor, None).ok()?;
        let text = self.doc.text(&object).ok()?;
        Some(text.chars().take(index).map(char::len_utf16).sum())
    }

    /// The next sync message for the device `state` stands for, if there is
    /// anything to tell it.
    pub fn generate(&mut self, state: &mut sync::State) -> Option<Vec<u8>> {
        self.doc
            .sync()
            .generate_sync_message(state)
            .map(sync::Message::encode)
    }

    /// Every change this note has that a copy at `version` lacks, as bytes
    /// for [`Note::absorb`]; `None` when there is none. A version this note
    /// does not know counts as having nothing.
    pub fn changes_after(&mut self, version: &[ChangeHash]) -> Option<Vec<u8>> {
        if self.doc.get_heads() == version {
            return None;
        }
        let known: Vec<ChangeHash> = version
            .iter()
            .filter(|hash| self.doc.get_change_by_hash(hash).is_some())
            .copied()
            .collect();
        let bytes = self.doc.save_after(&known);
        (!bytes.is_empty()).then_some(bytes)
    }

    /// Takes in changes made by [`Note::changes_after`] on any device, in
    /// any order and any number of times. Returns whether the note changed.
    pub fn absorb(&mut self, changes: &[u8]) -> Result<bool, NoteError> {
        let before = self.doc.get_heads();
        self.doc.load_incremental(changes)?;
        Ok(self.doc.get_heads() != before)
    }

    /// Applies a sync message from another device. Returns whether the note
    /// changed (its text or its entries).
    pub fn receive(&mut self, state: &mut sync::State, message: &[u8]) -> Result<bool, NoteError> {
        let before = self.doc.get_heads();
        let message = sync::Message::decode(message)?;
        self.doc.sync().receive_sync_message(state, message)?;
        Ok(self.doc.get_heads() != before)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the sync protocol between two notes until neither has more to say.
    fn sync(a: &mut Note, b: &mut Note) {
        let mut a_state = sync::State::new();
        let mut b_state = sync::State::new();
        for _ in 0..20 {
            let to_b = a.generate(&mut a_state);
            let to_a = b.generate(&mut b_state);
            if to_b.is_none() && to_a.is_none() {
                return;
            }
            if let Some(message) = to_b {
                b.receive(&mut b_state, &message).unwrap();
            }
            if let Some(message) = to_a {
                a.receive(&mut a_state, &message).unwrap();
            }
        }
        panic!("sync did not settle");
    }

    #[test]
    fn a_place_stays_put_while_the_text_around_it_changes() {
        let mut a = Note::create("* One\n🎉 body\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        // Before "body"; the party popper is two units.
        let version = a.heads();
        let place = a.place_at(&version, 9).unwrap();
        assert_eq!(b.find_place(&place), Some(9));
        let before = b.heads();
        b.splice_from(&before, 0, 0, "#+TITLE: T\n").unwrap();
        assert_eq!(b.find_place(&place), Some(20));
        // The end stays the end.
        let end = a.place_at(&version, 14).unwrap();
        assert_eq!(b.find_place(&end), Some(25));
        // In text b does not have yet.
        a.splice_from(&version, 6, 0, "new ").unwrap();
        let version = a.heads();
        let place = a.place_at(&version, 7).unwrap();
        assert_eq!(b.find_place(&place), None);
        sync(&mut a, &mut b);
        assert_eq!(b.find_place(&place), Some(18));
        assert_eq!(b.find_place("nowhere"), None);
    }

    #[test]
    fn a_second_device_receives_the_note() {
        let source = "#+TITLE: Notes\n\n* TODO One\nbody\n";
        let mut a = Note::create(source).unwrap();
        let mut b = Note::empty();
        assert!(!b.is_ready());
        assert!(matches!(b.set_text("x"), Err(NoteError::NotReceived)));
        sync(&mut a, &mut b);
        assert_eq!(b.text(), source);
    }

    #[test]
    fn edits_in_different_places_both_survive() {
        let mut a = Note::create("* One\nfirst\n* Two\nsecond\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        // Both devices edit while disconnected.
        a.set_text("* DONE One\nfirst\n* Two\nsecond\n").unwrap();
        b.set_text("* One\nfirst\n* Two\nsecond, edited offline\n")
            .unwrap();
        sync(&mut a, &mut b);
        assert_eq!(
            a.text(),
            "* DONE One\nfirst\n* Two\nsecond, edited offline\n"
        );
        assert_eq!(a.text(), b.text());
    }

    #[test]
    fn edits_at_the_same_place_converge() {
        let mut a = Note::create("* Task\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        a.set_text("* Task\nfrom a\n").unwrap();
        b.set_text("* Task\nfrom b\n").unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        // Nothing is lost: both lines are there, in one order or the other.
        assert!(a.text().contains("from a\n") && a.text().contains("from b\n"));
    }

    #[test]
    fn an_edit_to_an_older_copy_does_not_delete_what_arrived_since() {
        let mut a = Note::create(
            "* One
body
",
        )
        .unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        // a's editor (or file) holds this copy.
        let base = a.heads();
        // Meanwhile b's addition arrives.
        b.set_text(
            "* One
body
* Two from b
",
        )
        .unwrap();
        sync(&mut a, &mut b);
        // The user's edit was made to the older copy.
        a.set_text_from(
            &base,
            "* DONE One
body
",
        )
        .unwrap();
        assert_eq!(
            a.text(),
            "* DONE One
body
* Two from b
"
        );
        sync(&mut a, &mut b);
        assert_eq!(b.text(), a.text());
    }

    #[test]
    fn the_saved_document_reloads_and_keeps_syncing() {
        let mut a = Note::create("* One\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        let mut reopened = Note::load(&b.save()).unwrap();
        reopened.set_text("* One\nafter restart\n").unwrap();
        sync(&mut a, &mut reopened);
        assert_eq!(a.text(), "* One\nafter restart\n");
    }

    #[test]
    fn non_ascii_text_round_trips() {
        let source = "* 見出し 😀\ncafé\n";
        let mut a = Note::create(source).unwrap();
        a.set_text("* 見出し 😀!\ncafé\n").unwrap();
        assert_eq!(a.text(), "* 見出し 😀!\ncafé\n");
    }

    #[test]
    fn an_editor_edit_is_recorded_at_the_version_it_was_typed_on() {
        let mut a = Note::create("* One\nbody\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        let base = a.heads();
        b.set_text("* One\nbody\n* Two from b\n").unwrap();
        sync(&mut a, &mut b);
        // a's editor still shows the older text and types "DONE " in it.
        let spliced = a.splice_from(&base, 2, 0, "DONE ").unwrap();
        assert_eq!(a.text(), "* DONE One\nbody\n* Two from b\n");
        assert_eq!(a.text_at(&spliced.own).unwrap(), "* DONE One\nbody\n");
        assert_ne!(spliced.own, spliced.heads);
        assert_eq!(spliced.heads, a.heads());
        // The next keystroke builds on the editor's own version.
        let next = a.splice_from(&spliced.own, 10, 0, "!").unwrap();
        assert_eq!(a.text_at(&next.own).unwrap(), "* DONE One!\nbody\n");
        assert_eq!(a.text(), "* DONE One!\nbody\n* Two from b\n");
    }

    #[test]
    fn an_empty_edit_reports_the_current_version() {
        let mut a = Note::create("* One\n").unwrap();
        let base = a.heads();
        let spliced = a.splice_from(&base, 0, 0, "").unwrap();
        assert_eq!(spliced.own, base);
        assert_eq!(spliced.heads, base);
    }

    #[test]
    fn editor_offsets_count_utf16_units() {
        let mut a = Note::create("😀 café\n").unwrap();
        let base = a.heads();
        // "😀" is two UTF-16 units, so "café" starts at 3.
        a.splice_from(&base, 3, 4, "thé").unwrap();
        assert_eq!(a.text(), "😀 thé\n");
    }

    #[test]
    fn an_edit_on_an_unknown_version_is_refused() {
        let mut a = Note::create("* One\n").unwrap();
        let mut other = Note::create("* Other\n").unwrap();
        let foreign = other.heads();
        assert!(matches!(
            a.splice_from(&foreign, 0, 0, "x"),
            Err(NoteError::UnknownVersion)
        ));
        assert_eq!(a.text(), "* One\n");
    }

    #[test]
    fn versions_round_trip_as_text() {
        let mut a = Note::create("* One\n").unwrap();
        let heads = a.heads();
        assert_eq!(parse_version(&version_text(&heads)), Some(heads));
        assert_eq!(parse_version("not a version"), None);
    }

    #[test]
    fn two_rewrites_of_one_line_keep_both_lines_whole() {
        let mut a = Note::create("* Tasks\n- [ ] one\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        a.set_text("* Chores\n- [ ] one\n").unwrap();
        b.set_text("* Todo\n- [ ] one\n").unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        let text = a.text();
        assert!(
            text.contains("* Chores\n") && text.contains("* Todo\n"),
            "{text:?}"
        );
        assert!(text.ends_with("- [ ] one\n"), "{text:?}");
    }

    #[test]
    fn a_line_deleted_on_one_side_and_edited_on_the_other_stays_whole() {
        let mut a = Note::create("* Scratch\nA line.\n").unwrap();
        let mut b = Note::empty();
        sync(&mut a, &mut b);
        a.set_text("* Scratch\nA line. Plus words.\n").unwrap();
        b.set_text("* Scratch\n").unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        assert_eq!(a.text(), "* Scratch\nA line. Plus words.\n");
    }

    #[test]
    fn a_note_started_on_two_devices_is_one_note() {
        let seed = "#+TITLE: Monday\n\n";
        let mut a = Note::seeded("journal-2026-11-30", seed).unwrap();
        let mut b = Note::seeded("journal-2026-11-30", seed).unwrap();
        // Identical before either device edits: the same changes, not rivals.
        assert_eq!(a.heads(), b.heads());
        assert_eq!(
            Note::seed_version("journal-2026-11-30", seed).unwrap(),
            a.heads()
        );
        assert_eq!(a.text(), seed);
        // Each writes its day without having met the other.
        a.set_text("#+TITLE: Monday\n\n* Written on a\n").unwrap();
        b.set_text("#+TITLE: Monday\n\n* Written on b\n").unwrap();
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        let text = a.text();
        assert!(text.starts_with(seed), "{text:?}");
        assert_eq!(text.matches("#+TITLE").count(), 1, "{text:?}");
        assert!(
            text.contains("* Written on a\n") && text.contains("* Written on b\n"),
            "{text:?}"
        );
    }

    #[test]
    fn different_names_or_seeds_do_not_collide() {
        let mut a = Note::seeded("one", "").unwrap();
        let mut b = Note::seeded("two", "").unwrap();
        assert_ne!(a.heads(), b.heads());
        // Different seeds under one name still share the text object: both
        // seeds and both edits are kept.
        let mut c = Note::seeded("day", "old template\n").unwrap();
        let mut d = Note::seeded("day", "new template\n").unwrap();
        c.set_text("old template\nfrom c\n").unwrap();
        d.set_text("new template\nfrom d\n").unwrap();
        sync(&mut c, &mut d);
        assert_eq!(c.text(), d.text());
        for part in ["old template\n", "new template\n", "from c\n", "from d\n"] {
            assert!(c.text().contains(part), "{:?}", c.text());
        }
    }

    #[test]
    fn text_written_before_meeting_is_added_to_what_the_other_device_has() {
        let seed = "#+TITLE: Monday\n\n";
        let mut a = Note::seeded("day", seed).unwrap();
        a.set_text("#+TITLE: Monday\n\n* From a\n").unwrap();
        // b held its day as plain text and now meets the note: its text is
        // an edit of the seed, not of what a wrote.
        let mut b = Note::seeded("day", seed).unwrap();
        sync(&mut a, &mut b);
        let start = Note::seed_version("day", seed).unwrap();
        let applied = b
            .replace_from(&start, "#+TITLE: Monday\n\n* From b\n")
            .unwrap();
        assert_eq!(
            b.text_at(&applied.own).unwrap(),
            "#+TITLE: Monday\n\n* From b\n"
        );
        let text = b.text();
        assert!(
            text.contains("* From a\n") && text.contains("* From b\n"),
            "{text:?}"
        );
        assert_eq!(text.matches("#+TITLE").count(), 1);
    }

    #[test]
    fn entries_sync_and_keep_both_devices_additions() {
        let mut a = Note::seeded("index", "").unwrap();
        let mut b = Note::seeded("index", "").unwrap();
        assert!(a.put_entry("page:1", "one").unwrap());
        assert!(!a.put_entry("page:1", "one").unwrap());
        b.put_entry("page:2", "two").unwrap();
        sync(&mut a, &mut b);
        let expected = vec![
            ("page:1".to_owned(), "one".to_owned()),
            ("page:2".to_owned(), "two".to_owned()),
        ];
        assert_eq!(a.entries(), expected);
        assert_eq!(b.entries(), expected);
        assert_eq!(a.entry("missing"), None);
    }
}
