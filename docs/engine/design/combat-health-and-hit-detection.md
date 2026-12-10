# 血量伤害系统与通用 Hit Detection 查询架构

本文档记录 Dojo 的可挂载血量与伤害系统（`Health.ts` / `DamageZone.ts`）以及跨浏览器 WASM / 原生 QuickJS 双端统一的物理 Hit Detection 查询接口（`world.physics`）的核心架构决策。

---

## 1. 血量与伤害系统（TS 脚本层）

### 背景 / 问题
随着场景、触发器与双端脚本运行时就绪，需要一套可复用于玩家、敌人和可破坏物的血量与受击系统，同时必须满足：
1. 任意实体可按需挂载、并在编辑器 Details 面板与 Prefab 实例上微调属性；
2. 单次 PIE 的血量、无敌帧、死亡与复活状态严禁泄漏到 Edit 态或下一局 PIE；
3. 浏览器 PIE（`BrowserPieScripts`）与原生打包（`esbuild` + `QuickJsScriptVm`）行为完全一致。

### 选定方案
- **可挂载脚本组件 `assets/scripts/Health.ts`**：通过 `defineScript` 实现为标准 `script` 组件，提供 `maxHealth`、`initialHealth`、`armor`、`invulnerableDuration`、`regenPerSecond`、`regenDelay`、`team`、`allowFriendlyFire`、`disableOnDeath`、`respawnDelay` 属性，以及 `onDamaged`、`onDamageBlocked`、`onHealed`、`onHealthChanged`、`onDied`、`onRevived` 强类型信号。
- **全部可变战斗状态收敛在 `state()`**：每局 PIE 随 `ScriptRunner` 实例创建和销毁，禁止模块级全局 `Map`。
- **基于实体信号的同步命令与辅助函数**：
  - `Health.ts` 同时导出纯 TS 辅助函数（`applyDamage`、`healEntity`、`reviveEntity`、`grantInvulnerability`、`queryHealth`、`hasHealth`）和信号常量（`combat:applyDamage`、`combat:heal`、`combat:revive`、`combat:setInvulnerable`、`combat:queryHealth`）。
  - 为兼容原生 QuickJS `entity.emit()` 对 `mutations` 的 `JSON.stringify` 序列化，跨脚本同步返回值通过**不可枚举属性（`enumerable: false`）**写回请求载体，既保证无跨 PIE 全局状态，又避免序列化循环引用或丢失回调。
- **示例伤害源 `assets/scripts/DamageZone.ts`**：支持传统 `isTrigger` 碰撞体进出（`onTriggerEnter`/`onTriggerExit`）以及基于 `world.physics.overlapSphere` 的主动范围探测与周期扣血。

### 取舍与原因
- 选择将血量/伤害规则实现为纯 TS 脚本而非硬编码 Rust ECS 组件，使玩家与 AI Agent 可直接阅读和扩展伤害公式、Buff、暴击与掉落逻辑，且无需重编原生内核即可热更新。
- 同步补齐 `entity.setEnabled(false/true)` 在 `BrowserPieScripts`（`ApplyPieScriptEnabled`）与 `dojo-runtime`（`ScriptWorldMutation::SetEnabled`）的闭环：同步更新 Bevy `Visibility`、脚本激活状态与 `PhysicsWorld::set_entity_enabled`，使 `disableOnDeath` 真正隐藏死亡实体并从后续 Hit Detection 中移除其碰撞体。

---

## 2. 通用 Hit Detection 查询接口（`world.physics`）

### 背景 / 问题
`dojo/script` v2 仅声明了最小 `world.physics.raycast()` 签名，且浏览器 PIE 与原生 QuickJS 均未接线（`world.physics === null`），无法支撑近战扫掠（Weapon Sweep）、AoE 球体/盒体判定、穿透射线或阵营/标签过滤。

### 选定方案
- **统一纯数据查询协议（`crates/dojo-schema/src/physics_query.rs`）**：定义 `PhysicsQueryShape`（`sphere` / `box` / `capsule`）、`PhysicsQueryFilter`（`excludeEntityIds`、`includeEntityIds`、`requiredTags`、`anyTags`、`excludeTags`、`includeTriggers`、`includeSolid`、`maxHits`）、`PhysicsQueryRequest` 与 `PhysicsQueryHit`。
- **Rapier3D 单一查询内核（`crates/dojo-physics/src/world.rs`）**：
  - 新增 `query_raycast`、`query_raycast_all`、`query_shape_cast`、`query_shape_cast_all`、`query_overlap` 与统一入口 `execute_query`。
  - 默认 `includeSolid: true, includeTriggers: false`，延续实体几何查询忽略 sensor 触发器的约定，仅在显式开启 `includeTriggers` 时命中触发区。
  - `PhysicsWorld::build_from_resolved_scene` 记录实体标签（`entity_tags`），在 Rapier `QueryFilter::predicate` 内完成实体过滤、标签过滤与禁用态过滤，避免近处被忽略目标遮挡远处有效目标。
  - 多命中结果按 `distance` 升序与 `entityId` 确定性排序。
- **双端同步桥接**：
  - `PieRuntimeState.physics` 调整为 `Arc<RwLock<PhysicsWorld>>`（仍严格归属单次 PIE，Stop 即销毁）。
  - 浏览器侧通过 `crates/dojo-web` 导出 `dojo_wasm_physics_query`（持有 `Weak<RwLock<PhysicsWorld>>`），由 `WasmRuntimeKernel.queryPhysics` 供给 `BrowserPieScripts`。
  - 原生侧通过 `ScriptVm::set_physics_query_handler` 将 `Weak<RwLock<PhysicsWorld>>` 注入 `QuickJsScriptVm` 全局函数 `__dojoPhysicsQuery`，`DOJO_SCRIPT_HOST_JS` 实现与浏览器端同构的 `world.physics` API。

### 取舍与原因
- 所有空间查询在 Rust `PhysicsWorld` 内同步执行，脚本无需异步回调或维护 JS 侧几何副本；使用 `Weak<RwLock<PhysicsWorld>>` 确保 `ExitPlayMode` 后历史句柄自动失效，守住 PIE 零残留红线。
- **当前边界**：`world.physics` 反映最近一次物理步进/同步后的碰撞体位姿；脚本在当前帧通过 `entity.transform.setPosition()` 移动运动学刚体后，其新位置将在下一次 `ApplyPieScriptTransforms` / `physics.step` 后进入查询管线。

### 影响范围
- `crates/dojo-schema/src/physics_query.rs`、`crates/dojo-schema/src/commands.rs`
- `crates/dojo-physics/src/world.rs`、`crates/dojo-physics/src/lib.rs`
- `crates/dojo-script-abi/src/{lib.rs, host_js.rs}`、`crates/dojo-script-qjs/src/lib.rs`
- `crates/dojo-runtime/src/lib.rs`、`crates/dojo-web/src/lib.rs`、`crates/dojo-cli/src/main.rs`
- `src/engine/scripting/{sdk.ts, ScriptRunner.ts}`、`src/engine/runtime/{RuntimeProtocol.ts, WasmRuntimeKernel.ts, BrowserPieScripts.ts}`
- `assets/scripts/{Health.ts, DamageZone.ts}`、`tools/verify_scene.mjs`
