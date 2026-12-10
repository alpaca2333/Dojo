# DataAsset 与 DataTable 配置资产系统设计

> 对应核心代码：`src/engine/data/`、`src/engine/scene/PropSchema.ts`、`src/ui/editors/DataAssetEditorView.tsx`、`src/ui/editors/DataTableEditorView.tsx`、`src/ui/inspector/DataFieldRenderer.tsx`、`crates/dojo-schema/src/data.rs`、`crates/dojo-runtime/src/data_bank.rs`

---

## 1. 背景与问题

在游戏开发工作流中，除场景（`.dscene.json`）、预制体（`.dprefab.json`）与动画/特效资源外，通常需要两类强类型的结构化配置资产（对应 Unreal Engine 中的 `UDataAsset` 与 `UDataTable`）：

1. **DataAsset（`.ddata.json`）**：绑定单一 Schema 的结构化配置文档，用于全局数值表、角色基础平衡参数、技能配置、UI 主题配置等。
2. **DataTable（`.dtable.json`）**：绑定行 Schema（Row Schema）的多行键值对表，保留稳定的 `rowOrder` 与 `RowName -> RowData` 映射，用于武器表、道具表、敌人配置表、关卡波次表等。

核心设计约束：
- **高频迭代、零 WASM 重编译**：业务层（脚本与策划配置）经常新增或调整 Schema 字段。如果把 Schema 单一事实来源放在 Rust 中，每次改字段都需要重新编译 `dojo-wasm` 与原生二进制，无法支撑快速原型迭代。
- **双端可读（TS 脚本 + Rust 原生运行时）**：TypeScript 玩法脚本（Browser PIE 与 Native QuickJS-NG）以及 Rust 引擎子系统（如需要读取配置的模块）都应能读取同一份资产文件，且两者解耦。
- **完整资产管线集成**：支持资产浏览、创建、引用追踪、安全重命名（`renameAsset`）、热重载（Vite HMR / SSE）以及 `.dpak` 打包。

---

## 2. 选定方案

### 2.1 TS-First Schema 定义（`defineDataSchema` + 递归 `PropSchema`）

在 `src/engine/scene/PropSchema.ts` 中将 `PropSchema` 扩展为递归树模型：
- 新增 `prop.struct(fields, opts)`（嵌套结构体 `StructPropDef`）
- 新增 `prop.array(item, opts)`（强类型数组 `ArrayPropDef`，支持标量数组与结构体数组）
- 提供递归类型推导 `InferPropValue<P>` 与结构归一化函数 `clonePropDefault`、`coercePropValue`、`serializePropSchema`。

项目级 Schema 放在 `assets/schemas/**/*.ts`（或 `*.dschema.ts`），通过 `dojo/script` 导出的 `defineDataSchema` 定义，与脚本共用同一套 DSL：

```ts
import { defineDataSchema, prop } from 'dojo/script';

export const WeaponConfigSchema = defineDataSchema({
  id: 'Game.WeaponConfig',
  label: 'Weapon Config',
  category: 'Gameplay',
  usage: 'both', // 'asset' | 'table' | 'both'
  fields: {
    displayName: prop.string('Unnamed'),
    stats: prop.struct({
      baseDamage: prop.number(15, { min: 0 }),
    }),
    tags: prop.array(prop.string('melee')),
    hitVfx: prop.asset('vfx', { default: '' }),
  },
});
```

`DataSchemaRegistry`（`src/engine/data/DataSchemaRegistry.ts`）通过 Vite `import.meta.glob('/assets/schemas/**/*.ts')` 发现静态模块，并在开发期通过动态 ESM import 与 `__dojo_assets/events` SSE 通道实现新增/修改即热更新。

### 2.2 磁盘资产格式

#### DataAsset（`*.ddata.json`）

```json
{
  "format": "dojo-data-asset",
  "version": 1,
  "schemaId": "Game.PlayerBalanceConfig",
  "schemaPath": "schemas/GameDataSchemas.ts",
  "data": { ... }
}
```

#### DataTable（`*.dtable.json`）

```json
{
  "format": "dojo-data-table",
  "version": 1,
  "rowSchemaId": "Game.WeaponConfig",
  "rowSchemaPath": "schemas/GameDataSchemas.ts",
  "rowOrder": ["sword_iron", "qi_gauntlet"],
  "rows": {
    "sword_iron": { ... },
    "qi_gauntlet": { ... }
  }
}
```

设计要点：
- 同时记录 `schemaId` 与 `schemaPath`（及 `rowSchemaId` / `rowSchemaPath`）：运行期主要按 `schemaId` 绑定 Schema 结构；`schemaPath` 用于引用图（`AssetReferenceIndex`）与重命名追踪、编辑器的 `Edit Schema` 跳转。
- `DataTable` 显式保存 `rowOrder` 数组与 `rows` 对象，确保行顺序稳定且支持 `O(1)` RowKey 索引。

### 2.3 编辑器架构

- **递归字段渲染器（`src/ui/inspector/DataFieldRenderer.tsx`）**：
  - `DataFieldsRenderer` / `DataFieldNode` 统一渲染所有 `PropDef`，并递归支持任意深度的 `struct`（可折叠卡片）和 `array`（支持新增、删除、上移/下移，当元素 > 40 时自动启用 `VirtualList` 虚拟化）。
- **DataAsset 编辑器（`src/ui/editors/DataAssetEditorView.tsx`）**：
  - 基于 `useAssetEditorLifecycle` 管理磁盘加载与激活态。
  - Docking 三栏布局：`Data Fields`（按 `category` 分组渲染 `DataFieldsRenderer`）、`Schema & File`（切换绑定 Schema、按 Schema 重置缺失默认值、跳转 `Edit Schema`、`Save`）、`JSON Preview`。
  - 内置不可变 Undo/Redo 历史栈（`Cmd/Ctrl+Z`、`Cmd/Ctrl+Shift+Z`）。
- **DataTable 编辑器（`src/ui/editors/DataTableEditorView.tsx`）**：
  - 虚拟化多列表格（`VirtualList`），支持关键词过滤、列排序、新增/复制/删除/上下移行、行内标量编辑与 RowKey 重命名。
  - 联动 `Row Details` 检查器面板（复用 `DataFieldsRenderer` 编辑复杂 `struct` / `array` / `asset` 字段）。
  - 支持 **CSV 导入/导出**（嵌套 `struct`/`array` 列自动 JSON 序列化/反序列化，支持表头字段名映射）与 **JSON 导入/导出**（支持对象字典或数组格式）。
- **资产浏览器与 Script Tab 集成**：
  - `data_schema` 在 `AssetEditorRegistry` 中复用 `ScriptEditorView`（打开统一 `Code` 页签）。
  - `AssetBrowser` 新增 `Data` 筛选胶囊，并在 `+ Add` 与右键菜单的 `Data & Config` 分组中提供新建 Data Schema / DataAsset / DataTable（带 Schema 选择弹窗）。

### 2.4 双端运行期读取（TS 与 Rust 解耦）

```mermaid
flowchart LR
  SchemaTS["assets/schemas/*.ts\n(defineDataSchema)"] --> Editor["DataAsset / DataTable Editors"]
  SchemaTS --> RefIdx["Vite ReferenceIndex & Rename"]
  DataJSON["*.ddata.json / *.dtable.json"] --> BrowserPIE["BrowserPieScripts\n(ScriptDataStore)"]
  DataJSON --> NativeBank["Rust DataAssetBank\n(dojo-runtime)"]
  BrowserPIE --> WorldDataTS["world.data API\n(Browser PIE)"]
  NativeBank -->|"__DOJO_DATA_ASSETS__ / TABLES"| WorldDataJS["world.data API\n(QuickJS-NG)"]
  NativeBank -->|"get_str / get_f32 / get_as<T>"| RustSystems["Rust Engine Systems\n(Decoupled)"]
```

- **TS 脚本层（`ScriptWorldApi.data`）**：
  - `world.data.getAsset<T>(path)`：读取整份 DataAsset 数据对象。
  - `world.data.getTable<T>(path)`：返回只读 `ScriptDataTableView<T>`（`rowOrder`、`size`、`has(key)`、`get(key)`、`entries()`、`values()`）。
  - `world.data.getTableRow<T>(path, rowKey)`：直接按 RowKey 读取单行数据。
  - Browser PIE 下由 `ScriptDataStore` 预加载；Native QuickJS-NG 下由 `DataAssetBank::to_script_init_js()` 在进入 Play 模式时注入全局只读表并由 `host_js.rs` 的 `worldApi.data` 提供相同 API。
- **Rust 运行时（`dojo-schema` & `dojo-runtime`）**：
  - Rust **不持有** Schema 注册表，从而避免 Schema 变化触发 Rust/WASM 重编译。
  - `crates/dojo-schema/src/data.rs` 提供 `DataAssetDoc`、`DataTableDoc`、`DataTable<T>` 以及只读路径访问器 `DataValueRef`（支持点路径如 `"stats.baseDamage"` 的 `get_str`、`get_f32`、`get_i64`、`get_bool`、`get_vec3`、`get_array` 等动态读取，也支持 `as_typed::<T>()` / `get_as::<T>()` 按需反序列化为强类型 Rust `struct`）。
  - `crates/dojo-runtime/src/data_bank.rs` 提供 Bevy `Resource` `DataAssetBank`，在按需读取或由 `dojo-player` 预加载（`.dpak` / `--assets`）后缓存原始文档与 `(TypeId, path)` 强类型实例。
- **打包与引用完整性**：
  - `tools/vite/referenceExtractors.ts` 解析 `defineDataSchema` 中的 `prop.asset`（含嵌套 `struct` / `array`），提取 `.ddata.json` 与 `.dtable.json` 内引用的模型/特效/动画路径及 `schemaPath`，确保重命名资源与删改检查不断链。
  - `crates/dojo-cli/src/main.rs` 打包 `.dpak` 时自动收集 `.ddata.json` / `.dtable.json` 及其内部引用的资源路径。

---

## 3. 取舍与原因

| 决策项 | 备选方案 | 选定方案与原因 |
| :--- | :--- | :--- |
| Schema 单一事实来源 | A: Rust 定义 Schema 并导出 JSON/TS<br>B: TS 定义 Schema（`defineDataSchema`） | 选 **B**。游戏配置结构高频变动，TS-first + Vite HMR 让新增字段秒级生效且零 WASM/Rust 重编译；Rust 侧通过 `DataValueRef` 与按需 `serde::Deserialize` 保持完全解耦。 |
| 资产与脚本隔离 | 允许 Schema 从引擎内部导入类型 | **严格限制** `assets/schemas/*.ts` 仅允许从 `'dojo/script'` 导入 `defineDataSchema` / `prop`，并放入独立的 `assets/schemas/` 目录，避免 `ScriptRegistry` 把 Schema 当作可挂载组件脚本加载。 |
| DataTable 编辑器性能 | 全量 `.map()` 渲染表格行 | 强制使用 `VirtualList` 虚拟化表格行与长标量数组，派生行索引与过滤排序在 `useMemo` 中构建，满足 `performance.mdc` 渲染红线。 |
| Schema 对现有数据的影响 | 保存时自动重写所有关联 `.ddata`/`.dtable` | 编辑器加载时通过 `coercePropValue` 非破坏性地按 Schema 补全默认值/纠正类型，仅在用户主动点击 Save 时落盘；同时提供一键 `Reset Missing Defaults`。 |

---

## 4. 影响范围

- **核心类型与注册表**：`src/engine/scene/PropSchema.ts`、`src/engine/data/*`、`src/engine/scripting/sdk.ts`、`src/engine/scripting/ScriptRunner.ts`、`src/engine/runtime/BrowserPieScripts.ts`
- **资产与 Vite 管线**：`src/engine/assets/DojoAssetManager.ts`、`tools/vite/dojoAssetsPlugin.ts`、`tools/vite/referenceExtractors.ts`、`tools/generate_engine_manifest.mjs`、`tools/verify_scene.mjs`
- **编辑器 UI**：`src/ui/inspector/DataFieldRenderer.tsx`、`src/ui/inspector/SchemaPropertyRenderer.tsx`、`src/ui/inspector/controls/ObjectPicker.tsx`、`src/ui/editors/DataAssetEditorView.tsx`、`src/ui/editors/DataTableEditorView.tsx`、`src/ui/editors/AssetEditorRegistry.ts`、`src/ui/browser/AssetBrowser.tsx`、`src/ui/browser/assetTypeVisuals.ts`
- **Rust 原生链路**：`crates/dojo-schema/src/data.rs`、`crates/dojo-vfs/src/lib.rs`、`crates/dojo-runtime/src/data_bank.rs`、`crates/dojo-script-abi/src/host_js.rs`、`crates/dojo-player/src/main.rs`、`crates/dojo-cli/src/main.rs`
