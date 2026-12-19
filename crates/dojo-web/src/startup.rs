//! Initial-page loading diagnostics. Disabled permanently after the splash is dismissed.
use bevy::{
    prelude::*,
    render::{
        camera::ExtractedCamera,
        render_resource::{CachedPipelineState, PipelineCache},
        renderer::RenderQueue,
        view::ViewTarget,
        Render, RenderApp, RenderSystems,
    },
    shader::ShaderCacheError,
};
use dojo_render::{ModelMeshMeta, ModelMeshReady};
use std::cell::RefCell;
use wasm_bindgen::prelude::*;

#[derive(Default)]
struct State {
    disabled: bool,
    // queued, creating, ready, failed, rendered frames, GPU completed frame,
    // pending model instances, asset reads, active rendered views.
    values: [u32; 9],
    completion_pending: bool,
    error: String,
}
thread_local! { static STATE: RefCell<State> = RefCell::new(State::default()); }
fn enabled() -> bool {
    STATE.with_borrow(|s| !s.disabled)
}

#[wasm_bindgen]
pub fn dojo_wasm_read_startup(out: &mut [u32]) {
    STATE.with_borrow(|s| {
        let n = out.len().min(s.values.len());
        out[..n].copy_from_slice(&s.values[..n]);
    });
}
#[wasm_bindgen]
pub fn dojo_wasm_startup_error() -> String {
    STATE.with_borrow(|s| s.error.clone())
}
#[wasm_bindgen]
pub fn dojo_wasm_finish_startup() {
    STATE.with_borrow_mut(|s| s.disabled = true);
    crate::pipeline_budget::set_startup_active(false);
}

pub fn fail(message: String) {
    STATE.with_borrow_mut(|s| {
        if !s.disabled && s.error.is_empty() {
            s.error = message;
        }
    });
}
/// Counts full asset-reader futures; dropping a cancelled future releases its count too.
pub struct AssetRead(bool);
impl AssetRead {
    pub fn begin() -> Self {
        let active = enabled();
        if active {
            STATE.with_borrow_mut(|s| s.values[7] += 1);
        }
        Self(active)
    }
}
impl Drop for AssetRead {
    fn drop(&mut self) {
        if self.0 {
            STATE.with_borrow_mut(|s| s.values[7] = s.values[7].saturating_sub(1));
        }
    }
}

pub fn install(app: &mut App) {
    app.add_systems(PostUpdate, pending_models.run_if(enabled));
    if let Some(render) = app.get_sub_app_mut(RenderApp) {
        render.add_systems(
            Render,
            sample_pipelines
                .after(RenderSystems::Render)
                .before(RenderSystems::Cleanup)
                .run_if(enabled),
        );
    }
}
fn pending_models(models: Query<(), (With<ModelMeshMeta>, Without<ModelMeshReady>)>) {
    STATE.with_borrow_mut(|s| s.values[6] = models.iter().count() as u32);
}
fn sample_pipelines(
    cache: Res<PipelineCache>,
    queue: Res<RenderQueue>,
    views: Query<(), (With<ExtractedCamera>, With<ViewTarget>)>,
) {
    let mut counts = [0u32; 4];
    for pipeline in cache.pipelines() {
        let index = match &pipeline.state {
            CachedPipelineState::Queued => 0,
            CachedPipelineState::Creating(_) => 1,
            CachedPipelineState::Ok(_) => 2,
            // Bevy retries these while shader dependencies are still arriving.
            CachedPipelineState::Err(
                ShaderCacheError::ShaderNotLoaded(_)
                | ShaderCacheError::ShaderImportNotYetAvailable,
            ) => 0,
            CachedPipelineState::Err(error) => {
                fail(format!("{error}"));
                3
            }
        };
        counts[index] += 1;
    }
    let frame = STATE.with_borrow_mut(|s| {
        s.values[..4].copy_from_slice(&counts);
        s.values[8] = views.iter().count() as u32;
        if s.values[8] == 0 {
            return None;
        }
        s.values[4] += 1;
        if s.completion_pending {
            return None;
        }
        s.completion_pending = true;
        Some(s.values[4])
    });
    if let Some(frame) = frame {
        queue.on_submitted_work_done(move || {
            STATE.with_borrow_mut(|s| {
                if !s.disabled {
                    s.values[5] = frame;
                }
                s.completion_pending = false;
            })
        });
    }
}
