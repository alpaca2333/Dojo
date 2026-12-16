//! Opt-in Bevy internal tracing span recorder for browser flamegraphs (Perfetto / Chrome DevTools).
//!
//! When recording is inactive, `on_enter` / `on_exit` short-circuit on a single thread-local `Cell<bool>`
//! with zero allocations. Long-lived Bevy system/schedule spans are interned once in `on_new_span` so
//! recording can start and stop cleanly at any point after startup.

use bevy::{
    log::{
        tracing::{
            field::{Field, Visit},
            span::{Attributes, Id},
            Subscriber,
        },
        tracing_subscriber::{layer::Context, registry::LookupSpan, Layer},
        BoxedLayer,
    },
    platform::time::Instant,
};
use serde::Serialize;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    fmt::Write as _,
};
use wasm_bindgen::prelude::*;

const DEFAULT_MAX_EVENTS: usize = 200_000;
const MAX_ALLOWED_EVENTS: usize = 500_000;
const MAX_SUMMARY_ROWS: usize = 150;
const MAX_INTERNED_STRINGS: usize = 16_384;

#[derive(Clone, Copy)]
struct SpanIdentity {
    name_id: u32,
    cat_id: u32,
}

#[derive(Default)]
struct StringInterner {
    strings: Vec<String>,
    lookup: HashMap<String, u32>,
}

impl StringInterner {
    fn intern(&mut self, value: &str) -> u32 {
        if let Some(&id) = self.lookup.get(value) {
            return id;
        }
        if self.strings.len() >= MAX_INTERNED_STRINGS {
            // Cap intern table so dynamic spans with unique IDs can never grow memory unboundedly.
            return self.intern_overflow();
        }
        let id = self.strings.len() as u32;
        self.strings.push(value.to_owned());
        self.lookup.insert(value.to_owned(), id);
        id
    }

    fn intern_overflow(&mut self) -> u32 {
        if let Some(&id) = self.lookup.get("<other>") {
            return id;
        }
        let id = self.strings.len() as u32;
        self.strings.push("<other>".to_owned());
        self.lookup.insert("<other>".to_owned(), id);
        id
    }

    fn get(&self, id: u32) -> &str {
        self.strings.get(id as usize).map_or("", String::as_str)
    }
}

struct ActiveFrame {
    name_id: u32,
    cat_id: u32,
    start_ns: u64,
    children_ns: u64,
}

struct RecordedEvent {
    name_id: u32,
    cat_id: u32,
    ts_ns: u64,
    dur_ns: u64,
    tid: u32,
}

#[derive(Default)]
struct SpanAggregate {
    cat_id: u32,
    calls: u32,
    total_ns: u64,
    self_ns: u64,
    max_ns: u64,
}

struct RecorderState {
    started_at: Option<Instant>,
    frames: u32,
    max_events: usize,
    min_span_ns: u64,
    truncated: bool,
    dropped_events: u32,
    stack: Vec<ActiveFrame>,
    events: Vec<RecordedEvent>,
    aggregates: HashMap<u32, SpanAggregate>,
    frame_span_id: Option<SpanIdentity>,
    frame_start_ns: Option<u64>,
}

impl RecorderState {
    fn new() -> Self {
        Self {
            started_at: None,
            frames: 0,
            max_events: DEFAULT_MAX_EVENTS,
            min_span_ns: 5_000,
            truncated: false,
            dropped_events: 0,
            stack: Vec::new(),
            events: Vec::new(),
            aggregates: HashMap::new(),
            frame_span_id: None,
            frame_start_ns: None,
        }
    }

    fn clear_for_start(&mut self, max_events: usize, min_span_ns: u64) {
        self.started_at = Some(Instant::now());
        self.frames = 0;
        self.max_events = max_events.clamp(1_000, MAX_ALLOWED_EVENTS);
        self.min_span_ns = min_span_ns;
        self.truncated = false;
        self.dropped_events = 0;
        self.stack.clear();
        self.events.clear();
        self.aggregates.clear();
        self.frame_start_ns = None;
    }

    fn now_ns(&self) -> u64 {
        self.started_at
            .map_or(0, |t| t.elapsed().as_nanos().min(u64::MAX as u128) as u64)
    }

    fn push_span(&mut self, id: SpanIdentity) {
        let start_ns = self.now_ns();
        self.stack.push(ActiveFrame {
            name_id: id.name_id,
            cat_id: id.cat_id,
            start_ns,
            children_ns: 0,
        });
    }

    fn pop_span(&mut self, expected_name_id: Option<u32>) {
        let Some(frame) = self.stack.pop() else {
            return;
        };
        if let Some(expected) = expected_name_id {
            if frame.name_id != expected {
                // Defensive recovery if a span entered before recording started or exited out of order.
                self.stack.push(frame);
                if let Some(pos) = self.stack.iter().rposition(|f| f.name_id == expected) {
                    let removed = self.stack.remove(pos);
                    self.record_completed(removed);
                }
                return;
            }
        }
        self.record_completed(frame);
    }

    fn record_completed(&mut self, frame: ActiveFrame) {
        let end_ns = self.now_ns();
        let dur_ns = end_ns.saturating_sub(frame.start_ns);
        let self_ns = dur_ns.saturating_sub(frame.children_ns);
        if let Some(parent) = self.stack.last_mut() {
            parent.children_ns = parent.children_ns.saturating_add(dur_ns);
        }

        let agg = self
            .aggregates
            .entry(frame.name_id)
            .or_insert(SpanAggregate {
                cat_id: frame.cat_id,
                calls: 0,
                total_ns: 0,
                self_ns: 0,
                max_ns: 0,
            });
        agg.calls = agg.calls.saturating_add(1);
        agg.total_ns = agg.total_ns.saturating_add(dur_ns);
        agg.self_ns = agg.self_ns.saturating_add(self_ns);
        if dur_ns > agg.max_ns {
            agg.max_ns = dur_ns;
        }

        if dur_ns >= self.min_span_ns {
            if self.events.len() < self.max_events {
                self.events.push(RecordedEvent {
                    name_id: frame.name_id,
                    cat_id: frame.cat_id,
                    ts_ns: frame.start_ns,
                    dur_ns,
                    tid: 1,
                });
            } else {
                self.truncated = true;
                self.dropped_events = self.dropped_events.saturating_add(1);
            }
        }
    }
}

thread_local! {
    static RECORDING: Cell<bool> = const { Cell::new(false) };
    static NAMES: RefCell<StringInterner> = RefCell::new(StringInterner::default());
    static CATS: RefCell<StringInterner> = RefCell::new(StringInterner::default());
    static RECORDER: RefCell<RecorderState> = RefCell::new(RecorderState::new());
}

fn intern_span(name: &str, cat: &str) -> SpanIdentity {
    let name_id = NAMES.with_borrow_mut(|n| n.intern(name));
    let cat_id = CATS.with_borrow_mut(|c| c.intern(cat));
    SpanIdentity { name_id, cat_id }
}

pub fn mark_frame_begin() {
    if !RECORDING.with(Cell::get) {
        return;
    }
    RECORDER.with_borrow_mut(|rec| {
        rec.frame_span_id
            .get_or_insert_with(|| intern_span("bevy_frame", "frame"));
        if rec.frame_start_ns.is_none() {
            rec.frame_start_ns = Some(rec.now_ns());
        }
    });
}

pub fn mark_frame_end() {
    if !RECORDING.with(Cell::get) {
        return;
    }
    RECORDER.with_borrow_mut(|rec| {
        if let Some(start_ns) = rec.frame_start_ns.take() {
            rec.frames = rec.frames.saturating_add(1);
            if let Some(id) = rec.frame_span_id {
                let dur_ns = rec.now_ns().saturating_sub(start_ns);
                if rec.events.len() < rec.max_events {
                    rec.events.push(RecordedEvent {
                        name_id: id.name_id,
                        cat_id: id.cat_id,
                        ts_ns: start_ns,
                        dur_ns,
                        tid: 2,
                    });
                }
            }
        }
    });
}

struct SpanLabelVisitor {
    name: Option<String>,
    extra: String,
}

impl SpanLabelVisitor {
    fn new() -> Self {
        Self {
            name: None,
            extra: String::new(),
        }
    }
}

impl Visit for SpanLabelVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "name" {
            self.name = Some(value.to_owned());
        } else if self.extra.len() < 96 {
            let _ = write!(self.extra, " {}={value}", field.name());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "name" {
            let mut s = format!("{value:?}");
            if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
                s = s[1..s.len() - 1].to_owned();
            }
            self.name = Some(s);
        } else if self.extra.len() < 96 {
            let _ = write!(self.extra, " {}={value:?}", field.name());
        }
    }
}

struct PerfTraceLayer;

impl<S> Layer<S> for PerfTraceLayer
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, S>) {
        let Some(span) = ctx.span(id) else {
            return;
        };
        let meta = attrs.metadata();
        let mut visitor = SpanLabelVisitor::new();
        attrs.record(&mut visitor);
        let base = meta.name();
        let display = match visitor.name {
            Some(ref n) if !n.is_empty() => format!("{base}: {n}"),
            _ if !visitor.extra.is_empty() => format!("{base}{}", visitor.extra),
            _ => base.to_owned(),
        };
        let cat = match base {
            "system" | "schedule" | "system_commands" | "check_conditions" => base,
            _ => meta.target().split("::").next().unwrap_or("bevy"),
        };
        let identity = intern_span(&display, cat);
        span.extensions_mut().insert(identity);
    }

    fn on_enter(&self, id: &Id, ctx: Context<'_, S>) {
        if !RECORDING.with(Cell::get) {
            return;
        }
        let Some(span) = ctx.span(id) else {
            return;
        };
        let Some(&identity) = span.extensions().get::<SpanIdentity>() else {
            return;
        };
        RECORDER.with_borrow_mut(|rec| rec.push_span(identity));
    }

    fn on_exit(&self, id: &Id, ctx: Context<'_, S>) {
        if !RECORDING.with(Cell::get) {
            return;
        }
        let Some(span) = ctx.span(id) else {
            return;
        };
        let Some(&identity) = span.extensions().get::<SpanIdentity>() else {
            return;
        };
        RECORDER.with_borrow_mut(|rec| rec.pop_span(Some(identity.name_id)));
    }
}

pub fn tracing_layer() -> BoxedLayer {
    Box::new(PerfTraceLayer)
}

fn probe_timer_resolution_us() -> f64 {
    let start = Instant::now();
    let mut min_delta_ns = u64::MAX;
    let mut prev = start.elapsed().as_nanos() as u64;
    for _ in 0..4096 {
        let cur = start.elapsed().as_nanos() as u64;
        if cur > prev {
            let delta = cur - prev;
            if delta < min_delta_ns {
                min_delta_ns = delta;
            }
            prev = cur;
            if cur > 2_000_000 {
                break;
            }
        }
    }
    if min_delta_ns == u64::MAX {
        0.0
    } else {
        min_delta_ns as f64 / 1_000.0
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceSummaryRow {
    name: String,
    cat: String,
    calls: u32,
    total_ms: f64,
    self_ms: f64,
    mean_ms: f64,
    mean_per_frame_ms: f64,
    self_per_frame_ms: f64,
    max_ms: f64,
}

#[derive(Serialize)]
struct ChromeTraceEvent<'a> {
    name: &'a str,
    cat: &'a str,
    ph: &'static str,
    ts: f64,
    dur: f64,
    pid: u32,
    tid: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceCapturePayload<'a> {
    supported: bool,
    frames: u32,
    duration_ms: f64,
    timer_resolution_us: f64,
    truncated: bool,
    recorded_events: usize,
    dropped_events: u32,
    min_span_us: f64,
    summary: Vec<TraceSummaryRow>,
    trace_events: Vec<ChromeTraceEvent<'a>>,
}

#[wasm_bindgen]
pub fn dojo_wasm_perf_trace_supported() -> bool {
    cfg!(feature = "perf-trace")
}

#[wasm_bindgen]
pub fn dojo_wasm_perf_trace_is_recording() -> bool {
    RECORDING.with(Cell::get)
}

#[wasm_bindgen]
pub fn dojo_wasm_perf_trace_start(max_events: u32, min_span_us: f64) -> bool {
    let max = if max_events == 0 {
        DEFAULT_MAX_EVENTS
    } else {
        max_events as usize
    };
    let min_ns = if min_span_us.is_finite() && min_span_us > 0.0 {
        (min_span_us * 1_000.0) as u64
    } else {
        0
    };
    RECORDER.with_borrow_mut(|rec| rec.clear_for_start(max, min_ns));
    RECORDING.with(|flag| flag.set(true));
    cfg!(feature = "perf-trace")
}

#[wasm_bindgen]
pub fn dojo_wasm_perf_trace_stop() -> String {
    RECORDING.with(|flag| flag.set(false));
    let timer_resolution_us = probe_timer_resolution_us();
    RECORDER.with_borrow_mut(|rec| {
        // Close any spans still open at stop time (e.g. if stop was called mid-frame).
        while let Some(frame) = rec.stack.pop() {
            rec.record_completed(frame);
        }
        rec.frame_start_ns = None;
        let duration_ms = rec
            .started_at
            .map_or(0.0, |t| t.elapsed().as_secs_f64() * 1_000.0);
        let frames = rec.frames;
        let frame_denom = frames.max(1) as f64;
        let truncated = rec.truncated;
        let dropped_events = rec.dropped_events;
        let min_span_us = rec.min_span_ns as f64 / 1_000.0;

        NAMES.with_borrow(|names| {
            CATS.with_borrow(|cats| {
                let mut summary: Vec<TraceSummaryRow> = rec
                    .aggregates
                    .iter()
                    .map(|(&name_id, agg)| {
                        let total_ms = agg.total_ns as f64 / 1_000_000.0;
                        let self_ms = agg.self_ns as f64 / 1_000_000.0;
                        let max_ms = agg.max_ns as f64 / 1_000_000.0;
                        let mean_ms = total_ms / agg.calls.max(1) as f64;
                        TraceSummaryRow {
                            name: names.get(name_id).to_owned(),
                            cat: cats.get(agg.cat_id).to_owned(),
                            calls: agg.calls,
                            total_ms,
                            self_ms,
                            mean_ms,
                            mean_per_frame_ms: total_ms / frame_denom,
                            self_per_frame_ms: self_ms / frame_denom,
                            max_ms,
                        }
                    })
                    .collect();
                summary.sort_by(|a, b| {
                    b.self_ms
                        .total_cmp(&a.self_ms)
                        .then_with(|| b.total_ms.total_cmp(&a.total_ms))
                });
                summary.truncate(MAX_SUMMARY_ROWS);

                let trace_events: Vec<ChromeTraceEvent<'_>> = rec
                    .events
                    .iter()
                    .map(|ev| ChromeTraceEvent {
                        name: names.get(ev.name_id),
                        cat: cats.get(ev.cat_id),
                        ph: "X",
                        ts: ev.ts_ns as f64 / 1_000.0,
                        dur: ev.dur_ns as f64 / 1_000.0,
                        pid: 1,
                        tid: ev.tid,
                    })
                    .collect();

                let payload = TraceCapturePayload {
                    supported: cfg!(feature = "perf-trace"),
                    frames,
                    duration_ms,
                    timer_resolution_us,
                    truncated,
                    recorded_events: trace_events.len(),
                    dropped_events,
                    min_span_us,
                    summary,
                    trace_events,
                };
                let json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
                rec.events.clear();
                rec.events.shrink_to(0);
                rec.aggregates.clear();
                json
            })
        })
    })
}
