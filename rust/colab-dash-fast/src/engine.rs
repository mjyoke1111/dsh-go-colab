//! High-throughput, zero-allocation-per-skipped-field JSONL history parser,
//! Neumaier-compensated CU burn-rate window statistics, and ANSI-safe CLI parser.

use std::collections::BTreeMap;

/// Exact Neumaier compensated accumulator for high-precision floating-point sums.
#[derive(Debug, Default, Clone, Copy)]
pub struct NeumaierSum {
    sum: f64,
    comp: f64,
}

impl NeumaierSum {
    #[inline]
    pub fn add(&mut self, value: f64) {
        if !value.is_finite() {
            return;
        }
        let t = self.sum + value;
        if self.sum.abs() >= value.abs() {
            self.comp += (self.sum - t) + value;
        } else {
            self.comp += (value - t) + self.sum;
        }
        self.sum = t;
    }

    #[inline]
    pub fn total(self) -> f64 {
        self.sum + self.comp
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BurnWindowStats {
    pub sample_count: u32,
    pub mean_rate: f64,
    pub min_rate: f64,
    pub max_rate: f64,
    pub p50_rate: f64,
    pub p95_rate: f64,
    pub stddev_rate: f64,
    pub total_cu_burned: f64,
    pub window_hours: f64,
    pub runway_hours: f64,
    pub trend: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HardwareCount {
    pub hardware: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HistorySummary {
    pub total_lines: u32,
    pub valid_events: u32,
    pub malformed_lines: u32,
    pub skipped_oversized_lines: u32,
    pub sessions_created: u32,
    pub executions: u32,
    pub sessions_terminated: u32,
    pub peak_assignments: u32,
    pub first_ts_ms: f64,
    pub last_ts_ms: f64,
    pub latest_balance: f64,
    pub balance_delta: f64,
    pub has_balance: bool,
    pub burn_stats: BurnWindowStats,
    pub hardware_counts: Vec<HardwareCount>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedCliSession {
    pub name: Option<String>,
    pub origin: String,
    pub endpoint: String,
    pub hardware: String,
    pub shape: String,
    pub variant: String,
    pub region: String,
    pub state: String,
    pub running: Option<String>,
    pub last_exec_file: Option<String>,
    pub last_exec_cell: Option<String>,
    pub last_exec_when: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedCliUsage {
    pub balance: Option<f64>,
    pub rate: Option<f64>,
    pub assignments: Option<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedCliBatch {
    pub usage: ParsedCliUsage,
    pub sessions: Vec<ParsedCliSession>,
}

/// Strip ANSI CSI, OSC, and bare carriage-return sequences in a single linear pass.
pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'[' => {
                    // CSI: ESC [ [0-9;?]* [A-Za-z~]
                    i += 2;
                    while i < bytes.len() {
                        let c = bytes[i];
                        i += 1;
                        if (0x40..=0x7e).contains(&c) {
                            break;
                        }
                    }
                    continue;
                }
                b']' => {
                    // OSC: ESC ] ... (BEL | ST)
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                _ => {
                    i += 2;
                    continue;
                }
            }
        }
        if b != b'\r' {
            out.push(b);
        }
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

#[inline]
fn round2(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    (v * 100.0).round() / 100.0
}

#[inline]
fn quantile_sorted(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = q.clamp(0.0, 1.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sorted[lo]
    } else {
        let frac = pos - lo as f64;
        sorted[lo] + (sorted[hi] - sorted[lo]) * frac
    }
}

/// Downsample a sequence of rates into at most `max_points` bucket averages using Neumaier sums.
fn downsample_trend(rates: &[f64], max_points: usize) -> Vec<f64> {
    if rates.is_empty() || max_points == 0 {
        return Vec::new();
    }
    if rates.len() <= max_points {
        return rates.iter().map(|&v| round2(v)).collect();
    }
    let mut out = Vec::with_capacity(max_points);
    let n = rates.len();
    for bucket in 0..max_points {
        let start = bucket * n / max_points;
        let end = ((bucket + 1) * n / max_points).max(start + 1).min(n);
        let mut acc = NeumaierSum::default();
        for &r in &rates[start..end] {
            acc.add(r);
        }
        out.push(round2(acc.total() / (end - start) as f64));
    }
    out
}

/// Compute exact floating-point window statistics over `(timestamps_ms, rates)`.
pub fn compute_burn_window(
    timestamps_ms: &[f64],
    rates: &[f64],
    balance: f64,
    window_sec: f64,
    max_points: u32,
) -> BurnWindowStats {
    let n = timestamps_ms.len().min(rates.len());
    let mut pairs: Vec<(f64, f64)> = Vec::with_capacity(n);
    for i in 0..n {
        let ts = timestamps_ms[i];
        let r = rates[i];
        if ts.is_finite() && r.is_finite() && r >= 0.0 {
            pairs.push((ts, r));
        }
    }
    if pairs.is_empty() {
        return BurnWindowStats {
            sample_count: 0,
            mean_rate: 0.0,
            min_rate: 0.0,
            max_rate: 0.0,
            p50_rate: 0.0,
            p95_rate: 0.0,
            stddev_rate: 0.0,
            total_cu_burned: 0.0,
            window_hours: 0.0,
            runway_hours: -1.0,
            trend: Vec::new(),
        };
    }

    // Only sort if not already monotonic non-decreasing.
    let mut is_sorted = true;
    for w in pairs.windows(2) {
        if w[0].0 > w[1].0 {
            is_sorted = false;
            break;
        }
    }
    if !is_sorted {
        pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    }

    let cutoff = if window_sec > 0.0 && window_sec.is_finite() {
        pairs.last().map(|p| p.0 - window_sec * 1000.0).unwrap_or(f64::NEG_INFINITY)
    } else {
        f64::NEG_INFINITY
    };

    let start_idx = pairs.partition_point(|p| p.0 < cutoff);
    let slice = &pairs[start_idx..];
    if slice.is_empty() {
        return BurnWindowStats {
            sample_count: 0,
            mean_rate: 0.0,
            min_rate: 0.0,
            max_rate: 0.0,
            p50_rate: 0.0,
            p95_rate: 0.0,
            stddev_rate: 0.0,
            total_cu_burned: 0.0,
            window_hours: 0.0,
            runway_hours: -1.0,
            trend: Vec::new(),
        };
    }

    let mut rate_sum = NeumaierSum::default();
    let mut min_r = f64::INFINITY;
    let mut max_r = f64::NEG_INFINITY;
    let mut chronological_rates = Vec::with_capacity(slice.len());
    for &(_, r) in slice {
        rate_sum.add(r);
        if r < min_r {
            min_r = r;
        }
        if r > max_r {
            max_r = r;
        }
        chronological_rates.push(r);
    }

    let count = slice.len();
    let mean = rate_sum.total() / count as f64;

    // Two-pass Neumaier variance for numerical stability.
    let mut var_sum = NeumaierSum::default();
    for &r in &chronological_rates {
        let d = r - mean;
        var_sum.add(d * d);
    }
    let stddev = (var_sum.total() / count as f64).max(0.0).sqrt();

    // Trapezoidal CU integration across consecutive timestamps (capped at 1h gap per step).
    let mut cu_sum = NeumaierSum::default();
    let mut active_hours = NeumaierSum::default();
    for w in slice.windows(2) {
        let dt_ms = w[1].0 - w[0].0;
        if dt_ms > 0.0 && dt_ms <= 3_600_000.0 {
            let dt_h = dt_ms / 3_600_000.0;
            active_hours.add(dt_h);
            cu_sum.add(0.5 * (w[0].1 + w[1].1) * dt_h);
        }
    }

    let mut sorted_rates = chronological_rates.clone();
    sorted_rates.sort_by(f64::total_cmp);
    let p50 = quantile_sorted(&sorted_rates, 0.50);
    let p95 = quantile_sorted(&sorted_rates, 0.95);

    let runway_hours = if balance.is_finite() && balance > 0.0 && mean > 0.0 {
        balance / mean
    } else if balance.is_finite() && balance <= 0.0 && mean > 0.0 {
        0.0
    } else {
        -1.0
    };

    let cap = (max_points as usize).clamp(0, 120);
    let trend = downsample_trend(&chronological_rates, cap);

    BurnWindowStats {
        sample_count: count as u32,
        mean_rate: mean,
        min_rate: min_r,
        max_rate: max_r,
        p50_rate: p50,
        p95_rate: p95,
        stddev_rate: stddev,
        total_cu_burned: cu_sum.total(),
        window_hours: active_hours.total(),
        runway_hours,
        trend,
    }
}

/// Fast ISO-8601 UTC/offset timestamp parser (`YYYY-MM-DDTHH:MM:SS[.fff][Z|+HH:MM|-HH:MM]`) -> epoch ms.
/// Avoids chrono dependency and allocations.
pub fn parse_iso_timestamp_ms(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = parse_digits(&b[0..4])? as i64;
    let month = parse_digits(&b[5..7])? as i64;
    let day = parse_digits(&b[8..10])? as i64;
    let hour = parse_digits(&b[11..13])? as i64;
    let min = parse_digits(&b[14..16])? as i64;
    let sec = parse_digits(&b[17..19])? as i64;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=60).contains(&sec)
    {
        return None;
    }

    let mut idx = 19;
    let mut frac_ms = 0.0f64;
    if idx < b.len() && b[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac_len = idx - frac_start;
        if frac_len > 0 {
            let mut scale = 100.0;
            for &ch in &b[frac_start..idx.min(frac_start + 6)] {
                frac_ms += (ch - b'0') as f64 * scale;
                scale /= 10.0;
            }
        }
    }

    let mut tz_offset_sec: i64 = 0;
    if idx < b.len() {
        match b[idx] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign = if b[idx] == b'+' { 1 } else { -1 };
                idx += 1;
                if idx + 2 <= b.len() {
                    let oh = parse_digits(&b[idx..idx + 2])? as i64;
                    idx += 2;
                    if idx < b.len() && b[idx] == b':' {
                        idx += 1;
                    }
                    let om = if idx + 2 <= b.len() {
                        parse_digits(&b[idx..idx + 2])? as i64
                    } else {
                        0
                    };
                    tz_offset_sec = sign * (oh * 3600 + om * 60);
                }
            }
            _ => {}
        }
    }

    let days = days_from_civil(year, month, day);
    let total_sec = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_sec;
    Some(total_sec as f64 * 1000.0 + frac_ms)
}

#[inline]
fn parse_digits(slice: &[u8]) -> Option<u32> {
    let mut v: u32 = 0;
    for &c in slice {
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (c - b'0') as u32;
    }
    Some(v)
}

/// Howard Hinnant's civil-from-days inverse (days since 1970-01-01).
#[inline]
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Skip a single JSON value starting at `b[pos]` (already past whitespace) without allocating.
/// Returns the byte index right after the JSON value, or `None` if syntactically malformed.
#[inline]
fn skip_json_value(b: &[u8], mut pos: usize) -> Option<usize> {
    while pos < b.len() && matches!(b[pos], b' ' | b'\t' | b'\r' | b'\n') {
        pos += 1;
    }
    if pos >= b.len() {
        return None;
    }
    match b[pos] {
        b'"' => skip_json_string(b, pos),
        b'{' | b'[' => {
            let mut depth: i32 = 0;
            while pos < b.len() {
                match b[pos] {
                    b'"' => {
                        pos = skip_json_string(b, pos)?;
                        continue;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        pos += 1;
                    }
                    b'}' | b']' => {
                        depth -= 1;
                        pos += 1;
                        if depth == 0 {
                            return Some(pos);
                        }
                    }
                    _ => pos += 1,
                }
            }
            None
        }
        _ => {
            while pos < b.len() && !matches!(b[pos], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
                pos += 1;
            }
            Some(pos)
        }
    }
}

/// Skip a JSON string starting at opening quote `b[pos] == b'"'`, returning index after closing quote.
#[inline]
fn skip_json_string(b: &[u8], mut pos: usize) -> Option<usize> {
    if pos >= b.len() || b[pos] != b'"' {
        return None;
    }
    pos += 1;
    while pos < b.len() {
        let c = b[pos];
        if c == b'"' {
            return Some(pos + 1);
        }
        if c == b'\\' {
            pos += 2;
            continue;
        }
        pos += 1;
    }
    None
}

#[inline]
fn parse_json_simple_str(b: &[u8], pos: usize) -> Option<(&str, usize)> {
    let end = skip_json_string(b, pos)?;
    let inner = std::str::from_utf8(&b[pos + 1..end - 1]).ok()?;
    Some((inner, end))
}

#[inline]
fn parse_json_f64(b: &[u8], mut pos: usize) -> Option<(f64, usize)> {
    while pos < b.len() && matches!(b[pos], b' ' | b'\t') {
        pos += 1;
    }
    let start = pos;
    while pos < b.len()
        && matches!(
            b[pos],
            b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E'
        )
    {
        pos += 1;
    }
    if pos == start {
        return None;
    }
    let s = std::str::from_utf8(&b[start..pos]).ok()?;
    let v = s.parse::<f64>().ok()?;
    if v.is_finite() {
        Some((v, pos))
    } else {
        None
    }
}

#[derive(Default)]
struct ExtractedRecord<'a> {
    ts_ms: Option<f64>,
    event_type: Option<&'a str>,
    rate: Option<f64>,
    balance: Option<f64>,
    assignments: Option<u32>,
    hardware: Option<&'a str>,
}

/// Zero-allocation top-level JSON object field extractor.
/// Skips huge fields like `"code"` or `"outputs"` in O(bytes) without allocating.
fn parse_jsonl_line(line: &str) -> Option<ExtractedRecord<'_>> {
    let b = line.as_bytes();
    let mut pos = 0;
    while pos < b.len() && matches!(b[pos], b' ' | b'\t' | b'\r') {
        pos += 1;
    }
    if pos >= b.len() || b[pos] != b'{' {
        return None;
    }
    pos += 1;

    let mut rec = ExtractedRecord::default();
    let mut saw_any_field = false;

    loop {
        while pos < b.len() && matches!(b[pos], b' ' | b'\t' | b'\r' | b',') {
            pos += 1;
        }
        if pos >= b.len() {
            return None;
        }
        if b[pos] == b'}' {
            return if saw_any_field { Some(rec) } else { None };
        }
        if b[pos] != b'"' {
            return None;
        }
        let (key, next_pos) = parse_json_simple_str(b, pos)?;
        pos = next_pos;
        while pos < b.len() && matches!(b[pos], b' ' | b'\t') {
            pos += 1;
        }
        if pos >= b.len() || b[pos] != b':' {
            return None;
        }
        pos += 1;
        while pos < b.len() && matches!(b[pos], b' ' | b'\t') {
            pos += 1;
        }
        if pos >= b.len() {
            return None;
        }
        saw_any_field = true;

        match key {
            "ts" | "timestamp" | "updated" => {
                if b[pos] == b'"' {
                    let (s, end) = parse_json_simple_str(b, pos)?;
                    if rec.ts_ms.is_none() {
                        rec.ts_ms = parse_iso_timestamp_ms(s);
                    }
                    pos = end;
                } else if let Some((v, end)) = parse_json_f64(b, pos) {
                    if rec.ts_ms.is_none() {
                        // Accept epoch seconds or epoch milliseconds.
                        rec.ts_ms = Some(if v < 1e11 { v * 1000.0 } else { v });
                    }
                    pos = end;
                } else {
                    pos = skip_json_value(b, pos)?;
                }
            }
            "event_type" | "eventType" | "type" => {
                if b[pos] == b'"' {
                    let (s, end) = parse_json_simple_str(b, pos)?;
                    rec.event_type = Some(s);
                    pos = end;
                } else {
                    pos = skip_json_value(b, pos)?;
                }
            }
            "rate" | "burnRate" | "consumptionRateHourly" => {
                if let Some((v, end)) = parse_json_f64(b, pos) {
                    if v >= 0.0 {
                        rec.rate = Some(v);
                    }
                    pos = end;
                } else {
                    pos = skip_json_value(b, pos)?;
                }
            }
            "balance" | "currentBalance" => {
                if let Some((v, end)) = parse_json_f64(b, pos) {
                    rec.balance = Some(v);
                    pos = end;
                } else {
                    pos = skip_json_value(b, pos)?;
                }
            }
            "assignments" | "assignmentsCount" => {
                if let Some((v, end)) = parse_json_f64(b, pos) {
                    if v >= 0.0 {
                        rec.assignments = Some(v as u32);
                    }
                    pos = end;
                } else {
                    pos = skip_json_value(b, pos)?;
                }
            }
            "accelerator" | "hardware" if b[pos] == b'"' => {
                let (s, end) = parse_json_simple_str(b, pos)?;
                rec.hardware = Some(s);
                pos = end;
            }
            _ => {
                pos = skip_json_value(b, pos)?;
            }
        }
    }
}

fn normalize_hw(raw: &str) -> String {
    let stripped = raw
        .trim()
        .strip_prefix("Accelerator.")
        .or_else(|| raw.trim().strip_prefix("accelerator."))
        .unwrap_or(raw.trim());
    if stripped.is_empty() || stripped.eq_ignore_ascii_case("NONE") {
        "CPU".to_string()
    } else {
        stripped.to_ascii_uppercase()
    }
}

fn normalize_variant(raw: &str) -> String {
    let t = raw.trim();
    let stripped = t
        .strip_prefix("AssignmentVariant.")
        .or_else(|| t.strip_prefix("Variant."))
        .unwrap_or(t);
    if stripped.is_empty() {
        "DEFAULT".to_string()
    } else {
        stripped.to_ascii_uppercase()
    }
}

fn decode_region(endpoint: &str) -> &'static str {
    let b = endpoint.as_bytes();
    for i in 0..b.len() {
        if b[i] != b'-' {
            continue;
        }
        let rest = &endpoint[i + 1..];
        if let Some(dash) = rest.find('-') {
            let seg = &rest[..dash];
            if seg.len() >= 5 && seg.len() <= 7 {
                let sb = seg.as_bytes();
                let last2 = &sb[sb.len() - 2..];
                if last2[0].is_ascii_lowercase() && last2[1].is_ascii_digit() {
                    let prefix = &seg[..seg.len() - 2];
                    return match prefix {
                        "ass1" => "asia-southeast1",
                        "ase1" => "asia-east1",
                        "ane1" => "asia-northeast1",
                        "as1" => "asia-south1",
                        "euw1" => "europe-west1",
                        "euw4" => "europe-west4",
                        "use1" => "us-east1",
                        "use4" => "us-east4",
                        "usc1" => "us-central1",
                        "usw1" => "us-west1",
                        "usw4" => "us-west4",
                        _ => "",
                    };
                }
            }
        }
    }
    ""
}

/// Aggregate a JSONL history buffer (Colab CLI history events and/or CU snapshots).
pub fn aggregate_jsonl_history(
    input: &str,
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_line_bytes: u32,
) -> HistorySummary {
    let line_cap = if max_line_bytes == 0 {
        usize::MAX
    } else {
        max_line_bytes as usize
    };
    let cutoff = if window_sec > 0.0 && window_sec.is_finite() && now_ms.is_finite() && now_ms > 0.0 {
        now_ms - window_sec * 1000.0
    } else {
        f64::NEG_INFINITY
    };

    let mut total_lines: u32 = 0;
    let mut valid_events: u32 = 0;
    let mut malformed_lines: u32 = 0;
    let mut skipped_oversized_lines: u32 = 0;
    let mut sessions_created: u32 = 0;
    let mut executions: u32 = 0;
    let mut sessions_terminated: u32 = 0;
    let mut peak_assignments: u32 = 0;

    let mut first_ts_ms = f64::INFINITY;
    let mut last_ts_ms = f64::NEG_INFINITY;
    let mut first_bal_ts = f64::INFINITY;
    let mut first_balance = 0.0f64;
    let mut last_bal_ts = f64::NEG_INFINITY;
    let mut latest_balance = 0.0f64;
    let mut has_balance = false;

    let mut rate_ts: Vec<f64> = Vec::new();
    let mut rate_vals: Vec<f64> = Vec::new();
    let mut hw_map: BTreeMap<String, u32> = BTreeMap::new();

    for raw_line in input.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        total_lines = total_lines.saturating_add(1);
        if line.len() > line_cap {
            skipped_oversized_lines = skipped_oversized_lines.saturating_add(1);
            continue;
        }
        let Some(rec) = parse_jsonl_line(line) else {
            malformed_lines = malformed_lines.saturating_add(1);
            continue;
        };

        let ts = rec.ts_ms.unwrap_or(0.0);
        if cutoff.is_finite() && rec.ts_ms.is_some() && ts < cutoff {
            continue;
        }

        valid_events = valid_events.saturating_add(1);
        if let Some(t) = rec.ts_ms {
            if t < first_ts_ms {
                first_ts_ms = t;
            }
            if t > last_ts_ms {
                last_ts_ms = t;
            }
        }

        if let Some(ev) = rec.event_type {
            match ev {
                "session_created" => sessions_created = sessions_created.saturating_add(1),
                "execution" => executions = executions.saturating_add(1),
                "session_terminated" => sessions_terminated = sessions_terminated.saturating_add(1),
                _ => {}
            }
        }

        if let Some(a) = rec.assignments {
            if a > peak_assignments {
                peak_assignments = a;
            }
        }

        if let Some(hw) = rec.hardware {
            let norm = normalize_hw(hw);
            *hw_map.entry(norm).or_insert(0) += 1;
        }

        if let Some(bal) = rec.balance {
            has_balance = true;
            let bts = rec.ts_ms.unwrap_or(valid_events as f64);
            if bts < first_bal_ts {
                first_bal_ts = bts;
                first_balance = bal;
            }
            if bts >= last_bal_ts {
                last_bal_ts = bts;
                latest_balance = bal;
            }
        }

        if let Some(r) = rec.rate {
            rate_ts.push(rec.ts_ms.unwrap_or(valid_events as f64 * 60_000.0));
            rate_vals.push(r);
        }
    }

    let burn_stats = compute_burn_window(
        &rate_ts,
        &rate_vals,
        if has_balance { latest_balance } else { f64::NAN },
        window_sec,
        max_points,
    );

    let hardware_counts = hw_map
        .into_iter()
        .map(|(hardware, count)| HardwareCount { hardware, count })
        .collect();

    HistorySummary {
        total_lines,
        valid_events,
        malformed_lines,
        skipped_oversized_lines,
        sessions_created,
        executions,
        sessions_terminated,
        peak_assignments,
        first_ts_ms: if first_ts_ms.is_finite() { first_ts_ms } else { 0.0 },
        last_ts_ms: if last_ts_ms.is_finite() { last_ts_ms } else { 0.0 },
        latest_balance: if has_balance { latest_balance } else { 0.0 },
        balance_delta: if has_balance { latest_balance - first_balance } else { 0.0 },
        has_balance,
        burn_stats,
        hardware_counts,
    }
}

fn parse_number_with_commas(s: &str) -> Option<f64> {
    let cleaned: String = s
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == ',' || *c == '-')
        .filter(|&c| c != ',')
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let v = cleaned.parse::<f64>().ok()?;
    if v.is_finite() { Some(v) } else { None }
}

fn extract_after_ci<'a>(text: &'a str, needle_lower: &str) -> Option<&'a str> {
    let lower = text.to_ascii_lowercase();
    let idx = lower.find(needle_lower)?;
    Some(&text[idx + needle_lower.len()..])
}

/// Parse `colab usage`, `colab sessions`, and `colab status` CLI outputs in a single fast pass.
pub fn parse_cli_batch(usage_out: &str, sessions_out: &str, status_out: &str) -> ParsedCliBatch {
    let u_clean = strip_ansi(usage_out);
    let balance = extract_after_ci(&u_clean, "current balance:").and_then(parse_number_with_commas);
    let rate = extract_after_ci(&u_clean, "usage rate:").and_then(parse_number_with_commas);
    let assignments = extract_after_ci(&u_clean, "active assignments:")
        .and_then(parse_number_with_commas)
        .and_then(|v| if v >= 0.0 { Some(v as u32) } else { None });

    type LastExec = (String, Option<String>, String);
    type StatusEntry = (String, Option<String>, Option<LastExec>);
    let mut status_map: BTreeMap<String, StatusEntry> = BTreeMap::new();
    let st_clean = strip_ansi(status_out);
    let mut last_ep: Option<String> = None;
    for line in st_clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[colab]") {
            continue;
        }
        if let Some((_name, ep, _hw, _shape, _var, status_raw)) = parse_session_line(trimmed) {
            let state = status_raw
                .split_whitespace()
                .next()
                .map(|s| s.to_ascii_uppercase())
                .unwrap_or_else(|| "IDLE".to_string());
            let running = if state == "BUSY" {
                Some(status_raw.to_string())
            } else {
                None
            };
            status_map.insert(ep.to_string(), (state, running, None));
            last_ep = Some(ep.to_string());
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Last Execution:") {
            if let Some(ref ep) = last_ep {
                if let Some(entry) = status_map.get_mut(ep) {
                    if let Some((left, when)) = rest.trim().rsplit_once(" at ") {
                        let (file, cell) = if let Some((f, c)) = left.split_once("| Cell:") {
                            (f.trim().to_string(), Some(c.trim().to_string()))
                        } else {
                            (left.trim().to_string(), None)
                        };
                        entry.2 = Some((file, cell, when.trim().to_string()));
                    }
                }
            }
        }
    }

    let sess_clean = strip_ansi(sessions_out);
    let mut sessions = Vec::new();
    for line in sess_clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[colab]") {
            continue;
        }
        let Some((name_raw, ep, hw_raw, shape_raw, var_raw, status_raw)) = parse_session_line(trimmed) else {
            continue;
        };
        let name = if name_raw == "?" || name_raw.trim().is_empty() {
            None
        } else {
            Some(name_raw.trim().to_string())
        };
        let origin = if name.is_some() { "local" } else { "remote" }.to_string();
        let mut state = if !status_raw.is_empty() {
            status_raw
                .split_whitespace()
                .next()
                .unwrap_or("ACTIVE")
                .to_ascii_uppercase()
        } else if name.is_some() {
            "IDLE".to_string()
        } else {
            "ACTIVE".to_string()
        };
        let mut running = if state == "BUSY" && !status_raw.is_empty() {
            Some(status_raw.to_string())
        } else {
            None
        };
        let mut last_exec_file = None;
        let mut last_exec_cell = None;
        let mut last_exec_when = None;
        if let Some((st_state, st_run, st_exec)) = status_map.get(ep) {
            state = st_state.clone();
            running = st_run.clone();
            if let Some((f, c, w)) = st_exec {
                last_exec_file = Some(f.clone());
                last_exec_cell = c.clone();
                last_exec_when = Some(w.clone());
            }
        }
        sessions.push(ParsedCliSession {
            name,
            origin,
            endpoint: ep.to_string(),
            hardware: normalize_hw(hw_raw),
            shape: if shape_raw.trim().is_empty() {
                "Standard".to_string()
            } else {
                shape_raw.trim().to_string()
            },
            variant: normalize_variant(var_raw),
            region: decode_region(ep).to_string(),
            state,
            running,
            last_exec_file,
            last_exec_cell,
            last_exec_when,
        });
    }

    ParsedCliBatch {
        usage: ParsedCliUsage {
            balance,
            rate,
            assignments,
        },
        sessions,
    }
}

fn parse_session_line(line: &str) -> Option<(&str, &str, &str, &str, &str, &str)> {
    if !line.starts_with('[') {
        return None;
    }
    let close = line.find(']')?;
    let name = &line[1..close];
    let rest = line[close + 1..].trim_start();
    let mut parts = rest.split('|');
    let ep = parts.next()?.trim();
    if ep.is_empty() || ep.contains(char::is_whitespace) {
        return None;
    }
    let mut hw = None;
    let mut shape = "";
    let mut variant = "";
    let mut status = "";
    for seg in parts {
        let s = seg.trim();
        if let Some(v) = s.strip_prefix("Hardware:") {
            hw = Some(v.trim());
        } else if let Some(v) = s.strip_prefix("Shape:") {
            shape = v.trim();
        } else if let Some(v) = s.strip_prefix("Variant:") {
            variant = v.trim();
        } else if let Some(v) = s.strip_prefix("Status:") {
            status = v.trim();
        }
    }
    Some((name, ep, hw?, shape, variant, status))
}


/// Aggregate raw UTF-8/JSONL bytes directly without requiring a UTF-8 string copy.
pub fn aggregate_jsonl_bytes(
    bytes: &[u8],
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_line_bytes: u32,
) -> HistorySummary {
    let line_cap = if max_line_bytes == 0 {
        usize::MAX
    } else {
        max_line_bytes as usize
    };
    let cutoff = if window_sec > 0.0 && window_sec.is_finite() && now_ms.is_finite() && now_ms > 0.0 {
        now_ms - window_sec * 1000.0
    } else {
        f64::NEG_INFINITY
    };

    let mut total_lines: u32 = 0;
    let mut valid_events: u32 = 0;
    let mut malformed_lines: u32 = 0;
    let mut skipped_oversized_lines: u32 = 0;
    let mut sessions_created: u32 = 0;
    let mut executions: u32 = 0;
    let mut sessions_terminated: u32 = 0;
    let mut peak_assignments: u32 = 0;

    let mut first_ts_ms = f64::INFINITY;
    let mut last_ts_ms = f64::NEG_INFINITY;
    let mut first_bal_ts = f64::INFINITY;
    let mut first_balance = 0.0f64;
    let mut last_bal_ts = f64::NEG_INFINITY;
    let mut latest_balance = 0.0f64;
    let mut has_balance = false;

    let mut rate_ts: Vec<f64> = Vec::new();
    let mut rate_vals: Vec<f64> = Vec::new();
    let mut hw_map: BTreeMap<String, u32> = BTreeMap::new();

    for raw in bytes.split(|&c| c == b'\n') {
        let mut line_b = raw;
        if line_b.ends_with(b"\r") {
            line_b = &line_b[..line_b.len() - 1];
        }
        if line_b.iter().all(|&c| matches!(c, b' ' | b'\t' | b'\r')) {
            continue;
        }
        total_lines = total_lines.saturating_add(1);
        if line_b.len() > line_cap {
            skipped_oversized_lines = skipped_oversized_lines.saturating_add(1);
            continue;
        }
        let Ok(line_str) = std::str::from_utf8(line_b) else {
            malformed_lines = malformed_lines.saturating_add(1);
            continue;
        };
        let Some(rec) = parse_jsonl_line(line_str) else {
            malformed_lines = malformed_lines.saturating_add(1);
            continue;
        };

        let ts = rec.ts_ms.unwrap_or(0.0);
        if cutoff.is_finite() && rec.ts_ms.is_some() && ts < cutoff {
            continue;
        }

        valid_events = valid_events.saturating_add(1);
        if let Some(t) = rec.ts_ms {
            if t < first_ts_ms {
                first_ts_ms = t;
            }
            if t > last_ts_ms {
                last_ts_ms = t;
            }
        }
        if let Some(ev) = rec.event_type {
            match ev {
                "session_created" => sessions_created = sessions_created.saturating_add(1),
                "execution" => executions = executions.saturating_add(1),
                "session_terminated" => sessions_terminated = sessions_terminated.saturating_add(1),
                _ => {}
            }
        }
        if let Some(a) = rec.assignments {
            if a > peak_assignments {
                peak_assignments = a;
            }
        }
        if let Some(hw) = rec.hardware {
            *hw_map.entry(normalize_hw(hw)).or_insert(0) += 1;
        }
        if let Some(bal) = rec.balance {
            has_balance = true;
            let bts = rec.ts_ms.unwrap_or(valid_events as f64);
            if bts < first_bal_ts {
                first_bal_ts = bts;
                first_balance = bal;
            }
            if bts >= last_bal_ts {
                last_bal_ts = bts;
                latest_balance = bal;
            }
        }
        if let Some(r) = rec.rate {
            rate_ts.push(rec.ts_ms.unwrap_or(valid_events as f64 * 60_000.0));
            rate_vals.push(r);
        }
    }

    let burn_stats = compute_burn_window(
        &rate_ts,
        &rate_vals,
        if has_balance { latest_balance } else { f64::NAN },
        window_sec,
        max_points,
    );
    let hardware_counts = hw_map
        .into_iter()
        .map(|(hardware, count)| HardwareCount { hardware, count })
        .collect();

    HistorySummary {
        total_lines,
        valid_events,
        malformed_lines,
        skipped_oversized_lines,
        sessions_created,
        executions,
        sessions_terminated,
        peak_assignments,
        first_ts_ms: if first_ts_ms.is_finite() { first_ts_ms } else { 0.0 },
        last_ts_ms: if last_ts_ms.is_finite() { last_ts_ms } else { 0.0 },
        latest_balance: if has_balance { latest_balance } else { 0.0 },
        balance_delta: if has_balance { latest_balance - first_balance } else { 0.0 },
        has_balance,
        burn_stats,
        hardware_counts,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DirHistorySummary {
    pub summary: HistorySummary,
    pub files_read: u32,
    pub bytes_read: u32,
}

/// Read bounded tails of the newest `*.jsonl` files in `dir` directly in Rust (zero JS string allocation).
#[allow(clippy::too_many_arguments)]
pub fn aggregate_history_dir(
    dir: &std::path::Path,
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_files: u32,
    max_file_bytes: u32,
    max_total_bytes: u32,
    max_line_bytes: u32,
) -> Option<DirHistorySummary> {
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};

    let entries = std::fs::read_dir(dir).ok()?;
    let mut files: Vec<(std::path::PathBuf, std::time::SystemTime)> = Vec::new();
    for ent in entries.flatten() {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Ok(meta) = ent.metadata() {
            if meta.is_file() {
                let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                files.push((path, mtime));
            }
        }
    }
    if files.is_empty() {
        return None;
    }
    files.sort_by_key(|a| std::cmp::Reverse(a.1));
    files.truncate((max_files as usize).max(1));

    let total_cap = max_total_bytes as usize;
    let file_cap = max_file_bytes as usize;
    let mut combined = Vec::with_capacity(total_cap.min(4 * 1024 * 1024));
    let mut files_read: u32 = 0;

    for (path, _) in files {
        let remaining = total_cap.saturating_sub(combined.len());
        if remaining == 0 {
            break;
        }
        let Ok(mut f) = File::open(&path) else {
            continue;
        };
        let Ok(meta) = f.metadata() else {
            continue;
        };
        let size = meta.len() as usize;
        if size == 0 {
            continue;
        }
        let cap = file_cap.min(remaining);
        let start = size.saturating_sub(cap);
        let to_read = size - start;
        if start > 0 && f.seek(SeekFrom::Start(start as u64)).is_err() {
            continue;
        }
        let mut buf = vec![0u8; to_read];
        let mut offset = 0;
        while offset < to_read {
            match f.read(&mut buf[offset..]) {
                Ok(0) => break,
                Ok(n) => offset += n,
                Err(_) => break,
            }
        }
        let mut slice = &buf[..offset];
        if start > 0 {
            if let Some(nl) = slice.iter().position(|&c| c == b'\n') {
                slice = &slice[nl + 1..];
            } else {
                continue;
            }
        }
        if slice.is_empty() {
            continue;
        }
        if !combined.is_empty() && !combined.ends_with(b"\n") {
            combined.push(b'\n');
        }
        combined.extend_from_slice(slice);
        files_read = files_read.saturating_add(1);
    }

    if combined.is_empty() {
        return None;
    }
    let bytes_read = combined.len().min(u32::MAX as usize) as u32;
    let summary = aggregate_jsonl_bytes(&combined, now_ms, window_sec, max_points, max_line_bytes);
    Some(DirHistorySummary {
        summary,
        files_read,
        bytes_read,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neumaier_preserves_precision() {
        let mut s = NeumaierSum::default();
        s.add(1.0);
        for _ in 0..10_000 {
            s.add(1e-10);
        }
        s.add(-1.0);
        let diff = (s.total() - 1e-6).abs();
        assert!(diff < 1e-15, "diff={diff}");
    }

    #[test]
    fn strips_csi_osc_and_cr() {
        let raw = "\x1b[32mCurrent balance:\x1b[0m \x1b]0;title\x072,349.09\r\n";
        assert_eq!(strip_ansi(raw), "Current balance: 2,349.09\n");
    }

    #[test]
    fn parses_iso_timestamps_accurately() {
        let ms = parse_iso_timestamp_ms("2026-12-06T10:40:00.500Z").unwrap();
        let ms_off = parse_iso_timestamp_ms("2026-12-06T10:40:00.500+00:00").unwrap();
        assert!((ms - ms_off).abs() < 1e-6);
        let ms_plus1 = parse_iso_timestamp_ms("2026-12-06T11:40:00.500+01:00").unwrap();
        assert!((ms - ms_plus1).abs() < 1e-6);
    }

    #[test]
    fn aggregates_mixed_jsonl_with_huge_skipped_fields_and_malformed_lines() {
        let big_code = "x".repeat(4096);
        let jsonl = format!(
            concat!(
                "{{\"timestamp\":\"2026-12-15T10:00:00Z\",\"event_type\":\"session_created\",\"accelerator\":\"L4\"}}\n",
                "{{\"timestamp\":\"2026-12-15T10:15:00Z\",\"event_type\":\"execution\",\"code\":\"{}\",\"outputs\":[{{\"text\":\"ok\"}}]}}\n",
                "{{\"ts\":\"2026-12-15T10:30:00Z\",\"balance\":2500.0,\"rate\":2.0,\"assignments\":2}}\n",
                "{{\"ts\":\"2026-12-15T11:30:00Z\",\"balance\":2497.0,\"rate\":4.0,\"assignments\":3}}\n",
                "NOT VALID JSON {{{{\n",
                "{{\"timestamp\":\"2026-12-15T11:45:00Z\",\"event_type\":\"session_terminated\"}}\n"
            ),
            big_code
        );
        let now = parse_iso_timestamp_ms("2026-12-15T12:00:00Z").unwrap();
        let res = aggregate_jsonl_history(&jsonl, now, 7200.0, 30, 1024 * 1024);
        assert_eq!(res.total_lines, 6);
        assert_eq!(res.valid_events, 5);
        assert_eq!(res.malformed_lines, 1);
        assert_eq!(res.sessions_created, 1);
        assert_eq!(res.executions, 1);
        assert_eq!(res.sessions_terminated, 1);
        assert_eq!(res.peak_assignments, 3);
        assert!(res.has_balance);
        assert!((res.latest_balance - 2497.0).abs() < 1e-9);
        assert!((res.balance_delta - (-3.0)).abs() < 1e-9);
        // Trapezoidal integration: 1.0 hr * (2.0 + 4.0) / 2 = 3.0 CU
        assert!((res.burn_stats.total_cu_burned - 3.0).abs() < 1e-9);
        assert!((res.burn_stats.mean_rate - 3.0).abs() < 1e-9);
        assert_eq!(res.hardware_counts, vec![HardwareCount { hardware: "L4".into(), count: 1 }]);
    }

    #[test]
    fn skips_oversized_lines_safely() {
        let line = format!("{{\"ts\":\"2026-12-15T10:00:00Z\",\"code\":\"{}\"}}", "a".repeat(200));
        let res = aggregate_jsonl_history(&line, 0.0, 0.0, 30, 64);
        assert_eq!(res.total_lines, 1);
        assert_eq!(res.skipped_oversized_lines, 1);
        assert_eq!(res.valid_events, 0);
    }

    #[test]
    fn parses_cli_batch_with_commas_and_ansi() {
        let usage = "\x1b[1mCurrent balance: 2,349.09 compute units\x1b[0m\nUsage rate: 4.31/hr\nActive assignments: 2\n";
        let sessions = "[adopt] gpu-l4-s-ass1b0-abc | Hardware: L4 | Shape: Standard | Variant: GPU\n[?] m-hm-ase1b0-xyz | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT\n";
        let status = "[adopt] gpu-l4-s-ass1b0-abc | Hardware: Accelerator.L4 | Shape: Standard | Variant: AssignmentVariant.GPU | Status: BUSY (train.py)\n  Last Execution: /tmp/run.py | Cell: 2 at 2026-12-15 10:00:00\n";
        let b = parse_cli_batch(usage, sessions, status);
        assert_eq!(b.usage.balance, Some(2349.09));
        assert_eq!(b.usage.rate, Some(4.31));
        assert_eq!(b.usage.assignments, Some(2));
        assert_eq!(b.sessions.len(), 2);
        assert_eq!(b.sessions[0].state, "BUSY");
        assert_eq!(b.sessions[0].region, "asia-southeast1");
        assert_eq!(b.sessions[0].last_exec_cell.as_deref(), Some("2"));
        assert_eq!(b.sessions[1].origin, "remote");
        assert_eq!(b.sessions[1].region, "asia-east1");
    }

    #[test]
    fn burn_window_handles_unsorted_and_nan_and_gaps() {
        let ts = [3_600_000.0, 0.0, f64::NAN, 7_200_000.0, 100_000_000.0];
        let rates = [4.0, 2.0, 99.0, -5.0, 6.0];
        let st = compute_burn_window(&ts, &rates, 100.0, 0.0, 30);
        // Valid pairs: (0, 2.0), (3_600_000, 4.0), (100_000_000, 6.0)
        assert_eq!(st.sample_count, 3);
        assert!((st.mean_rate - 4.0).abs() < 1e-9);
        assert!((st.min_rate - 2.0).abs() < 1e-9);
        assert!((st.max_rate - 6.0).abs() < 1e-9);
        // Only the 0 -> 3_600_000 step is <= 1h; gap to 100_000_000 is skipped!
        assert!((st.total_cu_burned - 3.0).abs() < 1e-9);
        assert!((st.runway_hours - 25.0).abs() < 1e-9);
    }

    #[test]
    fn burn_window_downsamples_trend_to_max_points() {
        let ts: Vec<f64> = (0..100).map(|i| i as f64 * 60_000.0).collect();
        let rates: Vec<f64> = (0..100).map(|i| (i % 10) as f64).collect();
        let st = compute_burn_window(&ts, &rates, 500.0, 0.0, 20);
        assert_eq!(st.sample_count, 100);
        assert_eq!(st.trend.len(), 20);
        assert!(st.trend.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn burn_window_clamps_depleted_balance() {
        let st = compute_burn_window(&[1000.0, 2000.0], &[3.0, 3.0], -5.0, 0.0, 10);
        assert_eq!(st.runway_hours, 0.0);
        let idle = compute_burn_window(&[1000.0, 2000.0], &[0.0, 0.0], 50.0, 0.0, 10);
        assert_eq!(idle.runway_hours, -1.0);
    }

    #[test]
    fn skips_escaped_quotes_inside_json_strings() {
        let line = r#"{"timestamp":"2026-12-15T10:00:00Z","code":"print(\"rate\": 999)","rate":1.5,"event_type":"execution"}"#;
        let res = aggregate_jsonl_history(line, 0.0, 0.0, 10, 0);
        assert_eq!(res.valid_events, 1);
        assert_eq!(res.executions, 1);
        assert!((res.burn_stats.mean_rate - 1.5).abs() < 1e-9);
    }
}
