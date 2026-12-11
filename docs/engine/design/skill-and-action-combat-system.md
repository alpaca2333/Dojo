# 角色动作状态机、技能系统与战斗运行时桥接设计

本文档记录 Dojo 引入 **TS 轻量角色状态机 + 数据驱动 SkillComponent**（参考 LFP 项目 `LFPSkillComponent` 与 `SchoolGirl_EmptyHand_*Ability` 体系）的架构决策、职责边界以及 Rust/WASM 运行时桥接协议。

---

## 1. 架构决策：TS 轻量状态机 + 数据驱动 SkillComponent

### 背景 / 问题
随着 `Health.ts` 与 `world.physics`（Rapier3D Hit Detection）就绪，需要在 Dojo 中实现 `SchoolGirl_EmptyHand` 的整套可玩战斗技能（4 段普攻、格挡弹反、方向冲刺、毁灭龙腾踢、聚气击、黑洞大招），并满足：
1. 属性与资产路径（动画、HitBox、消耗、冷却、VFX）外置配置化，可由编辑器 DataTable 编辑与热载；
2. 连段窗口、不可打断期、格挡拦截、冲刺取消等互斥/优先级关系清晰可控；
3. 严守 Dojo 的 **PIE 状态隔离红线**（所有可变战斗状态随 Play 创建、Stop 销毁）。

### 选定方案与取舍

- **角色状态机（`assets/scripts/combat/CharacterStateMachine.ts`）**：
  - 采用纯 TypeScript 轻量层次状态机（`IdleMove` / `Attack` / `Dash` / `Defend` / `Skill`），不照搬 UE LogicDriver 节点图与网络预测壳层（Dojo 当前聚焦单机/本地 PIE 与双端同步脚本内核）。
  - 统一管理 0.5s 普攻输入缓冲（`attackBufferWindow`）、2.0s 连段过期清零计时（`clearAttackStageTime`）、以及状态打断门禁（如 `Attack` 后摇可被 `Dash` 取消，但 `ForbidInterrupt` 期间禁止打断）。
- **技能组件与词条体系（`assets/scripts/combat/SkillComponent.ts`、`AffixSystem.ts`）**：
  - 吸收 LFP `LFPSkillComponent` 的核心骨架，剥离 UE GAS 与 Replication 复杂度：
    - **槽位解耦（`SkillSlot -> DataTable Row`）**：通过 `Game.AbilityConfig`（`assets/schemas/GameDataSchemas.ts` + `assets/data/SchoolGirlAbilities.dtable.json`）集中配置技能消耗、冷却、`.danim` 路径、HitBox 几何参数、伤害倍率、顿帧时长与 `.dvfx.json` 特效路径。
    - **时间轴事件与物理判定**：命中、吸附位移和投掷物生成等点事件由 `scheduleTimelineEvent` 按 Montage 播放位置触发。持续的输入、取消与防御窗口由 `.danim` NotifyState 配置，不在技能脚本里另起计时器。
    - **词条钩子（`AffixManager`）**：通过 `onApplyAttack` / `onDefended` 解耦 buff 与技能，支持可堆叠词条（如 `QiBurstStrikeAffix`：左右手挂持效，命中消耗 1 层并引发 2m 真气爆炸）。
- **按键映射与瞄准模式**：
  - `MouseLeft` -> Attack、`MouseRight` -> Defend、`Space` -> Dash、`KeyQ` -> Skill 1（DragonKick）、`KeyE` -> Skill 2（QiBurstAttack）、`KeyF` -> Skill 3（预留空槽）、`KeyR` -> Ultimate（BlackHole）。
  - 采用 **ARPG 光标水平面瞄准**：PIE 模式下鼠标指针投影至角色脚底水平面作为技能朝向与黑洞抛射落点；PIE 相机旋转改为中键拖动或 `Alt + 拖动`。

---

## 2. 在动画上配置战斗窗口

原先普攻能提前接段，是因为 `SkillComponent` 在 `AllowNextAttackStage` 开启且攻击输入已解禁时消费缓冲输入，再调用 `PlayPiePlayerAction`；Rust 动作 Slot 在新动作的 `blendIn` 内 crossfade 旧段和新段。移动没有对应的入口：动作通常设置 `lockMovement: true`，直到播放结束才交还移动控制。

现在两种转换都由动画窗口放行。在 Animation Editor 的 NotifyState 轨道创建或选中区间，在 Inspector 选择类型，拖动区间或直接编辑 `Start` / `Duration`：

| NotifyState 类型 | 行为 |
| --- | --- |
| `AllowNextAttackStage` | 允许使用缓冲的攻击输入进入下一段。仍需攻击输入未被 `DisableInputs` 屏蔽，并通过 TS 状态机门禁。它不修改 crossfade 的 `blendIn`。 |
| `AllowMoveCancel` | 区间内按住方向即可取消当前动作、清除动作位移并开始移动，姿势按动作的 `blendOut` 回到 Locomotion；没有方向输入就继续播放。`ForbidInterrupt`、`Unselectable` 或 `DisableInputs` 的 `Move` / `All` 优先阻止移动取消。未配置时，保持原动作锁定行为。 |
| `ForbidInterrupt` | 关闭普通打断门禁；不会替代专门的普攻接段门禁。 |
| `DisableInputs` | `inputTypes` 选择 `Move`、`Attack`、`Skills` 或 `All`。 |
| `Defending` / `Unselectable` | 只在当前动作的该区间内免伤；仅 `Defending` 可触发格挡反馈。 |

输入缓冲时长和连段计数的重置仍是状态机策略，不是单个动作的窗口。窗口是源片段上的 `[Start, Start + Duration)`；Rust 先映射 Montage 的分段、起播偏移及播放倍率，再按源片段时间和 `Min Weight` 采样。需要首帧生效的锁定窗口使用 `Min Weight = 0`。系统不采样仅用于混合姿势的 outgoing 动作，命中停顿不会使窗口提前结束。在同一模拟步，内核先消费有效移动取消，再向 TS 发布动作状态；窗口不会随淡出姿势继续生效。

SchoolGirl 的普攻四段、格挡、冲刺、DragonKick、BlackHole 已迁移到 `assets/animations/SchoolGirl/`。普攻、格挡和两个有动画的主动技能可在后摇移动取消；冲刺默认不配置该窗口，以保留曲线位移。`QiBurstAttack` 是瞬发词条，无动作窗口。格挡时长现在只改 `SchoolGirl_DefendKick.danim` 上的 `Defending`，不读 DataTable 的 `params.duration`。

---

## 3. Rust/WASM 与 `dojo/script` 桥接扩展

为支撑 TS 技能脚本在真实 3D 视口中驱动动画、物理、VFX 与动态投掷物，在 `crates/dojo-schema`、`crates/dojo-physics`、`crates/dojo-runtime` 与 `BrowserPieScripts.ts` 补齐四项轻量桥接（全部运行态严格收敛在 `PieRuntimeState` 与 `VfxRenderSystemState` 的 PIE 槽位中，Stop 即销毁）：

| 桥接能力 | 核心命令 / 事件 | 运行时归属与隔离方式 |
| --- | --- | --- |
| **动作覆盖、Montage Slot 融合、分段蒙太奇与曲线位移** | `PlayPiePlayerAction`（含 `segments`/`maxDuration`）/ `StopPiePlayerAction` / `SetPiePlayerActionRate` / `StartPiePlayerCustomMove` / `SetPieSpaceJumpEnabled` | `PlayerMotionMatchingRuntime` 在 `Locomotion` 之上维护类似 UE `FullBody` Montage Slot 的两级融合：`Locomotion <-> Slot`（按 `blendIn`/`blendOut` 做 Hermite 三次平滑）与 `Outgoing Montage -> Incoming Montage`（连击/闪避打断时同步推进旧 Montage 并在 `Incoming.blendIn` 内平滑交叉淡入），按 `C02_Dash_Attack_Distance` 曲线驱动位移，动作期放开 FootLock/GroundIK 并保留布料动力学 |
| **ARPG 光标瞄准** | `PieScriptStep.aimWorldPos` / `cameraYaw` | `step_pie_world` 每帧用 PIE 相机与 NDC 指针射线求交角色水平面；`WasmRuntimeKernel.setInput` 合并指针与键盘状态避免互相覆盖 |
| **动作窗口状态** | `PieScriptStep.actionState.windows` / `moveCancelled` | `PlayerMotionMatchingRuntime` 使用当前动作采样；`SkillComponent` 只读取与当前 action ID 匹配的窗口。移动取消时清理动作位移、轨道 VFX 和脚本的未触发点事件，姿势仍可淡出。 |
| **脚本与动画 NotifyState 3D VFX** | `SpawnPieVfx` / `UpdatePieVfx` / `StopPieVfx` 及 `.danim` `TrailVFX` NotifyState（`AnimNotifyRunner` -> `AnimVfxCommand`） | `VfxRenderSystemState.pie_script_vfx`；支持脚本生成与 `.danim` 动画轨道上的 `TrailVFX`（如 `SchoolGirl_Skill_DragonKick.danim` 挂接 `foot_l`），跟随父实体旋转并在 `ExitPlayMode` 自动清空 despawn |
| **动态物理球与受击位移** | `SpawnPieDynamicSphere` / `DestroyPieDynamicEntity` / `ApplyPieEntityImpulse` | 在 `PieRuntimeState` 与 Rapier `PhysicsWorld` 创建仅与静态世界碰撞（`GROUP_3 -> GROUP_1`）的动态球并每帧同步位姿给脚本（供 `BlackHoleActor` 吸附、伤害与爆炸） |

### 动作根位移由控制器统一应用

`PlayPiePlayerAction.useRootMotion` 控制动作是否向角色控制器提供根运动增量。设为 `false` 时，Montage 仍按 `.danim` 标记剥离姿势中的根骨 XZ / yaw（与退场 Montage 一致），但不应用动画根运动增量。这样，SchoolGirl 冲刺可由 `CustomMove` 单独驱动 3.5 米的碰撞位移，不会叠加模型偏移，再在淡出时拉回。此规则只作用于 PIE 动作覆盖；原始动画与预览不变。

---

## 4. 影响范围

- **Schema & 协议**：`crates/dojo-schema/src/commands.rs`、`src/engine/runtime/RuntimeProtocol.ts`、`src/engine/scripting/sdk.ts`、`crates/dojo-script-abi/src/host_js.rs`
- **Rust 内核**：`crates/dojo-physics/src/{world.rs, character_controller.rs}`、`crates/dojo-runtime/src/{lib.rs, player_anim.rs, vfx_bridge.rs}`
- **前端与输入桥接**：`src/engine/runtime/{WasmRuntimeKernel.ts, BrowserPieScripts.ts}`、`src/engine/scripting/ScriptRunner.ts`、`src/ui/viewport/ViewportInputController.ts`
- **数据表与战斗脚本**：`assets/schemas/GameDataSchemas.ts`、`assets/data/SchoolGirlAbilities.dtable.json`、`assets/scripts/combat/*`、`assets/scripts/abilities/schoolgirl/*`、`assets/scripts/TrainingDummy.ts`
- **VFX 与场景**：`assets/vfx/VFX_{Attack_Hit,Defend_Spark,DragonKick_Hit,QiBurst_Hand,QiBurst_Explode,BlackHole,Qi_Explosion}.dvfx.json`、`assets/prefabs/Player_SchoolGirl.dprefab.json`、`assets/scenes/SchoolGirl_Locomotion.dscene.json`
