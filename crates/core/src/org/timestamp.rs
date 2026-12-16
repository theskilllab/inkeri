use std::fmt;
use std::str::FromStr;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum TimestampError {
    UnexpectedEnd,
    InvalidFormat(String),
    InvalidDate { year: i32, month: u8, day: u8 },
    InvalidTime { hour: u8, minute: u8 },
    InvalidWeekday(String),
    InvalidInterval(String),
}

impl fmt::Display for TimestampError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnexpectedEnd => f.write_str("timestamp ended unexpectedly"),
            Self::InvalidFormat(message) => write!(f, "invalid timestamp: {message}"),
            Self::InvalidDate { year, month, day } => {
                write!(f, "invalid date: {year:04}-{month:02}-{day:02}")
            }
            Self::InvalidTime { hour, minute } => {
                write!(f, "invalid time: {hour:02}:{minute:02}")
            }
            Self::InvalidWeekday(value) => write!(f, "invalid weekday: {value}"),
            Self::InvalidInterval(value) => write!(f, "invalid interval: {value}"),
        }
    }
}

impl std::error::Error for TimestampError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum Weekday {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

impl Weekday {
    pub const ALL: [Self; 7] = [
        Self::Mon,
        Self::Tue,
        Self::Wed,
        Self::Thu,
        Self::Fri,
        Self::Sat,
        Self::Sun,
    ];

    pub fn from_abbrev(value: &str) -> Option<Self> {
        let mut chars = value.chars();
        let first = chars.next()?.to_ascii_lowercase();
        let second = chars.next()?.to_ascii_lowercase();
        let third = chars.next()?.to_ascii_lowercase();
        if chars.next().is_some() {
            return None;
        }
        match (first, second, third) {
            ('m', 'o', 'n') => Some(Self::Mon),
            ('t', 'u', 'e') => Some(Self::Tue),
            ('w', 'e', 'd') => Some(Self::Wed),
            ('t', 'h', 'u') => Some(Self::Thu),
            ('f', 'r', 'i') => Some(Self::Fri),
            ('s', 'a', 't') => Some(Self::Sat),
            ('s', 'u', 'n') => Some(Self::Sun),
            _ => None,
        }
    }

    pub const fn index(self) -> u8 {
        self as u8
    }

    pub const fn from_index(index: u8) -> Self {
        match index % 7 {
            0 => Self::Mon,
            1 => Self::Tue,
            2 => Self::Wed,
            3 => Self::Thu,
            4 => Self::Fri,
            5 => Self::Sat,
            _ => Self::Sun,
        }
    }

    pub const fn abbrev(self) -> &'static str {
        match self {
            Self::Mon => "Mon",
            Self::Tue => "Tue",
            Self::Wed => "Wed",
            Self::Thu => "Thu",
            Self::Fri => "Fri",
            Self::Sat => "Sat",
            Self::Sun => "Sun",
        }
    }
}

impl fmt::Display for Weekday {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.abbrev())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Date {
    pub year: i32,
    pub month: u8,
    pub day: u8,
}

impl Date {
    pub const fn is_leap_year(year: i32) -> bool {
        (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
    }

    pub const fn days_in_month(year: i32, month: u8) -> u8 {
        match month {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 if Self::is_leap_year(year) => 29,
            2 => 28,
            _ => 0,
        }
    }

    pub fn new(year: i32, month: u8, day: u8) -> Result<Self, TimestampError> {
        if !(1..=12).contains(&month) || day == 0 || day > Self::days_in_month(year, month) {
            return Err(TimestampError::InvalidDate { year, month, day });
        }
        Ok(Self { year, month, day })
    }

    pub fn from_ymd(year: i32, month: u8, day: u8) -> Result<Self, TimestampError> {
        Self::new(year, month, day)
    }

    pub fn to_epoch_day(self) -> i64 {
        let year = if self.month <= 2 {
            i64::from(self.year) - 1
        } else {
            i64::from(self.year)
        };
        let era = if year >= 0 { year } else { year - 399 } / 400;
        let year_of_era = year - era * 400;
        let month_prime = (i64::from(self.month) + 9) % 12;
        let day_of_year = (153 * month_prime + 2) / 5 + i64::from(self.day) - 1;
        let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
        era * 146_097 + day_of_era - 719_468
    }

    pub fn weekday(self) -> Weekday {
        Weekday::from_index((self.to_epoch_day() + 3).rem_euclid(7) as u8)
    }

    pub fn days_until(self, other: Self) -> i64 {
        other.to_epoch_day() - self.to_epoch_day()
    }

    pub fn add_days(self, days: i64) -> Self {
        let epoch = self.to_epoch_day() + days;
        Self::from_epoch_day(epoch)
    }

    pub fn from_epoch_day(epoch: i64) -> Self {
        let z = epoch + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let day_of_era = z - era * 146_097;
        let year_of_era =
            (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
        let year = year_of_era + era * 400;
        let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
        let month_prime = (5 * day_of_year + 2) / 153;
        let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
        let month = if month_prime < 10 {
            month_prime + 3
        } else {
            month_prime - 9
        };
        let year = if month <= 2 { year + 1 } else { year };
        Self {
            year: i32::try_from(year).unwrap_or(i32::MAX),
            month: u8::try_from(month).unwrap_or(1),
            day: u8::try_from(day).unwrap_or(1),
        }
    }
}

impl fmt::Display for Date {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

impl FromStr for Date {
    type Err = TimestampError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        parse_date(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct ClockTime {
    pub hour: u8,
    pub minute: u8,
}

impl ClockTime {
    pub fn new(hour: u8, minute: u8) -> Result<Self, TimestampError> {
        if hour > 23 || minute > 59 {
            return Err(TimestampError::InvalidTime { hour, minute });
        }
        Ok(Self { hour, minute })
    }

    pub const fn minutes_since_midnight(self) -> u16 {
        self.hour as u16 * 60 + self.minute as u16
    }
}

impl fmt::Display for ClockTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:02}:{:02}", self.hour, self.minute)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum TimestampKind {
    Active,
    Inactive,
}

impl TimestampKind {
    pub const fn opening(self) -> char {
        match self {
            Self::Active => '<',
            Self::Inactive => '[',
        }
    }

    pub const fn closing(self) -> char {
        match self {
            Self::Active => '>',
            Self::Inactive => ']',
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum IntervalKind {
    Cumulate,
    CatchUp,
    Restart,
}

impl IntervalKind {
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::Cumulate => "+",
            Self::CatchUp => "++",
            Self::Restart => ".+",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum IntervalUnit {
    Hour,
    Day,
    Week,
    Month,
    Year,
}

impl IntervalUnit {
    pub const fn suffix(self) -> char {
        match self {
            Self::Hour => 'h',
            Self::Day => 'd',
            Self::Week => 'w',
            Self::Month => 'm',
            Self::Year => 'y',
        }
    }

    pub const fn from_char(value: char) -> Option<Self> {
        match value {
            'h' | 'H' => Some(Self::Hour),
            'd' | 'D' => Some(Self::Day),
            'w' | 'W' => Some(Self::Week),
            'm' | 'M' => Some(Self::Month),
            'y' | 'Y' => Some(Self::Year),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Interval {
    pub kind: IntervalKind,
    pub value: u32,
    pub unit: IntervalUnit,
}

impl fmt::Display for Interval {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}{}{}",
            self.kind.prefix(),
            self.value,
            self.unit.suffix()
        )
    }
}

impl FromStr for Interval {
    type Err = TimestampError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        parse_interval(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Warning {
    pub strong: bool,
    pub value: u32,
    pub unit: IntervalUnit,
}

impl fmt::Display for Warning {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(if self.strong { "--" } else { "-" })?;
        write!(f, "{}{}", self.value, self.unit.suffix())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum TimestampEnd {
    Time(ClockTime),
    Date {
        kind: TimestampKind,
        date: Date,
        time: Option<ClockTime>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Timestamp {
    pub kind: TimestampKind,
    pub date: Date,
    pub time: Option<ClockTime>,
    pub end: Option<TimestampEnd>,
    pub repeater: Option<Interval>,
    pub warning: Option<Warning>,
}

impl Timestamp {
    pub fn new(kind: TimestampKind, date: Date) -> Self {
        Self {
            kind,
            date,
            time: None,
            end: None,
            repeater: None,
            warning: None,
        }
    }

    pub fn active(date: Date) -> Self {
        Self::new(TimestampKind::Active, date)
    }

    pub fn inactive(date: Date) -> Self {
        Self::new(TimestampKind::Inactive, date)
    }

    pub fn with_time(mut self, time: ClockTime) -> Self {
        self.time = Some(time);
        self
    }

    pub fn sort_key(&self) -> (i64, u16) {
        (
            self.date.to_epoch_day(),
            self.time.map_or(0, ClockTime::minutes_since_midnight),
        )
    }

    pub fn end_date(&self) -> Date {
        match &self.end {
            Some(TimestampEnd::Date { date, .. }) => *date,
            Some(TimestampEnd::Time(_)) | None => self.date,
        }
    }

    pub fn parse_prefix(input: &str) -> Result<(Self, usize), TimestampError> {
        let tokens = Tokens::new(input);
        let Some((kind, inner, end_index)) = tokens.timestamp_body(0)? else {
            return Err(TimestampError::UnexpectedEnd);
        };
        let mut timestamp = parse_inner(inner, kind)?;
        let mut consumed = end_index;

        if let Some(after_dashes) = skip_range_marker(input, consumed)
            && tokens.is_timestamp_start(after_dashes)
        {
            let (end_timestamp, end_consumed) = Self::parse_prefix(&input[after_dashes..])?;
            if end_timestamp.end.is_some() {
                return Err(TimestampError::InvalidFormat(
                    "nested timestamp range".into(),
                ));
            }
            timestamp.end = Some(TimestampEnd::Date {
                kind: end_timestamp.kind,
                date: end_timestamp.date,
                time: end_timestamp.time,
            });
            if timestamp.repeater.is_none() {
                timestamp.repeater = end_timestamp.repeater;
            }
            if timestamp.warning.is_none() {
                timestamp.warning = end_timestamp.warning;
            }
            consumed = after_dashes + end_consumed;
        }

        Ok((timestamp, consumed))
    }
}

impl fmt::Display for Timestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}{} {}{}{}{}",
            self.kind.opening(),
            self.date,
            self.date.weekday().abbrev(),
            self.time.map(|time| format!(" {time}")).unwrap_or_default(),
            self.repeater
                .map(|value| format!(" {value}"))
                .unwrap_or_default(),
            self.warning
                .map(|value| format!(" {value}"))
                .unwrap_or_default(),
        )?;
        if let Some(TimestampEnd::Time(time)) = self.end {
            write!(f, "-{time}")?;
        }
        write!(f, "{}", self.kind.closing())?;
        if let Some(TimestampEnd::Date { kind, date, time }) = self.end {
            write!(
                f,
                "--{}{} {}{}{}",
                kind.opening(),
                date,
                date.weekday().abbrev(),
                time.map(|time| format!(" {time}")).unwrap_or_default(),
                kind.closing()
            )?;
        }
        Ok(())
    }
}

impl FromStr for Timestamp {
    type Err = TimestampError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let (timestamp, consumed) = Self::parse_prefix(value)?;
        if consumed != value.len() {
            return Err(TimestampError::InvalidFormat(format!(
                "trailing input: {:?}",
                &value[consumed..]
            )));
        }
        Ok(timestamp)
    }
}

pub fn scan_timestamps(text: &str) -> Vec<(usize, Timestamp)> {
    let mut found = Vec::new();
    let mut index = 0;
    while index < text.len() {
        let rest = &text[index..];
        if (rest.starts_with('<') || rest.starts_with('['))
            && let Ok((timestamp, consumed)) = Timestamp::parse_prefix(rest)
        {
            found.push((index, timestamp));
            index += consumed;
            continue;
        }
        index += rest.chars().next().map_or(1, char::len_utf8);
    }
    found
}

fn parse_inner(inner: &str, kind: TimestampKind) -> Result<Timestamp, TimestampError> {
    let tokens: Vec<&str> = inner.split_whitespace().collect();
    let date_token = tokens.first().ok_or(TimestampError::UnexpectedEnd)?;
    let date = parse_date(date_token)?;
    let mut time = None;
    let mut end = None;
    let mut repeater = None;
    let mut warning = None;
    let mut index = 1;

    if let Some(token) = tokens.get(index)
        && Weekday::from_abbrev(token).is_some()
    {
        index += 1;
    }

    if let Some(token) = tokens.get(index)
        && looks_like_time(token)
    {
        let (start, end_time) = parse_time_token(token)?;
        time = Some(start);
        if let Some(end_time) = end_time {
            end = Some(TimestampEnd::Time(end_time));
        }
        index += 1;
    }

    for token in &tokens[index..] {
        if token.starts_with('-') {
            warning = Some(parse_warning(token)?);
        } else {
            repeater = Some(parse_interval(token)?);
        }
    }

    Ok(Timestamp {
        kind,
        date,
        time,
        end,
        repeater,
        warning,
    })
}

fn parse_date(value: &str) -> Result<Date, TimestampError> {
    let mut parts = value.split('-');
    let year = parts
        .next()
        .ok_or_else(|| TimestampError::InvalidFormat(format!("date {value:?}")))?
        .parse::<i32>()
        .map_err(|_| TimestampError::InvalidFormat(format!("year in {value:?}")))?;
    let month = parts
        .next()
        .ok_or_else(|| TimestampError::InvalidFormat(format!("month in {value:?}")))?
        .parse::<u8>()
        .map_err(|_| TimestampError::InvalidFormat(format!("month in {value:?}")))?;
    let day = parts
        .next()
        .ok_or_else(|| TimestampError::InvalidFormat(format!("day in {value:?}")))?
        .parse::<u8>()
        .map_err(|_| TimestampError::InvalidFormat(format!("day in {value:?}")))?;
    if parts.next().is_some() {
        return Err(TimestampError::InvalidFormat(format!("date {value:?}")));
    }
    Date::new(year, month, day)
}

fn looks_like_time(value: &str) -> bool {
    value.contains(':')
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || c == ':' || c == '-')
}

fn parse_time_token(value: &str) -> Result<(ClockTime, Option<ClockTime>), TimestampError> {
    if let Some((start, end)) = value.split_once('-') {
        Ok((parse_clock(start)?, Some(parse_clock(end)?)))
    } else {
        Ok((parse_clock(value)?, None))
    }
}

fn parse_clock(value: &str) -> Result<ClockTime, TimestampError> {
    let (hour, minute) = value
        .split_once(':')
        .ok_or_else(|| TimestampError::InvalidFormat(format!("time {value:?}")))?;
    let hour = hour
        .parse::<u8>()
        .map_err(|_| TimestampError::InvalidFormat(format!("time {value:?}")))?;
    let minute = minute
        .parse::<u8>()
        .map_err(|_| TimestampError::InvalidFormat(format!("time {value:?}")))?;
    ClockTime::new(hour, minute)
}

fn parse_interval(value: &str) -> Result<Interval, TimestampError> {
    let (kind, rest) = if let Some(rest) = value.strip_prefix("++") {
        (IntervalKind::CatchUp, rest)
    } else if let Some(rest) = value.strip_prefix(".+") {
        (IntervalKind::Restart, rest)
    } else if let Some(rest) = value.strip_prefix('+') {
        (IntervalKind::Cumulate, rest)
    } else {
        return Err(TimestampError::InvalidInterval(value.into()));
    };
    let (number, unit) =
        split_interval_value(rest).ok_or_else(|| TimestampError::InvalidInterval(value.into()))?;
    Ok(Interval {
        kind,
        value: number,
        unit,
    })
}

fn parse_warning(value: &str) -> Result<Warning, TimestampError> {
    let (strong, rest) = if let Some(rest) = value.strip_prefix("--") {
        (true, rest)
    } else if let Some(rest) = value.strip_prefix('-') {
        (false, rest)
    } else {
        return Err(TimestampError::InvalidInterval(value.into()));
    };
    let (number, unit) =
        split_interval_value(rest).ok_or_else(|| TimestampError::InvalidInterval(value.into()))?;
    Ok(Warning {
        strong,
        value: number,
        unit,
    })
}

fn split_interval_value(value: &str) -> Option<(u32, IntervalUnit)> {
    let unit_char = value.chars().last()?;
    let unit = IntervalUnit::from_char(unit_char)?;
    let number = value[..value.len() - unit_char.len_utf8()]
        .parse::<u32>()
        .ok()?;
    if number == 0 {
        return None;
    }
    Some((number, unit))
}

fn skip_range_marker(input: &str, from: usize) -> Option<usize> {
    let rest = input.get(from..)?;
    let trimmed = rest.trim_start();
    let dashes = trimmed.strip_prefix("--")?;
    let after = dashes.trim_start();
    Some(input.len() - after.len())
}

struct Tokens<'a> {
    input: &'a str,
}

impl<'a> Tokens<'a> {
    const fn new(input: &'a str) -> Self {
        Self { input }
    }

    fn timestamp_body(
        &self,
        from: usize,
    ) -> Result<Option<(TimestampKind, &'a str, usize)>, TimestampError> {
        let Some(rest) = self.input.get(from..) else {
            return Ok(None);
        };
        let mut chars = rest.char_indices();
        let Some((_, opening)) = chars.next() else {
            return Ok(None);
        };
        let (kind, closing) = match opening {
            '<' => (TimestampKind::Active, '>'),
            '[' => (TimestampKind::Inactive, ']'),
            _ => return Ok(None),
        };
        let inner_start = opening.len_utf8();
        for (offset, character) in chars {
            if character == closing {
                return Ok(Some((
                    kind,
                    &rest[inner_start..offset],
                    from + offset + character.len_utf8(),
                )));
            }
        }
        Err(TimestampError::UnexpectedEnd)
    }

    fn is_timestamp_start(&self, index: usize) -> bool {
        matches!(self.input.as_bytes().get(index), Some(b'<' | b'['))
    }
}
