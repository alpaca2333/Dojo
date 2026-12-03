import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { DockviewApi } from 'dockview-react';
import type { DojoEngine, EngineSnapshot } from '../../engine/DojoEngine';
import type {
  AssetCatalog,
  AssetEntry,
} from '../../engine/assets/DojoAssetManager';
import { DEFAULT_LFP_STYLE_SETTINGS } from '../../engine/render/LFPStyleSettings';
import {
  DockPanelDef,
  DojoDockHandle,
  DojoDockWorkspace,
} from '../dock/DojoDockWorkspace';
import { ViewportPanel } from '../viewport/ViewportPanel';
import {
  BoolToggle,
  ObjectPicker,
  PickerOption,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SegmentedControl,
  SpinBox,
  TelemetryValue,
} from '../inspector';
import {
  IconActivity,
  IconBolt,
  IconBone,
  IconCharacter,
  IconCompass,
  IconCube,
  IconFilm,
  IconFolder,
  IconOutliner,
  IconRefresh,
  IconReset,
  IconSearch,
  IconSliders,
  IconSocket,
  IconSparkles,
  IconSun,
  IconUpload,
  IconWorld,
} from '../icons/DojoIcons';
import { RichTooltip } from '../primitives/RichTooltip';

type OutlinerNodeId = 'character' | 'shading' | 'lightning' | 'world';

export interface PlaygroundWorkspaceProps {
  engine: DojoEngine;
  snap: EngineSnapshot;
  catalog: AssetCatalog;
  dockRef: React.RefObject<DojoDockHandle>;
  onDockStateChange: () => void;
  renderContentBrowser: () => React.ReactNode;
  onOpenAsset: (entry: AssetEntry) => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function PlaygroundWorkspace({
  engine,
  snap,
  catalog,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onOpenAsset,
  onToast,
}: PlaygroundWorkspaceProps) {
  const [selectedNode, setSelectedNode] = useState<OutlinerNodeId>('character');
  const [boneQuery, setBoneQuery] = useState('');
  const [loadingDb, setLoadingDb] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const modelEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'model'),
    [catalog.entries],
  );

  const modelEntryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const m of modelEntries) {
      map.set(m.path, m);
    }
    return map;
  }, [modelEntries]);

  const modelOptions = useMemo<PickerOption[]>(
    () => modelEntries.map((m) => ({ value: m.path, label: m.name })),
    [modelEntries],
  );

  const motionSourceEntries = useMemo(() => {
    const list = catalog.entries.filter(
      (e) => e.kind === 'motion_chooser' || e.kind === 'motion_db',
    );
    list.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'motion_chooser' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [catalog.entries]);

  const motionSourceByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const e of motionSourceEntries) {
      map.set(e.path, e);
    }
    return map;
  }, [motionSourceEntries]);

  const motionSourceOptions = useMemo<PickerOption[]>(
    () =>
      motionSourceEntries.map((d) => ({
        value: d.path,
        label: d.name,
        sublabel: d.kind === 'motion_chooser' ? 'CHOOSER' : 'DB',
      })),
    [motionSourceEntries],
  );

  const blueprintEntries = useMemo(
    () => catalog.entries.filter((e) => e.kind === 'anim_blueprint'),
    [catalog.entries],
  );

  const blueprintEntryByPath = useMemo(() => {
    const map = new Map<string, AssetEntry>();
    for (const bp of blueprintEntries) {
      map.set(bp.path, bp);
    }
    return map;
  }, [blueprintEntries]);

  const blueprintOptions = useMemo<PickerOption[]>(
    () =>
      blueprintEntries.map((bp) => ({
        value: bp.path,
        label: bp.name,
        sublabel: 'ABP',
      })),
    [blueprintEntries],
  );

  const handleSelectBlueprint = useCallback(
    async (bpPath: string) => {
      try {
        await engine.loadAnimBlueprint(bpPath);
        onToast(
          bpPath
            ? `Loaded Anim Blueprint ${bpPath}`
            : 'Reverted to built-in default Anim Pipeline',
          'success',
        );
      } catch (err) {
        onToast(
          `Blueprint load failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [engine, onToast],
  );

  const handleSelectModel = useCallback(
    async (modelPath: string) => {
      try {
        await engine.loadPlaygroundModel(modelPath);
        onToast(
          modelPath
            ? `Switched character to ${modelPath}`
            : 'Switched to Procedural Mannequin',
          'success',
        );
      } catch (err) {
        onToast(
          `Character load failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [engine, onToast],
  );

  const handleResetToMannequin = useCallback(async () => {
    await engine.resetToDefaultMannequin();
    onToast('Reset character to SKM_UEFN_Mannequin', 'info');
  }, [engine, onToast]);

  const handleSelectMotionDb = useCallback(
    async (dbPath: string) => {
      setLoadingDb(true);
      try {
        await engine.loadMotionMatchingDatabase(dbPath);
        if (dbPath) {
          onToast(`Loaded ${dbPath}`, 'success');
        }
      } catch (err) {
        onToast(
          `Database load failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        setLoadingDb(false);
      }
    },
    [engine, onToast],
  );

  const filteredBones = useMemo(() => {
    const q = boneQuery.trim().toLowerCase();
    const depthMap = new Map<number, number>();
    const out: Array<{ index: number; name: string; depth: number }> = [];
    for (const b of snap.bones) {
      const depth =
        b.parentIndex >= 0 ? (depthMap.get(b.parentIndex) ?? 0) + 1 : 0;
      depthMap.set(b.index, depth);
      if (!q || b.name.toLowerCase().includes(q)) {
        out.push({ index: b.index, name: b.name, depth });
      }
    }
    return out;
  }, [snap.bones, boneQuery]);

  const renderOutliner = useCallback(() => {
    const items: Array<{
      id: OutlinerNodeId;
      label: string;
      icon: React.ReactNode;
      meta?: React.ReactNode;
    }> = [
      {
        id: 'character',
        label: snap.assetName || 'Character',
        icon: <IconCharacter size={13} />,
        meta: <span>{snap.boneCount}B</span>,
      },
      {
        id: 'shading',
        label: 'Shading',
        icon: <IconSun size={13} />,
        meta: (
          <span className="dojo-pill-badge blue">
            {snap.lfpStyle.enabled ? 'LFP' : 'PBR'}
          </span>
        ),
      },
      {
        id: 'lightning',
        label: 'Lightning VFX',
        icon: <IconSparkles size={13} />,
        meta: (
          <span
            className={`dojo-status-dot ${snap.lightningEnabled ? 'blue' : 'yellow'}`}
          />
        ),
      },
      {
        id: 'world',
        label: 'World',
        icon: <IconWorld size={13} />,
        meta: (
          <span
            className={`dojo-status-dot ${snap.isGrounded ? 'green' : 'yellow'}`}
          />
        ),
      },
    ];

    return (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-scroll">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`dojo-list-item ${selectedNode === item.id ? 'selected' : ''}`}
              onClick={() => setSelectedNode(item.id)}
            >
              <span className="dojo-list-item-main">
                {item.icon}
                <span>{item.label}</span>
              </span>
              {item.meta && (
                <span className="dojo-list-item-meta">{item.meta}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    );
  }, [
    selectedNode,
    snap.assetName,
    snap.boneCount,
    snap.lfpStyle.enabled,
    snap.lightningEnabled,
    snap.isGrounded,
  ]);

  const renderDetails = useCallback(() => {
    if (selectedNode === 'character') {
      return (
        <PropertyInspector>
          <PropertyCategory title="Character">
            <PropertyRow
              label="Asset"
              fieldPath="character.assetPath"
              description="Currently active skeletal character in Playground."
            >
              <ObjectPicker
                kind="model"
                value={snap.assetPath ?? ''}
                options={modelOptions}
                placeholder={snap.assetName || 'Procedural Mannequin'}
                onChange={(v) => void handleSelectModel(v)}
                onLocate={
                  snap.assetPath
                    ? () => {
                        const found = modelEntryByPath.get(snap.assetPath!);
                        if (found) onOpenAsset(found);
                      }
                    : undefined
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Source"
              description="Load a local .glb/.danim file or restore the default UEFN Mannequin."
            >
              <div style={{ display: 'flex', gap: 4, width: '100%' }}>
                <button
                  type="button"
                  className="dojo-btn compact"
                  style={{ flex: 1 }}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <IconUpload size={11} />
                  <span>Load</span>
                </button>
                <RichTooltip simpleText="Reset to Mannequin">
                  <button
                    type="button"
                    className="dojo-icon-btn sm"
                    onClick={() => void handleResetToMannequin()}
                  >
                    <IconReset size={11} />
                  </button>
                </RichTooltip>
              </div>
            </PropertyRow>
          </PropertyCategory>

          <PropertyCategory title="Animation">
            <PropertyRow
              label="Graph Mode"
              fieldPath="animPlayer.mode"
              description="Switch between BlendSpace locomotion, PoseSearch Motion Matching, or manual clip inspection."
              defaultValueText="Motion"
            >
              <SegmentedControl
                value={snap.animMode}
                options={[
                  { value: 'locomotion', label: 'BlendSpace' },
                  { value: 'motion_matching', label: 'Motion' },
                  { value: 'manual_clip', label: 'Clip' },
                ]}
                onChange={(mode) => engine.setAnimMode(mode)}
              />
            </PropertyRow>

            <PropertyRow
              label="State"
              fieldPath="animPlayer.activeState"
              description="Active animation state, pose match, or clip."
              readonly
            >
              <TelemetryValue value={snap.activeStateLabel} tone="blue" />
            </PropertyRow>

            {snap.animMode === 'locomotion' && (
              <PropertyRow
                label="Montage"
                description="Trigger the Root-Motion melee attack montage."
                shortcut="F / LMB"
              >
                <button
                  type="button"
                  className="dojo-btn accent compact"
                  style={{ width: '100%' }}
                  onClick={() => engine.triggerAttackMontage()}
                >
                  <IconBolt size={11} />
                  <span>Trigger Attack</span>
                </button>
              </PropertyRow>
            )}

            {snap.animMode === 'motion_matching' && (
              <>
                <PropertyRow
                  label="Source"
                  fieldPath="motionMatching.source"
                  description="Active Motion Matching Chooser (.dchooser.json) or Pose Search Database (.dmm.json)."
                >
                  <div style={{ display: 'flex', gap: 3, width: '100%' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <ObjectPicker
                        kind={
                          snap.motionMatching.sourceKind === 'chooser'
                            ? 'motion_chooser'
                            : 'motion_db'
                        }
                        value={
                          snap.motionMatching.sourcePath ||
                          snap.motionMatching.databasePath
                        }
                        options={motionSourceOptions}
                        placeholder="Select Chooser / Database"
                        onChange={(v) => void handleSelectMotionDb(v)}
                        onLocate={
                          snap.motionMatching.sourcePath ||
                          snap.motionMatching.databasePath
                            ? () => {
                                const targetPath =
                                  snap.motionMatching.sourcePath ||
                                  snap.motionMatching.databasePath;
                                const found = motionSourceByPath.get(targetPath);
                                if (found) onOpenAsset(found);
                              }
                            : undefined
                        }
                      />
                    </div>
                    <RichTooltip simpleText="Reload & Rebuild Motion Source">
                      <button
                        type="button"
                        className="dojo-icon-btn sm"
                        disabled={
                          loadingDb ||
                          !(
                            snap.motionMatching.sourcePath ||
                            snap.motionMatching.databasePath
                          )
                        }
                        onClick={() =>
                          void handleSelectMotionDb(
                            snap.motionMatching.sourcePath ||
                              snap.motionMatching.databasePath,
                          )
                        }
                      >
                        <IconRefresh size={11} />
                      </button>
                    </RichTooltip>
                  </div>
                </PropertyRow>

                <PropertyRow
                  label="Stance"
                  fieldPath="character.stance"
                  description="Standing vs Crouching movement stance (Hold Ctrl=Crouch, C=Toggle Crouch, Alt=Walk, WASD=Run, Shift=Sprint, Space=Jump)."
                  shortcut="Ctrl / C"
                >
                  <SegmentedControl
                    value={
                      snap.motionMatching.motionContext?.stance ?? 'stand'
                    }
                    options={[
                      { value: 'stand', label: 'Stand' },
                      { value: 'crouch', label: 'Crouch' },
                    ]}
                    onChange={(v) => engine.setCrouching(v === 'crouch')}
                  />
                </PropertyRow>

                <PropertyRow
                  label="Rotation Mode"
                  fieldPath="character.rotationMode"
                  description="Orient rotates character toward movement direction; Target Lock (Strafe) keeps character facing camera forward for 8-way strafing. Hold RMB in Viewport to temporarily enter Target Lock."
                  defaultValueText="Orient"
                  shortcut="Hold RMB / T"
                  isModified={snap.rotationMode === 'strafe'}
                  onReset={() => engine.setRotationMode('orient_to_movement')}
                >
                  <SegmentedControl
                    value={snap.rotationMode}
                    options={[
                      { value: 'orient_to_movement', label: 'Orient' },
                      { value: 'strafe', label: 'Target Lock' },
                    ]}
                    onChange={(m) => engine.setRotationMode(m)}
                  />
                </PropertyRow>

                <PropertyRow
                  label="Drive Mode"
                  fieldPath="motionMatching.driveMode"
                  description="Steered RM keeps animation speed rhythm with continuous direction smoothing; Pure RM applies raw clip delta; Physics CMC drives capsule via kinematic physics."
                  defaultValueText="Steered RM"
                >
                  <SegmentedControl
                    value={snap.motionMatching.driveMode}
                    options={[
                      { value: 'steered_root_motion', label: 'Steered RM' },
                      { value: 'raw_root_motion', label: 'Pure RM' },
                      { value: 'kinematic_cmc', label: 'CMC' },
                    ]}
                    onChange={(m) =>
                      engine.setMotionMatchingOverrides({ driveMode: m })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Search Mode"
                  fieldPath="motionMatching.searchMode"
                  description="PCA KD-Tree accelerates kNN search in reduced subspace; Brute Force evaluates every pose."
                  defaultValueText="PCA KD-Tree"
                >
                  <SegmentedControl
                    value={snap.motionMatching.searchMode}
                    options={[
                      { value: 'pca_kdtree', label: 'PCA KD-Tree' },
                      { value: 'brute_force', label: 'Brute Force' },
                    ]}
                    onChange={(m) =>
                      engine.setMotionMatchingOverrides({ searchMode: m })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Blend Mode"
                  fieldPath="motionMatching.blendMode"
                  description="Inertialization decays velocity/pose residuals with single-pose evaluation; Crossfade blends snapshots."
                  defaultValueText="Inertial"
                >
                  <SegmentedControl
                    value={snap.motionMatching.blendMode}
                    options={[
                      { value: 'inertialization', label: 'Inertial' },
                      { value: 'crossfade', label: 'Crossfade' },
                    ]}
                    onChange={(m) =>
                      engine.setMotionMatchingOverrides({
                        useInertialization: m === 'inertialization',
                      })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Blend Time"
                  fieldPath="motionMatching.blendTime"
                  description="Duration of transition smoothing on pose jump (seconds)."
                  defaultValueText="0.20 s"
                >
                  <SpinBox
                    value={snap.motionMatching.blendTime}
                    min={0.02}
                    max={0.6}
                    step={0.01}
                    precision={2}
                    unit="s"
                    onChange={(v) =>
                      engine.setMotionMatchingOverrides({ blendTime: v })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Continuing Bias"
                  fieldPath="motionMatching.continuingPoseCostBias"
                  description="Cost bias applied to the continuing pose (negative favors staying on current animation)."
                  defaultValueText="-0.010"
                >
                  <SpinBox
                    value={snap.motionMatching.continuingPoseCostBias}
                    min={-0.5}
                    max={0.5}
                    step={0.005}
                    precision={3}
                    onChange={(v) =>
                      engine.setMotionMatchingOverrides({
                        continuingPoseCostBias: v,
                      })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Rate Warping"
                  fieldPath="motionMatching.enablePlayRateWarping"
                  description="Dynamically scales playback rate by query-to-pose trajectory speed ratio."
                  defaultValueText="True"
                >
                  <BoolToggle
                    checked={snap.motionMatching.enablePlayRateWarping}
                    onChange={(v) =>
                      engine.setMotionMatchingOverrides({
                        enablePlayRateWarping: v,
                      })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Search Throttle"
                  fieldPath="motionMatching.searchThrottleTime"
                  description="Minimum interval between full database searches (0 = every frame)."
                  defaultValueText="0.00 s"
                >
                  <SpinBox
                    value={snap.motionMatching.searchThrottleTime}
                    min={0}
                    max={0.25}
                    step={0.01}
                    precision={2}
                    unit="s"
                    onChange={(v) =>
                      engine.setMotionMatchingOverrides({
                        searchThrottleTime: v,
                      })
                    }
                  />
                </PropertyRow>
              </>
            )}

            {snap.animMode === 'manual_clip' && (
              <PropertyRow
                label="Time"
                fieldPath="animPlayer.currentTime"
                description="Scrub playback position of the active clip."
              >
                <SpinBox
                  value={snap.currentTime}
                  min={0}
                  max={Math.max(0.01, snap.duration)}
                  step={0.005}
                  precision={2}
                  unit="s"
                  onChange={(v) => engine.seekManualClip(v)}
                />
              </PropertyRow>
            )}
          </PropertyCategory>

          <PropertyCategory title="Motion & IK">
            <PropertyRow
              label="Anim Blueprint"
              fieldPath="animBlueprint.assetPath"
              description="Active programmable animation pipeline (.dabp.json) driving pre-physics evaluation and post-physics Foot Lock / IK."
            >
              <ObjectPicker
                kind="anim_blueprint"
                value={snap.animBlueprint.assetPath}
                options={blueprintOptions}
                placeholder={snap.animBlueprint.name || 'Built-in Pipeline'}
                onChange={(v) => void handleSelectBlueprint(v)}
                onLocate={
                  snap.animBlueprint.assetPath
                    ? () => {
                        const found = blueprintEntryByPath.get(
                          snap.animBlueprint.assetPath,
                        );
                        if (found) onOpenAsset(found);
                      }
                    : undefined
                }
              />
            </PropertyRow>

            <PropertyRow
              label="Root Motion"
              fieldPath="extractRootMotion"
              description="Extract root bone displacement to drive character movement."
              defaultValueText="True"
              isModified={!snap.extractRootMotion}
              onReset={() => engine.setExtractRootMotion(true)}
            >
              <BoolToggle
                checked={snap.extractRootMotion}
                onChange={(v) => engine.setExtractRootMotion(v)}
              />
            </PropertyRow>

            {!snap.extractRootMotion && (
              <PropertyRow
                label="Lock In Place"
                fieldPath="lockInPlace"
                description="Zero out root bone translation when Root Motion extraction is disabled."
                defaultValueText="False"
                indent={1}
                isModified={snap.lockInPlaceWhenNoExtract}
                onReset={() => engine.setLockInPlaceWhenNoExtract(false)}
              >
                <BoolToggle
                  checked={snap.lockInPlaceWhenNoExtract}
                  onChange={(v) => engine.setLockInPlaceWhenNoExtract(v)}
                />
              </PropertyRow>
            )}

            <PropertyRow
              label="Foot IK"
              fieldPath="enableFootIK"
              description="Two-bone ground adaptation IK for slopes and stairs."
              defaultValueText="True"
              isModified={!snap.enableFootIK}
              onReset={() => engine.setEnableFootIK(true)}
            >
              <BoolToggle
                checked={snap.enableFootIK}
                onChange={(v) => engine.setEnableFootIK(v)}
              />
            </PropertyRow>

            <PropertyRow
              label="Foot Locking"
              fieldPath="enableFootLock"
              description="World-space stance foot locking via FootLockNode (eliminates sliding across Steered RM / Pure RM / CMC)."
              defaultValueText="True"
              isModified={!snap.enableFootLock}
              onReset={() => engine.setEnableFootLock(true)}
            >
              <BoolToggle
                checked={snap.enableFootLock}
                onChange={(v) => engine.setEnableFootLock(v)}
              />
            </PropertyRow>

            {snap.enableFootLock && snap.animBlueprint.footLockNodeId && (
              <>
                <PropertyRow
                  label="Lock Mode"
                  fieldPath="footLock.mode"
                  description="Pivot Ball locks ball_l/r for natural heel lift; Pos+Rot pins world orientation; Pos Only pins ankle XZ."
                  defaultValueText="Pivot Ball"
                  indent={1}
                >
                  <SegmentedControl
                    value={snap.animBlueprint.footLockParams.mode}
                    options={[
                      { value: 'pivot_ball', label: 'Pivot Ball' },
                      { value: 'lock_pos_rot', label: 'Pos+Rot' },
                      { value: 'lock_pos_only', label: 'Pos Only' },
                    ]}
                    onChange={(mode) => engine.setFootLockParams({ mode })}
                  />
                </PropertyRow>

                <PropertyRow
                  label="Signal Source"
                  fieldPath="footLock.signalSource"
                  description="Auto reads contact_l/r curves when present and falls back to foot height + speed kinematics."
                  defaultValueText="Auto"
                  indent={1}
                >
                  <SegmentedControl
                    value={snap.animBlueprint.footLockParams.signalSource}
                    options={[
                      { value: 'auto', label: 'Auto' },
                      { value: 'curve', label: 'Curve' },
                      { value: 'kinematic', label: 'Kinematic' },
                    ]}
                    onChange={(signalSource) =>
                      engine.setFootLockParams({ signalSource })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Unplant Radius"
                  fieldPath="footLock.unplantRadius"
                  description="Maximum horizontal deviation from FK foot before safety unlock triggers."
                  defaultValueText="0.38 m"
                  indent={1}
                >
                  <SpinBox
                    value={snap.animBlueprint.footLockParams.unplantRadius}
                    min={0.1}
                    max={0.85}
                    step={0.02}
                    precision={2}
                    unit="m"
                    onChange={(unplantRadius) =>
                      engine.setFootLockParams({ unplantRadius })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Unplant Angle"
                  fieldPath="footLock.unplantAngleDeg"
                  description="Maximum yaw/rotation deviation in Pos+Rot mode before safety unlock triggers."
                  defaultValueText="45 deg"
                  indent={1}
                >
                  <SpinBox
                    value={snap.animBlueprint.footLockParams.unplantAngleDeg}
                    min={10}
                    max={120}
                    step={5}
                    precision={0}
                    unit="°"
                    onChange={(unplantAngleDeg) =>
                      engine.setFootLockParams({ unplantAngleDeg })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Release Time"
                  fieldPath="footLock.releaseDuration"
                  description="Critically damped spring decay duration when releasing a locked foot back to FK (C1 velocity-continuous)."
                  defaultValueText="0.12 s"
                  indent={1}
                >
                  <SpinBox
                    value={snap.animBlueprint.footLockParams.releaseDuration}
                    min={0.02}
                    max={0.3}
                    step={0.01}
                    precision={2}
                    unit="s"
                    onChange={(releaseDuration) =>
                      engine.setFootLockParams({ releaseDuration })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Debug Anchors"
                  fieldPath="debugFlags.showFootLockDebug"
                  description="Draw world lock anchor rings and FK-to-lock pull lines in the 3D viewport."
                  defaultValueText="False"
                  indent={1}
                >
                  <BoolToggle
                    checked={snap.debugFlags.showFootLockDebug}
                    onChange={(showFootLockDebug) =>
                      engine.setDebugFlags({ showFootLockDebug })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Foot State"
                  description="Real-time Left / Right foot lock state, contact curve value, and pull offset."
                  readonly
                  indent={1}
                >
                  <div
                    style={{
                      display: 'flex',
                      gap: 4,
                      alignItems: 'center',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span
                      className={`dojo-pill-badge ${
                        snap.animBlueprint.leftFoot.state === 'locked'
                          ? 'green'
                          : snap.animBlueprint.leftFoot.state === 'releasing'
                            ? 'orange'
                            : ''
                      }`}
                    >
                      L:{snap.animBlueprint.leftFoot.state.toUpperCase()} (
                      {snap.animBlueprint.leftFoot.contactValue.toFixed(2)})
                    </span>
                    <span
                      className={`dojo-pill-badge ${
                        snap.animBlueprint.rightFoot.state === 'locked'
                          ? 'green'
                          : snap.animBlueprint.rightFoot.state === 'releasing'
                            ? 'orange'
                            : ''
                      }`}
                    >
                      R:{snap.animBlueprint.rightFoot.state.toUpperCase()} (
                      {snap.animBlueprint.rightFoot.contactValue.toFixed(2)})
                    </span>
                  </div>
                </PropertyRow>
              </>
            )}
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedNode === 'shading') {
      const s = snap.lfpStyle;
      const d = DEFAULT_LFP_STYLE_SETTINGS;
      return (
        <PropertyInspector>
          <PropertyCategory
            title="Surface Shading"
            actions={
              <RichTooltip simpleText="Reset Shading Defaults">
                <button
                  type="button"
                  className="dojo-icon-btn sm"
                  onClick={() => engine.resetLFPStyleSettings()}
                >
                  <IconReset size={11} />
                </button>
              </RichTooltip>
            }
            advanced={
              s.enabled ? (
                <>
                  <PropertyRow
                    label="Specular"
                    fieldPath="lfpStyle.specular"
                    description="Stylized specular highlight intensity offset."
                    defaultValueText={d.specular.toFixed(2)}
                    isModified={Math.abs(s.specular - d.specular) > 0.001}
                    onReset={() =>
                      engine.setLFPStyleSettings({ specular: d.specular })
                    }
                  >
                    <SpinBox
                      value={s.specular}
                      min={0}
                      max={1}
                      step={0.01}
                      precision={2}
                      onChange={(v) =>
                        engine.setLFPStyleSettings({ specular: v })
                      }
                    />
                  </PropertyRow>

                  <PropertyRow
                    label="Subsurface Tint"
                    fieldPath="lfpStyle.subsurfaceTintStrength"
                    description="Dark-side ambient tint contribution."
                    defaultValueText={d.subsurfaceTintStrength.toFixed(2)}
                    isModified={
                      Math.abs(
                        s.subsurfaceTintStrength - d.subsurfaceTintStrength,
                      ) > 0.001
                    }
                    onReset={() =>
                      engine.setLFPStyleSettings({
                        subsurfaceTintStrength: d.subsurfaceTintStrength,
                      })
                    }
                  >
                    <SpinBox
                      value={s.subsurfaceTintStrength}
                      min={0}
                      max={1}
                      step={0.01}
                      precision={2}
                      onChange={(v) =>
                        engine.setLFPStyleSettings({
                          subsurfaceTintStrength: v,
                        })
                      }
                    />
                  </PropertyRow>
                </>
              ) : undefined
            }
          >
            <PropertyRow
              label="Pipeline"
              fieldPath="lfpStyle.enabled"
              description="Toggle between LFPStyle stylized cel shading and standard PBR."
              defaultValueText="Stylized"
              isModified={s.enabled !== d.enabled}
              onReset={() => engine.setLFPStyleSettings({ enabled: d.enabled })}
            >
              <SegmentedControl
                value={s.enabled ? 'stylized' : 'pbr'}
                options={[
                  { value: 'stylized', label: 'Stylized' },
                  { value: 'pbr', label: 'PBR' },
                ]}
                onChange={(v) =>
                  engine.setLFPStyleSettings({ enabled: v === 'stylized' })
                }
              />
            </PropertyRow>

            {s.enabled && (
              <>
                <PropertyRow
                  label="Shadow Offset"
                  fieldPath="lfpStyle.customData0"
                  description="Shifts the lit/shadow terminator boundary [0..1]."
                  defaultValueText={d.customData0.toFixed(2)}
                  isModified={Math.abs(s.customData0 - d.customData0) > 0.001}
                  onReset={() =>
                    engine.setLFPStyleSettings({ customData0: d.customData0 })
                  }
                >
                  <SpinBox
                    value={s.customData0}
                    min={0}
                    max={1}
                    step={0.01}
                    precision={2}
                    onChange={(v) =>
                      engine.setLFPStyleSettings({ customData0: v })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Roughness"
                  fieldPath="lfpStyle.roughnessOverride"
                  description="Controls terminator softness; 0.5 produces a hard cel cut, > 0.5 widens the transition."
                  defaultValueText="Material (0.60)"
                  isModified={s.roughnessOverride >= 0}
                  onReset={() =>
                    engine.setLFPStyleSettings({ roughnessOverride: -1 })
                  }
                >
                  <SpinBox
                    value={s.roughnessOverride < 0 ? 0.6 : s.roughnessOverride}
                    min={0.48}
                    max={1.0}
                    step={0.01}
                    precision={2}
                    onChange={(v) =>
                      engine.setLFPStyleSettings({ roughnessOverride: v })
                    }
                  />
                </PropertyRow>

                <PropertyRow
                  label="Shadow Feather"
                  fieldPath="lfpStyle.shadowFeather"
                  description="Cast shadow edge penumbra width (0 = crisp toon shadow edge)."
                  defaultValueText={d.shadowFeather.toFixed(3)}
                  isModified={
                    Math.abs(s.shadowFeather - d.shadowFeather) > 0.0005
                  }
                  onReset={() =>
                    engine.setLFPStyleSettings({
                      shadowFeather: d.shadowFeather,
                    })
                  }
                >
                  <SpinBox
                    value={s.shadowFeather}
                    min={0}
                    max={0.45}
                    step={0.005}
                    precision={3}
                    onChange={(v) =>
                      engine.setLFPStyleSettings({ shadowFeather: v })
                    }
                  />
                </PropertyRow>
              </>
            )}
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    if (selectedNode === 'lightning') {
      return (
        <PropertyInspector>
          <PropertyCategory title="Lightning VFX">
            <PropertyRow
              label="Enabled"
              fieldPath="lightning.enabled"
              description="Toggle procedural multi-arc lightning showcase."
              defaultValueText="True"
              isModified={!snap.lightningEnabled}
              onReset={() => engine.setLightningEnabled(true)}
            >
              <BoolToggle
                checked={snap.lightningEnabled}
                onChange={(v) => engine.setLightningEnabled(v)}
              />
            </PropertyRow>

            <PropertyRow
              label="Intensity"
              fieldPath="lightning.intensity"
              description="HDR emissive brightness multiplier for lightning arcs."
              defaultValueText="1.00x"
              isModified={Math.abs(snap.lightningIntensity - 1.0) > 0.01}
              onReset={() => engine.setLightningIntensity(1.0)}
            >
              <SpinBox
                value={snap.lightningIntensity}
                min={0.3}
                max={2.0}
                step={0.05}
                precision={2}
                unit="x"
                onChange={(v) => engine.setLightningIntensity(v)}
              />
            </PropertyRow>

            <PropertyRow
              label="Surge"
              description="Fire a synchronized high-voltage arc discharge across all pylons."
            >
              <button
                type="button"
                className="dojo-btn accent compact"
                style={{ width: '100%' }}
                onClick={() => engine.triggerLightningSurge()}
              >
                <IconSparkles size={11} />
                <span>Trigger Surge</span>
              </button>
            </PropertyRow>
          </PropertyCategory>
        </PropertyInspector>
      );
    }

    return (
      <PropertyInspector>
        <PropertyCategory title="World & Character State">
          <PropertyRow
            label="Position"
            fieldPath="character.position"
            description="World space coordinates in meters."
            readonly
          >
            <TelemetryValue
              value={`${snap.position[0]}, ${snap.position[1]}, ${snap.position[2]}`}
            />
          </PropertyRow>

          <PropertyRow
            label="Grounded"
            fieldPath="character.isGrounded"
            description="Ground contact state of the character controller."
            readonly
          >
            <TelemetryValue
              value={snap.isGrounded ? 'True' : 'False'}
              tone={snap.isGrounded ? 'green' : 'yellow'}
              dot={snap.isGrounded ? 'green' : 'yellow'}
            />
          </PropertyRow>

          <PropertyRow
            label="Origin"
            description="Teleport the character back to world origin (0, 0, 0)."
          >
            <button
              type="button"
              className="dojo-btn compact"
              style={{ width: '100%' }}
              onClick={() => engine.resetCharacterPosition()}
            >
              Reset Position
            </button>
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [
    selectedNode,
    snap,
    engine,
    modelEntryByPath,
    modelOptions,
    handleSelectModel,
    handleResetToMannequin,
    motionSourceByPath,
    motionSourceOptions,
    blueprintEntryByPath,
    blueprintOptions,
    handleSelectBlueprint,
    loadingDb,
    handleSelectMotionDb,
    onOpenAsset,
  ]);

  const renderMotionDebuggerPanel = useCallback(() => {
    const mm = snap.motionMatching;
    const ctx = mm.motionContext;
    const maxChCost = Math.max(1e-4, ...mm.channelCosts.map((c) => c.cost));
    return (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Match Status">
          <PropertyRow label="Source" readonly>
            <TelemetryValue
              value={mm.databaseName}
              tone={mm.sourceKind === 'chooser' ? 'blue' : 'green'}
            />
          </PropertyRow>
          {mm.sourceKind === 'chooser' && (
            <>
              <PropertyRow label="Winner Bucket" readonly>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  <TelemetryValue
                    value={mm.winningDatabaseName}
                    tone="green"
                  />
                  {mm.winningDatabaseTags.map((tag) => (
                    <span key={tag} className="dojo-pill-badge orange">
                      {tag}
                    </span>
                  ))}
                </div>
              </PropertyRow>
              <PropertyRow label="Interrupt Mode" readonly>
                <TelemetryValue
                  value={
                    mm.interruptMode === 'interrupt_on_database_change'
                      ? 'InterruptOnDBChange'
                      : 'DoNotInterrupt'
                  }
                  tone={
                    mm.interruptMode === 'interrupt_on_database_change'
                      ? 'orange'
                      : 'muted'
                  }
                />
              </PropertyRow>
            </>
          )}
          <PropertyRow label="Active Clip" readonly>
            <TelemetryValue
              value={
                mm.active
                  ? `${mm.currentClipName} @ ${mm.currentTime.toFixed(2)}s`
                  : 'Inactive'
              }
              tone={mm.active ? 'blue' : 'muted'}
            />
          </PropertyRow>
          <PropertyRow label="Pose Index" readonly>
            <TelemetryValue
              value={
                mm.currentPoseIdx >= 0
                  ? `#${mm.currentPoseIdx} (${mm.isContinuingPose ? 'Continuing' : 'Jumped'})`
                  : '-'
              }
              tone={mm.isContinuingPose ? 'green' : 'orange'}
              dot={mm.isContinuingPose ? 'green' : 'orange'}
            />
          </PropertyRow>
          <PropertyRow label="Total Cost" readonly>
            <TelemetryValue
              value={`${mm.totalCost.toFixed(4)} (dissim ${mm.dissimilarityCost.toFixed(4)})`}
            />
          </PropertyRow>
          <PropertyRow label="Play Rate" readonly>
            <TelemetryValue value={`${mm.wantedPlayRate.toFixed(2)}x`} />
          </PropertyRow>
          <PropertyRow label="Search Latency" readonly>
            <TelemetryValue
              value={`${mm.searchTimeMs.toFixed(3)} ms · ${mm.candidatesEvaluated} evals`}
              tone="blue"
            />
          </PropertyRow>
          <PropertyRow label="Index" readonly>
            <TelemetryValue
              value={`${mm.totalPoses} poses · ${mm.cardinality}D · PCA ${(mm.pcaExplainedVariance * 100).toFixed(1)}%`}
              tone="muted"
            />
          </PropertyRow>
          <PropertyRow label="Transitions" readonly>
            <TelemetryValue
              value={`${mm.jumpCount} jumps · blend ${mm.blendRemaining.toFixed(2)}s`}
            />
          </PropertyRow>
        </PropertyCategory>

        {ctx && (
          <PropertyCategory
            title={`Chooser Context & Active Buckets (${mm.activeCandidateDatabases.length})`}
          >
            <div className="dojo-mm-ctx-badges">
              <span className={`dojo-pill-badge ${ctx.movementMode === 'in_air' ? 'orange' : 'blue'}`}>
                {ctx.movementMode === 'in_air' ? 'InAir' : 'OnGround'}
              </span>
              <span className={`dojo-pill-badge ${ctx.stance === 'crouch' ? 'orange' : ''}`}>
                {ctx.stance === 'crouch' ? 'Crouch' : 'Stand'}
              </span>
              <span className={`dojo-pill-badge ${ctx.movementState === 'moving' ? 'green' : ''}`}>
                {ctx.movementState === 'moving' ? 'Moving' : 'Idle'}
              </span>
              <span className="dojo-pill-badge blue">
                {ctx.gait.toUpperCase()}
              </span>
              <span className="dojo-pill-badge">
                {ctx.speed2D.toFixed(2)} m/s
              </span>
              {snap.rotationMode === 'strafe' && (
                <span className="dojo-pill-badge blue">Target Lock</span>
              )}
              {ctx.isStarting && (
                <span className="dojo-pill-badge orange">Starting</span>
              )}
              {ctx.isPivoting && (
                <span className="dojo-pill-badge orange">Pivoting</span>
              )}
              {ctx.justLandedLight && (
                <span className="dojo-pill-badge green">Land Light</span>
              )}
              {ctx.justLandedHeavy && (
                <span className="dojo-pill-badge orange">Land Heavy</span>
              )}
            </div>
            {mm.activeCandidateDatabases.length > 0 && (
              <div className="dojo-mm-bucket-list">
                {mm.activeCandidateDatabases.map((dbName) => {
                  const isWin = dbName === mm.winningDatabaseName;
                  return (
                    <span
                      key={dbName}
                      className={`dojo-mm-bucket-chip ${isWin ? 'winner' : ''}`}
                    >
                      {dbName}
                    </span>
                  );
                })}
              </div>
            )}
          </PropertyCategory>
        )}

        <PropertyCategory
          title={`Channel Cost Breakdown (${mm.channelCosts.length})`}
        >
          {mm.channelCosts.length === 0 ? (
            <div className="dojo-inspector-empty">
              Switch Graph Mode to Motion to inspect channel costs
            </div>
          ) : (
            <div className="dojo-mm-cost-list">
              {mm.channelCosts.map((ch) => {
                const pct = Math.min(100, (ch.cost / maxChCost) * 100);
                const hex = `#${ch.colorHex.toString(16).padStart(6, '0')}`;
                return (
                  <div key={ch.channelIndex} className="dojo-mm-cost-row">
                    <div className="dojo-mm-cost-head">
                      <span className="dojo-mm-cost-label">
                        <span
                          className="dojo-mm-color-dot"
                          style={{ background: hex }}
                        />
                        {ch.label}
                      </span>
                      <span className="dojo-mono">{ch.cost.toFixed(4)}</span>
                    </div>
                    <div className="dojo-mm-cost-bar-bg">
                      <div
                        className="dojo-mm-cost-bar-fill"
                        style={{ width: `${pct}%`, background: hex }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </PropertyCategory>

        <PropertyCategory
          title={`Recent Jumps (${mm.recentTransitions.length})`}
          defaultOpen={false}
        >
          {mm.recentTransitions.length === 0 ? (
            <div className="dojo-inspector-empty">No pose jumps yet</div>
          ) : (
            <div className="dojo-mm-jump-list">
              {mm.recentTransitions.slice(0, 12).map((tr) => (
                <div key={tr.id} className="dojo-mm-jump-row">
                  <span className="dojo-mm-jump-clip">
                    {tr.toDatabase && mm.sourceKind === 'chooser' && (
                      <span className="dojo-pill-badge" style={{ marginRight: 4 }}>
                        {tr.toDatabase}
                      </span>
                    )}
                    {tr.toClip}{' '}
                    <span className="dojo-mono">@{tr.toTime.toFixed(2)}s</span>
                  </span>
                  <span className="dojo-mm-jump-meta dojo-mono">
                    #{tr.poseIdx} · {tr.totalCost.toFixed(3)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </PropertyCategory>
      </PropertyInspector>
    );
  }, [snap.motionMatching, snap.rotationMode]);

  const renderClipsPanel = useCallback(
    () => (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-scroll">
          {snap.clips.map((c) => {
            const selected =
              snap.animMode === 'manual_clip' && snap.manualClipName === c.name;
            return (
              <button
                key={c.name}
                type="button"
                className={`dojo-list-item ${selected ? 'selected' : ''}`}
                onClick={() => {
                  engine.setAnimMode('manual_clip');
                  engine.setManualClip(c.name);
                }}
              >
                <span className="dojo-list-item-main">
                  <IconFilm size={12} />
                  <span>{c.name}</span>
                </span>
                <span className="dojo-list-item-meta">
                  {c.hasRootMotion && (
                    <span className="dojo-pill-badge orange">RM</span>
                  )}
                  <span>{c.duration}s</span>
                </span>
              </button>
            );
          })}
          {snap.clips.length === 0 && (
            <div className="dojo-inspector-empty">No clips loaded</div>
          )}
        </div>
      </div>
    ),
    [snap.clips, snap.animMode, snap.manualClipName, engine],
  );

  const renderSkeletonPanel = useCallback(
    () => (
      <div className="dojo-panel-surface">
        <div className="dojo-panel-toolbar">
          <div className="dojo-inspector-search">
            <IconSearch size={12} />
            <input
              type="text"
              placeholder={`Filter ${snap.boneCount} bones...`}
              value={boneQuery}
              onChange={(e) => setBoneQuery(e.target.value)}
            />
          </div>
        </div>
        <div className="dojo-panel-scroll">
          {filteredBones.map((b) => (
            <div
              key={b.index}
              className="dojo-list-item"
              style={{ paddingLeft: 8 + Math.min(b.depth, 10) * 10, height: 22 }}
            >
              <span className="dojo-list-item-main">
                <IconBone size={11} />
                <span className="dojo-mono" style={{ fontSize: 10.5 }}>
                  {b.name}
                </span>
              </span>
              <span className="dojo-list-item-meta">#{b.index}</span>
            </div>
          ))}
        </div>
      </div>
    ),
    [filteredBones, snap.boneCount, boneQuery],
  );

  const renderTelemetryPanel = useCallback(
    () => (
      <PropertyInspector searchable={false}>
        <PropertyCategory title="Performance">
          <PropertyRow label="Frame Rate" readonly>
            <TelemetryValue value={`${snap.fps} FPS`} tone="blue" />
          </PropertyRow>
          <PropertyRow label="Frame Time" readonly>
            <TelemetryValue value={`${snap.frameTimeMs.toFixed(1)} ms`} />
          </PropertyRow>
        </PropertyCategory>

        <PropertyCategory title="Motion">
          <PropertyRow label="RM Speed" readonly>
            <TelemetryValue
              value={`${snap.lastRootMotionSpeed.toFixed(2)} m/s`}
              tone="orange"
            />
          </PropertyRow>
          <PropertyRow label="Speed" readonly>
            <TelemetryValue value={`${snap.speedHorizontal.toFixed(2)} m/s`} />
          </PropertyRow>
          <PropertyRow label="Position" readonly>
            <TelemetryValue
              value={`${snap.position[0]}, ${snap.position[1]}, ${snap.position[2]}`}
            />
          </PropertyRow>
          <PropertyRow label="Grounded" readonly>
            <TelemetryValue
              value={snap.isGrounded ? 'True' : 'False'}
              tone={snap.isGrounded ? 'green' : 'yellow'}
              dot={snap.isGrounded ? 'green' : 'yellow'}
            />
          </PropertyRow>
        </PropertyCategory>
      </PropertyInspector>
    ),
    [snap],
  );

  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: 'outliner',
        title: 'Outliner',
        icon: <IconOutliner size={12} />,
        defaultSidebarSide: 'right',
        render: renderOutliner,
      },
      {
        id: 'viewport',
        title: 'Viewport',
        icon: <IconCube size={12} />,
        closable: false,
        minimizable: false,
        render: () => (
          <ViewportPanel
            engine={engine}
            snap={snap}
            mode="playground"
            extraLeftControls={
              <RichTooltip
                simpleText={
                  snap.rotationMode === 'strafe'
                    ? 'Target Lock ON — character faces camera forward (Hold RMB / T)'
                    : 'Target Lock OFF — orient to movement (Hold RMB / T)'
                }
              >
                <button
                  type="button"
                  className={`dojo-viewport-pill-btn ${snap.rotationMode === 'strafe' ? 'active' : ''}`}
                  onClick={() => engine.toggleRotationMode()}
                >
                  <IconSocket size={13} />
                  <span>
                    {snap.rotationMode === 'strafe'
                      ? 'Target Lock'
                      : 'Free Look'}
                  </span>
                </button>
              </RichTooltip>
            }
          />
        ),
      },
      {
        id: 'details',
        title: 'Details',
        icon: <IconSliders size={12} />,
        defaultSidebarSide: 'right',
        render: renderDetails,
      },
      {
        id: 'motion_debugger',
        title: 'Motion Match',
        icon: <IconCompass size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderMotionDebuggerPanel,
      },
      {
        id: 'clips',
        title: 'Clips',
        icon: <IconFilm size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderClipsPanel,
      },
      {
        id: 'skeleton',
        title: 'Skeleton',
        icon: <IconBone size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderSkeletonPanel,
      },
      {
        id: 'telemetry',
        title: 'Telemetry',
        icon: <IconActivity size={12} />,
        defaultSidebarSide: 'right',
        defaultMinimized: true,
        render: renderTelemetryPanel,
      },
      {
        id: 'content_browser',
        title: 'Content Browser',
        icon: <IconFolder size={12} />,
        defaultSidebarSide: 'left',
        render: renderContentBrowser,
      },
    ],
    [
      engine,
      snap,
      renderOutliner,
      renderDetails,
      renderMotionDebuggerPanel,
      renderClipsPanel,
      renderSkeletonPanel,
      renderTelemetryPanel,
      renderContentBrowser,
    ],
  );

  const buildDefaultLayout = useCallback((api: DockviewApi) => {
    const vp = api.addPanel({
      id: 'viewport',
      component: 'slot',
      title: 'Viewport',
    });
    const outliner = api.addPanel({
      id: 'outliner',
      component: 'slot',
      title: 'Outliner',
      position: { referencePanel: vp, direction: 'right' },
      initialWidth: 380,
    });
    api.addPanel({
      id: 'content_browser',
      component: 'slot',
      title: 'Content Browser',
      position: { referencePanel: vp, direction: 'below' },
      initialHeight: 270,
    });
    api.addPanel({
      id: 'details',
      component: 'slot',
      title: 'Details',
      position: { referencePanel: outliner, direction: 'below' },
    });
  }, []);

  return (
    <>
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey="playground"
        panels={panels}
        buildDefaultLayout={buildDefaultLayout}
        onLayoutStateChange={onDockStateChange}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".glb,.gltf,.danim,.json"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void engine.importFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />
    </>
  );
}
