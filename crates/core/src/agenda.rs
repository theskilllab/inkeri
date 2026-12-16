use crate::org::{Date, Document, Heading, Timestamp};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgendaKind {
    Scheduled,
    Deadline,
    Closed,
}

impl AgendaKind {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Scheduled => "SCHEDULED",
            Self::Deadline => "DEADLINE",
            Self::Closed => "CLOSED",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AgendaOptions {
    pub from: Option<Date>,
    pub to: Option<Date>,
    pub include_closed: bool,
}

#[derive(Debug, Clone)]
pub struct AgendaEntry<'a> {
    pub heading_index: usize,
    pub heading: &'a Heading,
    pub kind: AgendaKind,
    pub timestamp: &'a Timestamp,
}

pub fn agenda<'a>(
    document: &'a Document,
    keywords: &crate::org::TodoKeywords,
    options: &AgendaOptions,
) -> Vec<AgendaEntry<'a>> {
    let mut entries = Vec::new();
    for (heading_index, heading) in document.headings.iter().enumerate() {
        if !options.include_closed && heading.is_closed(keywords) {
            continue;
        }
        let planning = &heading.planning;
        for (kind, timestamp) in [
            (AgendaKind::Scheduled, planning.scheduled.as_ref()),
            (AgendaKind::Deadline, planning.deadline.as_ref()),
            (AgendaKind::Closed, planning.closed.as_ref()),
        ] {
            let Some(timestamp) = timestamp else {
                continue;
            };
            if let Some(from) = options.from
                && timestamp.date < from
            {
                continue;
            }
            if let Some(to) = options.to
                && timestamp.date > to
            {
                continue;
            }
            entries.push(AgendaEntry {
                heading_index,
                heading,
                kind,
                timestamp,
            });
        }
    }

    entries.sort_by(|left, right| {
        left.timestamp
            .sort_key()
            .cmp(&right.timestamp.sort_key())
            .then_with(|| kind_order(left.kind).cmp(&kind_order(right.kind)))
            .then_with(|| left.heading.line.cmp(&right.heading.line))
    });
    entries
}

pub fn open_todos<'a>(
    document: &'a Document,
    keywords: &crate::org::TodoKeywords,
) -> Vec<(usize, &'a Heading)> {
    let mut todos: Vec<(usize, &Heading)> = document
        .headings
        .iter()
        .enumerate()
        .filter(|(_, heading)| heading.is_open(keywords))
        .collect();
    todos.sort_by(|(left_index, left), (right_index, right)| {
        left.planning
            .scheduled
            .as_ref()
            .map(Timestamp::sort_key)
            .cmp(&right.planning.scheduled.as_ref().map(Timestamp::sort_key))
            .then_with(|| left.line.cmp(&right.line))
            .then_with(|| left_index.cmp(right_index))
    });
    todos
}

const fn kind_order(kind: AgendaKind) -> u8 {
    match kind {
        AgendaKind::Scheduled => 0,
        AgendaKind::Deadline => 1,
        AgendaKind::Closed => 2,
    }
}
