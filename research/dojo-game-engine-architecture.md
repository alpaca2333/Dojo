# Dojo 游戏引擎演进架构与编辑器 UI 设计方案

> **目标**：将 Dojo 从「3D 动作与动画技术沙盒」演进为**完整的 AI-Native 游戏引擎**——开发者与 AI Agent 均可在 Dojo 内部直接完成场景搭建、资产编辑、脚本查看/编写与运行调试闭环。

---

## 1. 核心架构决策：混合参考范式

### 背景 / 问题
Dojo 当前已经具备高质量的 3D 渲染管线（`LFPStylePipeline`）、物理控制器（Rapier + `CharacterController`）、对标 UE5 的动画子系统（Motion Matching / Chooser / `.dabp.json` / Foot Locking）以及成熟的 UE5 风格无边框 Docking 编辑器外壳；但游戏世界（`Playground`）的地形、角色与玩法逻辑仍硬编码在 `src/engine/DojoEngine.ts` 中，尚未抽象出通用的**场景资产、组件化实体模型与用户脚本系统**。

在向完整游戏引擎演进时，需要在 **Unreal Engine** 与 **Godot** 两套架构哲学之间做取舍，同时满足 **AI 友好（Coding Agent 高准确率读写与自验证）** 的核心约束。

### 选定方案
采用 **「UE5 的编辑器壳层与动画管线」 + 「Godot 的统一场景树骨架」 + 「多组件 + TypeScript / JSON-Schema 的 AI-Native 内核」** 三层混合架构：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Editor Shell & Asset Editors (参考 UE5 范式 · 延续 Dojo 既有 UI 规范)   │
│  Dockview 无边框灰阶 | Content Drawer | Outliner + Details | Keep-Alive  │
│  专属编辑器：Scene / Prefab / Script / Model / Anim / MMDB / ABP ...     │
├─────────────────────────────────────────────────────────────────────────┤
│  Command & Query Bus (统一编辑事务层)                                     │
│  Undo / Redo 历史栈  ◀──────────▶  AI-Native Bridge (MCP / CLI /校验器)  │
├─────────────────────────────────────────────────────────────────────────┤
│  World, Scene & Scripting Core (参考 Godot 场景模型 + ECS/组件化改良)     │
│  DojoWorld (Edit / PIE / Headless) | .dscene.json & .dprefab.json       │
│  Entity + 多 Component | defineScript(.ts) + Vite HMR + Signals         │
├─────────────────────────────────────────────────────────────────────────┤
│  Low-Level Runtime Subsystems (Dojo 既有优势引擎内核)                     │
│  Three.js + LFPStylePipeline | Rapier Physics | AnimPipeline + MM + IK  │
└─────────────────────────────────────────────────────────────────────────┘
```

### 取舍与原因

| 决策维度 | 参考对象 | 选定方案 | 核心取舍原因（AI 友好 + 工程效率） |
| :--- | :--- | :--- | :--- |
| **场景与预制体模型** | Godot（改良） | 统一实体树 + 嵌套实例 + 最小 Diff 覆写 | 消除 UE 的 Level / Actor BP / Packed Level 多套割裂概念；AI 只需掌握一套 JSON 结构即可同时造预制体和搭关卡 |
| **实体扩展方式** | Unity/UE 组件化 | 单 Entity 挂载**多个**强类型 Component（含多脚本） | 避开 Godot“单节点单脚本”导致节点树膨胀和脆弱相对路径引用的历史包袱，天然契合 Dojo 现有 UE Details 分组展示 |
| **逻辑编写载体** | Godot + Web 生态 | **纯 TypeScript（`defineScript`）**，不做通用可视化蓝图 | 通用玩法逻辑用连线图（UE BP）对 LLM 极不友好；TS 是 LLM 准确率最高的语言之一，且靠 `tsc` 在运行前拦截大部分幻觉 |
| **动画与编辑器壳层** | UE5（延续） | 保留 `.dabp.json`、Motion Matching、Docking 与 Details 规范 | 动作管线与编辑器交互已是 Dojo 的护城河，保持一致产品体验 |
| **资产存储与热同步** | File-System-First | 全明文 JSON + `.ts` 落盘 `assets/` + Vite HMR / SSE | 杜绝不透明二进制关卡文件；人类在 Dojo 内编辑与 AI 在外部直接改文件无缝双向同步 |

---

## 2. 统一场景与预制体体系（Scene = Level = Prefab）

### 2.1 概念与文件划分
底层采用**完全同一套 `SceneDocument` JSON Schema**，但在文件后缀与 `AssetKind` 上做轻量区分，以便资产浏览器筛选、图标区分与编辑器提供恰当的默认舞台：

- **场景 / 关卡（`assets/scenes/*.dscene.json`，`AssetKind = 'scene'`）**
  - 等价于 UE 的 **Level**，包含顶层 `worldSettings`（天空、环境光、后处理 LFPStyle 配置、物理重力、默认入口脚本/玩家出生点等），可直接启动 PIE（Play In Editor）。
- **预制体（`assets/prefabs/*.dprefab.json`，`AssetKind = 'prefab'`）**
  - 等价于 UE 的 **Actor / Character Blueprint** 或 Godot 的**可复用子场景**，不含 `worldSettings`，可被任意次拖入关卡或其他预制体中嵌套实例化，也可在运行时通过 `world.spawn('prefabs/Bullet.dprefab.json')` 动态生成。

### 2.2 场景文件格式（`.dscene.json` / `.dprefab.json`）

```json
{
  "version": 1,
  "kind": "scene",
  "name": "BossArena",
  "worldSettings": {
    "gravity": [0, -9.81, 0],
    "skyPreset": "dojo_studio",
    "lfpStyle": { "outlineStrength": 0.65 },
    "defaultCameraEntity": "main_camera"
  },
  "entities": [
    {
      "id": "arena_floor",
      "name": "Arena Floor",
      "parentId": null,
      "enabled": true,
      "tags": ["ground"],
      "transform": { "position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1] },
      "components": [
        { "type": "primitiveMesh", "shape": "box", "size": [40, 1, 40] },
        { "type": "rigidBody", "bodyType": "fixed" },
        { "type": "collider", "shape": "box", "size": [40, 1, 40] }
      ]
    },
    {
      "id": "north_gate",
      "name": "North Gate",
      "parentId": null,
      "prefab": "prefabs/SlidingDoor.dprefab.json",
      "transform": { "position": [0, 0, -12], "rotation": [0, 0, 0], "scale": [1, 1, 1] },
      "overrides": {
        "self": {
          "scripts/SlidingDoor.ts": {
            "openHeight": 4.2,
            "triggerEntity": "north_gate_trigger"
          }
        },
        "children": {
          "door_light": {
            "pointLight": { "color": "#ff7a1a", "intensity": 3.0 }
          }
        }
      }
    }
  ]
}
```

**关键约束**：
1. **稳定语义 ID**：`id` 为同一场景内唯一的可读字符串（如 `north_gate`、`player_01`），跨实体引用一律存 `id`，禁止依赖易碎的数组索引或层级路径字符串。
2. **最小 Diff 覆写（Override）**：Prefab 实例仅落盘相对于源 `.dprefab.json` 发生修改的字段；源 Prefab 迭代更新后，所有引用实例自动继承新结构且保留各自覆写参数。
3. **扁平数组 + `parentId`**：实体按扁平列表存储并通过 `parentId` 描述父子层级，JSON 嵌套深度恒定、Git Diff 局部化，对 AI 修改与局部 Patch 极其友好。

### 2.3 一份 Schema 驱动四件事（Component Registry）
所有内置组件（`Transform`、`ModelMesh`、`PrimitiveMesh`、`Camera`、`Light`、`RigidBody`、`Collider`、`CharacterController`、`AnimPipeline`、`Vfx`、`AudioSource`、`Script`）均通过统一的 `defineComponent({ type, category, props })` 注册，**一份 Schema 同时驱动**：
1. **Details 面板自动渲染**（映射到 Dojo `PropertyInspector` 的 `SpinBox` / `Vec3Input` / `ObjectPicker` / `EntityPicker` / 枚举 / 开关，自带 Hover Tooltip 与单行 Reset）；
2. **JSON 序列化、反序列化与保存前 Schema 校验**；
3. **TypeScript 强类型 API 推导**（`entity.getComponent('rigidBody')`）；
4. **AI Capability Manifest 自动生成**（导出机器可读的组件与字段清单，消除 AI 臆造字段名）。

---

## 3. 脚本系统设计与物体挂载机制

### 3.1 挂载模型
- 脚本在数据层体现为 Entity 上的一个 `type: "script"` 组件，支持**同一实体挂载多个独立脚本**（例如 `Health.ts` + `PatrolAI.ts` + `FootstepAudio.ts`）。
- 绑定键采用**相对于 `assets/` 的源码路径**（如 `scripts/SlidingDoor.ts`），AI 读场景文件即可直接定位源码；在资产浏览器重命名脚本时由 `dojoAssetsPlugin` 自动扫描更新场景引用。
- 场景 JSON 中仅保存被覆盖的 `props` 键值；默认值留在 `.ts` 脚本声明中。

### 3.2 `defineScript` 强类型声明式 API
**明确不使用 TypeScript 装饰器（`@property`）**，统一使用零编译魔法的 `defineScript(...)` 工厂函数，保证标准 TS 类型推导 100% 可靠且避免装饰器规范分歧干扰 LLM：

```ts
// assets/scripts/SlidingDoor.ts
import { defineScript, prop, signal } from 'dojo/script';

export default defineScript({
  displayName: 'Sliding Door',
  description: '进入触发区域后平滑升起的机关门',

  // 1. 声明式 Props：自动生成 Inspector UI + 序列化 Schema + TS 类型
  props: {
    openHeight: prop.number(3.0, { min: 0.5, max: 12, step: 0.1, label: 'Open Height' }),
    speed: prop.number(2.0, { min: 0.1, max: 20 }),
    triggerEntity: prop.entity({ label: 'Trigger Zone' }),
    openVfx: prop.asset('prefab', { label: 'Open VFX' }),
    startOpen: prop.boolean(false),
  },

  // 2. Godot 风格强类型信号（脚本/实体间解耦通信）
  signals: {
    onOpened: signal<{ entityId: string }>(),
  },

  // 3. 实例私有运行态状态（仅 PIE/运行时存在，不写盘）
  state: () => ({
    baseY: 0,
    shouldOpen: false,
  }),

  // 4. 生命周期钩子
  onStart({ entity, props, state, world }) {
    state.baseY = entity.transform.position.y;
    state.shouldOpen = props.startOpen;
    world.getEntity(props.triggerEntity)?.on('onTriggerEnter', () => {
      state.shouldOpen = true;
    });
  },

  onFixedUpdate({ entity, props, state, emit }, dt) {
    const targetY = state.baseY + (state.shouldOpen ? props.openHeight : 0);
    const curY = entity.transform.position.y;
    const nextY = curY + (targetY - curY) * Math.min(1, dt * props.speed);
    entity.transform.setPositionY(nextY);
    if (state.shouldOpen && Math.abs(targetY - nextY) < 0.01) {
      emit('onOpened', { entityId: entity.id });
    }
  },

  onUpdate(_ctx, _dt) {},
  onDestroy(_ctx) {},
});
```

### 3.3 加载、热更新（HMR）与容错沙盒
1. **统一发现与构建**：通过 Vite `import.meta.glob('/assets/scripts/**/*.ts')` 自动注册所有脚本；开发态按需动态 `import()` + HMR 毫秒热刷新，生产构建由 Rollup 静态打包，无需在浏览器打包 TS 编译器。
2. **Edit / PIE 严格隔离**：
   - **Edit Mode**：仅读取脚本导出的 `props / signals / displayName` 元数据渲染 Details 面板，不执行逻辑钩子（显式声明 `runInEditor: true` 的工具脚本除外）。
   - **PIE Mode**：深拷贝当前场景数据起独立运行态 `DojoWorld`，实例化脚本并按 `onStart -> onFixedUpdate(Rapier步长) -> onUpdate(渲染帧) -> onDestroy` 调度；停止 PIE 时完整销毁运行态世界，绝不污染编辑态场景数据。
3. **单脚本异常隔离**：`ScriptRunner` 对所有钩子包裹 `try/catch`；脚本编译错误或运行时异常统一上报至底部 Console 面板与 `ScreenMessageOverlay`（携带 `entityId`、脚本路径、行号与一键跳转源码入口），并仅熔断故障脚本实例，绝不拖垮整个编辑器壳层。

---

## 4. 全资产类型矩阵与专属资产编辑器 UI 规范

所有资产编辑器必须严格遵守 Dojo 既有规范：
- 视觉语言遵循 `docs/engine/design/ui-design-language.md`（UE5 风格无边框多阶中性灰、`PropertyInspector` K-V 矩阵、克制强调色）；
- 统一通过 `src/ui/editors/AssetEditorRegistry.ts` 注册；
- 统一接入 `src/ui/editors/useAssetEditorLifecycle.ts`（一次磁盘加载 + 0ms 切页保活恢复 + 隔离 `Cmd/Ctrl+S` 保存）；
- 所有可能超 50 条的列表（Outliner 场景树、Console 日志、资产列表、引用反查）强制使用 `VirtualList` 虚拟化。

### 4.1 全引擎资产注册矩阵

| AssetKind | 后缀 | 资产目录建议 | 徽章色 | 专属编辑器组件 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`scene`** | `*.dscene.json` | `assets/scenes/` | Cobalt Blue | **`SceneEditorView`**（Level Editor） | **新增核心** |
| **`prefab`** | `*.dprefab.json` | `assets/prefabs/` | Teal / Cyan | **`PrefabEditorView`**（隔离舞台 Prefab 编辑器） | **新增核心** |
| **`script`** | `*.ts` | `assets/scripts/` | Emerald Green | **`ScriptEditorView`**（内置源码查看/编辑器） | **新增核心** |
| `model` | `*.glb` + `.dmesh.json` | `assets/models/` | Blue | `ModelEditorView` | 已有 |
| `animation` | `*.danim` | `assets/animations/` | Orange | `AnimEditorView` | 已有 |
| `anim_blueprint` | `*.dabp.json` | `assets/motion/` | Violet | `AnimBlueprintEditorView` | 已有 |
| `pose_schema` | `*.dschema.json` | `assets/motion/` | Purple | `PoseSchemaEditorView` | 已有 |
| `motion_db` | `*.dmm.json` | `assets/motion/` | Indigo | `MotionDbEditorView` | 已有 |
| `normalization_set` | `*.dnorm.json` | `assets/motion/` | Slate | `NormalizationSetEditorView` | 已有 |
| `motion_chooser` | `*.dchooser.json` | `assets/motion/` | Amber | `ChooserEditorView` | 已有 |
| `material` *(规划)* | `*.dmat.json` | `assets/materials/` | Rose | `MaterialEditorView`（LFPStyle 参数球体预览） | 后续阶段 |
| `input_map` *(规划)* | `*.dinput.json` | `assets/input/` | Yellow | `InputMapEditorView`（键鼠/手柄/触屏映射表） | 后续阶段 |

---

### 4.2 场景编辑器 UI 设计（`SceneEditorView`，演进替代硬编码 Playground）

布局遵循 UE5 Level Editor 三栏平铺 + 底部按需抽屉结构，支持全部面板自由拖拽停靠与布局持久化：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Topbar: [Tab: BossArena*] [Tab: SlidingDoor.ts] ... │ ▶ Play ⏸ ⏭ ⏹ │ Save │
├──────────────┬───────────────────────────────────────────┬─────────────────┤
│              │ Viewport Toolbar:                         │ Details         │
│ Outliner     │ [Select|Move W|Rotate E|Scale R] [Snap]   │ ─────────────── │
│ (场景层级树) │ [View Mode ▾] [Show ▾] [Camera ▾]   FPS   │ Entity Header   │
│              │                                           │ [+ Add Comp]    │
│ [Search...]  │                                           │ [+ New Script]  │
│ [+ Entity ▾] │            3D Scene Viewport              │                 │
│ ▾ World      │        (射线拾取 + Transform Gizmo        │ ▾ Transform     │
│   ▸ Floor    │         + 拖拽资产直接落地生成实体)       │ ▾ ModelMesh     │
│   ▾ Gate_01  │                                           │ ▾ SlidingDoor ↗ │
│     • Light  │                                           │   OpenHeight    │
│   ▸ Player   │                                           │   Speed         │
│              ├───────────────────────────────────────────┤   Trigger [🎯]  │
│              │ Bottom Dock (默认收起/按需停靠):           │                 │
│              │ [Content Browser] [Console / Output Log]  │ Sidebar Tabs:   │
│              │                                           │ [WorldSettings] │
└──────────────┴───────────────────────────────────────────┴─────────────────┘
```

**核心交互细则**：
1. **Outliner（层级树）**：
   - 使用 `VirtualList` 扁平化渲染展开节点；支持搜索/按组件过滤、多选、右键菜单（新建空实体/基础几何/灯光/相机、Duplicate、Delete、**Save as Prefab**、聚焦 `F`）、拖拽调整父子层级、眼睛图标切换可见性。
   - Prefab 实例节点以淡青色名称区分，支持右键「打开源 Prefab」或「解包为普通实体（Unpack）」。
2. **3D Viewport（场景搭建主视口）**：
   - 顶栏工具条精简聚合：`W / E / R`（位移/旋转/缩放 Gizmo）、Local/World 坐标系切换、网格/角度吸附开关、`View Mode`、`Show` 调试开关（碰撞体、触发器、骨骼、灯光图标、导航线框）。
   - **拖拽创建**：从 Content Browser 拖入 `.glb` 自动创建带 `ModelMesh` 的实体；拖入 `.dprefab.json` 自动创建 Prefab 实例；拖入 `.ts` 脚本到视口中某物体上直接为其挂载脚本组件；拖入时沿鼠标射线做地面/碰撞面吸附预览。
   - **PIE 控制条**：独立于资产保存态，提供 `Play / Pause / +1F Step / Stop`；运行中支持在 Outliner 和 Details 中实时检视（Inspect）实体运行时坐标与脚本 `state`（只读标识或调试临时修改，Stop 后自动回滚）。
3. **Details（上下文属性面板）**：
   - 顶部展示实体名称、启用开关、Tags、所属 Prefab 跳转条（含 `Apply Overrides to Prefab` / `Revert All`）。
   - 按钮栏提供 **`+ Add Component`**（模糊搜索所有内置组件与已有脚本）与 **`+ New Script`**（原地输入脚本名，自动创建 `assets/scripts/<Name>.ts` 模板、挂载到当前实体并打开脚本编辑器 Tab）。
   - 每个已挂载脚本分组标题栏自带 **「查看/编辑源码 ↗」** 图标按钮、启用 Checkbox 与移除菜单；发生 Prefab Override 的属性行左侧以蓝色竖条标示，单行点击 Reset 回退至 Prefab 默认值。
4. **Console / Output Log 面板**：
   - 集中展示引擎警告、TS 脚本编译诊断与运行时 `console.log` / 异常堆栈；支持按 `Info / Warn / Error` 过滤与清空；点击堆栈中的 `scripts/xxx.ts:42` 直接在 Dojo 内打开对应脚本并高亮跳转至第 42 行。

---

### 4.3 预制体编辑器 UI 设计（`PrefabEditorView`）

- 与 `SceneEditorView` 共享 90% 的 Outliner / Viewport / Details 核心组件（通过同一套 `WorldEditorCore` 驱动），避免维护两套重复 UI。
- **差异点**：
  - 运行在隔离的 **Prefab Studio World**（干净工作室柔光背景、地面参考网格、可选临时测试触发器），不干扰当前打开的关卡场景；
  - 顶部工具条增加 **Preview Test** 按钮（可在隔离舞台里直接跑通该 Prefab 自身的物理、动画蓝图与脚本逻辑）；
  - 保存（`Cmd/Ctrl+S`）后，已打开且引用该 Prefab 的关卡场景自动热同步非 Override 字段。

---

### 4.4 脚本编辑器 / 源码视图 UI 设计（`ScriptEditorView`，引擎内直接 View & Edit）

用户明确要求**脚本能够在 Dojo 内部直接查看与编辑**，避免脱离引擎频繁切换窗口。

#### 技术选型：CodeMirror 6（推荐） vs Monaco Editor
- **选定方案：采用 CodeMirror 6（`@codemirror/*`）按需懒加载**。
- **取舍原因**：
  1. **主线程与 WebGL 性能红线**：Monaco 体积大（数 MB + 独立 WebWorker + 重 DOM 样式），在同时跑 Three.js + Rapier 的页面中容易拉高内存与首次打开延迟；CodeMirror 6 高度模块化、轻量、基于增量 viewport 渲染，滚动大文件丝滑且与 Dojo 无边框暗色灰阶主题（`--gray-sunken` / `--gray-panel` / `JetBrains Mono`）100% 视觉融合。
  2. **按需懒加载**：仅在用户首次打开 `.ts` 页签时通过动态 `import()` 加载编辑器模块，**对 3D 视口首屏零包体积影响**。
  3. **类型检查互补**：编辑态内联接入轻量诊断接口（由 Vite 插件调用 TypeScript Language Service / `tsc` 增量校验，将语法和类型错误以红色波浪线 + Hover 提示回传给 CodeMirror 6），同时保留「在外部 IDE（Cursor / VSCode）打开」按钮，兼顾引擎内即看即改与深度重构体验。

#### `ScriptEditorView` Dock 面板布局

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Toolbar: assets/scripts/SlidingDoor.ts [TS]                             │
│          [View / Edit 切换] [Format] [Save ⌘S] [Open External]  ● OK   │
├───────────────────────────────────────────────────┬─────────────────────┤
│                                                   │ Script Inspector    │
│  Code Viewport (CodeMirror 6)                     │ ─────────────────── │
│                                                   │ ▾ Exported Schema   │
│   1 | import { defineScript, prop } from ...      │   displayName       │
│   2 |                                             │   Props (5):        │
│   3 | export default defineScript({               │     openHeight: num │
│   4 |   props: {                                  │     speed: num      │
│   5 |     openHeight: prop.number(3.0, { ... }),  │     trigger: ent  │
│   6 |   },                                        │   Signals (1):      │
│  ...                                              │     onOpened        │
│                                                   │                     │
│  [支持搜索 ⌘F / 跳转行号 ⌘G / 折叠 / 错误波浪线]  │ ▾ Used By (3)       │
│                                                   │   • BossArena       │
│  (未开启编辑或只读模式下仍可自由选中、复制与跳转)   │     → north_gate  │
│                                                   │     → south_gate  │
│                                                   │   • SlidingDoor     │
│                                                   │     → root          │
├───────────────────────────────────────────────────┴─────────────────────┤
│ Diagnostics (若有语法/类型错误自动展开显示行号与详情，点击定位)           │
└─────────────────────────────────────────────────────────────────────────┘
```

**核心交互体验**：
1. **无缝 View & Edit**：
   - 在资产浏览器双击 `.ts`、在 Details 点击脚本标题栏「打开源码」、或在 Console 点击报错行号，均直接在 Dojo 新页签打开 `ScriptEditorView`（支持带目标行号定位高亮）。
   - 默认即可直接浏览、搜索、折叠与编辑（可选一键切换 Read-Only 只读查看锁，防止审阅 AI 生成代码时误触改动）；
   - 当 AI 或外部 Cursor 修改磁盘上的同一个 `.ts` 文件时，通过 `dojoAssetsPlugin` SSE 推送实时同步更新缓冲区（若编辑器内无未保存脏改动则自动无缝刷新；若有脏改动则弹出非阻塞的「磁盘已更新：Reload / Keep Mine / Diff」提示条）。
2. **右侧 `Script Inspector`（面向游戏引擎的专属增强）**：
   - **Schema 实时预览**：实时解析当前脚本的 `props` 与 `signals`，让开发者一眼确认暴露给 Inspector 和 AI 的接口契约是否正确；
   - **反查引用（Used By）**：列出所有挂载了该脚本的场景与 Prefab 实体，点击直接切换至对应场景 Tab 并选中该实体（无需全局 grep 文本）。
3. **保存即热更新**：`Cmd/Ctrl + S` 写盘触发 Vite HMR，回到场景 Tab 时该脚本的 Details 属性行与 PIE 逻辑已同步生效。

---

## 5. Command Bus、Undo/Redo 与 AI-Native 闭环

为了同时支撑**人类编辑体验（Undo/Redo）**与 **AI Agent 自动化操作（MCP / Headless 验证）**，所有对场景和资产的结构化修改必须经过一层无 UI 的指令总线：

### 5.1 Command & Query API（Engine Control Surface）
- **Mutation Commands（可撤销事务）**：
  - `scene.createEntity` / `scene.deleteEntity` / `scene.reparentEntity` / `scene.setTransform`
  - `entity.addComponent` / `entity.removeComponent` / `entity.setComponentProp`
  - `entity.attachScript` / `entity.detachScript` / `entity.setScriptProp`
  - `prefab.createFromEntity` / `prefab.applyOverrides` / `prefab.revertOverrides`
- **Query & Runtime Control**：
  - `world.getSceneGraph()` / `world.inspectEntity(id)` / `world.raycast(...)`
  - `engine.play()` / `engine.pause()` / `engine.stepFrames(n)` / `engine.stop()`
  - `engine.captureViewportScreenshot()` / `console.getRecentLogs()`

### 5.2 AI-Native 四件套工具链
1. **Engine Capability Manifest（自动生成 `/.dojo/manifest.json`）**
   - 汇总全部内置组件 Schema、用户自定义脚本的 `props/signals` 签名、当前 `assets/` 目录索引与 `.dscene.json` JSON Schema；AI 接手任务时只需读取此清单即可零幻觉编写场景与脚本。
2. **静态场景与脚本校验器（`npm run verify:scene`）**
   - 检查 `.dscene.json` / `.dprefab.json` 引用完整性（缺失的模型/动画/脚本路径、失效的 `entityId`、越界的 `props` 类型、Prefab 循环嵌套）以及 `tsc --noEmit` 脚本类型检查。
3. **Headless 确定性步进测试**
   - 延续 Dojo 现有的 `verify:mm` / `verify:cc` 模式，支持脱离浏览器 UI 在 Node 中加载 `.dscene.json`、注入虚拟输入序列、推进 N 帧固定步长（`world.step(1/60)`）并断言实体坐标、信号触发与碰撞状态。
4. **Dojo Runtime MCP Bridge（规划）**
   - 在开发态 Vite 服务上暴露受控本地桥接端口，将 Command & Query API 包装为 MCP 工具：AI 不仅可以直接改磁盘文件，还能在运行态查询实体状态、驱动 PIE 步进、读取 Console 报错并截取 3D 视口画面做视觉验收。

---

## 6. 内核重构边界与分阶段实施路线

### 6.1 从 `DojoEngine` 到 `DojoWorld` 的演进边界
当前 `src/engine/DojoEngine.ts` 混杂了渲染协调器、硬编码 Playground 场景构造与 `AssetPreviewScene` 路由。演进后的职责边界如下：

- **`DojoEngine`**（顶层宿主，保持精简）：持有唯一 `WebGLRenderer`、`LFPStylePipeline`、`AssetManager`、`ScriptRegistry`、`CommandBus` 与 `WorldManager`，负责把当前激活 Tab 对应的 `DojoWorld` 渲染到共享 Canvas。
- **`DojoWorld`**（通用世界实例）：封装一套独立的 `THREE.Scene`、`PhysicsWorld`、`EntityManager`、`ComponentSystem[]`、`ScriptRunner`、`DebugDraw` 与 `Camera`。
  - 打开的关卡 Tab（Edit 态）、点击 Play 启动的运行态（PIE 态）、Prefab 编辑器预览舞台、以及现有模型/动画编辑器的 `AssetPreviewScene`，最终均统一或兼容于多 World 隔离管理，**共享单 WebGLRenderer，零上下文泄漏**。

### 6.2 性能与渲染红线（对齐 `AGENTS.md`）
- **长列表虚拟化**：Outliner 场景树、Console 日志流、Script Inspector 引用列表均走 `VirtualList`；
- **快照隔离**：Entity 树变更与高频 Transform 数值分离，PIE 期间仅在选中实体且 Details 可见时按需节流采样（15–20Hz）更新检查器，避免 React 全树重绘拖垮 3D 视口；
- **脚本编辑器懒加载**：CodeMirror 6 与 TS 诊断模块动态分包加载，未打开 `.ts` 页签时不加载、不占内存；
- **帧循环零分配**：`ScriptRunner` 按生命周期类型预分组存储活跃脚本列表（仅遍历实际实现了 `onFixedUpdate` / `onUpdate` 的脚本），每帧复用上下文对象，禁止在 `tick()` 中扫描全量实体表或分配闭包。

### 6.3 分阶段里程碑

| 阶段 | 目标 | 核心交付物 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **M1：世界内核与场景资产** | 建立 `DojoWorld` + Component 注册表 + `.dscene.json` | `SceneDocument` Schema、`Entity/Component` 运行时、`Playground` 重构为默认 `assets/scenes/Playground.dscene.json`、Edit/PIE 切换 | 打开 Dojo 加载默认场景，PIE 玩法与原 Playground 等价，Stop 后场景状态 100% 无损回滚 |
| **M2：脚本系统与内置查看/编辑器** | 打通引擎内 TS 脚本编写、挂载、热更新与源码视图 | `defineScript` SDK、`ScriptRegistry`（Vite glob + HMR）、`ScriptRunner` 异常沙盒、`ScriptEditorView`（CodeMirror 6 + Script Inspector）、`dojoAssetsPlugin` 支持 `.ts` 扫描与诊断 | 在 Details 点击 `+ New Script` 挂载脚本，在 Dojo 内直接查看/编辑代码并保存，Details 立刻出现新参数，PIE 实时运行且报错不炸编辑器 |
| **M3：可视化场景与预制体编辑器** | 引擎内完整搭场景、造预制体与 Undo/Redo | `SceneEditorView`（Outliner + 拾取 + TransformControls Gizmo + 拖拽入场 + Console）、`PrefabEditorView`（Nested Prefab + Override）、`CommandBus` + Undo/Redo | 全流程在 Dojo 内从零搭出一个含地形、灯光、预制体门与交互脚本的可玩小关卡，Ctrl+Z/Y 正常生效 |
| **M4：AI-Native 工具链闭环** | 让 AI Agent 具备读写、校验、运行与视觉验收闭环 | 自动导出 Engine Manifest、`npm run verify:scene` 校验器、Headless 场景步进断言脚本、Dojo Runtime MCP Bridge | AI 仅通过阅读 Manifest 即可生成一个可运行的 Prefab + 脚本并放入场景，通过校验器与 Headless 断言自动验证通过 |
