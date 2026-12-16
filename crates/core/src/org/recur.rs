//! Repeater expansion for the agenda.
//!
//! Org stores a repeater on the timestamp (`SCHEDULED: <2026-11-05 Thu +1w>`)
//! but every view needs the dates the item lands on. This module is the single
//! rule for that expansion, so the derived index, the check-off write and the
//! tests all agree.
//!
//! Rules:
//! - An occurrence is always `base + n * interval` from the timestamp's own
//!   date, so month steps stay anchored and never drift (`31 Jan +1m` is the
//!   last day of February, then the last day of March, and so on).
//! - The agenda starts at the first occurrence on or after the reference date
//!   (today), so a repeating task is never "overdue" because its anchor is old.
//! - `+` (cumulate) and `++` (catch-up) both advance from the anchor when the
//!   item is checked off. `.+` (restart) advances from the completion date.
//! - Hour repeaters are not expanded: the agenda groups by calendar day, and
//!   the index stores no sub-day schedule. They keep their base date.
//! - Expansion is capped, so a corrupt or absurd interval cannot spin.

use super::model::Planning;
use super::timestamp::{Date, Interval, IntervalKind, IntervalUnit, Timestamp};

/// The most occurrences one timestamp can produce in a single query.
pub const MAX_OCCURRENCES: usize = 512;

/// `date` moved by `months`, clamped to the target month's last day.
fn add_months(date: Date, months: i64) -> Date {
    let total = i64::from(date.year) * 12 + i64::from(date.month) - 1 + months;
    let year = total.div_euclid(12);
    let month = (total.rem_euclid(12) + 1) as u8;
    let year = i32::try_from(year).unwrap_or(if year < 0 { i32::MIN } else { i32::MAX });
    let day = date.day.min(Date::days_in_month(year, month));
    Date { year, month, day }
}

impl Interval {
    /// The `n`th occurrence after the anchor (`n = 0` is the anchor itself).
    /// `None` when the unit cannot be expanded on a calendar-day agenda.
    pub fn nth(self, base: Date, n: u64) -> Option<Date> {
        if self.value == 0 {
            return None;
        }
        let steps = u64::from(self.value).checked_mul(n)?;
        match self.unit {
            IntervalUnit::Hour => None,
            IntervalUnit::Day | IntervalUnit::Week => {
                let days = if self.unit == IntervalUnit::Week {
                    steps.checked_mul(7)?
                } else {
                    steps
                };
                Some(base.add_days(i64::try_from(days).ok()?))
            }
            IntervalUnit::Month => Some(add_months(base, i64::try_from(steps).ok()?)),
            IntervalUnit::Year => {
                let months = steps.checked_mul(12)?;
                Some(add_months(base, i64::try_from(months).ok()?))
            }
        }
    }
}

/// Rough step size in days, used only to estimate the first occurrence.
fn step_days(interval: Interval) -> u64 {
    let value = u64::from(interval.value).max(1);
    match interval.unit {
        IntervalUnit::Hour => 1,
        IntervalUnit::Day => value,
        IntervalUnit::Week => value.saturating_mul(7),
        IntervalUnit::Month => value.saturating_mul(30),
        IntervalUnit::Year => value.saturating_mul(365),
    }
}

/// The first occurrence on or after `from`.
pub fn first_on_or_after(interval: Interval, base: Date, from: Date) -> Option<Date> {
    if interval.unit == IntervalUnit::Hour {
        return Some(base).filter(|date| *date >= from);
    }
    let delta = base.days_until(from);
    let mut guess = if delta <= 0 {
        0
    } else {
        u64::try_from(delta).ok()? / step_days(interval)
    };
    // Back off two steps so rounding in the day estimate cannot skip the first
    // occurrence; `nth` is exact from there.
    guess = guess.saturating_sub(2);
    loop {
        let date = interval.nth(base, guess)?;
        if date >= from {
            return Some(date);
        }
        guess = guess.checked_add(1)?;
    }
}

fn in_range(date: Date, from: Option<Date>, to: Option<Date>) -> bool {
    from.is_none_or(|start| date >= start) && to.is_none_or(|end| date <= end)
}

/// Every date this timestamp lands on between `from` and `to` (inclusive).
/// A timestamp without a repeater yields its own date when it is in range.
pub fn occurrences(
    timestamp: &Timestamp,
    from: Option<Date>,
    to: Option<Date>,
    limit: usize,
) -> Vec<Date> {
    let Some(interval) = timestamp.repeater else {
        return if in_range(timestamp.date, from, to) {
            vec![timestamp.date]
        } else {
            Vec::new()
        };
    };
    if interval.unit == IntervalUnit::Hour {
        return if in_range(timestamp.date, from, to) {
            vec![timestamp.date]
        } else {
            Vec::new()
        };
    }
    let start = from.unwrap_or(timestamp.date);
    let Some(mut date) = first_on_or_after(interval, timestamp.date, start) else {
        return Vec::new();
    };
    let mut dates = Vec::new();
    let cap = limit.min(MAX_OCCURRENCES);
    while dates.len() < cap && to.is_none_or(|end| date <= end) {
        dates.push(date);
        let Some(next) = first_on_or_after(interval, timestamp.date, date.add_days(1)) else {
            break;
        };
        if next <= date {
            break;
        }
        date = next;
    }
    dates
}

/// Advance a repeating timestamp to its next occurrence after `done`.
///
/// `+` and `++` keep the anchor's phase; `.+` restarts from the completion
/// date. A timestamp without a repeater is left alone.
pub fn advance_on_done(timestamp: &mut Timestamp, done: Date) {
    let Some(interval) = timestamp.repeater else {
        return;
    };
    let next = match interval.kind {
        IntervalKind::Restart => interval.nth(done, 1),
        IntervalKind::Cumulate | IntervalKind::CatchUp => {
            first_on_or_after(interval, timestamp.date, done.add_days(1))
        }
    };
    if let Some(date) = next.filter(|date| *date > timestamp.date) {
        timestamp.date = date;
    }
}

/// Advance every repeating timestamp on a heading when it is checked off.
pub fn advance_planning(planning: &mut Planning, done: Date) {
    for timestamp in [&mut planning.scheduled, &mut planning.deadline]
        .into_iter()
        .flatten()
    {
        advance_on_done(timestamp, done);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::org::timestamp::{Timestamp, TimestampKind};

    fn date(value: &str) -> Date {
        value.parse().unwrap()
    }

    fn repeating(value: &str, repeater: &str) -> Timestamp {
        let mut timestamp = Timestamp::new(TimestampKind::Active, date(value));
        timestamp.repeater = Some(repeater.parse().unwrap());
        timestamp
    }

    #[test]
    fn no_repeater_keeps_its_date_only_in_range() {
        let stamp = Timestamp::new(TimestampKind::Active, date("2026-11-09"));
        assert_eq!(
            occurrences(
                &stamp,
                Some(date("2026-11-01")),
                Some(date("2026-11-30")),
                10
            ),
            vec![date("2026-11-09")]
        );
        assert!(occurrences(&stamp, Some(date("2026-11-10")), None, 10).is_empty());
    }

    #[test]
    fn weekly_occurrences_start_at_the_first_on_or_after_today() {
        let stamp = repeating("2026-01-05", "+1w");
        let dates = occurrences(
            &stamp,
            Some(date("2026-11-09")),
            Some(date("2026-12-07")),
            10,
        );
        assert_eq!(
            dates,
            vec![
                date("2026-11-09"),
                date("2026-11-16"),
                date("2026-11-23"),
                date("2026-11-30"),
                date("2026-12-07"),
            ]
        );
    }

    #[test]
    fn an_old_anchor_is_not_overdue() {
        let stamp = repeating("2020-01-06", "+1w");
        let dates = occurrences(
            &stamp,
            Some(date("2026-11-09")),
            Some(date("2026-11-20")),
            1,
        );
        assert_eq!(dates, vec![date("2026-11-09")]);
    }

    #[test]
    fn month_steps_clamp_and_stay_anchored() {
        let stamp = repeating("2026-01-31", "+1m");
        let dates = occurrences(
            &stamp,
            Some(date("2026-02-01")),
            Some(date("2026-05-01")),
            10,
        );
        assert_eq!(
            dates,
            vec![date("2026-02-28"), date("2026-03-31"), date("2026-04-30"),]
        );
    }

    #[test]
    fn done_advances_cumulate_and_restart_differently() {
        let mut cumulate = repeating("2026-11-02", "+1w");
        advance_on_done(&mut cumulate, date("2026-11-11"));
        assert_eq!(cumulate.date, date("2026-11-16"));

        let mut restart = repeating("2026-11-02", ".+1w");
        advance_on_done(&mut restart, date("2026-11-11"));
        assert_eq!(restart.date, date("2026-11-18"));
    }

    #[test]
    fn hour_repeaters_are_not_expanded() {
        let stamp = repeating("2026-11-09", "+6h");
        assert_eq!(
            occurrences(&stamp, Some(date("2026-11-01")), None, 10),
            vec![date("2026-11-09")]
        );
        let mut stamp = repeating("2026-11-09", "+6h");
        advance_on_done(&mut stamp, date("2026-11-09"));
        assert_eq!(stamp.date, date("2026-11-09"));
    }
}
