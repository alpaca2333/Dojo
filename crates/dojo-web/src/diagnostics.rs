//! Forward renderer errors directly: startup and panics may precede the first ECS tick.
use bevy::{
    log::{
        tracing::{field::Field, field::Visit, Event, Level},
        tracing_subscriber::{filter::filter_fn, layer::Context, Layer, Registry},
        BoxedLayer,
    },
    prelude::App,
};
use js_sys::Function;
use std::{cell::RefCell, fmt::Write as _};
use wasm_bindgen::prelude::*;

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
impl Layer<Registry> for RenderErrors {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, Registry>) {
        let mut fields = Fields(String::new());
        event.record(&mut fields);
        report(event.metadata().target(), &fields.0);
    }
}

pub fn log_layer(_: &mut App) -> Option<BoxedLayer> {
    Some(Box::new(RenderErrors.with_filter(filter_fn(|meta| {
        *meta.level() == Level::ERROR
            && (meta.target().starts_with("bevy_render")
                || meta.target().starts_with("bevy_shader")
                || meta.target().starts_with("wgpu"))
    }))))
}
