use std::path::Path;

use napi::bindgen_prelude::{Buffer, Float64Array};
use napi_derive::napi;

use crate::engine::{self, BurnWindowStats, HardwareCount, HistorySummary};

#[napi(object)]
pub struct JsBurnWindowStats {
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

impl From<BurnWindowStats> for JsBurnWindowStats {
    fn from(s: BurnWindowStats) -> Self {
        Self {
            sample_count: s.sample_count,
            mean_rate: s.mean_rate,
            min_rate: s.min_rate,
            max_rate: s.max_rate,
            p50_rate: s.p50_rate,
            p95_rate: s.p95_rate,
            stddev_rate: s.stddev_rate,
            total_cu_burned: s.total_cu_burned,
            window_hours: s.window_hours,
            runway_hours: s.runway_hours,
            trend: s.trend,
        }
    }
}

#[napi(object)]
pub struct JsHardwareCount {
    pub hardware: String,
    pub count: u32,
}

impl From<HardwareCount> for JsHardwareCount {
    fn from(h: HardwareCount) -> Self {
        Self {
            hardware: h.hardware,
            count: h.count,
        }
    }
}

#[napi(object)]
pub struct JsHistorySummary {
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
    pub burn_stats: JsBurnWindowStats,
    pub hardware_counts: Vec<JsHardwareCount>,
}

impl From<HistorySummary> for JsHistorySummary {
    fn from(h: HistorySummary) -> Self {
        Self {
            total_lines: h.total_lines,
            valid_events: h.valid_events,
            malformed_lines: h.malformed_lines,
            skipped_oversized_lines: h.skipped_oversized_lines,
            sessions_created: h.sessions_created,
            executions: h.executions,
            sessions_terminated: h.sessions_terminated,
            peak_assignments: h.peak_assignments,
            first_ts_ms: h.first_ts_ms,
            last_ts_ms: h.last_ts_ms,
            latest_balance: h.latest_balance,
            balance_delta: h.balance_delta,
            has_balance: h.has_balance,
            burn_stats: h.burn_stats.into(),
            hardware_counts: h.hardware_counts.into_iter().map(Into::into).collect(),
        }
    }
}

#[napi(object)]
pub struct JsDirHistorySummary {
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
    pub burn_stats: JsBurnWindowStats,
    pub hardware_counts: Vec<JsHardwareCount>,
    pub files_read: u32,
    pub bytes_read: u32,
}

#[napi]
pub fn aggregate_jsonl_history(
    input: String,
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_line_bytes: u32,
) -> JsHistorySummary {
    engine::aggregate_jsonl_bytes(input.as_bytes(), now_ms, window_sec, max_points, max_line_bytes).into()
}

#[napi]
pub fn aggregate_jsonl_buffer(
    buf: Buffer,
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_line_bytes: u32,
) -> JsHistorySummary {
    engine::aggregate_jsonl_bytes(buf.as_ref(), now_ms, window_sec, max_points, max_line_bytes).into()
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn aggregate_history_dir(
    dir_path: String,
    now_ms: f64,
    window_sec: f64,
    max_points: u32,
    max_files: u32,
    max_file_bytes: u32,
    max_total_bytes: u32,
    max_line_bytes: u32,
) -> Option<JsDirHistorySummary> {
    let res = engine::aggregate_history_dir(
        Path::new(&dir_path),
        now_ms,
        window_sec,
        max_points,
        max_files,
        max_file_bytes,
        max_total_bytes,
        max_line_bytes,
    )?;
    let s = res.summary;
    Some(JsDirHistorySummary {
        total_lines: s.total_lines,
        valid_events: s.valid_events,
        malformed_lines: s.malformed_lines,
        skipped_oversized_lines: s.skipped_oversized_lines,
        sessions_created: s.sessions_created,
        executions: s.executions,
        sessions_terminated: s.sessions_terminated,
        peak_assignments: s.peak_assignments,
        first_ts_ms: s.first_ts_ms,
        last_ts_ms: s.last_ts_ms,
        latest_balance: s.latest_balance,
        balance_delta: s.balance_delta,
        has_balance: s.has_balance,
        burn_stats: s.burn_stats.into(),
        hardware_counts: s.hardware_counts.into_iter().map(Into::into).collect(),
        files_read: res.files_read,
        bytes_read: res.bytes_read,
    })
}

#[napi]
pub fn compute_burn_window(
    timestamps_ms: Float64Array,
    rates: Float64Array,
    balance: f64,
    window_sec: f64,
    max_points: u32,
) -> JsBurnWindowStats {
    engine::compute_burn_window(&timestamps_ms, &rates, balance, window_sec, max_points).into()
}

#[napi]
pub fn strip_ansi_fast(input: String) -> String {
    engine::strip_ansi(&input)
}
