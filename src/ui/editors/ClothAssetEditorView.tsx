import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DockviewApi } from "dockview-react";
import type { DojoCharacterAsset } from "../../engine/DojoEngine";
import type { DojoAnimClip } from "../../engine/anim/AnimClip";
import { dojoAssetManager } from "../../engine/assets/DojoAssetManager";
import {
  type BodyCollider,
  type ClothDocument,
  type ClothSurface,
  type PhysicsAsset,
  validateClothDocument,
  validateClothSurface,
  validatePhysicsAsset,
} from "../../engine/assets/ClothAsset";
import {
  DojoDockWorkspace,
  type DockPanelDef,
} from "../dock/DojoDockWorkspace";
import {
  ObjectPicker,
  PropertyCategory,
  PropertyInspector,
  PropertyRow,
  SpinBox,
  Vec3Input,
} from "../inspector";
import { VirtualList } from "../primitives/VirtualList";
import { ViewportPanel } from "../viewport/ViewportPanel";
import { EditorToolbar, EditorWorkspaceLayout } from "./EditorToolbar";
import { jsonRenameDraft, renamedJson } from "./assetRenameDraft";
import { useAssetEditorLifecycle } from "./useAssetEditorLifecycle";
import type { AssetEditorProps } from "./types";
import { ClothWeightCanvas } from "./ClothWeightCanvas";
import "./ClothAssetEditor.css";

type Document = ClothDocument | PhysicsAsset;
const isCloth = (doc: Document): doc is ClothDocument => "surfaces" in doc;
const settingLabels = {
  maxDistance: "Max distance (m)",
  animationDrive: "Animation drive",
  damping: "Damping",
  stretchCompliance: "Stretch compliance",
  bendCompliance: "Bend compliance",
  thickness: "Collision thickness (m)",
  friction: "Friction",
  iterations: "Solver iterations",
} as const;
function validate(doc: Document) {
  if (isCloth(doc)) validateClothDocument(doc);
  else validatePhysicsAsset(doc);
}

export function ClothAssetEditorView({
  asset,
  catalog,
  engine,
  snap,
  isActive,
  dockRef,
  onDockStateChange,
  renderContentBrowser,
  onDirtyChange,
  onCatalogRefresh,
  onToast,
  onOpenAsset,
}: AssetEditorProps) {
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const [doc, setDoc] = useState<Document | null>(null),
    docRef = useRef<Document | null>(null);
  const [body, setBody] = useState<PhysicsAsset | null>(null),
    bodyRef = useRef<PhysicsAsset | null>(null);
  const bodyPath = useRef("");
  const [dirty, setDirty] = useState(false),
    [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState(""),
    [showProxy, setShowProxy] = useState(asset.kind === "cloth");
  const [showColliders, setShowColliders] = useState(true),
    [simulate, setSimulate] = useState(true);
  const [animPath, setAnimPath] = useState(""),
    [playing, setPlaying] = useState(true);
  const [error, setError] = useState("");
  const model = useRef<DojoCharacterAsset | null>(null),
    clip = useRef<DojoAnimClip | null>(null);
  const savedTime = useRef(0),
    savedPaused = useRef(false),
    animRequest = useRef(0);
  const undo = useRef<Document[]>([]),
    redo = useRef<Document[]>([]);
  const importInput = useRef<HTMLInputElement>(null);
  const report = useCallback(
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      onToast(message, "error");
    },
    [onToast],
  );
  const preview = useCallback(
    (reset = false) => {
      const current = docRef.current;
      if (!current) return;
      engine.configureClothPreview(
        asset.path,
        isCloth(current) ? current : null,
        isCloth(current) ? bodyRef.current : current,
        showProxy,
        showColliders,
        simulate,
        reset,
      );
    },
    [asset.path, engine, showProxy, showColliders, simulate],
  );
  const mutate = useCallback(
    (next: Document) => {
      try {
        validate(next);
      } catch (e) {
        report(e);
        return;
      }
      if (docRef.current) {
        undo.current.push(docRef.current);
        if (undo.current.length > 30) undo.current.shift();
      }
      redo.current = [];
      docRef.current = next;
      setDoc(next);
      setDirty(true);
      setError("");
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange, report],
  );
  const history = useCallback(
    (back: boolean) => {
      const from = back ? undo.current : redo.current,
        to = back ? redo.current : undo.current;
      const next = from.pop();
      if (!next || !docRef.current) return;
      to.push(docRef.current);
      docRef.current = next;
      setDoc(next);
      setDirty(true);
      onDirtyChange(asset.path, true);
    },
    [asset.path, onDirtyChange],
  );
  const save = useCallback(async () => {
    const current = docRef.current;
    if (!current || saving) return;
    setSaving(true);
    try {
      validate(current);
      await dojoAssetManager.writeFileJson(asset.path, current);
      if (docRef.current === current) {
        setDirty(false);
        onDirtyChange(asset.path, false);
      }
      await onCatalogRefresh();
      onToast(`Saved ${asset.path}`, "success");
    } catch (e) {
      report(e);
    } finally {
      setSaving(false);
    }
  }, [asset.path, saving, onDirtyChange, onCatalogRefresh, onToast, report]);
  useAssetEditorLifecycle({
    assetPath: asset.path,
    workspaceMode: "anim_editor",
    engine,
    isActive,
    loadAsset: async (signal) => {
      const text = await dojoAssetManager.readFileText(asset.path);
      if (!text) throw Error(`Missing ${asset.path}`);
      const loaded = JSON.parse(text) as Document;
      validate(loaded);
      let physics: PhysicsAsset | null = null;
      if (isCloth(loaded)) {
        const text = await dojoAssetManager.readFileText(loaded.physicsAsset);
        if (!text) throw Error(`Missing ${loaded.physicsAsset}`);
        physics = JSON.parse(text);
        validatePhysicsAsset(physics!);
        if (physics!.modelPath !== loaded.modelPath)
          throw Error("Physics asset must use the same model");
      }
      const character = await engine.loadModel(loaded.modelPath);
      if (signal.cancelled) return;
      docRef.current = loaded;
      setDoc(loaded);
      bodyRef.current = physics;
      bodyPath.current = isCloth(loaded) ? loaded.physicsAsset : "";
      setBody(physics);
      model.current = character;
      setSelection(
        isCloth(loaded)
          ? (loaded.surfaces[0]?.id ?? "")
          : (loaded.colliders[0]?.id ?? ""),
      );
      // Activation owns the shared viewport; a slow disk load may finish in a hidden tab.
      setDirty(false);
      onDirtyChange(asset.path, false);
    },
    onActivate: (ctx) => {
      if (ctx.resumed) return;
      if (model.current) {
        engine.mountPreviewCharacter(model.current, false);
        engine.setEditorClip(
          clip.current,
          !savedPaused.current,
          savedTime.current,
          { inPlace: true },
        );
        preview();
      }
      if (!ctx.restoredCamera) engine.resetPreviewCamera();
    },
    onDeactivate: () => {
      savedTime.current = engine.getPreviewCurrentTime();
      savedPaused.current = engine.getSnapshot().paused;
    },
    onSave: save,
    onLoadError: report,
    renameDraft: {
      capture: () => {
        const draft = jsonRenameDraft(asset.path, docRef.current, {
          dirty,
          selection,
        });
        undo.current.forEach((d, i) =>
          draft.documents.push({
            id: `undo-${i}`,
            path: asset.path,
            text: JSON.stringify(d),
            role: "history",
          }),
        );
        redo.current.forEach((d, i) =>
          draft.documents.push({
            id: `redo-${i}`,
            path: asset.path,
            text: JSON.stringify(d),
            role: "history",
          }),
        );
        return draft;
      },
      restore: (draft) => {
        const restored = renamedJson(draft) as Document;
        validate(restored);
        docRef.current = restored;
        setDoc(restored);
        undo.current = draft.documents
          .filter((d) => d.id.startsWith("undo-"))
          .map((d) => JSON.parse(d.text));
        redo.current = draft.documents
          .filter((d) => d.id.startsWith("redo-"))
          .map((d) => JSON.parse(d.text));
        setDirty(draft.state.dirty);
        setSelection(draft.state.selection);
        onDirtyChange(asset.path, draft.state.dirty);
      },
    },
  });
  useEffect(
    () => () => {
      animRequest.current++;
    },
    [asset.path],
  );
  useEffect(() => {
    if (isActive && doc) preview();
  }, [isActive, doc, body, preview]);
  const physicsPath = doc && isCloth(doc) ? doc.physicsAsset : "";
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      if (!physicsPath) return;
      try {
        const text = await dojoAssetManager.readFileText(physicsPath);
        if (!text) throw Error(`Missing ${physicsPath}`);
        const next = JSON.parse(text) as PhysicsAsset;
        validatePhysicsAsset(next);
        if (cancelled) return;
        if (next.modelPath !== docRef.current?.modelPath)
          throw Error("Physics asset uses a different model");
        bodyRef.current = next;
        bodyPath.current = physicsPath;
        setBody(next);
      } catch (e) {
        if (!cancelled) report(e);
      }
    };
    if (physicsPath && bodyPath.current !== physicsPath) void refresh();
    const off = dojoAssetManager.subscribeAssetChanges((event) => {
      if (!event.paths.length || event.paths.includes(physicsPath))
        void refresh();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [physicsPath, report]);
  const animationOptions = useMemo(
    () =>
      catalog.entries
        .filter((e) => e.kind === "animation")
        .map((e) => ({ value: e.path, label: e.name })),
    [catalog.entries],
  );
  const physicsOptions = useMemo(
    () =>
      catalog.entries
        .filter((e) => e.kind === "physics")
        .map((e) => ({ value: e.path, label: e.name })),
    [catalog.entries],
  );
  const bones = useMemo(
    () => snap.bones.map((b) => ({ value: b.name, label: b.name })),
    [snap.bones],
  );
  const entriesByPath = useMemo(
    () => new Map(catalog.entries.map((e) => [e.path, e])),
    [catalog.entries],
  );
  const items = useMemo(
    () =>
      doc
        ? isCloth(doc)
          ? doc.surfaces.map((s) => ({ id: s.id, name: s.name }))
          : doc.colliders.map((c) => ({
              id: c.id,
              name: `${c.bone} · ${c.shape}`,
            }))
        : [],
    [doc],
  );
  const selected = useMemo(
    () =>
      doc
        ? isCloth(doc)
          ? doc.surfaces.find((s) => s.id === selection)
          : doc.colliders.find((c) => c.id === selection)
        : undefined,
    [doc, selection],
  );
  const surface = selected && "vertices" in selected ? selected : undefined;
  const collider = selected && "bone" in selected ? selected : undefined;
  const changeSurface = useCallback(
    (s: ClothSurface) => {
      const current = docRef.current;
      if (current && isCloth(current))
        mutate({
          ...current,
          surfaces: current.surfaces.map((v) => (v.id === s.id ? s : v)),
        });
    },
    [mutate],
  );
  const changeCollider = useCallback(
    (patch: Partial<BodyCollider>) => {
      const current = docRef.current;
      if (current && !isCloth(current))
        mutate({
          ...current,
          colliders: current.colliders.map((v) =>
            v.id === selection ? { ...v, ...patch } : v,
          ),
        });
    },
    [mutate, selection],
  );
  const addCollider = useCallback(() => {
    const current = docRef.current;
    if (!current || isCloth(current)) return;
    const id = `body_${crypto.randomUUID()}`,
      bone = model.current?.meta?.pelvisBone || bones[0]?.value || "root";
    mutate({
      ...current,
      colliders: [
        ...current.colliders,
        {
          id,
          bone,
          shape: "capsule",
          start: [0, 0, 0],
          end: [0, 0.15, 0],
          radius: 0.06,
          enabled: true,
        },
      ],
    });
    setSelection(id);
  }, [bones, mutate]);
  const remove = useCallback(() => {
    if (!doc) return;
    mutate(
      isCloth(doc)
        ? { ...doc, surfaces: doc.surfaces.filter((s) => s.id !== selection) }
        : {
            ...doc,
            colliders: doc.colliders.filter((c) => c.id !== selection),
          },
    );
    setSelection("");
  }, [doc, mutate, selection]);
  const chooseAnimation = useCallback(
    async (path: string) => {
      const request = ++animRequest.current;
      setAnimPath(path);
      try {
        const next = path ? await dojoAssetManager.loadAnimation(path) : null;
        if (request !== animRequest.current) return;
        clip.current = next;
        savedTime.current = 0;
        savedPaused.current = false;
        if (
          activeRef.current &&
          engine.getPreviewOwnerId() === asset.path &&
          engine.getSnapshot().workspaceMode === "anim_editor"
        ) {
          engine.setEditorClip(next, true, 0, { inPlace: true });
        }
        setPlaying(true);
      } catch (e) {
        report(e);
      }
    },
    [asset.path, engine, report],
  );
  const choosePhysics = useCallback(
    async (path: string) => {
      const current = docRef.current;
      if (!current || !isCloth(current) || !path) return;
      try {
        const text = await dojoAssetManager.readFileText(path);
        if (!text) throw Error("Physics asset missing");
        const next = JSON.parse(text) as PhysicsAsset;
        validatePhysicsAsset(next);
        if (next.modelPath !== current.modelPath)
          throw Error("Physics asset uses a different model");
        if (docRef.current !== current) return;
        bodyRef.current = next;
        bodyPath.current = path;
        setBody(next);
        mutate({ ...current, physicsAsset: path });
      } catch (e) {
        report(e);
      }
    },
    [mutate, report],
  );
  const renderObjects = useCallback(
    () => (
      <div
        className="dojo-cloth-panel"
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          padding: 8,
          gap: 8,
        }}
      >
        <div style={{ display: "flex", gap: 6 }}>
          {asset.kind === "physics" ? (
            <button onClick={addCollider}>+ Collider</button>
          ) : (
            <button onClick={() => importInput.current?.click()}>
              Import proxy JSON
            </button>
          )}
          <button disabled={!selection} onClick={remove}>
            Delete
          </button>
        </div>
        <VirtualList
          items={items}
          rowHeight={28}
          getKey={(i) => i.id}
          renderRow={(i) => (
            <button
              style={{
                width: "100%",
                textAlign: "left",
                background: i.id === selection ? "#324967" : undefined,
              }}
              onClick={() => setSelection(i.id)}
            >
              {i.name}
            </button>
          )}
        />
      </div>
    ),
    [asset.kind, addCollider, selection, remove, items],
  );
  const renderWeights = useCallback(
    () =>
      surface ? (
        <ClothWeightCanvas
          key={surface.id}
          surface={surface}
          onChange={changeSurface}
        />
      ) : (
        <div style={{ padding: 12 }}>
          Select a cloth surface to paint weights.
        </div>
      ),
    [surface, changeSurface],
  );
  const renderDetails = useCallback(
    () => (
      <PropertyInspector>
        <PropertyCategory title="Asset" defaultOpen>
          <PropertyRow label="Model">
            <span style={{ wordBreak: "break-all" }}>{doc?.modelPath}</span>
          </PropertyRow>
          {doc && isCloth(doc) && (
            <>
              <PropertyRow label="Physics Asset">
                <ObjectPicker
                  value={doc.physicsAsset}
                  options={physicsOptions}
                  onChange={(p) => void choosePhysics(p)}
                />
              </PropertyRow>
              <button
                className="dojo-btn compact"
                onClick={() => {
                  const e = entriesByPath.get(doc.physicsAsset);
                  if (e) onOpenAsset(e);
                }}
              >
                Open Physics Asset
              </button>
            </>
          )}
        </PropertyCategory>
        {collider && (
          <PropertyCategory title="Bone Collision" defaultOpen>
            <PropertyRow label="Bone">
              <ObjectPicker
                value={collider.bone}
                options={bones}
                onChange={(bone) => changeCollider({ bone })}
              />
            </PropertyRow>
            <PropertyRow label="Shape">
              <select
                className="dojo-field-input"
                value={collider.shape}
                onChange={(e) =>
                  changeCollider({
                    shape: e.target.value as BodyCollider["shape"],
                  })
                }
              >
                <option value="capsule">Capsule</option>
                <option value="sphere">Sphere</option>
              </select>
            </PropertyRow>
            <PropertyRow label="Enabled">
              <input
                type="checkbox"
                checked={collider.enabled}
                onChange={(e) => changeCollider({ enabled: e.target.checked })}
              />
            </PropertyRow>
            <PropertyRow label="Start (bone local)">
              <Vec3Input
                value={collider.start}
                onChange={(start) => changeCollider({ start })}
              />
            </PropertyRow>
            {collider.shape === "capsule" && (
              <PropertyRow label="End (bone local)">
                <Vec3Input
                  value={collider.end}
                  onChange={(end) => changeCollider({ end })}
                />
              </PropertyRow>
            )}
            <PropertyRow label="Radius (m)">
              <SpinBox
                value={collider.radius}
                min={0.001}
                max={10}
                step={0.005}
                onChange={(radius) => changeCollider({ radius })}
              />
            </PropertyRow>
          </PropertyCategory>
        )}
        {surface && (
          <PropertyCategory title="Cloth Simulation" defaultOpen>
            <PropertyRow label="Primitive">{surface.mesh}</PropertyRow>
            <PropertyRow label="Reference bone">
              <ObjectPicker
                value={surface.referenceBone ?? ""}
                options={bones}
                kind="bone"
                allowClear
                placeholder="Source vertex skinning"
                tooltip="Rigid reference for the proxy (e.g. pelvis/head). Clear to inherit source vertex skinning."
                onChange={(bone) =>
                  changeSurface({
                    ...surface,
                    referenceBone: bone || undefined,
                  })
                }
              />
            </PropertyRow>
            <PropertyRow label="Weight-blended reference">
              <input
                type="checkbox"
                aria-label="Weight-blended reference"
                title="0% follows source skinning; 100% uses the reference bone. Blends reference targets, not simulated output."
                checked={surface.blendReferenceByWeight ?? false}
                disabled={!surface.referenceBone}
                onChange={(event) => changeSurface({
                  ...surface,
                  blendReferenceByWeight: event.target.checked,
                })}
              />
            </PropertyRow>
            <PropertyRow label="Proxy">
              {surface.vertices.length} points · {surface.triangles.length}{" "}
              triangles
            </PropertyRow>
            {(
              [
                "maxDistance",
                "animationDrive",
                "damping",
                "stretchCompliance",
                "bendCompliance",
                "thickness",
                "friction",
                "iterations",
              ] as const
            ).map((key) => (
              <PropertyRow key={key} label={settingLabels[key]}>
                <SpinBox
                  value={surface.settings[key]}
                  min={key === "iterations" ? 1 : 0}
                  max={
                    key === "iterations"
                      ? 32
                      : key === "friction"
                        ? 1
                        : undefined
                  }
                  precision={
                    key === "iterations"
                      ? 0
                      : key.includes("Compliance")
                        ? 7
                        : 3
                  }
                  step={
                    key === "iterations"
                      ? 1
                      : key.includes("Compliance")
                        ? 0.0000001
                        : 0.01
                  }
                  onChange={(value) =>
                    changeSurface({
                      ...surface,
                      settings: {
                        ...surface.settings,
                        [key]: key === "iterations" ? Math.round(value) : value,
                      },
                    })
                  }
                />
              </PropertyRow>
            ))}
            <PropertyRow label="Gravity">
              <Vec3Input
                value={surface.settings.gravity}
                onChange={(gravity) =>
                  changeSurface({
                    ...surface,
                    settings: { ...surface.settings, gravity },
                  })
                }
              />
            </PropertyRow>
          </PropertyCategory>
        )}
        <PropertyCategory title="Preview" defaultOpen>
          <PropertyRow label="Animation">
            <ObjectPicker
              value={animPath}
              options={animationOptions}
              onChange={(p) => void chooseAnimation(p)}
            />
          </PropertyRow>
          <PropertyRow label="Proxy weights">
            <input
              type="checkbox"
              checked={showProxy}
              onChange={(e) => setShowProxy(e.target.checked)}
            />
          </PropertyRow>
          <PropertyRow label="Body collision">
            <input
              type="checkbox"
              checked={showColliders}
              onChange={(e) => setShowColliders(e.target.checked)}
            />
          </PropertyRow>
          <PropertyRow label="Simulate">
            <input
              type="checkbox"
              checked={simulate}
              onChange={(e) => setSimulate(e.target.checked)}
            />
          </PropertyRow>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="dojo-btn compact"
              onClick={() => {
                engine.togglePause();
                setPlaying(!playing);
              }}
            >
              {playing ? "Pause" : "Play"}
            </button>
            <button
              className="dojo-btn compact"
              onClick={() => {
                engine.seekEditorClip(0, !playing);
                preview(true);
              }}
            >
              Reset
            </button>
          </div>
        </PropertyCategory>
        {error && (
          <div role="alert" style={{ padding: 8, color: "#ff8c8c" }}>
            {error}
          </div>
        )}
      </PropertyInspector>
    ),
    [
      doc,
      physicsOptions,
      choosePhysics,
      entriesByPath,
      onOpenAsset,
      collider,
      bones,
      changeCollider,
      surface,
      changeSurface,
      animPath,
      animationOptions,
      chooseAnimation,
      showProxy,
      showColliders,
      simulate,
      engine,
      playing,
      preview,
      error,
    ],
  );
  const renderViewport = useCallback(
    () => <ViewportPanel engine={engine} snap={snap} mode="anim_editor" />,
    [engine, snap],
  );
  const panels = useMemo<DockPanelDef[]>(
    () => [
      {
        id: "viewport",
        title: "Viewport",
        closable: false,
        minimizable: false,
        render: renderViewport,
      },
      {
        id: "objects",
        title: asset.kind === "physics" ? "Body Colliders" : "Cloth Surfaces",
        render: renderObjects,
      },
      { id: "details", title: "Details", render: renderDetails },
      ...(asset.kind === "cloth"
        ? [{ id: "weights", title: "Weight Paint", render: renderWeights }]
        : []),
      {
        id: "content_browser",
        title: "Content Browser",
        render: renderContentBrowser,
      },
    ],
    [
      asset.kind,
      renderViewport,
      renderObjects,
      renderDetails,
      renderWeights,
      renderContentBrowser,
    ],
  );
  const layout = useCallback(
    (api: DockviewApi) => {
      const vp = api.addPanel({
        id: "viewport",
        component: "slot",
        title: "Viewport",
      });
      const objects = api.addPanel({
        id: "objects",
        component: "slot",
        title: asset.kind === "physics" ? "Body Colliders" : "Cloth Surfaces",
        position: { referencePanel: vp, direction: "left" },
        initialWidth: 220,
      });
      api.addPanel({
        id: "details",
        component: "slot",
        title: "Details",
        position: { referencePanel: vp, direction: "right" },
        initialWidth: 330,
      });
      if (asset.kind === "cloth")
        api.addPanel({
          id: "weights",
          component: "slot",
          title: "Weight Paint",
          position: { referencePanel: objects, direction: "below" },
          initialHeight: 360,
        });
    },
    [asset.kind],
  );
  return (
    <EditorWorkspaceLayout
      toolbar={
        <EditorToolbar
          save={{
            dirty,
            saving,
            onSave: save,
            alwaysEnabled: true,
            tooltip: "Save asset (Ctrl/Cmd+S)",
          }}
          left={
            <>
              <button
                className="dojo-btn compact"
                onClick={() => history(true)}
                disabled={!undo.current.length}
              >
                Undo
              </button>
              <button
                className="dojo-btn compact"
                onClick={() => history(false)}
                disabled={!redo.current.length}
              >
                Redo
              </button>
            </>
          }
          right={<span className="dojo-toolbar-path">assets/{asset.path}</span>}
        />
      }
    >
      <input
        ref={importInput}
        type="file"
        accept=".json"
        hidden
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          try {
            const surface = JSON.parse(await file.text()) as ClothSurface;
            validateClothSurface(surface);
            const current = docRef.current;
            if (current && isCloth(current)) {
              mutate({
                ...current,
                surfaces: [
                  ...current.surfaces.filter((s) => s.id !== surface.id),
                  surface,
                ],
              });
              setSelection(surface.id);
            }
          } catch (e) {
            report(e);
          }
        }}
      />
      <DojoDockWorkspace
        ref={dockRef}
        workspaceKey={`${asset.kind}_editor`}
        panels={panels}
        buildDefaultLayout={layout}
        onLayoutStateChange={onDockStateChange}
      />
    </EditorWorkspaceLayout>
  );
}
