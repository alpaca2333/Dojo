//! Opt-in timing of the browser host's Bevy schedules and submitted render graph.
use bevy::{
    app::MainScheduleOrder,
    ecs as bevy_ecs,
    ecs::schedule::ScheduleLabel,
    platform::time::Instant,
    prelude::*,
    render::{
        renderer::{
            PendingCommandBuffers, RenderDevice, RenderGraph, RenderGraphSystems, RenderQueue,
        },
        Render, RenderApp, RenderScheduleOrder, RenderStartup,
    },
};
use std::{
    cell::{Cell, RefCell},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use wasm_bindgen::prelude::*;

const GAME: usize = 0;
const PREP: usize = 1;
const RHI: usize = 2;
const GPU_SAMPLE_EVERY: u8 = 8;
const QUERY_BYTES: u64 = 16;
const SAMPLES: usize = 240;

struct SampleWindow {
    values: [f32; SAMPLES],
    count: usize,
    cursor: usize,
}
impl SampleWindow {
    const fn new() -> Self {
        Self {
            values: [0.0; SAMPLES],
            count: 0,
            cursor: 0,
        }
    }
    fn push(&mut self, value: f32) {
        if !value.is_finite() || value < 0.0 {
            return;
        }
        self.values[self.cursor] = value;
        self.cursor = (self.cursor + 1) % SAMPLES;
        self.count = (self.count + 1).min(SAMPLES);
    }
    fn summary(&self) -> [f32; 5] {
        if self.count == 0 {
            return [f32::NAN, f32::NAN, f32::NAN, f32::NAN, 0.0];
        }
        let mut sorted = self.values;
        let slice = &mut sorted[..self.count];
        slice.sort_unstable_by(f32::total_cmp);
        [
            slice.iter().sum::<f32>() / self.count as f32,
            slice[(self.count * 95).div_ceil(100) - 1],
            slice[(self.count * 99).div_ceil(100) - 1],
            slice[self.count - 1],
            self.count as f32,
        ]
    }
}

struct Timing {
    enabled: bool,
    generation: u32,
    start: [Option<Instant>; 3],
    cpu_ms: [f32; 3],
    gpu_ms: f32,
    frame_start: Option<Instant>,
    previous_frame: Option<Instant>,
    windows: [SampleWindow; 6], // Game, Prepare, RHI, full Bevy CPU, GPU, Bevy interval
    completed: u32,
    gpu_zero: u32,
    gpu_updated: Option<Instant>,
}

thread_local! {
    static TIMING: RefCell<Timing> = const { RefCell::new(Timing {
        enabled: false, generation: 0, start: [None; 3], cpu_ms: [f32::NAN; 3], gpu_ms: f32::NAN,
        frame_start: None, previous_frame: None, windows: [const { SampleWindow::new() }; 6],
        completed: 0, gpu_zero: 0, gpu_updated: None,
    }) };
    static GPU_SUPPORT: Cell<Option<bool>> = const { Cell::new(None) };
    static GPU_TIMER: RefCell<Option<GpuTimer>> = const { RefCell::new(None) };
}

#[wasm_bindgen]
pub fn dojo_wasm_set_stat_unit_enabled(enabled: bool) {
    TIMING.with_borrow_mut(|state| {
        if state.enabled != enabled {
            state.enabled = enabled;
            state.generation = state.generation.wrapping_add(1);
            state.start = [None; 3];
            state.cpu_ms = [f32::NAN; 3];
            state.gpu_ms = f32::NAN;
            reset_windows(state);
        }
    });
}

fn reset_windows(state: &mut Timing) {
    state.generation = state.generation.wrapping_add(1);
    state.windows = [const { SampleWindow::new() }; 6];
    state.frame_start = None;
    state.previous_frame = None;
    state.completed = 0;
    state.gpu_zero = 0;
    state.gpu_updated = None;
    state.gpu_ms = f32::NAN;
}

#[wasm_bindgen]
pub fn dojo_wasm_reset_render_performance() {
    TIMING.with_borrow_mut(reset_windows);
}

/// Six groups of mean/p95/p99/max/count, followed by capability, completed frames,
/// unresolved GPU samples, and age of the last valid GPU sample (ms).
#[wasm_bindgen]
pub fn dojo_wasm_read_render_performance(out: &mut [f32]) {
    out.fill(f32::NAN);
    if out.len() < 34 {
        return;
    }
    TIMING.with_borrow(|state| {
        for (i, window) in state.windows.iter().enumerate() {
            out[i * 5..i * 5 + 5].copy_from_slice(&window.summary());
        }
        out[30] = GPU_SUPPORT
            .with(Cell::get)
            .map_or(f32::NAN, |v| f32::from(v as u8));
        out[31] = state.completed as f32;
        out[32] = state.gpu_zero as f32;
        out[33] = state
            .gpu_updated
            .map_or(f32::NAN, |t| t.elapsed().as_secs_f32() * 1000.0);
    });
}

fn begin_frame() {
    crate::perf_trace::mark_frame_begin();
    TIMING.with_borrow_mut(|state| {
        if !state.enabled {
            return;
        }
        let now = Instant::now();
        if let Some(previous) = state.previous_frame.replace(now) {
            state.windows[5].push(now.duration_since(previous).as_secs_f32() * 1000.0);
        }
        state.frame_start = Some(now);
        state.start[GAME] = Some(now);
    });
}

fn finish_frame() {
    TIMING.with_borrow_mut(|state| {
        if let Some(start) = state.frame_start.take() {
            for index in 0..3 {
                let value = state.cpu_ms[index];
                state.windows[index].push(value);
            }
            state.windows[3].push(start.elapsed().as_secs_f32() * 1000.0);
            state.completed = state.completed.wrapping_add(1);
        }
    });
    crate::perf_trace::mark_frame_end();
}

// ABI shared with WasmRuntimeKernel.ts. NaN denotes a measurement not available yet.
#[wasm_bindgen]
pub fn dojo_wasm_read_stat_unit(out: &mut [f32]) {
    TIMING.with_borrow(|state| {
        let [game, prep, rhi] = state.cpu_ms;
        let gpu_support = GPU_SUPPORT.with(Cell::get);
        let values = [
            game,
            prep,
            rhi,
            state.gpu_ms,
            gpu_support.map_or(f32::NAN, |v| f32::from(v as u8)),
        ];
        let n = out.len().min(values.len());
        out[..n].copy_from_slice(&values[..n]);
    });
}

fn start_cpu(index: usize) {
    TIMING.with_borrow_mut(|state| {
        if state.enabled {
            state.start[index] = Some(Instant::now());
        }
    });
}

fn end_cpu(index: usize) {
    TIMING.with_borrow_mut(|state| {
        if let Some(start) = state.start[index].take() {
            state.cpu_ms[index] = start.elapsed().as_secs_f32() * 1000.0;
        }
    });
}

#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
struct BeforeGame;
#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
struct AfterGame;

#[derive(ScheduleLabel, Clone, Debug, PartialEq, Eq, Hash)]
struct AfterRender;

pub fn install(app: &mut App) {
    {
        let mut order = app.world_mut().resource_mut::<MainScheduleOrder>();
        order.insert_before(First, BeforeGame);
        order.insert_after(Last, AfterGame);
    }
    app.add_systems(BeforeGame, begin_frame)
        .add_systems(AfterGame, || end_cpu(GAME));

    let Some(render) = app.get_sub_app_mut(RenderApp) else {
        return;
    };
    render
        .world_mut()
        .resource_mut::<RenderScheduleOrder>()
        .insert_after(Render, AfterRender);
    render.add_systems(AfterRender, finish_frame);
    let mut extract = render.take_extract();
    render.set_extract(move |main, render| {
        start_cpu(PREP);
        if let Some(extract) = &mut extract {
            extract(main, render);
        }
    });
    render
        .add_systems(RenderStartup, configure_gpu)
        .add_systems(
            RenderGraph,
            (
                (|| {
                    end_cpu(PREP);
                    start_cpu(RHI);
                })
                .before(RenderGraphSystems::Begin),
                gpu_begin
                    .after(RenderGraphSystems::Begin)
                    .before(RenderGraphSystems::Render),
                gpu_end
                    .after(RenderGraphSystems::Render)
                    .before(RenderGraphSystems::Submit),
                ((|| end_cpu(RHI)), gpu_read)
                    .chain()
                    .after(RenderGraphSystems::Submit)
                    .before(RenderGraphSystems::Finish),
            ),
        );
}

struct GpuTimer {
    query: wgpu::QuerySet,
    resolved: wgpu::Buffer,
    readback: wgpu::Buffer,
    busy: Arc<AtomicBool>,
    generation: Option<u32>,
    skip: u8,
}

impl GpuTimer {
    fn new(device: &wgpu::Device) -> Self {
        let buffer = |label, usage| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: QUERY_BYTES,
                usage,
                mapped_at_creation: false,
            })
        };
        Self {
            query: device.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some("Dojo Stat Unit timestamps"),
                ty: wgpu::QueryType::Timestamp,
                count: 2,
            }),
            resolved: buffer(
                "Dojo Stat Unit resolve",
                wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
            ),
            readback: buffer(
                "Dojo Stat Unit readback",
                wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            ),
            busy: Arc::new(AtomicBool::new(false)),
            generation: None,
            skip: 0,
        }
    }

    fn mark(&self, encoder: &mut wgpu::CommandEncoder, index: u32) {
        // WebGPU supports timestampWrites on pass descriptors, but not the native
        // encoder.write_timestamp method. Empty pass markers bracket the queued graph.
        drop(encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("Dojo Stat Unit timestamp marker"),
            timestamp_writes: Some(wgpu::ComputePassTimestampWrites {
                query_set: &self.query,
                beginning_of_pass_write_index: Some(index),
                end_of_pass_write_index: None,
            }),
        }));
    }
}

fn configure_gpu(device: Res<RenderDevice>) {
    TIMING.with_borrow_mut(|state| {
        state.generation = state.generation.wrapping_add(1);
        state.gpu_ms = f32::NAN;
    });
    GPU_TIMER.with_borrow_mut(|slot| *slot = None);
    GPU_SUPPORT.with(|flag| {
        flag.set(Some(
            device.features().contains(wgpu::Features::TIMESTAMP_QUERY),
        ))
    });
}

fn gpu_begin(device: Res<RenderDevice>, mut pending: ResMut<PendingCommandBuffers>) {
    let generation = TIMING.with_borrow(|state| state.enabled.then_some(state.generation));
    let Some(generation) = generation else {
        return;
    };
    if GPU_SUPPORT.with(Cell::get) != Some(true) {
        return;
    }
    GPU_TIMER.with_borrow_mut(|slot| {
        let timer = slot.get_or_insert_with(|| GpuTimer::new(device.wgpu_device()));
        if timer.skip > 0 {
            timer.skip -= 1;
            return;
        }
        if timer.busy.load(Ordering::Relaxed) {
            return;
        }
        timer.skip = GPU_SAMPLE_EVERY - 1;
        timer.generation = Some(generation);
        let mut encoder = device
            .wgpu_device()
            .create_command_encoder(&Default::default());
        timer.mark(&mut encoder, 0);
        pending.push_encoder(encoder, "dojo_stat_unit_begin");
    });
}

fn gpu_end(device: Res<RenderDevice>, mut pending: ResMut<PendingCommandBuffers>) {
    GPU_TIMER.with_borrow(|slot| {
        let Some(timer) = slot.as_ref().filter(|timer| timer.generation.is_some()) else {
            return;
        };
        let mut encoder = device
            .wgpu_device()
            .create_command_encoder(&Default::default());
        timer.mark(&mut encoder, 1);
        encoder.resolve_query_set(&timer.query, 0..2, &timer.resolved, 0);
        encoder.copy_buffer_to_buffer(&timer.resolved, 0, &timer.readback, 0, QUERY_BYTES);
        pending.push_encoder(encoder, "dojo_stat_unit_end");
    });
}

fn gpu_read(queue: Res<RenderQueue>) {
    let pending = GPU_TIMER.with_borrow_mut(|slot| {
        let timer = slot.as_mut()?;
        let generation = timer.generation.take()?;
        timer.busy.store(true, Ordering::Relaxed);
        Some((timer.readback.clone(), timer.busy.clone(), generation))
    });
    let Some((buffer, busy, generation)) = pending else {
        return;
    };
    let period = queue.get_timestamp_period() as f64;
    let readback = buffer.clone();
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| {
            let ms = if result.is_ok() {
                let ms = readback.slice(..).get_mapped_range().ok().and_then(|view| {
                    let begin = u64::from_le_bytes(view.get(0..8)?.try_into().ok()?);
                    let end = u64::from_le_bytes(view.get(8..16)?.try_into().ok()?);
                    if begin == 0 && end == 0 {
                        return Some(0.0);
                    }
                    Some((end.checked_sub(begin)? as f64 * period / 1_000_000.0) as f32)
                });
                readback.unmap();
                ms
            } else {
                None
            };
            busy.store(false, Ordering::Relaxed);
            TIMING.with_borrow_mut(|state| {
                if state.enabled && state.generation == generation {
                    // Zero timestamp intervals cannot distinguish timer quantization from an
                    // unsupported/ineffective query. Never present them as zero GPU work.
                    if let Some(ms) = ms.filter(|v| v.is_finite() && *v > 0.0) {
                        state.gpu_ms = ms;
                        state.windows[4].push(ms);
                        state.gpu_updated = Some(Instant::now());
                    } else {
                        state.gpu_ms = f32::NAN;
                        state.gpu_zero = state.gpu_zero.saturating_add(1);
                    }
                }
            });
        });
}
