use chrono::{DateTime, FixedOffset, Utc};
use serde_json::Value;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAX_LINE_BYTES: u64 = 128 * 1024;
const MAX_SAFE_JS_INTEGER: u64 = (1 << 53) - 1;

fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            std::env::var_os(home).map(|path| PathBuf::from(path).join(".codex"))
        })
}

pub(crate) fn today_tokens(start: &str, end: &str) -> Option<u64> {
    let start = DateTime::parse_from_rfc3339(start).ok()?;
    let end = DateTime::parse_from_rfc3339(end).ok()?;
    let now = DateTime::<Utc>::from(SystemTime::now());
    // Day boundaries come from the WebView's local timezone, including DST transitions.
    if now < start || now >= end || (end - start).num_hours() > 25 {
        return None;
    }
    let mut usage = DailyUsage::new(start, end);
    let home = codex_home()?;
    usage.scan(&home.join("sessions"), 3).ok()?;
    usage.scan(&home.join("archived_sessions"), 3).ok()?;
    usage
        .has_logs
        .then_some(usage.total.min(MAX_SAFE_JS_INTEGER))
}

struct DailyUsage {
    start: DateTime<FixedOffset>,
    end: DateTime<FixedOffset>,
    total: u64,
    has_logs: bool,
    seen: HashSet<(DateTime<FixedOffset>, Option<u64>, u64)>,
}

impl DailyUsage {
    fn new(start: DateTime<FixedOffset>, end: DateTime<FixedOffset>) -> Self {
        Self {
            start,
            end,
            total: 0,
            has_logs: false,
            seen: HashSet::new(),
        }
    }

    fn scan(&mut self, dir: &Path, depth: usize) -> io::Result<()> {
        match fs::symlink_metadata(dir) {
            Ok(meta) if !meta.file_type().is_dir() => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
            Ok(_) => {}
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() && depth > 0 {
                self.scan(&entry.path(), depth - 1)?;
            } else if kind.is_file() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
                    continue;
                }
                // An untouched session cannot contain events from today.
                let metadata = match entry.metadata() {
                    Ok(metadata) => metadata,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(err) => return Err(err),
                };
                if metadata
                    .modified()
                    .is_ok_and(|mtime| DateTime::<Utc>::from(mtime) < self.start)
                {
                    self.has_logs = true;
                    continue;
                }
                match File::open(entry.path()) {
                    Ok(file) => {
                        self.read_rollout(&mut BufReader::new(file))?;
                        self.has_logs = true;
                    }
                    // Codex may archive or remove a rollout while we inspect the directories.
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(err) => return Err(err),
                }
            }
        }
        Ok(())
    }

    fn read_rollout(&mut self, reader: &mut impl BufRead) -> io::Result<()> {
        let mut line = Vec::new();
        let mut previous_total = None;
        loop {
            line.clear();
            let size = reader.take(MAX_LINE_BYTES).read_until(b'\n', &mut line)?;
            if size == 0 {
                return Ok(());
            }
            if size as u64 == MAX_LINE_BYTES && line.last() != Some(&b'\n') {
                reader.skip_until(b'\n')?;
                continue;
            }
            let tag = b"\"token_count\"";
            if !line.windows(tag.len()).any(|part| part == tag) {
                continue;
            }
            let Ok(event) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if event["type"] != "event_msg" || event["payload"]["type"] != "token_count" {
                continue;
            }
            let Some(timestamp) = event["timestamp"]
                .as_str()
                .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
            else {
                continue;
            };
            let info = &event["payload"]["info"];
            let total = info["total_token_usage"]["total_tokens"].as_u64();
            let last = info["last_token_usage"]["total_tokens"].as_u64();
            let increment = total
                .zip(previous_total)
                .and_then(|(current, previous)| current.checked_sub(previous))
                .or(last)
                .or(total)
                .unwrap_or(0);
            previous_total = total.or(previous_total);

            // Cumulative snapshots also appear in rate-limit updates. Only count their increments.
            // Identical records can occur again in a copied or archived rollout.
            if timestamp >= self.start
                && timestamp < self.end
                && increment > 0
                && self.seen.insert((timestamp, total, increment))
            {
                self.total = self.total.saturating_add(increment);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(value: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(value).unwrap()
    }

    #[test]
    fn counts_midnight_in_the_reported_timezone_and_deduplicates_snapshots() {
        let mut usage = DailyUsage::new(
            utc("2026-12-03T00:00:00+08:00"),
            utc("2026-12-04T00:00:00+08:00"),
        );
        let rollout = br#"{"timestamp":"2026-12-02T15:59:59.900Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":120},"last_token_usage":{"total_tokens":120}}}}
{"timestamp":"2026-12-02T16:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":165},"last_token_usage":{"total_tokens":45}}}}
{"timestamp":"2026-12-02T16:00:01.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":165},"last_token_usage":{"total_tokens":45}}}}
{"timestamp":"2026-12-02T16:00:02.000Z","type":"event_msg","payload":{"type":"token_count","info":null}}
{"timestamp":"2026-12-03T15:59:59.999Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":220},"last_token_usage":{"total_tokens":55}}}}
{"timestamp":"2026-12-03T16:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":300},"last_token_usage":{"total_tokens":80}}}}
"#;
        usage.read_rollout(&mut &rollout[..]).unwrap();
        usage.read_rollout(&mut &rollout[..]).unwrap();
        assert_eq!(usage.total, 100);
    }

    #[test]
    fn ignores_large_transcript_lines_and_unrelated_payloads() {
        let mut usage = DailyUsage::new(utc("2026-12-03T00:00:00Z"), utc("2026-12-04T00:00:00Z"));
        let mut raw = vec![b'x'; MAX_LINE_BYTES as usize + 5];
        raw.extend_from_slice(br#"
{"timestamp":"2026-12-03T10:01:00Z","type":"response_item","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":2026}}}}
{"timestamp":"2026-12-03T10:02:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":64}}}}
{"timestamp":"2026-12-03T10:02:01Z","type":"event_msg","payload":{"type":"token_count"
"#);
        usage.read_rollout(&mut raw.as_slice()).unwrap();
        assert_eq!(usage.total, 64);
    }
}
