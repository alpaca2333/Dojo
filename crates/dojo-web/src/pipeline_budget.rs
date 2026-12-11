//! Bound synchronous WebGPU pipeline creation without tying it to Splash lifetime.
use bevy::{
    prelude::*,
    render::{render_resource::PipelineCache, Render, RenderApp, RenderStartup, RenderSystems},
};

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
    cache.begin_pipeline_frame();
}
