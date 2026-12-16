//! Forward renderer errors and console logs without `tracing_wasm`'s unbounded `performance.mark/measure` leak.
use bevy::log::{
    tracing::{
        field::{Field, Visit},
        Event, Level,
    },
    tracing_subscriber::{
        filter::filter_fn, layer::Context, prelude::*, EnvFilter, Layer, Registry,
    },
    DEFAULT_FILTER,
};
use js_sys::Function;
use std::{cell::RefCell, fmt::Write as _};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = log)]
    fn console_log(msg: &str);
    #[wasm_bindgen(js_namespace = console, js_name = warn)]
    fn console_warn(msg: &str);
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(msg: &str);
}

thread_local! {
    static REPORTER: RefCell<Option<Function>> = const { RefCell::new(None) };
}

#[wasm_bindgen]
pub fn dojo_wasm_set_error_reporter(reporter: Option<Function>) {
    REPORTER.with(|cell| cell.replace(reporter));
}

fn report(source: &str, message: &str) {
    REPORTER.with_borrow(|cb| {
        if let Some(cb) = cb {
            let _ = cb.call2(&JsValue::NULL, &source.into(), &message.into());
        }
    });
}

pub fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        console_error_panic_hook::hook(info);
        report("Rust panic", &info.to_string());
    }));
}

struct RenderErrors;
struct ConsoleEvents;
struct Fields(String);

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, " {}={value:?}", field.name());
        }
    }

    // `&str` fields are visited through `record_str`; without this the message
    // (or a wgpu/shader description) would be silently dropped from the report.
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, " {}={value}", field.name());
        }
    }
}

impl<S: bevy::log::tracing::Subscriber> Layer<S> for RenderErrors {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let mut fields = Fields(String::new());
        event.record(&mut fields);
        report(event.metadata().target(), &fields.0);
    }
}

impl<S: bevy::log::tracing::Subscriber> Layer<S> for ConsoleEvents {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let mut fields = Fields(String::new());
        event.record(&mut fields);
        let meta = event.metadata();
        let line = format!("[{}] {}: {}", meta.level(), meta.target(), fields.0);
        match *meta.level() {
            Level::ERROR => console_error(&line),
            Level::WARN => console_warn(&line),
            _ => console_log(&line),
        }
    }
}

/// Replaces `bevy::log::LogPlugin` on wasm32.
///
/// Bevy's stock `LogPlugin` unconditionally installs `tracing_wasm::WASMLayer`, which calls
/// `performance.mark()` / `performance.measure()` on every span enter/exit without ever clearing
/// the timeline. With `perf-trace` enabled (~1,000 Bevy spans/frame), that leaks >100k DOM objects
/// per second and triggers Safari Jetsam OOM reloads within seconds.
pub fn install_web_tracing() {
    let errors = RenderErrors.with_filter(filter_fn(|meta| {
        *meta.level() == Level::ERROR
            && (meta.target().starts_with("bevy_render")
                || meta.target().starts_with("bevy_shader")
                || meta.target().starts_with("wgpu"))
    }));
    let filter = EnvFilter::builder().parse_lossy(format!("info,{DEFAULT_FILTER}"));
    let subscriber = Registry::default()
        .with(crate::perf_trace::tracing_layer())
        .with(errors)
        .with(ConsoleEvents.with_filter(filter));
    let _ = bevy::log::tracing::subscriber::set_global_default(subscriber);
}
