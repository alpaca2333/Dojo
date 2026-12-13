import type { RuntimeEvent } from './RuntimeProtocol';

export interface StartupRenderStatus {
  queued: number;
  creating: number;
  ready: number;
  failed: number;
  frames: number;
  gpuCompleted: number;
  models: number;
  reads: number;
  views: number;
}
export interface StartupSnapshot {
  active: boolean;
  task: string;
  detail: string;
  fraction?: number;
  error: string | null;
  pipelines: StartupRenderStatus | null;
}

/** Page startup only: no PIE runtime state, no timers, and no work after completion. */
export class StartupProgress {
  private snapshot: StartupSnapshot = { active: true, task: '正在启动编辑器…', detail: '', error: null, pipelines: null };
  private listeners = new Set<() => void>();
  private scene: string | null = null;
  private prepared = false;
  private loaded = false;
  private activated = false;
  private motionBusy = false;
  private quietSince: number | null = null;
  private quietFrame = 0;
  private signature = '';
  getSnapshot = (): StartupSnapshot => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<StartupSnapshot>): void {
    if (!this.snapshot.active) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
  stage(task: string, detail = '', fraction?: number): void {
    if (this.snapshot.error) return;
    this.publish({ task, detail, fraction });
  }
  beginScene(id: string): void {
    if (!this.snapshot.active || this.scene !== null) return;
    this.scene = id;
    this.stage('正在读取初始场景…', id);
  }
  scenePrepared(id: string): void {
    if (id === this.scene) this.prepared = true;
  }
  viewport(id: string): void {
    if (this.snapshot.active) this.activated = id === this.scene;
  }
  event(event: RuntimeEvent): void {
    if (!this.snapshot.active) return;
    if (event.type === 'SceneLoaded' && event.sessionId === this.scene) {
      this.loaded = true;
      this.quietSince = null;
      this.signature = '';
    }
    if (event.type === 'ModelLoadStatus' && event.failedPath) this.fail(`${event.failedPath}: ${event.error ?? '模型加载失败'}`);
    if (event.type === 'MotionMatchingProgress') {
      this.motionBusy = event.phase !== 'ready' && event.phase !== 'error';
      if (event.phase === 'error') this.fail(event.label);
      else if (this.motionBusy) this.stage(event.label, `${event.completed} / ${event.total}`, event.progress);
    }
  }
  fail(error: unknown): void {
    if (this.snapshot.error) return;
    this.publish({ task: '启动未完成', detail: '', fraction: undefined, error: error instanceof Error ? error.message : String(error) });
  }
  finish = (): void => { this.publish({ active: false }); };

  /** Counts refer to discovered pipelines, never a fixed total or time percentage. */
  sample(status: StartupRenderStatus, pendingPrefetch: number, now: number, probePending = false): void {
    if (!this.snapshot.active) return;
    this.publish({ pipelines: status });
    if (this.snapshot.error) return;
    if (status.failed) { this.fail(`${status.failed} 个渲染管线创建失败，请检查 Console。`); return; }
    const total = status.queued + status.creating + status.ready + status.failed;
    const signature = `${total}:${status.ready}:${status.models}:${status.reads}:${pendingPrefetch}`;
    const eligible = !probePending && this.prepared && this.loaded && this.activated && !this.motionBusy &&
      status.models === 0 && status.reads === 0 && pendingPrefetch === 0 &&
      total > 0 && status.queued === 0 && status.creating === 0 && status.views > 0;
    if (!eligible || signature !== this.signature) {
      this.quietSince = null;
      this.quietFrame = status.frames;
    }
    this.signature = signature;
    if (eligible && this.quietSince === null) { this.quietSince = now; this.quietFrame = status.frames; }
    if (!this.prepared || !this.loaded || !this.activated || this.motionBusy) return;
    if (status.models || status.reads || pendingPrefetch) {
      this.stage('正在加载场景资源…', `模型 ${status.models} · 资源读取 ${status.reads + pendingPrefetch}`);
    } else if (probePending || status.queued || status.creating || !total) {
      this.stage('正在准备着色器与渲染管线…');
    } else {
      this.stage('正在等待场景首帧就绪…');
    }
    // A transient empty queue isn't readiness. Require several rendered frames after
    // assets/pipeline counts settle, plus GPU completion of a subsequent submission.
    if (eligible && this.quietSince !== null && now - this.quietSince >= 750 &&
        status.frames >= this.quietFrame + 3 && status.gpuCompleted > this.quietFrame) this.finish();
  }
}
export const startupProgress = new StartupProgress();
