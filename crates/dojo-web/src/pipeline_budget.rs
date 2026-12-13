//! Bound synchronous WebGPU pipeline creation without tying it to Splash lifetime.
use bevy::{
    prelude::*,
    render::{Render, RenderApp, RenderStartup, RenderSystems, render_resource::PipelineCache},
};

thread_local! {
    static DEBUG_PAUSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// May be called reentrantly from the WebGPU binding. Never borrow the ECS here.
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn dojo_wasm_set_pipeline_paused(paused: bool) {
    DEBUG_PAUSED.with(|value| value.set(paused));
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
    cache.set_pipeline_creation_limit(Some(1));
}

fn begin_pipeline_frame(mut cache: ResMut<PipelineCache>) {
    // Preserve queue registration and rendering while the diagnostic probe waits.
    cache.set_pipeline_creation_limit(Some(if DEBUG_PAUSED.with(|value| value.get()) {
        0
    } else {
        1
    }));
    cache.begin_pipeline_frame();
}
