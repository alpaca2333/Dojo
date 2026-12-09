import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AnimStateBlendMode,
  AnimStateConditionDef,
  AnimStateConditionOp,
  AnimStateConditionVar,
  AnimStateDef,
  AnimStateTransitionDef,
  StateMachineNodeParams,
  generateBlueprintId,
} from '../../engine/anim/pipeline/schema';
import {
  BoolToggle,
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyRow,
  SegmentedControl,
  SelectField,
  SpinBox,
  TelemetryValue,
  TextField,
} from '../inspector';
import {
  IconArrowRight,
  IconBlueprint,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconTrash,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';
import { VirtualList } from '../primitives/VirtualList';
import { formatTransitionSummary } from './StateMachineGraphCanvas';

const CONDITION_VAR_OPTIONS: Array<{
  value: AnimStateConditionVar;
  label: string;
  isBool: boolean;
}> = [
  { value: 'isMoving', label: 'Is Moving', isBool: true },
  { value: 'isGrounded', label: 'Is Grounded', isBool: true },
  { value: 'isSprinting', label: 'Is Sprinting', isBool: true },
  { value: 'isCrouching', label: 'Is Crouching', isBool: true },
  { value: 'speed2D', label: 'Speed 2D (m/s)', isBool: false },
  { value: 'speedY', label: 'Speed Y (m/s)', isBool: false },
  { value: 'stateTime', label: 'State Time (s)', isBool: false },
  { value: 'remainingTime', label: 'Remaining Time (s)', isBool: false },
  { value: 'remainingRatio', label: 'Remaining Ratio', isBool: false },
];

const CONDITION_VAR_META_BY_VALUE = new Map(
  CONDITION_VAR_OPTIONS.map((v) => [v.value, v]),
);

const BOOL_OPS: Array<{ value: AnimStateConditionOp; label: string }> = [
  { value: 'isTrue', label: '== true' },
  { value: 'isFalse', label: '== false' },
];

const NUM_OPS: Array<{ value: AnimStateConditionOp; label: string }> = [
  { value: 'gt', label: '>' },
  { value: 'gte', label: '>=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '<=' },
];

export interface StateMachineInspectorProps {
  params: StateMachineNodeParams;
  animOptions: PickerOption[];
  inSubGraph: boolean;
  selectedStateId: string | null;
  selectedTransitionId: string | null;
  onSelectState: (stateId: string | null) => void;
  onSelectTransition: (transitionId: string | null) => void;
  onOpenGraph: (focus?: { stateId?: string; transitionId?: string }) => void;
  onPatchParams: (patch: Partial<StateMachineNodeParams>) => void;
  onOpenClipAsset?: (clipPath: string) => void;
  onPreviewClip?: (clipPath: string) => void;
}

export const StateMachineInspector = React.memo(function StateMachineInspector({
  params,
  animOptions,
  inSubGraph,
  selectedStateId,
  selectedTransitionId,
  onSelectState,
  onSelectTransition,
  onOpenGraph,
  onPatchParams,
  onOpenClipAsset,
  onPreviewClip,
}: StateMachineInspectorProps) {
  const states = params.states ?? [];
  const transitions = params.transitions ?? [];

  const stateById = useMemo(() => {
    const m = new Map<string, AnimStateDef>();
    for (const s of states) m.set(s.id, s);
    return m;
  }, [states]);

  const transitionById = useMemo(() => {
    const m = new Map<string, AnimStateTransitionDef>();
    for (const t of transitions) m.set(t.id, t);
    return m;
  }, [transitions]);

  const { outgoingByStateId, incomingByStateId } = useMemo(() => {
    const out = new Map<string, AnimStateTransitionDef[]>();
    const inc = new Map<string, AnimStateTransitionDef[]>();
    for (const tr of transitions) {
      let outList = out.get(tr.fromStateId);
      if (!outList) {
        outList = [];
        out.set(tr.fromStateId, outList);
      }
      outList.push(tr);

      let incList = inc.get(tr.toStateId);
      if (!incList) {
        incList = [];
        inc.set(tr.toStateId, incList);
      }
      incList.push(tr);
    }
    return { outgoingByStateId: out, incomingByStateId: inc };
  }, [transitions]);

  const stateSelectOptions = useMemo(
    () =>
      states.map((s) => ({
        value: s.id,
        label: `${s.name || s.id}${s.isConduit ? ' (Conduit)' : ''}`,
      })),
    [states],
  );

  const activeState =
    selectedStateId !== null ? (stateById.get(selectedStateId) ?? null) : null;
  const activeTrans =
    selectedTransitionId !== null
      ? (transitionById.get(selectedTransitionId) ?? null)
      : null;

  // Draft state for safely editing state.id without breaking references mid-keystroke
  const [stateIdDraft, setStateIdDraft] = useState<string>('');
  const [stateIdError, setStateIdError] = useState<string | null>(null);

  useEffect(() => {
    setStateIdDraft(activeState?.id ?? '');
    setStateIdError(null);
  }, [activeState?.id]);

  const commitStateIdRename = useCallback(
    (oldId: string, rawNewId: string) => {
      const nextId = rawNewId.trim();
      if (!nextId) {
        setStateIdError('State ID cannot be empty');
        setStateIdDraft(oldId);
        return;
      }
      if (nextId === oldId) {
        setStateIdError(null);
        return;
      }
      if (stateById.has(nextId)) {
        setStateIdError(`ID "${nextId}" is already in use`);
        setStateIdDraft(oldId);
        return;
      }
      setStateIdError(null);
      onPatchParams({
        entryStateId:
          params.entryStateId === oldId ? nextId : params.entryStateId,
        states: states.map((s) =>
          s.id === oldId ? { ...s, id: nextId } : s,
        ),
        transitions: transitions.map((t) => ({
          ...t,
          fromStateId: t.fromStateId === oldId ? nextId : t.fromStateId,
          toStateId: t.toStateId === oldId ? nextId : t.toStateId,
        })),
      });
      onSelectState(nextId);
    },
    [
      stateById,
      params.entryStateId,
      states,
      transitions,
      onPatchParams,
      onSelectState,
    ],
  );

  const updateState = useCallback(
    (id: string, patch: Partial<AnimStateDef>) => {
      onPatchParams({
        states: states.map((s) => (s.id === id ? { ...s, ...patch } : s)),
      });
    },
    [states, onPatchParams],
  );

  const addState = useCallback(
    (isConduit: boolean) => {
      const id = generateBlueprintId(isConduit ? 'conduit' : 'state');
      const count = states.filter((s) => Boolean(s.isConduit) === isConduit).length;
      const next: AnimStateDef = {
        id,
        name: isConduit ? `Conduit_${count + 1}` : `State_${count + 1}`,
        isConduit,
        clipPath: '',
        loop: true,
        playRate: 1.0,
        startPosition: 0,
        resetOnEntry: true,
      };
      const patch: Partial<StateMachineNodeParams> = {
        states: [...states, next],
      };
      if (!params.entryStateId && states.length === 0) {
        patch.entryStateId = id;
      }
      onPatchParams(patch);
      if (inSubGraph) {
        onSelectState(id);
        onSelectTransition(null);
      } else {
        onOpenGraph({ stateId: id });
      }
    },
    [
      states,
      params.entryStateId,
      inSubGraph,
      onPatchParams,
      onSelectState,
      onSelectTransition,
      onOpenGraph,
    ],
  );

  const deleteState = useCallback(
    (id: string) => {
      const nextStates = states.filter((s) => s.id !== id);
      const nextTransitions = transitions.filter(
        (t) => t.fromStateId !== id && t.toStateId !== id,
      );
      onPatchParams({
        states: nextStates,
        transitions: nextTransitions,
        entryStateId:
          params.entryStateId === id
            ? (nextStates[0]?.id ?? '')
            : params.entryStateId,
      });
      if (selectedStateId === id) {
        onSelectState(null);
      }
    },
    [
      states,
      transitions,
      params.entryStateId,
      selectedStateId,
      onPatchParams,
      onSelectState,
    ],
  );

  const updateTransition = useCallback(
    (id: string, patch: Partial<AnimStateTransitionDef>) => {
      onPatchParams({
        transitions: transitions.map((t) =>
          t.id === id ? { ...t, ...patch } : t,
        ),
      });
    },
    [transitions, onPatchParams],
  );

  const addTransition = useCallback(
    (fromOverride?: string) => {
      if (states.length === 0) return;
      const fromId = fromOverride ?? activeState?.id ?? states[0].id;
      const toId = states.find((s) => s.id !== fromId)?.id ?? states[0].id;
      const id = generateBlueprintId('tr');
      const next: AnimStateTransitionDef = {
        id,
        fromStateId: fromId,
        toStateId: toId,
        priority: 1,
        duration: 0.2,
        blendMode: 'crossfade',
        automaticRule: false,
        automaticRuleTriggerTime: -1,
        conditions: [{ variable: 'isMoving', op: 'isTrue' }],
      };
      onPatchParams({ transitions: [...transitions, next] });
      if (inSubGraph) {
        onSelectTransition(id);
        onSelectState(null);
      } else {
        onOpenGraph({ transitionId: id });
      }
    },
    [
      states,
      activeState?.id,
      transitions,
      inSubGraph,
      onPatchParams,
      onSelectTransition,
      onSelectState,
      onOpenGraph,
    ],
  );

  const deleteTransition = useCallback(
    (id: string) => {
      onPatchParams({
        transitions: transitions.filter((t) => t.id !== id),
      });
      if (selectedTransitionId === id) {
        onSelectTransition(null);
      }
    },
    [transitions, selectedTransitionId, onPatchParams, onSelectTransition],
  );

  const updateCondition = useCallback(
    (
      tr: AnimStateTransitionDef,
      idx: number,
      patch: Partial<AnimStateConditionDef>,
    ) => {
      const nextConds = (tr.conditions ?? []).map((c, i) =>
        i === idx ? { ...c, ...patch } : c,
      );
      updateTransition(tr.id, { conditions: nextConds });
    },
    [updateTransition],
  );

  const renderStateListRow = useCallback(
    (s: AnimStateDef) => {
      const isEntry = params.entryStateId === s.id;
      const isSel = selectedStateId === s.id;
      return (
        <button
          key={s.id}
          type="button"
          className={`dojo-list-item ${isSel ? 'active' : ''}`}
          style={{ width: '100%' }}
          onClick={() => {
            if (inSubGraph) {
              onSelectState(s.id);
              onSelectTransition(null);
            } else {
              onOpenGraph({ stateId: s.id });
            }
          }}
        >
          <span className="dojo-list-item-main">
            <span
              className={`dojo-pill-badge ${
                s.isConduit ? 'orange' : isEntry ? 'green' : 'blue'
              }`}
            >
              {s.isConduit ? 'COND' : isEntry ? 'ENTRY' : 'STATE'}
            </span>
            <span>{s.name || s.id}</span>
          </span>
          <span className="dojo-list-item-meta">
            {s.isConduit
              ? 'Route'
              : s.clipPath
                ? s.clipPath.split('/').pop()?.replace(/\.danim$/i, '')
                : 'No Clip'}
          </span>
        </button>
      );
    },
    [
      params.entryStateId,
      selectedStateId,
      inSubGraph,
      onSelectState,
      onSelectTransition,
      onOpenGraph,
    ],
  );

  const renderTransitionListRow = useCallback(
    (tr: AnimStateTransitionDef) => {
      const fromName = stateById.get(tr.fromStateId)?.name ?? tr.fromStateId;
      const toName = stateById.get(tr.toStateId)?.name ?? tr.toStateId;
      const isSel = selectedTransitionId === tr.id;
      const summary = formatTransitionSummary(tr);
      return (
        <button
          key={tr.id}
          type="button"
          className={`dojo-list-item ${isSel ? 'active' : ''}`}
          style={{ width: '100%' }}
          onClick={() => {
            if (inSubGraph) {
              onSelectTransition(tr.id);
              onSelectState(null);
            } else {
              onOpenGraph({ transitionId: tr.id });
            }
          }}
        >
          <span className="dojo-list-item-main">
            <span>
              {fromName} → {toName}
            </span>
          </span>
          <span className="dojo-list-item-meta">
            {summary.short} · {tr.duration.toFixed(2)}s
          </span>
        </button>
      );
    },
    [
      stateById,
      selectedTransitionId,
      inSubGraph,
      onSelectTransition,
      onSelectState,
      onOpenGraph,
    ],
  );

  const getStateKey = useCallback((s: AnimStateDef) => s.id, []);
  const getTransKey = useCallback((t: AnimStateTransitionDef) => t.id, []);

  // =========================================================================
  // SUB-GRAPH: STATE / CONDUIT DETAILS
  // =========================================================================
  if (inSubGraph && activeState) {
    const isEntry = params.entryStateId === activeState.id;
    const isConduit = Boolean(activeState.isConduit);
    const outgoing = outgoingByStateId.get(activeState.id) ?? [];
    const incoming = incomingByStateId.get(activeState.id) ?? [];

    return (
      <>
        <PropertyCategory
          title={isConduit ? 'Conduit' : 'State'}
          actions={
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {!isEntry && (
                <RichTooltip simpleText="Set as Entry State">
                  <button
                    type="button"
                    className="dojo-btn compact"
                    onClick={() =>
                      onPatchParams({ entryStateId: activeState.id })
                    }
                  >
                    Set Entry
                  </button>
                </RichTooltip>
              )}
              <RichTooltip
                simpleText={isConduit ? 'Delete Conduit' : 'Delete State'}
              >
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() => deleteState(activeState.id)}
                >
                  <IconTrash size={11} />
                </button>
              </RichTooltip>
            </div>
          }
        >
          <PropertyRow label="Name" fieldPath="state.name">
            <TextField
              value={activeState.name}
              onChange={(name) => updateState(activeState.id, { name })}
            />
          </PropertyRow>
          <PropertyRow
            label="ID"
            fieldPath="state.id"
            description="Unique identifier referenced by transitions and entryStateId. Renaming automatically updates all links."
          >
            <div style={{ width: '100%' }}>
              <TextField
                value={stateIdDraft}
                onChange={(val) => {
                  setStateIdDraft(val);
                  if (stateIdError) setStateIdError(null);
                }}
                onCommit={(val) => commitStateIdRename(activeState.id, val)}
              />
              {stateIdError && (
                <div className="dojo-field-error">{stateIdError}</div>
              )}
            </div>
          </PropertyRow>
          <PropertyRow label="Role" readonly>
            <TelemetryValue
              value={
                isConduit
                  ? isEntry
                    ? 'Entry Conduit'
                    : 'Conduit'
                  : isEntry
                    ? 'Entry State'
                    : 'Clip State'
              }
              tone={isConduit ? 'orange' : isEntry ? 'green' : 'blue'}
            />
          </PropertyRow>
          <PropertyRow
            label="Conduit"
            fieldPath="state.isConduit"
            description="Conduits evaluate outgoing transitions immediately without sampling a clip."
          >
            <BoolToggle
              checked={isConduit}
              onChange={(nextConduit) =>
                updateState(activeState.id, { isConduit: nextConduit })
              }
            />
          </PropertyRow>

          {!isConduit && (
            <>
              <PropertyRow label="Clip (.danim)" fieldPath="state.clipPath">
                <ObjectPicker
                  kind="anim"
                  value={activeState.clipPath ?? ''}
                  options={animOptions}
                  placeholder="Select .danim clip"
                  onChange={(clipPath) =>
                    updateState(activeState.id, { clipPath })
                  }
                  onLocate={
                    activeState.clipPath && onOpenClipAsset
                      ? () => onOpenClipAsset(activeState.clipPath!)
                      : undefined
                  }
                />
              </PropertyRow>
              {activeState.clipPath && onPreviewClip && (
                <PropertyRow label="Preview">
                  <button
                    type="button"
                    className="dojo-btn compact"
                    onClick={() => onPreviewClip(activeState.clipPath!)}
                  >
                    <IconPlay size={10} />
                    <span>Preview Clip</span>
                  </button>
                </PropertyRow>
              )}
              <PropertyRow label="Loop" fieldPath="state.loop">
                <BoolToggle
                  checked={activeState.loop !== false}
                  onChange={(loop) => updateState(activeState.id, { loop })}
                />
              </PropertyRow>
              <PropertyRow label="Play Rate" fieldPath="state.playRate">
                <SpinBox
                  value={activeState.playRate ?? 1.0}
                  min={0.1}
                  max={3.0}
                  step={0.05}
                  precision={2}
                  unit="x"
                  onChange={(playRate) =>
                    updateState(activeState.id, { playRate })
                  }
                />
              </PropertyRow>
              <PropertyRow label="Start Time" fieldPath="state.startPosition">
                <SpinBox
                  value={activeState.startPosition ?? 0}
                  min={0}
                  max={10}
                  step={0.05}
                  precision={2}
                  unit="s"
                  onChange={(startPosition) =>
                    updateState(activeState.id, { startPosition })
                  }
                />
              </PropertyRow>
              <PropertyRow
                label="Reset On Entry"
                fieldPath="state.resetOnEntry"
              >
                <BoolToggle
                  checked={activeState.resetOnEntry !== false}
                  onChange={(resetOnEntry) =>
                    updateState(activeState.id, { resetOnEntry })
                  }
                />
              </PropertyRow>
              <PropertyRow
                label="Sync Group"
                fieldPath="state.syncGroup"
                description="States sharing a Sync Group align foot sync markers across crossfades (e.g. Foot)."
              >
                <TextField
                  value={activeState.syncGroup ?? ''}
                  placeholder="None (e.g. Foot)"
                  onChange={(syncGroup) =>
                    updateState(activeState.id, {
                      syncGroup: syncGroup.trim() || undefined,
                    })
                  }
                />
              </PropertyRow>
            </>
          )}
        </PropertyCategory>

        <PropertyCategory
          title={`Outgoing Transitions (${outgoing.length})`}
          actions={
            <RichTooltip simpleText="Add Outgoing Transition">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => addTransition(activeState.id)}
              >
                <IconPlus size={11} />
              </button>
            </RichTooltip>
          }
        >
          {outgoing.length === 0 ? (
            <div className="dojo-inspector-empty">No outgoing transitions</div>
          ) : (
            <div className="dojo-abp-exec-list">
              {outgoing.map((tr) => {
                const toName =
                  stateById.get(tr.toStateId)?.name ?? tr.toStateId;
                const summary = formatTransitionSummary(tr);
                return (
                  <button
                    key={tr.id}
                    type="button"
                    className="dojo-list-item"
                    onClick={() => {
                      onSelectTransition(tr.id);
                      onSelectState(null);
                    }}
                  >
                    <span className="dojo-list-item-main">
                      <IconArrowRight size={10} />
                      <span>{toName}</span>
                    </span>
                    <span className="dojo-list-item-meta">
                      {summary.short} · {tr.duration.toFixed(2)}s
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </PropertyCategory>

        <PropertyCategory title={`Incoming Transitions (${incoming.length})`}>
          {incoming.length === 0 ? (
            <div className="dojo-inspector-empty">No incoming transitions</div>
          ) : (
            <div className="dojo-abp-exec-list">
              {incoming.map((tr) => {
                const fromName =
                  stateById.get(tr.fromStateId)?.name ?? tr.fromStateId;
                const summary = formatTransitionSummary(tr);
                return (
                  <button
                    key={tr.id}
                    type="button"
                    className="dojo-list-item"
                    onClick={() => {
                      onSelectTransition(tr.id);
                      onSelectState(null);
                    }}
                  >
                    <span className="dojo-list-item-main">
                      <span>{fromName} →</span>
                    </span>
                    <span className="dojo-list-item-meta">
                      {summary.short} · {tr.duration.toFixed(2)}s
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </PropertyCategory>
      </>
    );
  }

  // =========================================================================
  // SUB-GRAPH: TRANSITION DETAILS
  // =========================================================================
  if (inSubGraph && activeTrans) {
    const fromState = stateById.get(activeTrans.fromStateId);
    const toState = stateById.get(activeTrans.toStateId);

    return (
      <>
        <PropertyCategory
          title={`Transition · ${fromState?.name ?? activeTrans.fromStateId} → ${toState?.name ?? activeTrans.toStateId}`}
          actions={
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <RichTooltip simpleText="Swap From / To Direction">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() =>
                    updateTransition(activeTrans.id, {
                      fromStateId: activeTrans.toStateId,
                      toStateId: activeTrans.fromStateId,
                    })
                  }
                >
                  <IconRefresh size={11} />
                </button>
              </RichTooltip>
              <RichTooltip simpleText="Delete Transition">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() => deleteTransition(activeTrans.id)}
                >
                  <IconTrash size={11} />
                </button>
              </RichTooltip>
            </div>
          }
        >
          <PropertyRow label="From State" fieldPath="transition.fromStateId">
            <div className="dojo-sm-inline-select">
              <SelectField
                value={activeTrans.fromStateId}
                options={stateSelectOptions}
                onChange={(fromStateId) =>
                  updateTransition(activeTrans.id, { fromStateId })
                }
              />
              {fromState && (
                <RichTooltip simpleText={`Select ${fromState.name}`}>
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={() => {
                      onSelectState(fromState.id);
                      onSelectTransition(null);
                    }}
                  >
                    <IconArrowRight size={10} />
                  </button>
                </RichTooltip>
              )}
            </div>
          </PropertyRow>

          <PropertyRow label="To State" fieldPath="transition.toStateId">
            <div className="dojo-sm-inline-select">
              <SelectField
                value={activeTrans.toStateId}
                options={stateSelectOptions}
                onChange={(toStateId) =>
                  updateTransition(activeTrans.id, { toStateId })
                }
              />
              {toState && (
                <RichTooltip simpleText={`Select ${toState.name}`}>
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={() => {
                      onSelectState(toState.id);
                      onSelectTransition(null);
                    }}
                  >
                    <IconArrowRight size={10} />
                  </button>
                </RichTooltip>
              )}
            </div>
          </PropertyRow>

          <PropertyRow label="Blend Duration" fieldPath="transition.duration">
            <SpinBox
              value={activeTrans.duration}
              min={0}
              max={2.0}
              step={0.05}
              precision={2}
              unit="s"
              onChange={(duration) =>
                updateTransition(activeTrans.id, { duration })
              }
            />
          </PropertyRow>

          <PropertyRow label="Blend Mode" fieldPath="transition.blendMode">
            <SegmentedControl
              value={
                (activeTrans.blendMode ?? 'crossfade') as AnimStateBlendMode
              }
              options={[
                { value: 'crossfade', label: 'Crossfade' },
                { value: 'inertialization', label: 'Inertial' },
              ]}
              onChange={(blendMode) =>
                updateTransition(activeTrans.id, { blendMode })
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Priority"
            fieldPath="transition.priority"
            description="Lower priority number wins when multiple outgoing transitions evaluate true on the same frame."
          >
            <SpinBox
              value={activeTrans.priority ?? 1}
              min={0}
              max={100}
              step={1}
              precision={0}
              onChange={(priority) =>
                updateTransition(activeTrans.id, {
                  priority: Math.round(priority),
                })
              }
            />
          </PropertyRow>

          <PropertyRow
            label="Auto Rule"
            fieldPath="transition.automaticRule"
            description="Triggers automatically when the source clip remaining time reaches Trigger Remaining (or Blend Duration when -1)."
          >
            <BoolToggle
              checked={Boolean(activeTrans.automaticRule)}
              onChange={(automaticRule) =>
                updateTransition(activeTrans.id, { automaticRule })
              }
            />
          </PropertyRow>

          {activeTrans.automaticRule && (
            <PropertyRow
              label="Trigger Rem."
              fieldPath="transition.automaticRuleTriggerTime"
              description="Remaining clip time threshold in seconds. Set to -1 to automatically match Blend Duration."
            >
              <SpinBox
                value={activeTrans.automaticRuleTriggerTime ?? -1}
                min={-1}
                max={5}
                step={0.05}
                precision={2}
                unit="s"
                onChange={(automaticRuleTriggerTime) =>
                  updateTransition(activeTrans.id, {
                    automaticRuleTriggerTime,
                  })
                }
              />
            </PropertyRow>
          )}
        </PropertyCategory>

        <PropertyCategory
          title={`Conditions · AND (${activeTrans.conditions.length})`}
          actions={
            <RichTooltip simpleText="Add Condition">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() =>
                  updateTransition(activeTrans.id, {
                    conditions: [
                      ...activeTrans.conditions,
                      { variable: 'isMoving', op: 'isTrue' },
                    ],
                  })
                }
              >
                <IconPlus size={11} />
              </button>
            </RichTooltip>
          }
        >
          {activeTrans.conditions.length === 0 ? (
            <div className="dojo-inspector-empty">
              {activeTrans.automaticRule
                ? 'Triggers solely on Automatic Rule remaining time'
                : 'No conditions (always transitions immediately)'}
            </div>
          ) : (
            <div className="dojo-sm-cond-list">
              {activeTrans.conditions.map((cond, idx) => {
                const varMeta =
                  CONDITION_VAR_META_BY_VALUE.get(cond.variable) ??
                  CONDITION_VAR_OPTIONS[0];
                const ops = varMeta.isBool ? BOOL_OPS : NUM_OPS;
                return (
                  <div
                    key={idx}
                    className={`dojo-sm-cond-row ${varMeta.isBool ? 'bool' : 'num'}`}
                  >
                    <select
                      className="dojo-field-select"
                      value={cond.variable}
                      onChange={(e) => {
                        const nextVar = e.target.value as AnimStateConditionVar;
                        const nextMeta =
                          CONDITION_VAR_META_BY_VALUE.get(nextVar);
                        updateCondition(activeTrans, idx, {
                          variable: nextVar,
                          op: nextMeta?.isBool ? 'isTrue' : 'gt',
                          value: nextMeta?.isBool ? undefined : 0.1,
                        });
                      }}
                    >
                      {CONDITION_VAR_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <select
                      className="dojo-field-select"
                      value={cond.op}
                      onChange={(e) =>
                        updateCondition(activeTrans, idx, {
                          op: e.target.value as AnimStateConditionOp,
                        })
                      }
                    >
                      {ops.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    {!varMeta.isBool && (
                      <SpinBox
                        value={cond.value ?? 0}
                        min={-100}
                        max={100}
                        step={0.1}
                        precision={2}
                        onChange={(value) =>
                          updateCondition(activeTrans, idx, { value })
                        }
                      />
                    )}
                    <RichTooltip simpleText="Remove Condition">
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        onClick={() =>
                          updateTransition(activeTrans.id, {
                            conditions: activeTrans.conditions.filter(
                              (_, i) => i !== idx,
                            ),
                          })
                        }
                      >
                        <IconTrash size={10} />
                      </button>
                    </RichTooltip>
                  </div>
                );
              })}
            </div>
          )}
        </PropertyCategory>
      </>
    );
  }

  // =========================================================================
  // OVERVIEW MODE (Main AnimGraph or Sub-Graph Background Selected)
  // =========================================================================
  const stateCount = states.filter((s) => !s.isConduit).length;
  const conduitCount = states.length - stateCount;

  return (
    <>
      <PropertyCategory title="State Machine">
        {!inSubGraph && (
          <div className="dojo-sm-open-graph-box">
            <button
              type="button"
              className="dojo-btn primary dojo-sm-open-graph-btn"
              onClick={() => onOpenGraph()}
            >
              <IconBlueprint size={12} />
              <span>Open State Machine Graph</span>
            </button>
          </div>
        )}
        <PropertyRow label="Entry State" fieldPath="stateMachine.entryStateId">
          <SelectField
            value={params.entryStateId}
            options={stateSelectOptions}
            onChange={(entryStateId) => onPatchParams({ entryStateId })}
          />
        </PropertyRow>
        <PropertyRow label="Drive Mode" fieldPath="stateMachine.driveMode">
          <SegmentedControl
            value={params.driveMode ?? 'steered_root_motion'}
            options={[
              { value: 'steered_root_motion', label: 'Steered RM' },
              { value: 'raw_root_motion', label: 'Pure RM' },
              { value: 'kinematic_cmc', label: 'CMC' },
            ]}
            onChange={(driveMode) => onPatchParams({ driveMode })}
          />
        </PropertyRow>
        <PropertyRow
          label="Max Hop / Frame"
          fieldPath="stateMachine.maxTransitionsPerFrame"
          description="Maximum consecutive Conduit / state transitions resolved within a single evaluation frame."
        >
          <SpinBox
            value={params.maxTransitionsPerFrame ?? 3}
            min={1}
            max={16}
            step={1}
            precision={0}
            onChange={(maxTransitionsPerFrame) =>
              onPatchParams({
                maxTransitionsPerFrame: Math.max(
                  1,
                  Math.round(maxTransitionsPerFrame),
                ),
              })
            }
          />
        </PropertyRow>
        <PropertyRow label="Summary" readonly>
          <TelemetryValue
            value={`${stateCount} States${conduitCount > 0 ? ` · ${conduitCount} Conduit` : ''} · ${transitions.length} Transitions`}
            tone="muted"
          />
        </PropertyRow>
      </PropertyCategory>

      <PropertyCategory
        title={`States (${states.length})`}
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            <RichTooltip simpleText="Add Clip State">
              <button
                type="button"
                className="dojo-icon-btn sm"
                onClick={() => addState(false)}
              >
                <IconPlus size={11} />
              </button>
            </RichTooltip>
            <RichTooltip simpleText="Add Conduit">
              <button
                type="button"
                className="dojo-btn compact"
                onClick={() => addState(true)}
              >
                +Cond
              </button>
            </RichTooltip>
          </div>
        }
      >
        {states.length > 30 ? (
          <VirtualList
            items={states}
            rowHeight={26}
            gap={2}
            style={{ maxHeight: 220, overflowY: 'auto' }}
            getKey={getStateKey}
            renderRow={renderStateListRow}
          />
        ) : (
          <div className="dojo-abp-exec-list">
            {states.map((s) => renderStateListRow(s))}
          </div>
        )}
      </PropertyCategory>

      <PropertyCategory
        title={`Transitions (${transitions.length})`}
        actions={
          <RichTooltip simpleText="Add Transition">
            <button
              type="button"
              className="dojo-icon-btn sm"
              onClick={() => addTransition()}
            >
              <IconPlus size={11} />
            </button>
          </RichTooltip>
        }
      >
        {transitions.length === 0 ? (
          <div className="dojo-inspector-empty">No transitions</div>
        ) : transitions.length > 30 ? (
          <VirtualList
            items={transitions}
            rowHeight={26}
            gap={2}
            style={{ maxHeight: 240, overflowY: 'auto' }}
            getKey={getTransKey}
            renderRow={renderTransitionListRow}
          />
        ) : (
          <div className="dojo-abp-exec-list">
            {transitions.map((tr) => renderTransitionListRow(tr))}
          </div>
        )}
      </PropertyCategory>
    </>
  );
});
