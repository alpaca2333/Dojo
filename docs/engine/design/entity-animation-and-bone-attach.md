# 通用实体动画播放与骨骼挂载架构 (`EntityAnimPlayer` & `BoneAttachComponent`)

## 背景与问题

此前 Dojo 的 `.danim` 动画驱动能力仅围绕唯一玩家实体构建（`player_anim.rs` 绑定在 `CharacterController` 上，依赖 `MotionMatchingAssetCache` 与 `player_entity_id`）。非玩家实体（AI 敌人、可动机关、带武器挂件或随骨架发光的道具）存在以下能力缺口：

1. **多实体 `.danim` 播放缺失**：AI 脚本无法在 PIE 中触发任意骨骼网格实体播放 `.danim`、进行双轨平滑混合、或在 `holdEnd` / Notify 事件上与脚本状态机同步。
2. **通用骨骼挂件缺失**：变体武器、光学瞄准器、背包等子实体无法在 Edit 预览态与 PIE 运行态中复用同一套骨骼挂载约束，只能把所有武器硬编码塞进单一 `.glb`。
3. **骨骼世界坐标查询与 VFX 朝向控制缺失**：远程狙击激光指示器、枪口焰和武器电弧无法读取任意非玩家实体（包括多实体敌人）在动画最后一帧的实时骨骼坐标，且已生成的 `VfxHandle` 在发射后无法实时更新欧拉旋转角。

## 选定方案

按「引擎通用原语下沉 Rust，业务 AI 逻辑留守 TypeScript」的职责边界，新增以下无业务耦合、可跨实体复用的引擎原语：

1. **通用实体动画播放器 (`crates/dojo-runtime/src/entity_anim.rs`)**：
   - `EntityAnimPlayer` 支持任意带 `modelMesh` 的 PIE 实体按需捕获 glTF 骨骼节点树（`capture_gltf_skeleton_from_entity`），保留 `Armature` 到实体根节点的变换链（`compute_armature_to_entity_matrix`），执行双轨 Hermite 三次平滑 `Crossfade`、局部权重归一化、`holdEnd` 尾帧保持，并写入节点 `Transform`（compare-before-write 避免无变化触发脏标记）。
   - `AnimNotifyRunner` 在播放步进期间收集 `Notify` 事件（`PieEntityAnimEvent`），连同单次播放 `finished` 事件（携带 `playId` 与时间）通过 `RuntimeEvent::PieScriptStep.entityAnimEvents` 回传给 TS 脚本。
   - **PIE 隔离**：`entity_anims` 与 `entity_anim_events_scratch` 均生命周期绑定在 `PieRuntimeState` 中，`ExitPlayMode` 自动释放；解码后的 `Arc<DanimClip>` 只读共享于 `MotionAssetBank`。

2. **世界骨骼姿态缓存与按需查询 (`PieBonePoseCache`)**：
   - 玩家与通用实体每帧动画求值后，将各自骨架及 `component_matrices` 发布至 `PieRuntimeState.bone_poses`（`Arc<RwLock<PieBonePoseCache>>`）。
   - `dojo-web` 仅持有 `Weak<RwLock<PieBonePoseCache>>`，暴露 `dojo_wasm_query_bone_pose` 查询口给 `WasmRuntimeKernel.queryBoneWorldPosition` 及 `world.anim.getBoneWorldPosition(entityId, boneName, offset)`，避免每帧向 JS 全量推送全场景骨骼数组。

3. **通用骨骼挂载组件 (`BoneAttachComponent` + `sync_bone_attachments`)**：
   - 在 `ComponentRegistry.ts` 注册通用 `boneAttach` 组件（`boneName` / `offset` / `rotationDeg`），`scene_spawner.rs` 在 Edit 与 PIE 世界统一挂载 `BoneAttachComponent`。
   - `bone_attach.rs` 中的 `sync_bone_attachments` 一次性 BFS 查找并缓存父实体子孙树下的目标骨骼 `Entity`，在 `step_pie_world` 后按骨骼到父实体局部空间计算子实体本地 `Transform`（使用 compare-before-write 与 `ParamSet` 保证无多余变更与 `O(1)` 热路径开销）。

4. **脚本动画与 VFX 控制接口扩充 (`sdk.ts` / `BrowserPieScripts.ts` / `vfx_bridge.rs`)**：
   - 暴露 `world.anim`（`play` / `stop` / `setPlayRate` / `getBoneWorldPosition`）及实体信号 `anim:finished` / `anim:notify`。
   - `VfxHandle.setRotationDeg(x, y, z)` 通过 `UpdatePieVfx.rotationDeg` 更新运行中粒子/网格特效的四元数朝向。
   - `vfx_bridge.rs` 中骨附着追踪同时支持玩家 `player_anim` 与通用实体 `pie.entity_anims`。
   - `BrowserPieScripts.preloadDataAssets()` 自动扫描场景实体脚本 `props` 引用的 `.dtable.json` / `.ddata.json` 及其内部引用的 `.danim` / `.dvfx.json` 资产并预注册到 Rust 银行。

5. **确定性单帧步进原语 (`StepPieFrame`)**：
   - 在 `RuntimeCommand` 与 `DojoEngine.stepPlayFrame()` 中接入 `StepPieFrame { dt }`，在 `PieRuntimeState` 上持有瞬态 `pending_step_dt` / `active_step_dt`：保持 `paused = true` 的前提下以精确 `dt` 单步推进物理、玩家与通用实体动画、相机震动、`vfx_bridge` 模拟及 `Time<Virtual>` / `Time<()>`，下一空闲帧自动归零冻结，既修复了编辑器单步按钮又支持零失真 60fps 离线推帧录屏。

## 取舍与原因

- **单独维护 `EntityAnimPlayer` 而非复用单玩家 `PlayerAnimRuntime`**：`player_anim.rs` 强耦合 `CharacterController`、`MotionMatching` 轨迹匹配与动作窗口；强行复用会让大量仅播放固定片段或简单状态机的 AI 实体及机关背负运动匹配与输入状态负担，拆分出职责单纯的 `EntityAnimPlayer` 更易于验证与隔离。
- **独立 `boneAttach` 子实体挂载而非内联在 `.glb` 内部显隐**：子实体方案可直接利用现有 `modelMesh`、`materialOverrides`、`enabled` 显隐切换（如投掷物出手瞬间隐藏手上道具）及 Edit 态所见即所得，无需为每个变体重新导出整套带骨骼的 `.glb`。
- **骨骼按需拉取 (`Weak<RwLock<...>>`) 而非每帧序列化全量骨骼事件**：大多数帧脚本只关心个别攻击帧或枪口骨位置，按需查询可将 JS/WASM 跨边界数据拷贝降为零常驻开销。

## 影响范围

- **Rust Schema / Runtime / Render / Web / QuickJS**：`crates/dojo-schema/src/commands.rs`、`crates/dojo-runtime/src/{entity_anim.rs,bone_attach.rs,player_anim.rs,vfx_bridge.rs,lib.rs,damage_numbers.rs}`、`crates/dojo-render/src/{lib.rs,scene_spawner.rs}`、`crates/dojo-web/src/lib.rs`、`crates/dojo-script-abi/src/host_js.rs`。
- **TypeScript 引擎层**：`src/engine/scene/ComponentRegistry.ts`、`src/engine/runtime/{RuntimeProtocol.ts,WasmRuntimeKernel.ts,BrowserPieScripts.ts}`、`src/engine/scripting/{sdk.ts,ScriptRunner.ts}`。
