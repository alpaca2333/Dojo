import assert from 'node:assert/strict';
import { createServer } from 'vite';
const vite = await createServer({ configFile: false, cacheDir: '.tmp/startup-splash/vite',
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false } });
try {
  const { StartupProgress } = await vite.ssrLoadModule('/src/engine/runtime/StartupProgress.ts');
  const status = { queued: 0, creating: 0, ready: 20, failed: 0, frames: 10, gpuCompleted: 10, models: 0, reads: 0, views: 1 };
  const scene = progress => {
    progress.beginScene('scene');
    progress.scenePrepared('scene');
    progress.viewport('scene');
    progress.event({ type: 'SceneLoaded', sessionId: 'scene', entityCount: 0 });
  };
  const p = new StartupProgress();
  p.sample(status, 0, 0);
  p.sample({ ...status, frames: 40, gpuCompleted: 40 }, 0, 2000);
  assert.equal(p.getSnapshot().active, true, 'an empty queue/first frame is not scene readiness');
  scene(p);
  p.sample(status, 0, 3000);
  p.sample({ ...status, frames: 13, gpuCompleted: 10 }, 0, 4000);
  assert.equal(p.getSnapshot().active, true, 'must wait for GPU completion after scene readiness');
  p.sample({ ...status, frames: 14, gpuCompleted: 13 }, 0, 4250);
  assert.equal(p.getSnapshot().active, false);
  const done = p.getSnapshot();
  p.beginScene('another');p.stage('later');p.fail('later error');p.sample(status, 0, 5000);
  assert.equal(p.getSnapshot(), done, 'switching tabs/PIE must not reopen startup');

  const q = new StartupProgress();scene(q);
  q.sample(status, 0, 0);
  q.sample({ ...status, queued: 2, frames: 20 }, 0, 1000);
  assert.equal(q.getSnapshot().active, true);
  q.sample({ ...status, ready: 22, frames: 21 }, 0, 1500);
  q.sample({ ...status, ready: 22, frames: 30, gpuCompleted: 30, models: 1 }, 0, 3000);
  assert.equal(q.getSnapshot().active, true, 'pending models must hold splash');
  q.sample({ ...status, ready: 22, frames: 40, gpuCompleted: 40, reads: 1 }, 0, 4000);
  q.sample({ ...status, ready: 22, frames: 50, gpuCompleted: 50 }, 1, 5000);
  assert.equal(q.getSnapshot().active, true, 'pending asset reader/prefetch must hold splash');
  q.sample({ ...status, ready: 22, frames: 60, gpuCompleted: 60 }, 0, 6000);
  q.sample({ ...status, ready: 22, frames: 63, gpuCompleted: 63 }, 0, 7000);
  assert.equal(q.getSnapshot().active, false);

  const motion = new StartupProgress();scene(motion);
  motion.event({ type: 'MotionMatchingProgress', phase: 'loading', label: 'Loading motion', progress: .5, completed: 1, total: 2 });
  motion.sample(status, 0, 0);motion.sample({ ...status, frames: 30, gpuCompleted: 30 }, 0, 2000);
  assert.equal(motion.getSnapshot().active, true, 'reported motion loading holds mobile startup');
  motion.event({ type: 'MotionMatchingProgress', phase: 'ready', label: 'Ready', progress: 1, completed: 2, total: 2 });
  motion.viewport('another');
  motion.sample({ ...status, frames: 40, gpuCompleted: 40 }, 0, 3000);
  motion.sample({ ...status, frames: 50, gpuCompleted: 50 }, 0, 4000);
  assert.equal(motion.getSnapshot().active, true, 'a different viewport cannot complete the initial scene');

  const e = new StartupProgress();scene(e);
  e.sample({ ...status, failed: 1 }, 0, 0);
  assert.ok(e.getSnapshot().error);
  e.sample({ ...status, frames: 100, gpuCompleted: 100 }, 0, 5000);
  assert.equal(e.getSnapshot().active, true, 'errors never silently dismiss the splash');
  e.finish();assert.equal(e.getSnapshot().active, false, 'explicit diagnostic bypass works');
  const cancelled = new StartupProgress();
  cancelled.beginScene('scene');cancelled.beginScene('scene');
  cancelled.scenePrepared('other');cancelled.viewport('other');
  cancelled.event({ type: 'SceneLoaded', sessionId: 'other', entityCount: 1 });
  cancelled.sample(status, 0, 0);cancelled.sample({ ...status, frames: 20, gpuCompleted: 20 }, 0, 3000);
  assert.equal(cancelled.getSnapshot().active, true, 'fallback/other scene events cannot complete initial scene');
  console.log('PASS: startup readiness, shader discovery, assets, GPU completion, error/bypass and one-shot lifecycle.');
} finally { await vite.close(); }
