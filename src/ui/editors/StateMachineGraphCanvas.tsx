import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AnimStateDef,
  AnimStateTransitionDef,
  StateMachineNodeParams,
  generateBlueprintId,
} from '../../engine/anim/pipeline/schema';
import {
  IconArrowLeft,
  IconChevronRight,
  IconPlus,
  IconReset,
} from '../icons/DojoIcons';
import { useContextMenu } from '../primitives/ContextMenu';
import { RichTooltip } from '../primitives/RichTooltip';

const STATE_W = 178;
const STATE_H = 68;
const CONDUIT_W = 158;
const CONDUIT_H = 58;
const ENTRY_W = 92;
const ENTRY_H = 34;

export interface StateMachineGraphCanvasProps {
  smNodeId: string;
  smNodeLabel: string;
  params: StateMachineNodeParams;
  isActive: boolean;
  selectedStateId: string | null;
  selectedTransitionId: string | null;
  activeRuntimeStateName?: string | null;
  onBackToAnimGraph: () => void;
  onSelectState: (stateId: string | null) => void;
  onSelectTransition: (transitionId: string | null) => void;
  onPatchParams: (patch: Partial<StateMachineNodeParams>) => void;
  onOpenClipAsset?: (clipPath: string) => void;
}

interface PendingEdgeState {
  kind: 'transition' | 'entry';
  fromStateId: string;
  startX: number;
  startY: number;
  cursorX: number;
  cursorY: number;
}

interface DragStateNode {
  stateId: string;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  moved: boolean;
}

interface PanState {
  startClientX: number;
  startClientY: number;
  origPanX: number;
  origPanY: number;
}

function getStateSize(state: AnimStateDef): { w: number; h: number } {
  return state.isConduit
    ? { w: CONDUIT_W, h: CONDUIT_H }
    : { w: STATE_W, h: STATE_H };
}

/**
 * Pure layered BFS layout starting from `entryStateId`.
 * Returns a Map from stateId -> [x, y].
 */
export function computeStateMachineLayout(
  params: StateMachineNodeParams,
): Map<string, [number, number]> {
  const states = params.states ?? [];
  const transitions = params.transitions ?? [];
  const positions = new Map<string, [number, number]>();
  if (states.length === 0) return positions;

  const adj = new Map<string, string[]>();
  const stateIds = new Set<string>();
  for (const s of states) {
    stateIds.add(s.id);
    adj.set(s.id, []);
  }
  for (const tr of transitions) {
    if (stateIds.has(tr.fromStateId) && stateIds.has(tr.toStateId)) {
      adj.get(tr.fromStateId)!.push(tr.toStateId);
    }
  }

  const layerById = new Map<string, number>();
  const queue: string[] = [];
  const startId = stateIds.has(params.entryStateId)
    ? params.entryStateId
    : states[0].id;
  layerById.set(startId, 0);
  queue.push(startId);

  let qHead = 0;
  while (qHead < queue.length) {
    const curr = queue[qHead++];
    const currLayer = layerById.get(curr) ?? 0;
    const neighbors = adj.get(curr) ?? [];
    for (const next of neighbors) {
      if (!layerById.has(next)) {
        layerById.set(next, currLayer + 1);
        queue.push(next);
      }
    }
  }

  let maxLayer = 0;
  for (const l of layerById.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  // Group reachable states by layer
  const layers = new Map<number, AnimStateDef[]>();
  const unreachable: AnimStateDef[] = [];
  for (const s of states) {
    const l = layerById.get(s.id);
    if (l === undefined) {
      unreachable.push(s);
    } else {
      let arr = layers.get(l);
      if (!arr) {
        arr = [];
        layers.set(l, arr);
      }
      arr.push(s);
    }
  }

  const xSpacing = 268;
  const ySpacing = 126;

  for (let l = 0; l <= maxLayer; l++) {
    const col = layers.get(l);
    if (!col || col.length === 0) continue;
    const totalH = (col.length - 1) * ySpacing;
    const startY = -totalH * 0.5;
    for (let i = 0; i < col.length; i++) {
      positions.set(col[i].id, [
        Math.round(l * xSpacing),
        Math.round(startY + i * ySpacing),
      ]);
    }
  }

  if (unreachable.length > 0) {
    let maxY = 120;
    for (const pos of positions.values()) {
      if (pos[1] > maxY) maxY = pos[1];
    }
    const rowY = Math.round(maxY + 150);
    for (let i = 0; i < unreachable.length; i++) {
      positions.set(unreachable[i].id, [Math.round(i * 220), rowY]);
    }
  }

  return positions;
}

/**
 * Finds the exact intersection point where a ray starting at `(cx + ox, cy + oy)`
 * in unit direction `(dx, dy)` exits the rectangle centered at `(cx, cy)` with
 * half-extents `(halfW + pad, halfH + pad)`.
 */
function intersectRectBoundary(
  cx: number,
  cy: number,
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  halfW: number,
  halfH: number,
  pad: number,
): { x: number; y: number } {
  const hw = halfW + pad;
  const hh = halfH + pad;
  // Clamp starting offset inside box so ray always exits cleanly
  const clampedOx = Math.max(-hw + 4, Math.min(hw - 4, ox));
  const clampedOy = Math.max(-hh + 4, Math.min(hh - 4, oy));

  const tx =
    dx > 1e-6
      ? (hw - clampedOx) / dx
      : dx < -1e-6
        ? (-hw - clampedOx) / dx
        : Number.POSITIVE_INFINITY;
  const ty =
    dy > 1e-6
      ? (hh - clampedOy) / dy
      : dy < -1e-6
        ? (-hh - clampedOy) / dy
        : Number.POSITIVE_INFINITY;
  const t = Math.max(0, Math.min(tx, ty));
  return {
    x: cx + clampedOx + t * dx,
    y: cy + clampedOy + t * dy,
  };
}

export function formatTransitionSummary(tr: AnimStateTransitionDef): {
  short: string;
  tone: 'auto' | 'cond' | 'always';
} {
  const conds = tr.conditions ?? [];
  if (tr.automaticRule) {
    return {
      short: conds.length > 0 ? `AUTO +${conds.length}` : 'AUTO',
      tone: 'auto',
    };
  }
  if (conds.length === 0) {
    return { short: 'ALWAYS', tone: 'always' };
  }
  if (conds.length === 1) {
    const c = conds[0];
    if (c.op === 'isTrue') return { short: c.variable, tone: 'cond' };
    if (c.op === 'isFalse') return { short: `!${c.variable}`, tone: 'cond' };
    const opStr =
      c.op === 'gt'
        ? '>'
        : c.op === 'gte'
          ? '>='
          : c.op === 'lt'
            ? '<'
            : '<=';
    return {
      short: `${c.variable} ${opStr} ${c.value ?? 0}`,
      tone: 'cond',
    };
  }
  return { short: `${conds.length} rules`, tone: 'cond' };
}

function shortClipName(clipPath?: string): string {
  if (!clipPath) return '';
  const base = clipPath.split('/').pop() ?? clipPath;
  return base.replace(/\.danim$/i, '');
}

export const StateMachineGraphCanvas = React.memo(
  function StateMachineGraphCanvas({
    smNodeId,
    smNodeLabel,
    params,
    isActive,
    selectedStateId,
    selectedTransitionId,
    activeRuntimeStateName,
    onBackToAnimGraph,
    onSelectState,
    onSelectTransition,
    onPatchParams,
    onOpenClipAsset,
  }: StateMachineGraphCanvasProps) {
    const states = params.states ?? [];
    const transitions = params.transitions ?? [];

    const [pan, setPan] = useState<{ x: number; y: number }>({ x: 80, y: 120 });
    const [zoom, setZoom] = useState<number>(0.92);
    const [pendingEdge, setPendingEdge] = useState<PendingEdgeState | null>(
      null,
    );
    const [hoverTargetStateId, setHoverTargetStateId] = useState<string | null>(
      null,
    );
    const [hoverTransId, setHoverTransId] = useState<string | null>(null);

    const canvasRef = useRef<HTMLDivElement | null>(null);
    const dragStateRef = useRef<DragStateNode | null>(null);
    const panRef = useRef<PanState | null>(null);
    const pendingEdgeRef = useRef<PendingEdgeState | null>(null);
    pendingEdgeRef.current = pendingEdge;

    const { openContextMenu } = useContextMenu();

    // Auto-layout fallback for states missing explicit `position`
    const fallbackLayout = useMemo(() => {
      const anyMissing = states.some(
        (s) =>
          !Array.isArray(s.position) ||
          s.position.length < 2 ||
          !Number.isFinite(s.position[0]) ||
          !Number.isFinite(s.position[1]),
      );
      return anyMissing ? computeStateMachineLayout(params) : null;
    }, [states, params]);

    const stateById = useMemo(() => {
      const m = new Map<string, AnimStateDef>();
      for (const s of states) m.set(s.id, s);
      return m;
    }, [states]);

    const statePosById = useMemo(() => {
      const m = new Map<string, [number, number]>();
      for (const s of states) {
        if (
          Array.isArray(s.position) &&
          s.position.length >= 2 &&
          Number.isFinite(s.position[0]) &&
          Number.isFinite(s.position[1])
        ) {
          m.set(s.id, [s.position[0], s.position[1]]);
        } else {
          m.set(s.id, fallbackLayout?.get(s.id) ?? [0, 0]);
        }
      }
      return m;
    }, [states, fallbackLayout]);

    const outgoingCountById = useMemo(() => {
      const m = new Map<string, number>();
      for (const tr of transitions) {
        m.set(tr.fromStateId, (m.get(tr.fromStateId) ?? 0) + 1);
      }
      return m;
    }, [transitions]);

    // Entry node sits neatly to the left of the entry state
    const entryNodePos = useMemo<[number, number]>(() => {
      const entryState = stateById.get(params.entryStateId) ?? states[0];
      if (!entryState) return [-160, 0];
      const pos = statePosById.get(entryState.id) ?? [0, 0];
      const sz = getStateSize(entryState);
      return [
        Math.round(pos[0] - ENTRY_W - 68),
        Math.round(pos[1] + (sz.h - ENTRY_H) * 0.5),
      ];
    }, [params.entryStateId, stateById, states, statePosById]);

    const fitView = useCallback(
      (overridePositions?: Map<string, [number, number]>) => {
        const el = canvasRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const posMap = overridePositions ?? statePosById;
        if (states.length === 0) {
          setZoom(0.95);
          setPan({ x: rect.width * 0.4, y: rect.height * 0.4 });
          return;
        }

        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;

        for (const s of states) {
          const p = posMap.get(s.id) ?? [0, 0];
          const sz = getStateSize(s);
          minX = Math.min(minX, p[0]);
          minY = Math.min(minY, p[1]);
          maxX = Math.max(maxX, p[0] + sz.w);
          maxY = Math.max(maxY, p[1] + sz.h);
        }

        // Include Entry node in bounds
        const entryState = stateById.get(params.entryStateId) ?? states[0];
        if (entryState) {
          const ep = posMap.get(entryState.id) ?? [0, 0];
          const esz = getStateSize(entryState);
          const ex = ep[0] - ENTRY_W - 68;
          const ey = ep[1] + (esz.h - ENTRY_H) * 0.5;
          minX = Math.min(minX, ex);
          minY = Math.min(minY, ey);
          maxX = Math.max(maxX, ex + ENTRY_W);
          maxY = Math.max(maxY, ey + ENTRY_H);
        }

        const pad = 64;
        const bw = Math.max(200, maxX - minX);
        const bh = Math.max(120, maxY - minY);
        const nextZoom = Math.max(
          0.42,
          Math.min(
            1.1,
            Math.min((rect.width - pad * 2) / bw, (rect.height - pad * 2) / bh),
          ),
        );
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        setZoom(nextZoom);
        setPan({
          x: Math.round(rect.width * 0.5 - cx * nextZoom),
          y: Math.round(rect.height * 0.5 - cy * nextZoom),
        });
      },
      [states, statePosById, stateById, params.entryStateId],
    );

    // Auto-fit when opening a state machine sub-graph
    const fittedNodeIdRef = useRef<string | null>(null);
    useEffect(() => {
      if (fittedNodeIdRef.current === smNodeId) return;
      fittedNodeIdRef.current = smNodeId;
      const raf = requestAnimationFrame(() => fitView());
      return () => cancelAnimationFrame(raf);
    }, [smNodeId, fitView]);

    const screenToGraph = useCallback(
      (clientX: number, clientY: number): { x: number; y: number } => {
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect) return { x: 0, y: 0 };
        return {
          x: (clientX - rect.left - pan.x) / zoom,
          y: (clientY - rect.top - pan.y) / zoom,
        };
      },
      [pan, zoom],
    );

    const addStateAt = useCallback(
      (isConduit: boolean, gx?: number, gy?: number) => {
        let pos: [number, number];
        if (gx !== undefined && gy !== undefined) {
          pos = [Math.round(gx), Math.round(gy)];
        } else {
          const rect = canvasRef.current?.getBoundingClientRect();
          const cx = rect ? (rect.width * 0.5 - pan.x) / zoom : 120;
          const cy = rect ? (rect.height * 0.5 - pan.y) / zoom : 120;
          const jitter = (states.length % 5) * 24;
          pos = [
            Math.round(cx - STATE_W * 0.5 + jitter),
            Math.round(cy - STATE_H * 0.5 + jitter),
          ];
        }

        const id = generateBlueprintId(isConduit ? 'conduit' : 'state');
        const next: AnimStateDef = {
          id,
          name: isConduit
            ? `Conduit_${states.filter((s) => s.isConduit).length + 1}`
            : `State_${states.filter((s) => !s.isConduit).length + 1}`,
          isConduit,
          clipPath: '',
          loop: true,
          playRate: 1.0,
          startPosition: 0,
          resetOnEntry: true,
          position: pos,
        };
        const materialized = fallbackLayout
          ? states.map((s) =>
              s.position ? s : { ...s, position: statePosById.get(s.id) ?? [0, 0] },
            )
          : states;
        const patch: Partial<StateMachineNodeParams> = {
          states: [...materialized, next],
        };
        if (!params.entryStateId && states.length === 0) {
          patch.entryStateId = id;
        }
        onPatchParams(patch);
        onSelectState(id);
        onSelectTransition(null);
      },
      [
        states,
        fallbackLayout,
        statePosById,
        params.entryStateId,
        pan,
        zoom,
        onPatchParams,
        onSelectState,
        onSelectTransition,
      ],
    );

    const deleteStateById = useCallback(
      (stateId: string) => {
        const nextStates = states.filter((s) => s.id !== stateId);
        const nextTransitions = transitions.filter(
          (t) => t.fromStateId !== stateId && t.toStateId !== stateId,
        );
        onPatchParams({
          states: nextStates,
          transitions: nextTransitions,
          entryStateId:
            params.entryStateId === stateId
              ? (nextStates[0]?.id ?? '')
              : params.entryStateId,
        });
        if (selectedStateId === stateId) onSelectState(null);
        if (
          selectedTransitionId &&
          !nextTransitions.some((t) => t.id === selectedTransitionId)
        ) {
          onSelectTransition(null);
        }
      },
      [
        states,
        transitions,
        params.entryStateId,
        selectedStateId,
        selectedTransitionId,
        onPatchParams,
        onSelectState,
        onSelectTransition,
      ],
    );

    const deleteTransitionById = useCallback(
      (transId: string) => {
        onPatchParams({
          transitions: transitions.filter((t) => t.id !== transId),
        });
        if (selectedTransitionId === transId) onSelectTransition(null);
      },
      [transitions, selectedTransitionId, onPatchParams, onSelectTransition],
    );

    const createTransition = useCallback(
      (fromStateId: string, toStateId: string) => {
        if (!fromStateId || !toStateId) return;
        const id = generateBlueprintId('tr');
        const next: AnimStateTransitionDef = {
          id,
          fromStateId,
          toStateId,
          priority: 1,
          duration: 0.2,
          blendMode: 'crossfade',
          automaticRule: false,
          automaticRuleTriggerTime: -1,
          conditions: [{ variable: 'isMoving', op: 'isTrue' }],
        };
        onPatchParams({ transitions: [...transitions, next] });
        onSelectTransition(id);
        onSelectState(null);
      },
      [transitions, onPatchParams, onSelectTransition, onSelectState],
    );

    const handleAutoLayout = useCallback(() => {
      const laidOut = computeStateMachineLayout(params);
      onPatchParams({
        states: states.map((s) => ({
          ...s,
          position: laidOut.get(s.id) ?? s.position ?? [0, 0],
        })),
      });
      fitView(laidOut);
    }, [params, states, onPatchParams, fitView]);

    // Keyboard shortcuts: Esc cancels edge drag or exits sub-graph; Delete/Backspace deletes selection
    useEffect(() => {
      if (!isActive) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement
        ) {
          return;
        }
        if (e.key === 'Escape') {
          if (pendingEdgeRef.current) {
            e.preventDefault();
            setPendingEdge(null);
            setHoverTargetStateId(null);
          } else {
            e.preventDefault();
            onBackToAnimGraph();
          }
          return;
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
          if (selectedTransitionId) {
            e.preventDefault();
            deleteTransitionById(selectedTransitionId);
          } else if (selectedStateId) {
            e.preventDefault();
            deleteStateById(selectedStateId);
          }
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [
      isActive,
      onBackToAnimGraph,
      selectedStateId,
      selectedTransitionId,
      deleteStateById,
      deleteTransitionById,
    ]);

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (dragStateRef.current) {
          const d = dragStateRef.current;
          const rawDx = e.clientX - d.startClientX;
          const rawDy = e.clientY - d.startClientY;
          if (!d.moved && Math.hypot(rawDx, rawDy) < 3) return;
          d.moved = true;
          const nx = Math.round(d.origX + rawDx / zoom);
          const ny = Math.round(d.origY + rawDy / zoom);
          onPatchParams({
            states: states.map((s) =>
              s.id === d.stateId ? { ...s, position: [nx, ny] } : s,
            ),
          });
          return;
        }
        if (panRef.current) {
          const p = panRef.current;
          setPan({
            x: p.origPanX + (e.clientX - p.startClientX),
            y: p.origPanY + (e.clientY - p.startClientY),
          });
          return;
        }
        if (pendingEdgeRef.current) {
          const pt = screenToGraph(e.clientX, e.clientY);
          setPendingEdge((prev) =>
            prev ? { ...prev, cursorX: pt.x, cursorY: pt.y } : null,
          );
        }
      },
      [zoom, states, onPatchParams, screenToGraph],
    );

    const handlePointerUp = useCallback(() => {
      dragStateRef.current = null;
      panRef.current = null;
      if (pendingEdgeRef.current) {
        setPendingEdge(null);
        setHoverTargetStateId(null);
      }
    }, []);

    const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      setZoom((prevZoom) => {
        const nextZoom = Math.max(0.35, Math.min(1.75, prevZoom * factor));
        const ratio = nextZoom / prevZoom;
        setPan((prevPan) => ({
          x: mouseX - (mouseX - prevPan.x) * ratio,
          y: mouseY - (mouseY - prevPan.y) * ratio,
        }));
        return nextZoom;
      });
    }, []);

    const startEdgeFromState = useCallback(
      (state: AnimStateDef, e: React.PointerEvent) => {
        e.stopPropagation();
        const pos = statePosById.get(state.id) ?? [0, 0];
        const sz = getStateSize(state);
        const pt = screenToGraph(e.clientX, e.clientY);
        setPendingEdge({
          kind: 'transition',
          fromStateId: state.id,
          startX: pos[0] + sz.w * 0.5,
          startY: pos[1] + sz.h * 0.5,
          cursorX: pt.x,
          cursorY: pt.y,
        });
      },
      [statePosById, screenToGraph],
    );

    const completeEdgeOnState = useCallback(
      (targetStateId: string, e: React.PointerEvent) => {
        const edge = pendingEdgeRef.current;
        if (!edge) return;
        e.stopPropagation();
        setPendingEdge(null);
        setHoverTargetStateId(null);
        if (edge.kind === 'entry') {
          onPatchParams({ entryStateId: targetStateId });
          onSelectState(targetStateId);
          onSelectTransition(null);
        } else if (edge.fromStateId !== targetStateId) {
          createTransition(edge.fromStateId, targetStateId);
        }
      },
      [onPatchParams, onSelectState, onSelectTransition, createTransition],
    );

    // Precompute transition geometry with bidirectional & parallel offsets
    const renderedTransitions = useMemo(() => {
      const directedGroups = new Map<string, AnimStateTransitionDef[]>();
      for (const tr of transitions) {
        const key = `${tr.fromStateId}::${tr.toStateId}`;
        let list = directedGroups.get(key);
        if (!list) {
          list = [];
          directedGroups.set(key, list);
        }
        list.push(tr);
      }

      return transitions
        .map((tr) => {
          const fromState = stateById.get(tr.fromStateId);
          const toState = stateById.get(tr.toStateId);
          if (!fromState || !toState) return null;

          const fromPos = statePosById.get(fromState.id) ?? [0, 0];
          const toPos = statePosById.get(toState.id) ?? [0, 0];
          const fromSz = getStateSize(fromState);
          const toSz = getStateSize(toState);

          const x1c = fromPos[0] + fromSz.w * 0.5;
          const y1c = fromPos[1] + fromSz.h * 0.5;
          const x2c = toPos[0] + toSz.w * 0.5;
          const y2c = toPos[1] + toSz.h * 0.5;

          const dirKey = `${tr.fromStateId}::${tr.toStateId}`;
          const revKey = `${tr.toStateId}::${tr.fromStateId}`;
          const group = directedGroups.get(dirKey) ?? [tr];
          const idxInGroup = group.indexOf(tr);
          const hasReverse = directedGroups.has(revKey);

          // Self-loop geometry
          if (tr.fromStateId === tr.toStateId) {
            const sx = fromPos[0] + fromSz.w * 0.65;
            const sy = fromPos[1] - 3;
            const ex = fromPos[0] + fromSz.w * 0.35;
            const ey = fromPos[1] - 3;
            const loopH = 44 + idxInGroup * 20;
            const pathD = `M ${sx} ${sy} C ${sx + 32} ${sy - loopH}, ${ex - 32} ${ey - loopH}, ${ex} ${ey}`;
            return {
              tr,
              pathD,
              badgeX: (sx + ex) * 0.5,
              badgeY: sy - loopH * 0.72,
              angleDeg: 180,
              arrowX: ex,
              arrowY: ey,
              arrowAngleDeg: 108,
            };
          }

          const dxRaw = x2c - x1c;
          const dyRaw = y2c - y1c;
          const dist = Math.hypot(dxRaw, dyRaw);
          if (dist < 1e-3) return null;

          const ux = dxRaw / dist;
          const uy = dyRaw / dist;
          // Right-hand perpendicular normal
          const nx = -uy;
          const ny = ux;

          let offset = 0;
          if (hasReverse) {
            offset = 12 + idxInGroup * 18;
          } else if (group.length > 1) {
            offset = (idxInGroup - (group.length - 1) * 0.5) * 18;
          }

          const startPt = intersectRectBoundary(
            x1c,
            y1c,
            nx * offset,
            ny * offset,
            ux,
            uy,
            fromSz.w * 0.5,
            fromSz.h * 0.5,
            3,
          );
          const endPt = intersectRectBoundary(
            x2c,
            y2c,
            nx * offset,
            ny * offset,
            -ux,
            -uy,
            toSz.w * 0.5,
            toSz.h * 0.5,
            5,
          );

          const pathD = `M ${startPt.x} ${startPt.y} L ${endPt.x} ${endPt.y}`;
          const angleDeg = (Math.atan2(endPt.y - startPt.y, endPt.x - startPt.x) * 180) / Math.PI;
          const badgeX = (startPt.x + endPt.x) * 0.5;
          const badgeY = (startPt.y + endPt.y) * 0.5;

          return {
            tr,
            pathD,
            badgeX,
            badgeY,
            angleDeg,
            arrowX: endPt.x,
            arrowY: endPt.y,
            arrowAngleDeg: angleDeg,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
    }, [transitions, stateById, statePosById]);

    // Entry -> EntryState arrow geometry
    const entryEdgeGeom = useMemo(() => {
      const target = stateById.get(params.entryStateId);
      if (!target) return null;
      const tPos = statePosById.get(target.id) ?? [0, 0];
      const tSz = getStateSize(target);
      const ex = entryNodePos[0] + ENTRY_W * 0.5;
      const ey = entryNodePos[1] + ENTRY_H * 0.5;
      const tx = tPos[0] + tSz.w * 0.5;
      const ty = tPos[1] + tSz.h * 0.5;
      const dx = tx - ex;
      const dy = ty - ey;
      const dist = Math.hypot(dx, dy);
      if (dist < 1e-3) return null;
      const ux = dx / dist;
      const uy = dy / dist;
      const p0 = intersectRectBoundary(
        ex,
        ey,
        0,
        0,
        ux,
        uy,
        ENTRY_W * 0.5,
        ENTRY_H * 0.5,
        3,
      );
      const p1 = intersectRectBoundary(
        tx,
        ty,
        0,
        0,
        -ux,
        -uy,
        tSz.w * 0.5,
        tSz.h * 0.5,
        5,
      );
      const angleDeg = (Math.atan2(p1.y - p0.y, p1.x - p0.x) * 180) / Math.PI;
      return { p0, p1, angleDeg };
    }, [params.entryStateId, stateById, statePosById, entryNodePos]);

    const stateCount = states.filter((s) => !s.isConduit).length;
    const conduitCount = states.length - stateCount;

    return (
      <div className="dojo-abp-root">
        {/* Breadcrumb & Sub-Graph Toolbar */}
        <div className="dojo-abp-toolbar dojo-sm-toolbar">
          <div className="dojo-abp-toolbar-left">
            <RichTooltip simpleText="Return to AnimGraph (Esc)">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={onBackToAnimGraph}
              >
                <IconArrowLeft size={12} />
              </button>
            </RichTooltip>

            <nav className="dojo-abp-breadcrumb" aria-label="Graph navigation">
              <button
                type="button"
                className="dojo-abp-breadcrumb-link"
                onClick={onBackToAnimGraph}
              >
                AnimGraph
              </button>
              <IconChevronRight size={10} className="dojo-abp-breadcrumb-sep" />
              <span className="dojo-abp-breadcrumb-current">
                <span className="dojo-abp-node-tag">SM</span>
                <span>{smNodeLabel}</span>
              </span>
            </nav>

            <span className="dojo-sm-toolbar-divider" />

            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => addStateAt(false)}
            >
              <IconPlus size={11} />
              <span>State</span>
            </button>

            <button
              type="button"
              className="dojo-btn compact"
              onClick={() => addStateAt(true)}
            >
              <IconPlus size={11} />
              <span>Conduit</span>
            </button>

            <button
              type="button"
              className="dojo-btn compact"
              onClick={handleAutoLayout}
            >
              <span>Auto Layout</span>
            </button>

            <RichTooltip simpleText="Fit State Machine to View">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => fitView()}
              >
                <IconReset size={11} />
              </button>
            </RichTooltip>
          </div>

          <div className="dojo-abp-toolbar-right">
            <span className="dojo-sm-meta-pill">
              {stateCount} state{stateCount === 1 ? '' : 's'}
              {conduitCount > 0 ? ` · ${conduitCount} conduit` : ''}
              {` · ${transitions.length} tr`}
            </span>
            <span className="dojo-abp-zoom-label">
              {Math.round(zoom * 100)}%
            </span>
          </div>
        </div>

        {/* Sub-Graph Interactive Canvas */}
        <div
          ref={canvasRef}
          className={`dojo-abp-canvas ${pendingEdge ? 'connecting' : ''}`}
          onPointerDown={(e) => {
            if (e.button === 0 || e.button === 1) {
              onSelectState(null);
              onSelectTransition(null);
              panRef.current = {
                startClientX: e.clientX,
                startClientY: e.clientY,
                origPanX: pan.x,
                origPanY: pan.y,
              };
            }
          }}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          onWheel={handleWheel}
          onContextMenu={(e) => {
            const pt = screenToGraph(e.clientX, e.clientY);
            openContextMenu(e, {
              sections: [
                {
                  title: smNodeLabel,
                  items: [
                    {
                      id: 'sm_ctx_add_state',
                      label: 'Add State',
                      onSelect: () =>
                        addStateAt(false, pt.x - STATE_W * 0.5, pt.y - STATE_H * 0.5),
                    },
                    {
                      id: 'sm_ctx_add_conduit',
                      label: 'Add Conduit',
                      onSelect: () =>
                        addStateAt(true, pt.x - CONDUIT_W * 0.5, pt.y - CONDUIT_H * 0.5),
                    },
                  ],
                },
                {
                  items: [
                    {
                      id: 'sm_ctx_auto_layout',
                      label: 'Auto Layout States',
                      onSelect: handleAutoLayout,
                    },
                    {
                      id: 'sm_ctx_fit_view',
                      label: 'Fit View',
                      onSelect: () => fitView(),
                    },
                    {
                      id: 'sm_ctx_back',
                      label: 'Return to AnimGraph',
                      onSelect: onBackToAnimGraph,
                    },
                  ],
                },
              ],
            });
          }}
        >
          <div
            className="dojo-abp-grid-layer"
            style={{
              backgroundPosition: `${pan.x}px ${pan.y}px`,
              backgroundSize: `${24 * zoom}px ${24 * zoom}px`,
            }}
          />

          <div
            className="dojo-abp-world"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            }}
          >
            {/* SVG Edges Layer */}
            <svg className="dojo-sm-edges-svg">
              {/* Entry -> EntryState Arrow */}
              {entryEdgeGeom && (
                <g className="dojo-sm-entry-edge">
                  <line
                    x1={entryEdgeGeom.p0.x}
                    y1={entryEdgeGeom.p0.y}
                    x2={entryEdgeGeom.p1.x}
                    y2={entryEdgeGeom.p1.y}
                    className="dojo-sm-edge-line entry"
                  />
                  <polygon
                    points="-8,-4.5 1,0 -8,4.5"
                    transform={`translate(${entryEdgeGeom.p1.x}, ${entryEdgeGeom.p1.y}) rotate(${entryEdgeGeom.angleDeg})`}
                    className="dojo-sm-arrowhead entry"
                  />
                </g>
              )}

              {/* State Transitions */}
              {renderedTransitions.map((item) => {
                const { tr, pathD, badgeX, badgeY, arrowX, arrowY, arrowAngleDeg } =
                  item;
                const isSelected = selectedTransitionId === tr.id;
                const isHovered = hoverTransId === tr.id;
                const summary = formatTransitionSummary(tr);
                const pillW = Math.max(44, Math.min(118, summary.short.length * 6.2 + 16));

                return (
                  <g
                    key={tr.id}
                    className={`dojo-sm-edge-group ${isSelected ? 'selected' : ''} ${isHovered ? 'hovered' : ''}`}
                    onPointerEnter={() => setHoverTransId(tr.id)}
                    onPointerLeave={() =>
                      setHoverTransId((prev) => (prev === tr.id ? null : prev))
                    }
                  >
                    <path
                      d={pathD}
                      className="dojo-sm-edge-hit"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelectTransition(tr.id);
                        onSelectState(null);
                      }}
                      onContextMenu={(e) => {
                        e.stopPropagation();
                        onSelectTransition(tr.id);
                        onSelectState(null);
                        openContextMenu(e, {
                          sections: [
                            {
                              title: 'Transition',
                              items: [
                                {
                                  id: 'tr_swap',
                                  label: 'Reverse Direction',
                                  onSelect: () =>
                                    onPatchParams({
                                      transitions: transitions.map((t) =>
                                        t.id === tr.id
                                          ? {
                                              ...t,
                                              fromStateId: t.toStateId,
                                              toStateId: t.fromStateId,
                                            }
                                          : t,
                                      ),
                                    }),
                                },
                                {
                                  id: 'tr_del',
                                  label: 'Delete Transition',
                                  danger: true,
                                  onSelect: () => deleteTransitionById(tr.id),
                                },
                              ],
                            },
                          ],
                        });
                      }}
                    />
                    <path
                      d={pathD}
                      className={`dojo-sm-edge-line tone-${summary.tone} ${
                        isSelected ? 'selected' : ''
                      } ${isHovered ? 'hovered' : ''}`}
                    />
                    <polygon
                      points="-8.5,-4.5 1,0 -8.5,4.5"
                      transform={`translate(${arrowX}, ${arrowY}) rotate(${arrowAngleDeg})`}
                      className={`dojo-sm-arrowhead tone-${summary.tone} ${
                        isSelected ? 'selected' : ''
                      } ${isHovered ? 'hovered' : ''}`}
                    />

                    {/* Clickable UE-style Transition Rule Badge */}
                    <g
                      transform={`translate(${badgeX}, ${badgeY})`}
                      className="dojo-sm-rule-badge"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelectTransition(tr.id);
                        onSelectState(null);
                      }}
                      onContextMenu={(e) => {
                        e.stopPropagation();
                        onSelectTransition(tr.id);
                        onSelectState(null);
                        openContextMenu(e, {
                          sections: [
                            {
                              title: 'Transition',
                              items: [
                                {
                                  id: 'tr_del_badge',
                                  label: 'Delete Transition',
                                  danger: true,
                                  onSelect: () => deleteTransitionById(tr.id),
                                },
                              ],
                            },
                          ],
                        });
                      }}
                    >
                      <title>
                        {`${stateById.get(tr.fromStateId)?.name ?? tr.fromStateId} → ${
                          stateById.get(tr.toStateId)?.name ?? tr.toStateId
                        } (${summary.short}, ${tr.duration.toFixed(2)}s ${
                          tr.blendMode === 'inertialization'
                            ? 'Inertial'
                            : 'Crossfade'
                        })`}
                      </title>
                      <rect
                        x={-pillW * 0.5}
                        y={-10}
                        width={pillW}
                        height={20}
                        rx={10}
                        className={`dojo-sm-rule-badge-bg tone-${summary.tone} ${
                          isSelected ? 'selected' : ''
                        } ${isHovered ? 'hovered' : ''}`}
                      />
                      <text
                        x={0}
                        y={3.2}
                        textAnchor="middle"
                        className={`dojo-sm-rule-badge-text tone-${summary.tone} ${
                          isSelected ? 'selected' : ''
                        }`}
                      >
                        {summary.short.length > 16
                          ? `${summary.short.slice(0, 15)}…`
                          : summary.short}
                      </text>
                    </g>
                  </g>
                );
              })}

              {/* Pending Drag-to-Connect Transition / Entry Line */}
              {pendingEdge && (
                <g>
                  <line
                    x1={pendingEdge.startX}
                    y1={pendingEdge.startY}
                    x2={pendingEdge.cursorX}
                    y2={pendingEdge.cursorY}
                    className={`dojo-sm-edge-line pending ${
                      pendingEdge.kind === 'entry' ? 'entry' : ''
                    }`}
                  />
                  <circle
                    cx={pendingEdge.cursorX}
                    cy={pendingEdge.cursorY}
                    r={4}
                    className="dojo-sm-pending-dot"
                  />
                </g>
              )}
            </svg>

            {/* Synthetic Entry Node */}
            <div
              className="dojo-sm-entry-node"
              style={{
                left: entryNodePos[0],
                top: entryNodePos[1],
                width: ENTRY_W,
                height: ENTRY_H,
              }}
              title="Drag from Entry port to a state to set the Entry State"
              onPointerDown={(e) => {
                e.stopPropagation();
                const pt = screenToGraph(e.clientX, e.clientY);
                setPendingEdge({
                  kind: 'entry',
                  fromStateId: '__entry__',
                  startX: entryNodePos[0] + ENTRY_W,
                  startY: entryNodePos[1] + ENTRY_H * 0.5,
                  cursorX: pt.x,
                  cursorY: pt.y,
                });
              }}
            >
              <span className="dojo-sm-entry-dot" />
              <span className="dojo-sm-entry-label">Entry</span>
              <span className="dojo-sm-entry-port" />
            </div>

            {/* State & Conduit Nodes */}
            {states.map((state) => {
              const pos = statePosById.get(state.id) ?? [0, 0];
              const sz = getStateSize(state);
              const isSelected = selectedStateId === state.id;
              const isEntry = params.entryStateId === state.id;
              const isConduit = Boolean(state.isConduit);
              const isRuntimeActive =
                Boolean(activeRuntimeStateName) &&
                activeRuntimeStateName === state.name;
              const isDropTarget =
                Boolean(pendingEdge) &&
                hoverTargetStateId === state.id &&
                (pendingEdge?.kind === 'entry' ||
                  pendingEdge?.fromStateId !== state.id);
              const clipShort = shortClipName(state.clipPath);
              const missingClip = !isConduit && !clipShort;
              const outCount = outgoingCountById.get(state.id) ?? 0;

              return (
                <div
                  key={state.id}
                  className={`dojo-sm-node-wrap ${isDropTarget ? 'drop-target' : ''}`}
                  style={{
                    left: pos[0],
                    top: pos[1],
                    width: sz.w,
                    height: sz.h,
                  }}
                  onPointerEnter={() => {
                    if (pendingEdgeRef.current) setHoverTargetStateId(state.id);
                  }}
                  onPointerLeave={() => {
                    setHoverTargetStateId((prev) =>
                      prev === state.id ? null : prev,
                    );
                  }}
                  onPointerUp={(e) => completeEdgeOnState(state.id, e)}
                >
                  {/* UE-style Outer Border Zone: Drag from ring to create a transition */}
                  <div
                    className="dojo-sm-drag-ring"
                    title="Drag border to another state to create a transition"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      startEdgeFromState(state, e);
                    }}
                  />

                  {/* Main State / Conduit Card */}
                  <div
                    className={`dojo-sm-node ${isConduit ? 'conduit' : 'state'} ${
                      isEntry ? 'entry' : ''
                    } ${isSelected ? 'selected' : ''} ${
                      isRuntimeActive ? 'active-runtime' : ''
                    } ${missingClip ? 'missing-clip' : ''}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onSelectState(state.id);
                      onSelectTransition(null);
                      if (e.button === 0) {
                        dragStateRef.current = {
                          stateId: state.id,
                          startClientX: e.clientX,
                          startClientY: e.clientY,
                          origX: pos[0],
                          origY: pos[1],
                          moved: false,
                        };
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (!isConduit && state.clipPath && onOpenClipAsset) {
                        onOpenClipAsset(state.clipPath);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.stopPropagation();
                      onSelectState(state.id);
                      onSelectTransition(null);
                      openContextMenu(e, {
                        sections: [
                          {
                            title: state.name || state.id,
                            items: [
                              ...(!isEntry
                                ? [
                                    {
                                      id: 'sm_set_entry',
                                      label: 'Set as Entry State',
                                      onSelect: () =>
                                        onPatchParams({ entryStateId: state.id }),
                                    },
                                  ]
                                : []),
                              ...(!isConduit && state.clipPath && onOpenClipAsset
                                ? [
                                    {
                                      id: 'sm_open_clip',
                                      label: 'Open Clip (.danim)',
                                      onSelect: () =>
                                        onOpenClipAsset(state.clipPath!),
                                    },
                                  ]
                                : []),
                              {
                                id: 'sm_toggle_conduit',
                                label: isConduit
                                  ? 'Convert to Clip State'
                                  : 'Convert to Conduit',
                                onSelect: () =>
                                  onPatchParams({
                                    states: states.map((s) =>
                                      s.id === state.id
                                        ? { ...s, isConduit: !s.isConduit }
                                        : s,
                                    ),
                                  }),
                              },
                              {
                                id: 'sm_delete_state',
                                label: isConduit
                                  ? 'Delete Conduit'
                                  : 'Delete State',
                                danger: true,
                                onSelect: () => deleteStateById(state.id),
                              },
                            ],
                          },
                        ],
                      });
                    }}
                  >
                    <div className="dojo-sm-node-header">
                      <span
                        className={`dojo-sm-node-kind ${
                          isConduit ? 'conduit' : isEntry ? 'entry' : 'state'
                        }`}
                      >
                        {isConduit ? 'COND' : isEntry ? 'ENTRY' : 'ST'}
                      </span>
                      <span className="dojo-sm-node-name">
                        {state.name || state.id}
                      </span>
                      {isRuntimeActive && (
                        <span
                          className="dojo-sm-live-dot"
                          title="Active in PIE"
                        />
                      )}
                    </div>

                    <div className="dojo-sm-node-body">
                      {isConduit ? (
                        <span className="dojo-sm-conduit-sub">
                          Routing · {outCount} out
                        </span>
                      ) : (
                        <>
                          <span
                            className={`dojo-sm-clip-label ${
                              missingClip ? 'empty' : ''
                            }`}
                            title={state.clipPath || 'No .danim clip assigned'}
                          >
                            {clipShort || 'No Clip'}
                          </span>
                          <div className="dojo-sm-badges">
                            <span className="dojo-sm-micro-badge">
                              {state.loop === false ? 'ONCE' : 'LOOP'}
                            </span>
                            {state.syncGroup && (
                              <span
                                className="dojo-sm-micro-badge sync"
                                title={`Sync Group: ${state.syncGroup}`}
                              >
                                {state.syncGroup}
                              </span>
                            )}
                            {state.playRate !== undefined &&
                              Math.abs(state.playRate - 1) > 0.01 && (
                                <span className="dojo-sm-micro-badge">
                                  {state.playRate.toFixed(2)}x
                                </span>
                              )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Quick Transition Connector Handle */}
                  <button
                    type="button"
                    className="dojo-sm-port-handle"
                    title="Drag to connect transition to another state"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      startEdgeFromState(state, e);
                    }}
                  >
                    <IconPlus size={9} />
                  </button>
                </div>
              );
            })}
          </div>

          {/* Subtle Bottom Hint Bar */}
          <div className="dojo-sm-hint-bar">
            <span>Drag border or + to connect transition</span>
            <span>·</span>
            <span>Click rule pill to edit conditions</span>
            <span>·</span>
            <span>Esc to return</span>
          </div>
        </div>
      </div>
    );
  },
);
