import type { DojoEngine, PlayState, WorkspaceMode } from '../../engine/DojoEngine';
import { InputKeyMask } from '../../engine/runtime/RuntimeProtocol';
import type { WasmRuntimeKernel } from '../../engine/runtime/WasmRuntimeKernel';
import { editorPreferences } from '../../engine/settings/EditorPreferencesStore';
import { isDevNativeMenuBypass } from '../primitives/ContextMenu';

const EDITOR_FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE']);
const EDITOR_LOOK_SENSITIVITY = 0.0045;

type EditorKeyboardDrag = {
  target: 'edit' | 'preview';
  id: string;
  levelForward: boolean;
  usedKeys: boolean;
};

interface PointerDragState {
  pointerId: number;
  button: number;
  previewPan: boolean | null;
  keyboardOnly: boolean;
  fly: EditorKeyboardDrag | null;
  lastX: number;
  lastY: number;
}

export interface ViewportInputContext {
  getMode: () => WorkspaceMode;
  getPlayState: () => PlayState;
  getSceneSessionId: () => string | null;
}

function isTextInputFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest('.cm-editor'));
}

function viewportKeyCode(ev: KeyboardEvent): string {
  // iPadOS external keyboards can report Space by key only.
  return ev.key === ' ' || ev.key === 'Spacebar' ? 'Space' : ev.code;
}

function isSpaceActivationTarget(ev: KeyboardEvent): boolean {
  return ev.target instanceof Element && Boolean(ev.target.closest('button, summary, [role="button"], [role="menuitem"]'));
}

export function isPreviewMode(mode: WorkspaceMode): boolean {
  return mode !== 'scene_editor' && mode !== 'prefab_editor' &&
    mode !== 'playground' && mode !== 'script_editor';
}

/**
 * Pure TypeScript DOM input controller for the WebGPU viewport.
 * Keeps pointer/wheel/keyboard capture in the browser shell so Bevy/winit never steals
 * focus from CodeMirror or Dockview.
 */
export class ViewportInputController {
  private readonly keysDown = new Set<string>();
  private readonly flyKeys = new Set<string>();
  private readonly pieMouseButtonsDown = new Set<number>();
  private readonly hudTouchPointers = new Set<number>();
  private touchCameraOrbit: { pointerId: number; lastX: number; lastY: number; moved: boolean } | null = null;
  private dragState: PointerDragState | null = null;
  private flightReleaseEvent: PointerEvent | null = null;
  private gizmoDragging = false;
  private lastHoverAxis: string | null = null;
  private attached = false;

  constructor(
    private readonly hostEl: HTMLElement,
    private readonly engine: DojoEngine,
    private readonly kernel: WasmRuntimeKernel,
    private readonly ctx: ViewportInputContext,
  ) {}

  public didUseCameraFlight(event: PointerEvent): boolean {
    return this.flightReleaseEvent === event ||
      (this.dragState?.pointerId === event.pointerId && this.dragState.fly?.usedKeys === true);
  }

  public attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.hostEl.addEventListener('pointerdown', this.onPointerDown);
    this.hostEl.addEventListener('pointerleave', this.onPointerLeave);
    this.hostEl.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerCancel);
    this.hostEl.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('focusin', this.onFocusIn);
    window.addEventListener('blur', this.onWindowBlur);
  }

  public detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.hostEl.removeEventListener('pointerdown', this.onPointerDown);
    this.hostEl.removeEventListener('pointerleave', this.onPointerLeave);
    this.hostEl.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerCancel);
    this.hostEl.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('focusin', this.onFocusIn);
    window.removeEventListener('blur', this.onWindowBlur);

    if (this.gizmoDragging) {
      this.gizmoDragging = false;
      this.kernel.sendCommand({ type: 'GizmoPointerCancel' });
      this.engine.endGizmoDrag();
    }
    this.lastHoverAxis = null;
    this.hostEl.style.cursor = '';
    this.flightReleaseEvent = null;
    this.stopCameraDrag();
    this.flyKeys.clear();
    this.keysDown.clear();
    this.pieMouseButtonsDown.clear();
    this.cancelAllHudTouches();
    this.touchCameraOrbit = null;
    this.engine.clearPieScriptKeys();
    this.kernel.setInput({
      moveAxisX: 0,
      moveAxisY: 0,
      keysDownMask: 0,
      keysPressedMask: 0,
    });
  }

  private getNdc(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.hostEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * 2 - 1,
      y: 1 - ((clientY - rect.top) / rect.height) * 2,
    };
  }

  private isWorldEditActive(): boolean {
    const curMode = this.ctx.getMode();
    return (
      (curMode === 'scene_editor' || curMode === 'prefab_editor') &&
      this.ctx.getPlayState() === 'edit'
    );
  }

  private isLivePie(): boolean {
    const curMode = this.ctx.getMode();
    return (
      curMode === 'playground' ||
      ((curMode === 'scene_editor' || curMode === 'prefab_editor') &&
        this.ctx.getPlayState() !== 'edit')
    );
  }

  private getPreviewOwner(): string {
    return this.engine.getPreviewOwnerId() ?? this.ctx.getMode();
  }

  private getActiveFly(): EditorKeyboardDrag | null {
    const fly = this.dragState?.fly;
    if (!fly) return null;
    const active = fly.target === 'edit'
      ? this.isWorldEditActive() && fly.id === (this.ctx.getSceneSessionId() ?? '')
      : isPreviewMode(this.ctx.getMode()) && fly.id === this.getPreviewOwner();
    return active ? fly : null;
  }

  // Some external keyboards on iPadOS expose a key but no physical key code.
  private flyKeyCode(ev: KeyboardEvent): string {
    return ev.code && ev.code !== 'Unidentified' ? ev.code : `Key${ev.key.toUpperCase()}`;
  }

  private emitCameraMovement({ target, id, levelForward }: EditorKeyboardDrag): void {
    this.kernel.sendCommand({
      type: 'SetEditorCameraMovement',
      target,
      id,
      levelForward,
      direction: [
        Number(this.flyKeys.has('KeyD')) - Number(this.flyKeys.has('KeyA')),
        Number(this.flyKeys.has('KeyE')) - Number(this.flyKeys.has('KeyQ')),
        Number(this.flyKeys.has('KeyW')) - Number(this.flyKeys.has('KeyS')),
      ],
    });
  }

  private emitKeyboardInput(pressedMask: number): void {
    const axisX =
      (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight') ? 1 : 0) -
      (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft') ? 1 : 0);
    const axisY =
      (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp') ? 1 : 0) -
      (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown') ? 1 : 0);
    let downMask = InputKeyMask.None;
    if (this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight')) {
      downMask |= InputKeyMask.Sprint;
    }
    if (
      this.keysDown.has('AltLeft') ||
      this.keysDown.has('AltRight') ||
      this.keysDown.has('ControlLeft') ||
      this.keysDown.has('ControlRight')
    ) {
      downMask |= InputKeyMask.Walk;
    }
    if (this.keysDown.has('Space')) {
      downMask |= InputKeyMask.Jump;
    }
    this.kernel.setInput({
      moveAxisX: axisX,
      moveAxisY: axisY,
      keysDownMask: downMask,
      keysPressedMask: pressedMask,
    });
  }

  private stopCameraDrag(pointerId?: number): void {
    const drag = this.dragState;
    if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
    this.dragState = null;
    if (drag.fly?.usedKeys) {
      this.kernel.sendCommand({
        type: 'SetEditorCameraMovement',
        target: drag.fly.target,
        id: drag.fly.id,
        direction: [0, 0, 0],
      });
    }
    this.engine.setEditorCameraInteracting(false);
  }

  private readonly onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.code === 'Escape' && this.gizmoDragging) {
      ev.preventDefault();
      this.gizmoDragging = false;
      this.kernel.sendCommand({ type: 'GizmoPointerCancel' });
      this.engine.endGizmoDrag();
      this.hostEl.style.cursor = '';
      return;
    }
    if (isTextInputFocused()) return;
    const keyCode = viewportKeyCode(ev);
    const curMode = this.ctx.getMode();
    const preview = isPreviewMode(curMode);
    if (preview || this.isWorldEditActive()) {
      if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const code = this.flyKeyCode(ev);
      if (EDITOR_FLY_KEYS.has(code)) {
        const fly = this.getActiveFly();
        if (fly) ev.preventDefault();
        if (!ev.repeat && !this.flyKeys.has(code)) {
          this.flyKeys.add(code);
          if (fly) {
            fly.usedKeys = true;
            this.emitCameraMovement(fly);
          }
        }
        return;
      }
      if (!preview) return;
      if (ev.code === 'KeyF') {
        ev.preventDefault();
        if (!ev.repeat) this.engine.resetPreviewCamera();
      } else if (curMode === 'anim_editor' || curMode === 'motion_db_editor') {
        if (keyCode === 'Space') {
          if (isSpaceActivationTarget(ev)) return;
          ev.preventDefault();
          if (!ev.repeat) this.engine.togglePause();
        } else if (ev.code === 'ArrowRight' || ev.code === 'ArrowLeft') {
          ev.preventDefault();
          this.engine.stepEditorFrames(ev.code === 'ArrowRight' ? 1 : -1);
        }
      }
      return;
    }

    if (!this.isLivePie()) return;
    if (keyCode === 'Tab' && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
    }
    if (this.engine.isPieUiInputCaptured()) {
      // Allow Tab/Escape through to toggle/close modal UI while blocking movement & combat inputs
      if (keyCode === 'Tab' || keyCode === 'Escape') {
        this.keysDown.add(keyCode);
        this.engine.setPieScriptKey(keyCode, true);
      }
      this.kernel.setInput({
        moveAxisX: 0,
        moveAxisY: 0,
        keysDownMask: 0,
        keysPressedMask: 0,
      });
      return;
    }
    if (keyCode === 'Space') {
      if (ev.defaultPrevented || ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || isSpaceActivationTarget(ev)) return;
      // The viewport owns Jump, including repeats that would otherwise scroll the page.
      ev.preventDefault();
    }
    const isNewPress = !this.keysDown.has(keyCode);
    this.keysDown.add(keyCode);
    this.engine.setPieScriptKey(keyCode, true);
    let pressedMask = InputKeyMask.None;
    if (isNewPress && !ev.repeat && keyCode === 'Space') pressedMask |= InputKeyMask.Jump;
    if (isNewPress && keyCode === 'KeyC') pressedMask |= InputKeyMask.Crouch;
    if (
      isNewPress &&
      !ev.altKey &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      keyCode === 'KeyT'
    ) {
      pressedMask |= InputKeyMask.StrafeToggle;
    }
    this.emitKeyboardInput(pressedMask);
  };

  private readonly onKeyUp = (ev: KeyboardEvent): void => {
    if (this.flyKeys.delete(this.flyKeyCode(ev))) {
      const fly = this.getActiveFly();
      if (fly) this.emitCameraMovement(fly);
    }
    const keyCode = viewportKeyCode(ev);
    if (!this.keysDown.delete(keyCode)) return;
    this.engine.setPieScriptKey(keyCode, false);
    this.emitKeyboardInput(InputKeyMask.None);
  };

  private readonly onFocusIn = (): void => {
    if (this.flyKeys.size === 0 || !isTextInputFocused()) return;
    this.flyKeys.clear();
    const fly = this.getActiveFly();
    if (fly) this.emitCameraMovement(fly);
  };

  private readonly onWindowBlur = (): void => {
    this.stopCameraDrag();
    this.flyKeys.clear();
    if (this.gizmoDragging) {
      this.gizmoDragging = false;
      this.kernel.sendCommand({ type: 'GizmoPointerCancel' });
      this.engine.endGizmoDrag();
      this.hostEl.style.cursor = '';
    }
    this.pieMouseButtonsDown.clear();
    this.cancelAllHudTouches();
    this.touchCameraOrbit = null;
    this.engine.clearPieScriptKeys();
    if (this.keysDown.size === 0) return;
    this.keysDown.clear();
    this.emitKeyboardInput(InputKeyMask.None);
  };

  private sendPieHudPointer(phase: 'down' | 'move' | 'up' | 'cancel', ev: PointerEvent): void {
    const rect = this.hostEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.kernel.sendCommand({
      type: 'PieHudPointer',
      input: {
        pointerId: ev.pointerId,
        phase,
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
        viewportW: rect.width,
        viewportH: rect.height,
      },
    });
  }

  private cancelAllHudTouches(): void {
    if (this.hudTouchPointers.size === 0) return;
    const rect = this.hostEl.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    for (const pointerId of this.hudTouchPointers) {
      this.kernel.sendCommand({
        type: 'PieHudPointer',
        input: { pointerId, phase: 'cancel', x: 0, y: 0, viewportW: w, viewportH: h },
      });
    }
    this.hudTouchPointers.clear();
  }

  private sendPieUiPointer(kind: 'move' | 'down' | 'up' | 'leave', ev: PointerEvent): void {
    const rect = this.hostEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.kernel.sendCommand({
      type: 'PieUiPointer',
      input: {
        kind,
        button: ev.button,
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
        viewportW: rect.width,
        viewportH: rect.height,
        shiftKey: ev.shiftKey,
      },
    });
  }

  private readonly onContextMenu = (ev: MouseEvent): void => {
    if (this.isLivePie() && this.engine.isPieUiInputCaptured()) {
      ev.preventDefault();
    }
  };

  private readonly onPointerLeave = (ev: PointerEvent): void => {
    if (this.isLivePie() && ev.pointerType !== 'touch') {
      this.sendPieUiPointer('leave', ev);
    }
  };

  private readonly onPointerDown = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') {
      if (!this.isLivePie()) return;
      const rect = this.hostEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const localX = ev.clientX - rect.left;
      const localY = ev.clientY - rect.top;
      if (this.engine.isPieUiInputCaptured()) {
        this.sendPieUiPointer('down', ev);
        return;
      }
      if (this.kernel.hitTestHud(localX, localY)) {
        ev.preventDefault();
        this.hudTouchPointers.add(ev.pointerId);
        this.sendPieHudPointer('down', ev);
        return;
      }
      this.sendPieUiPointer('down', ev);
      if (!this.touchCameraOrbit) {
        this.touchCameraOrbit = {
          pointerId: ev.pointerId,
          lastX: ev.clientX,
          lastY: ev.clientY,
          moved: false,
        };
      }
      return;
    }
    if (ev.button !== 0 && ev.button !== 1 && ev.button !== 2) return;
    const preview = isPreviewMode(this.ctx.getMode());
    const isWorldEdit = this.isWorldEditActive();
    const editor = preview || isWorldEdit;
    if (editor && (this.dragState || this.gizmoDragging || (ev.button === 2 && isDevNativeMenuBypass(ev)))) return;

    if (!editor && this.isLivePie()) {
      this.sendPieUiPointer('down', ev);
      if (this.engine.isPieUiInputCaptured()) {
        if (ev.button === 2) ev.preventDefault();
        return;
      }
      const ndc = this.getNdc(ev.clientX, ev.clientY);
      if (ndc) {
        this.kernel.setInput({ pointerX: ndc.x, pointerY: ndc.y });
      }
      if (!ev.altKey && (ev.button === 0 || ev.button === 2)) {
        const canvas = this.engine.getCanvasElement();
        if (canvas && ev.target === canvas) canvas.focus({ preventScroll: true });
        this.pieMouseButtonsDown.add(ev.button);
        this.engine.setPieScriptKey(ev.button === 0 ? 'MouseLeft' : 'MouseRight', true);
        return;
      }
    }

    const keyboardOnly = isWorldEdit && ev.button === 0 && !ev.altKey;
    if (keyboardOnly) {
      const ndc = this.getNdc(ev.clientX, ev.clientY);
      if (ndc) {
        const hitAxis = this.kernel.hitTestGizmo(ndc.x, ndc.y);
        if (hitAxis) {
          this.gizmoDragging = true;
          this.engine.setGizmoDragging(true);
          this.kernel.sendCommand({ type: 'GizmoPointerDown', ndcX: ndc.x, ndcY: ndc.y });
          this.hostEl.style.cursor = 'grabbing';
          return;
        }
      }
    }

    const fly: EditorKeyboardDrag | null = editor && (ev.button === 0 || ev.button === 2)
      ? {
          target: preview ? 'preview' : 'edit',
          id: preview ? this.getPreviewOwner() : this.ctx.getSceneSessionId() ?? '',
          levelForward: ev.button === 0,
          usedKeys: this.flyKeys.size > 0 && !isTextInputFocused(),
        }
      : null;
    const canvas = this.engine.getCanvasElement();
    if (fly && canvas && ev.target === canvas) canvas.focus({ preventScroll: true });
    this.dragState = {
      pointerId: ev.pointerId,
      button: ev.button,
      previewPan: preview ? ev.button === 1 || (ev.button === 0 && ev.shiftKey) : null,
      keyboardOnly,
      fly,
      lastX: ev.clientX,
      lastY: ev.clientY,
    };
    if (fly?.usedKeys) this.emitCameraMovement(fly);
    this.engine.setEditorCameraInteracting(true);
  };

  private readonly onPointerMove = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') {
      if (this.hudTouchPointers.has(ev.pointerId)) {
        if (ev.cancelable) ev.preventDefault();
        this.sendPieHudPointer('move', ev);
        return;
      }
      const orb = this.touchCameraOrbit;
      if (orb && orb.pointerId === ev.pointerId && this.isLivePie()) {
        const dx = ev.clientX - orb.lastX;
        const dy = ev.clientY - orb.lastY;
        if (!orb.moved && Math.hypot(dx, dy) < 4) return;
        orb.moved = true;
        orb.lastX = ev.clientX;
        orb.lastY = ev.clientY;
        if (ev.cancelable) ev.preventDefault();
        this.kernel.sendCommand({ type: 'OrbitCamera', deltaYaw: -dx * 0.006, deltaPitch: 0 });
        return;
      }
      if (this.isLivePie() && this.engine.isPieUiInputCaptured()) {
        this.sendPieUiPointer('move', ev);
      }
      return;
    }
    if (this.gizmoDragging) {
      const ndc = this.getNdc(ev.clientX, ev.clientY);
      if (ndc) {
        this.kernel.sendCommand({ type: 'GizmoPointerMove', ndcX: ndc.x, ndcY: ndc.y });
      }
      return;
    }

    const st = this.dragState;
    if (st) {
      if (ev.pointerId !== st.pointerId) return;
      const dx = ev.clientX - st.lastX;
      const dy = ev.clientY - st.lastY;
      st.lastX = ev.clientX;
      st.lastY = ev.clientY;
      if (st.fly && (!(ev.buttons & (st.button === 0 ? 1 : 2)) || !this.getActiveFly())) {
        this.stopCameraDrag(ev.pointerId);
        return;
      }
      if (st.keyboardOnly || (dx === 0 && dy === 0)) return;
      if (st.fly && st.button === 2) {
        const prefs = editorPreferences.get();
        const lookScale = EDITOR_LOOK_SENSITIVITY * prefs.lookSensitivity;
        const ySign = prefs.invertLookY ? -1 : 1;
        this.kernel.sendCommand({
          type: 'LookEditorCamera',
          target: st.fly.target,
          id: st.fly.id,
          deltaYaw: -dx * lookScale,
          deltaPitch: dy * lookScale * ySign,
        });
        return;
      }
      const pan = st.previewPan ?? (st.button === 1 || (st.button === 0 && ev.shiftKey));
      if (pan) {
        this.kernel.sendCommand({ type: 'PanCamera', deltaX: dx, deltaY: dy });
      } else if (st.previewPan !== null) {
        const prefs = editorPreferences.get();
        const ySign = prefs.invertLookY ? -1 : 1;
        this.engine.orbitEditorCamera(dx * prefs.lookSensitivity, dy * prefs.lookSensitivity * ySign);
      } else {
        const prefs = editorPreferences.get();
        const orbitScale = 0.006 * prefs.lookSensitivity;
        const ySign = prefs.invertLookY ? -1 : 1;
        this.kernel.sendCommand({
          type: 'OrbitCamera',
          deltaYaw: -dx * orbitScale,
          deltaPitch: dy * orbitScale * ySign,
        });
      }
      return;
    }

    if (this.isLivePie() && ev.pointerType !== 'touch') {
      this.sendPieUiPointer('move', ev);
      if (this.engine.isPieUiInputCaptured()) {
        return;
      }
      const ndc = this.getNdc(ev.clientX, ev.clientY);
      if (ndc) {
        this.kernel.setInput({ pointerX: ndc.x, pointerY: ndc.y });
      }
      return;
    }

    if (this.isWorldEditActive() && ev.pointerType !== 'touch') {
      const ndc = this.getNdc(ev.clientX, ev.clientY);
      if (ndc && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1) {
        const hitAxis = this.kernel.hitTestGizmo(ndc.x, ndc.y);
        if (hitAxis !== this.lastHoverAxis) {
          this.lastHoverAxis = hitAxis;
          this.hostEl.style.cursor = hitAxis ? 'grab' : '';
          this.kernel.sendCommand({ type: 'GizmoPointerHover', ndcX: ndc.x, ndcY: ndc.y });
        }
      } else if (this.lastHoverAxis !== null) {
        this.lastHoverAxis = null;
        this.hostEl.style.cursor = '';
        this.kernel.sendCommand({ type: 'GizmoPointerHover', ndcX: 2, ndcY: 2 });
      }
    }
  };

  private readonly onPointerUp = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') {
      if (this.hudTouchPointers.delete(ev.pointerId)) {
        this.sendPieHudPointer('up', ev);
        return;
      }
      if (this.touchCameraOrbit?.pointerId === ev.pointerId) {
        const moved = this.touchCameraOrbit.moved;
        this.touchCameraOrbit = null;
        if (!moved && this.isLivePie()) {
          this.sendPieUiPointer('up', ev);
        }
        return;
      }
      if (this.isLivePie()) {
        this.sendPieUiPointer('up', ev);
      }
      return;
    }
    if (this.isLivePie() && ev.pointerType !== 'touch') {
      this.sendPieUiPointer('up', ev);
    }
    if (this.pieMouseButtonsDown.delete(ev.button)) {
      this.engine.setPieScriptKey(ev.button === 0 ? 'MouseLeft' : 'MouseRight', false);
    }
    this.flightReleaseEvent = this.didUseCameraFlight(ev) ? ev : null;
    if (this.gizmoDragging) {
      this.gizmoDragging = false;
      this.kernel.sendCommand({ type: 'GizmoPointerUp' });
      this.engine.endGizmoDrag();
      this.hostEl.style.cursor = this.lastHoverAxis ? 'grab' : '';
    }
    this.stopCameraDrag(ev.pointerId);
  };

  private readonly onPointerCancel = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') {
      if (this.hudTouchPointers.delete(ev.pointerId)) {
        this.sendPieHudPointer('cancel', ev);
      }
      if (this.touchCameraOrbit?.pointerId === ev.pointerId) {
        this.touchCameraOrbit = null;
      }
      return;
    }
    if (this.pieMouseButtonsDown.delete(ev.button)) {
      this.engine.setPieScriptKey(ev.button === 0 ? 'MouseLeft' : 'MouseRight', false);
    }
    this.stopCameraDrag(ev.pointerId);
  };

  private readonly onWheel = (ev: WheelEvent): void => {
    ev.preventDefault();
    const zoomSpeed = editorPreferences.get().zoomSpeed;
    this.kernel.sendCommand({
      type: 'ZoomCamera',
      delta: (isPreviewMode(this.ctx.getMode()) ? ev.deltaY : ev.deltaY * 1.4) * zoomSpeed,
    });
  };
}
