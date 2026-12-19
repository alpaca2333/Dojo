//! Time-bounded WebGPU pipeline creation budget (desktop/mobile & startup/runtime tiers).
//!
//! Fast cache-hit pipelines batch cleanly within each frame's millisecond budget,
//! while a single slow cold compile exceeds the budget and immediately yields the
//! main thread to avoid browser hangs or mobile GPU watchdog timeouts.
use bevy::{
    prelude::*,
    render::{Render, RenderApp, RenderStartup, RenderSystems, render_resource::PipelineCache},
};
use std::cell::Cell;

thread_local! {
    static DEBUG_PAUSED: Cell<bool> = const { Cell::new(false) };
    static STARTUP_ACTIVE: Cell<bool> = const { Cell::new(true) };
    static MOBILE_PROFILE: Cell<bool> = const { Cell::new(false) };
}

// May be called reentrantly from the WebGPU binding. Never borrow the ECS here.
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn dojo_wasm_set_pipeline_paused(paused: bool) {
    DEBUG_PAUSED.with(|value| value.set(paused));
}

pub fn set_startup_active(active: bool) {
    STARTUP_ACTIVE.with(|value| value.set(active));
}

pub fn set_mobile_profile(mobile: bool) {
    MOBILE_PROFILE.with(|value| value.set(mobile));
}

fn current_policy() -> (Option<usize>, Option<f64>) {
    if DEBUG_PAUSED.with(Cell::get) {
        return (Some(0), None);
    }
    let startup = STARTUP_ACTIVE.with(Cell::get);
    let mobile = MOBILE_PROFILE.with(Cell::get);
    match (mobile, startup) {
        // Desktop Splash: batch fast cache hits (up to 16/frame within 24ms), yield on slow cold compiles.
        (false, true) => (Some(16), Some(24.0)),
        // Desktop interactive: keep frame pacing smooth while letting warm hits settle quickly.
        (false, false) => (Some(4), Some(4.0)),
        // Mobile/iPad Splash: conservative cap + 14ms budget so cold compiles remain 1/frame for watchdog safety,
        // while warm WGSL + Metal cache hits finish in ~9 frames instead of 51+.
        (true, true) => (Some(6), Some(14.0)),
        // Mobile/iPad interactive: tight 4ms budget, at most 2 fast hits per frame.
        (true, false) => (Some(2), Some(4.0)),
    }
}

pub fn install(app: &mut App) {
    let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
        return;
    };
    // RenderStartup also runs after device recovery, when PipelineCache is replaced.
    render_app.add_systems(RenderStartup, configure_budget);
    render_app.add_systems(
        Render,
        begin_pipeline_frame.before(RenderSystems::ExtractCommands),
    );
}

fn configure_budget(mut cache: ResMut<PipelineCache>) {
    let (limit, time_ms) = current_policy();
    cache.set_pipeline_creation_limit(limit);
    cache.set_pipeline_creation_time_budget_ms(time_ms);
}

fn begin_pipeline_frame(mut cache: ResMut<PipelineCache>) {
    // Preserve queue registration and rendering while the diagnostic probe waits.
    let (limit, time_ms) = current_policy();
    cache.set_pipeline_creation_limit(limit);
    cache.set_pipeline_creation_time_budget_ms(time_ms);
    cache.begin_pipeline_frame();
}
