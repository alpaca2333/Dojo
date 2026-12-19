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
  - 统一管理 0.5s 普攻输入缓冲（`attackBufferWindow`）、2.0s 连段过期清零计时（`clearAttackStageTime`）、以及状态打断门禁（`Dash` 可取消 `Attack` 的任意阶段，不受普攻的 `ForbidInterrupt`、`Unselectable` 或输入窗口限制；仍遵守冲刺自身的消耗和冷却。其他动作打断规则不变）。
- **技能组件与词条体系（`assets/scripts/combat/SkillComponent.ts`、`AffixSystem.ts`）**：
  - 吸收 LFP `LFPSkillComponent` 的核心骨架，剥离 UE GAS 与 Replication 复杂度：
    - **槽位解耦（`SkillSlot -> DataTable Row`）**：通过 `Game.AbilityConfig`（`assets/schemas/GameDataSchemas.ts` + `assets/data/SchoolGirlAbilities.dtable.json`）集中配置技能消耗、冷却、`.danim` 路径、HitBox 几何参数、伤害倍率、顿帧时长与 `.dvfx.json` 特效路径。
    - **时间轴事件与物理判定**：普攻命中由 `.danim` 上的 `HitDetection` 点通知触发；吸附位移、投掷物生成和旧技能的命中等仍可用 `scheduleTimelineEvent`。持续的输入、取消与防御窗口由 `.danim` NotifyState 配置，不在技能脚本里另起计时器。龙腾踢的脚部判定使用 `.danim` 的 `HitboxWindow` NotifyState（绑 `foot_l`）配合 `world.physics.shapeCastAll` 做球体扫掠。
    - **词条钩子（`AffixManager`）**：通过 `onApplyAttack` / `onDefended` 解耦 buff 与技能，支持可堆叠词条（如 `QiBurstStrikeAffix`：左右手挂持效，命中消耗 1 层并引发 2m 真气爆炸）。
- **按键映射与瞄准模式**：
  - **龙腾踢命中**：踢击拖尾跟随脚骨，爆炸独立留在受击点。金白尖芒标记接触瞬间，橙红火团径向崩开，错峰上扬的火舌与热浪表现燃烧，末段仅留零散余烬。复用拖尾火焰遮罩保持色形一致；不用持续发射，单次命中 460 ms 内收尾，避免多目标命中遮住后续动作。**攻击检测**同样跟随 `foot_l`：动画上的 `HitboxWindow`（`bone: "foot_l"`、`radius: 0.32`，区间 `[0.2291, 0.4333)`）由内核每步发布骨骼世界球心，脚本在上一帧与当前帧球心之间做球体 sweep，并对当前球心补一次 overlap，保证高速突进不穿模；每次施放对同一目标只结算一次。
  - **聚气击视觉节奏**：区别于黑洞的持续内吸，E 用径向扩散的紫色气浪和青白尖芒。双手在 1.2 秒循环内按强、弱、重三拍泄气；贴手层绑定骨骼，短残焰按移动距离在世界空间补点，避免挥拳时整团特效跟着平移。命中爆炸不旋转：闪光、放射碎芒和压力波同时起爆，约 80 ms 内波前推进至最大半径的四分之三，205 ms 内发光波峰消散，折射余波继续缓慢外扩至 320 ms，420 ms 内收尾。外圈折射跟随波前，中心放射纹不挖空，用随波放大的静态噪声弯曲纹路。外围四条淡紫半透明弧带沿各自固定朝向扩张、错时溶解，不沿用黑洞的环绕旋转。视觉沿用词条的挂点、命中位置与范围缩放，不另设伤害判定。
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
| `ForbidInterrupt` | 关闭普通打断门禁；不限制 `Attack → Dash`，也不会替代专门的普攻接段门禁。 |
| `DisableInputs` | `inputTypes` 选择 `Move`、`Attack`、`Skills` 或 `All`。 |
| `Defending` / `Unselectable` | 只在当前动作的该区间内免伤；仅 `Defending` 可触发格挡/弹反反馈。`Unselectable` 免疫所有外部伤害（含 `ignoreInvulnerability` 伤害，且远程投射物直接穿透），并在引擎运行时层（玩家 `PlayerMotionMatchingRuntime` 与所有非玩家角色 `EntityAnimPlayer`）自动通过独立优先级标记 `mesh_overlay::UnselectableOverlay` 驱动三层统一视觉反馈：（1）以缓存的单 Pass `Opaque` Bayer Dither 相位变体（`materials/UnselectablePhase.dmat.json`）临时替换本体材质并关闭地面实影，压低饱和度至冷银灰、保留锐利银白 Fresnel 轮廓并压制低优先级 Overlay，结束时无损恢复原本体材质、阴影与脚本 `OverlayOverride`；（2）PIE 隔离的 `crates/dojo-runtime/src/afterimage.rs` 在进入瞬间与位移沿途捕获静态姿势残影（共享蒙皮网格与池化 `materials/UnselectableAfterimage.dmat.json` 材质，布料输出网格单帧冻结，走 `globals.time` 着色器时钟平滑淡出，退出 Play 自动清空）；（3）`crates/dojo-runtime/src/health_bar.rs` 同步将不可选中目标的头顶血条置灰半透。TS 侧 `BrowserPieScripts.actions.play` 会在首帧同步采样预加载 `.danim` 窗口，避免第 0 帧漏伤。 |

输入缓冲时长和连段计数的重置是脚本侧策略，不是单个动作的窗口。窗口是源片段上的 `[Start, Start + Duration)`；Rust 先映射 Montage 的分段、起播偏移及播放倍率，再按源片段时间和 `Min Weight` 采样。需要首帧生效的锁定窗口使用 `Min Weight = 0`。系统不采样仅用于混合姿势的 outgoing 动作，命中停顿不会使窗口提前结束。在同一模拟步，内核先消费有效移动取消，再向 TS 发布动作状态；动作位移、点事件和普通窗口立即结束，不随淡出姿势继续生效。

若移动取消时 `AllowNextAttackStage` 已开启且攻击输入未被屏蔽，内核保留独立的连段时钟，按原 Montage 的时间映射和播放速率继续采样（以取消时权重判断 `Min Weight`，不受淡出权重影响）。窗口关闭、攻击输入再次被屏蔽或 Montage 到达终点即失效，不会重新开启。TS 只用匹配的普攻动作 ID 来续接：同帧或移动中按下攻击都可接下一段，超出原窗口就从第一段开始。这样无需延长原窗口，也不会让已取消动作的格挡、无敌或命中事件恢复。

### 命中震屏

震屏预设集中在 `assets/data/CameraShakes.dtable.json`。脚本调用 `world.playCameraShake('AttackHit')` 只传行名（可选 `{ strengthScale }` 等比缩放横/纵振幅与滚转角，时长和频率不变）；每行可调持续时间（秒）、频率（Hz）、相机局部横/纵向振幅（米）和滚转角（度）。空值、不存在的行和非法参数不播放。`SchoolGirlAbilities.dtable.json` 的 `hitCameraShake` 引用预设：普攻用 `AttackHit`（短促），龙腾踢用 `DragonKickHit`（更强、更长）。一次判定至少成功应用一次伤害才播放，多个形状或多个受击者不叠加；龙腾踢的后续扫掠对同一受击者不重复触发。普攻仍由各段动画的 `HitDetection` 通知决定命中帧，不把震屏绑到挥击 VFX 或技能启动。

带聚气击（E）时，命中结算先播放技能自身震屏，再延迟刷新 `onApplyAttack` 词条事件；`QiBurstStrikeAffix` 随真气爆炸以 `strengthScale: 1.35` 重放同一行预设，因此带 E 的震屏始终比不带 E 的同一击略强，而不会被后续的基础命中反馈覆盖。

普攻的 `SnapToTarget` 参数集中在 `Game.AbilityConfig`（`assets/data/SchoolGirlAbilities.dtable.json` 的 `EmptyHand_Attack.snap`：`stopDistance` 默认 `0.8m`、`maxRange` `3.5m`、`duration` `0.1s`、`maxAngleDeg` `45°`），编辑器数据表可一键调整并作用于全部四段连击。筛选时仅在玩家当前瞄准方向的前向扇区、水平半径及高度容差（默认 `2.0m`）内匹配存活敌人，并按方向偏角、光标接近度与距离综合打分：鼠标瞄向敌人反方向或侧向时不会向身后/身旁敌人吸附，多敌人共存时优先选中鼠标指向的目标而非单纯距角色最近的敌人。`AttackAbility` 在起招瞬间捕获本次鼠标瞄准方向与落点；若起招时已命中前向目标则从第 0 帧关闭动画根位移防止前摇偷步。吸附距离规则为：目标距离大于 `stopDistance` 时推进 `distance - stopDistance` 停在 `stopDistance` 处，小于等于 `stopDistance` 时发 `distance = 0` 保持原点仅对齐朝向；内核在 `custom_move` 结束与零距离吸附时清零 `CharacterController` 水平速度并同步更新动作 `target_yaw_rad`，杜绝高速线性吸附后的刹车惯性滑冲与朝向回弹。扇区内没有有效目标时保持原瞄准方向与动画根运动前进。

浏览器脚本和原生脚本均从同一张表取参数，Rust 在单次 Play 会话内播放衰减后的局部偏移。新的单次请求替换当前单次震动，不累计振幅；按真实帧时间衰减、暂停冻结、Stop 清空。需要随场域或技能生命周期持续震动时（如黑洞大招存在期间的 `BlackHoleLoop`），脚本可传 `{ id, loop: true }` 启动按 `id` 管理的持续震动，并在引爆或销毁时调用 `world.stopCameraShake(id)` 停止；多个重叠持续震源取最强者不叠加，与单次命中/引爆震屏独立叠加且互不覆盖，淡入采用平滑包络（复用行内 `durationSec`，上限 `0.5s`）。相机在变换传播前叠加效果，输入、跟随和瞄准仍使用未震动的轨道相机。该路径不自动触发历史动画编辑器里的 `CameraShake` Notify。

SchoolGirl 的普攻四段、格挡、冲刺、DragonKick、BlackHole 已迁移到 `assets/animations/SchoolGirl/`。普攻、格挡和两个有动画的主动技能可在后摇移动取消；冲刺默认不配置该窗口，以保留曲线位移。`QiBurstAttack` 是瞬发词条，无动作窗口。格挡时长现在只改 `SchoolGirl_DefendKick.danim` 上的 `Defending`，不读 DataTable 的 `params.duration`。

---

### 2.1 战斗指令缓存

按键可能早于动画开放出招窗口。`SkillComponent` 在当前 PIE 实例内按技能槽记录被动作窗口挡住的指令：普攻保留 0.5 秒，普通技能、大招和闪避保留 0.2 秒，使用模拟时间。同槽再次按下刷新，松开不取消。未配置、冷却中、资源不足或未通过技能自身检查的指令会丢弃；重试时也重新检查。缓存不延长动画窗口，已进入普攻时按下的连段指令只能接续当前连段，不能在连段结束后自动重开第一段。

SchoolGirl 控制器按闪避 → 大招 → Q/E/F → 格挡 → 普攻的顺序尝试，跳过不能执行的槽位。每步最多激活一条，成功后清空其他待执行指令，避免旧输入在新动作后补发。闪避缓存不绕过原有打断规则，方向取实际执行时的移动输入（无输入时取角色朝向）。格挡仍只响应当步按下，不进入缓存。

### 2.2 单次攻击检测与练习 NPC

持续判定窗口不适合离散打击：普攻改用 Animation Editor 的 **HitDetection** 点通知。每个通知的 `profileIndex` 从 0 开始，对应当前技能行的 `impactProfiles` 和 `damageRates`。SchoolGirl 四段普攻分别配置 1、2、1、2 个通知；同一帧内跨过多个通知时按播放顺序结算。原有技能的 `hitBoxes` 和动画 `HitboxWindow` 定义不需要迁移。

一个 Profile 可组合多个盒体和球体。`offset` 是角色本地米制坐标（`+Z` 朝前）；`extent` 对盒体是半尺寸，对球体只取 X 作为半径。内核以 Montage 分段及速率计算点的首次跨越，仅在该模拟步随 `actionState.hitDetections` 发送；静止、淡出的旧动作和移动取消不会重发。脚本按匹配的动作 ID 消费，用该步角色的位置及实际旋转变换几何体，不重新根据鼠标瞄准取朝向。每个形状做一次 Rapier overlap，同一通知的多个形状命中同一实体只扣一次血；后续通知可以再次命中，由 `Health` 处理免伤和阵营规则。

默认 `Playground` 和 `SchoolGirl_Locomotion` 各有三个被动的 `NPC_SchoolGirl` 练习目标。`Health.healthBarHeight` 大于 0 时，浏览器 PIE 通过 `SetPieHealthBar` 将初始血量和后续变动比率交给 Bevy UI，不增加 React 状态或逐帧脚本查询。Bevy 将头顶锚点投影至当前 PIE 相机，离屏时隐藏，停止或重新 Play 时清理。玩家自身（`Player_SchoolGirl.dprefab.json`）已将 `healthBarHeight` 设为 `0` 以隐藏头顶血条，改为通过左下角玩家战斗 HUD 展示生命与真气。Native QuickJS 目前未桥接玩家动作或此 UI 发布接口。

### 2.3 玩家战斗 HUD 与受击方向指示器（Bevy UI + 自定义 `UiMaterial`）

为在浏览器 WebGPU WASM 与原生 `dojo-player` 双端共享同一套战斗 HUD，并遵守主线程性能与 PIE 隔离红线，玩家战斗 HUD 由 Bevy 0.20 UI 布局与 3 个定制 WGSL `UiMaterial` 原生渲染（`crates/dojo-runtime/src/player_hud.rs`）：

- **选定方案与隔离边界**：
  - `ScriptWorldApi.hud`（可选接口）由 `BrowserPieScripts` 挂载到单次 PIE 会话，负责接收 `Health.ts`（仅 `player` 标签实体）的生命/受击事件与 `SchoolGirl_EmptyHand_Controller.ts` 的 Q/E/F/R 四技能冷却、真气消耗、激活态与 `QiBurstStrikeAffix` 层数。
  - `PiePlayerHudStore` 完成 ~33Hz 冷却量化、0 边界强制同步与静止跳过，仅在产生实质视觉变化时发送 `RuntimeCommand::SetPiePlayerHud` 给 Rust 内核；静止态每帧 0 命令、0 组件写入、0 `Assets::get_mut()`。
  - **Bevy UI + 3 个 WGSL `UiMaterial` 着色器**：
    - `HudBarMaterial`（`hud_health_bar.wesl`）：斜切刀锋血条、延迟掉血追赶残影、三态变色、4 等分刻度、末端发光白刃、低血呼吸脉动及纤细真气条。
    - `HudSkillSlotMaterial`（`hud_skill_slot.wesl`）：SDF 八角切角边框、内嵌 256px 技能艺术图标 PNG（源 SVG 位于 `src/ui/viewport/hud/icons/`）、顺时针扇形冷却暗幕、发光扫描亮刃、沿八角外周精准走线的双层充能光轨与冷却就绪星爆闪光；外挂 Bevy `Text`（内嵌 63KB 中英子集字体）、聚气层数圆形徽章、立体按键帽 `Q/E/F/R` 与技能短名。
    - `HudDamageIndicatorMaterial`（`hud_damage_indicator.wesl`）：全屏单 Draw Call 渲染最多 5 个实时追踪的中心环绕月牙刃弧、精准外指箭尖、全向四弧与克制单侧边缘微红晕。
  - **Viewport 连续缩放与 PIE 清理**：按 `camera.logical_viewport_rect()` 连续计算 `u = clamp(min(w/1280, h/720), 0.44, 1.35)`（字号整像素量化防图集爆炸，超窄视口自动防重叠）；绑定 `UiTargetCamera(pie.camera_entity)`，进入/退出 Play Mode 或切新 PIE 相机时自动 `despawn` 清空。
  - **受伤来源方向追踪**：`Health.ts` 在玩家受击时通过 `world.hud?.reportDamage(...)` 上报 `sourceEntityId` 与兜底位置；`BrowserPieScripts` 在每步结合玩家位置、伤害来源 Actor 实时坐标（若来源已销毁则回退受击瞬间快照）和 `cameraYaw` 投影到相机水平视图平面（与 `DojoOrbitCamera` 的 `forward = (-sin yaw, -cos yaw)`、`right = (cos yaw, -sin yaw)` 严格对齐），支持视角旋转时实时跟随、同源重复受击合并刷新与自然衰减。

龙腾踢改用动画自带的 `HitboxWindow` NotifyState 做持续判定：`PlayerMotionMatchingRuntime` 按源片段时间与 `minWeight` 采样活动窗口，在最终动画姿势上解析骨骼（`bone`/`socket`）与局部偏移，得到世界球心并随 `actionState.hitboxWindows` 发布；动作结束、被取消或移动取消后立即清空。脚本按窗口 `id` 缓存上一帧球心，用 `world.physics.shapeCastAll` 沿位移方向做球体 sweep，并在当前球心做一次 `overlapSphere` 兜底；命中候选按技能伤害规则调用 `performAttackDamage`，同一次施放用集合去重。动画编辑器里可直接调整 `Attach To` 与 `Radius` 并看到预览判定球，不再为龙腾踢在 DataTable 配置静态 `hitBoxes`。

## 3. Rust/WASM 与 `dojo/script` 桥接扩展

为支撑 TS 技能脚本在真实 3D 视口中驱动动画、物理、VFX 与动态投掷物，在 `crates/dojo-schema`、`crates/dojo-physics`、`crates/dojo-runtime` 与 `BrowserPieScripts.ts` 补齐四项轻量桥接（全部运行态严格收敛在 `PieRuntimeState` 与 `VfxRenderSystemState` 的 PIE 槽位中，Stop 即销毁）：

| 桥接能力 | 核心命令 / 事件 | 运行时归属与隔离方式 |
| --- | --- | --- |
| **动作覆盖、Montage Slot 融合、分段蒙太奇与曲线位移** | `PlayPiePlayerAction`（含 `segments`/`maxDuration`）/ `StopPiePlayerAction` / `SetPiePlayerActionRate` / `SetPiePlayerActionRootMotion` / `StartPiePlayerCustomMove` / `SetPieSpaceJumpEnabled` | `PlayerMotionMatchingRuntime` 在 `Locomotion` 之上维护类似 UE `FullBody` Montage Slot 的两级融合：`Locomotion <-> Slot`（按 `blendIn`/`blendOut` 做 Hermite 三次平滑）与 `Outgoing Montage -> Incoming Montage`（连击/闪避打断时同步推进旧 Montage 并在 `Incoming.blendIn` 内平滑交叉淡入），按 `C02_Dash_Attack_Distance` 曲线驱动位移，动作期放开 FootLock/GroundIK 并保留布料动力学；`SetPiePlayerActionRootMotion` 允许脚本在吸附后关闭当前动作的根位移 |
| **ARPG 光标瞄准** | `PieScriptStep.aimWorldPos` / `cameraYaw` | `step_pie_world` 每帧用 PIE 相机与 NDC 指针射线求交角色水平面；`WasmRuntimeKernel.setInput` 合并指针与键盘状态避免互相覆盖 |
| **动作窗口状态** | `PieScriptStep.actionState.windows` / `hitboxWindows` / `moveCancelled` / `moveCancelComboOpen` | `PlayerMotionMatchingRuntime` 按当前动作采样普通窗口与 `HitboxWindow` 骨骼世界球心；移动取消时清理动作位移、轨道 VFX 和未触发的脚本点事件，只通过 `moveCancelComboOpen` 发布剩余的连段资格。`SkillComponent` 按 action ID 匹配消费。 |
| **脚本与动画 NotifyState 3D VFX** | `SpawnPieVfx` / `UpdatePieVfx` / `StopPieVfx` 及 `.danim` `TrailVFX` NotifyState（`AnimNotifyRunner` -> `AnimVfxCommand`） | `VfxRenderSystemState.pie_script_vfx`；支持脚本生成与 `.danim` 动画轨道上的 `TrailVFX`（如 `SchoolGirl_Skill_DragonKick.danim` 挂接 `foot_l`），跟随父实体旋转并在 `ExitPlayMode` 自动清空 despawn |
| **动态物理球与受击位移** | `SpawnPieDynamicSphere` / `DestroyPieDynamicEntity` / `ApplyPieEntityImpulse` | 在 `PieRuntimeState` 与 Rapier `PhysicsWorld` 创建 `worldOnlyPhysics` 预设（`physicsBody -> worldStatic`）的动态球并每帧同步位姿给脚本（供 `BlackHoleActor` 吸附、伤害与爆炸） |

### 动作根位移由控制器统一应用

`PlayPiePlayerAction.useRootMotion` 控制动作是否向角色控制器提供根运动增量。设为 `false` 时，Montage 仍按 `.danim` 标记剥离姿势中的根骨 XZ / yaw（与退场 Montage 一致），但不应用动画根运动增量。这样，SchoolGirl 冲刺可由 `CustomMove` 单独驱动 3.5 米的碰撞位移，不会叠加模型偏移，再在淡出时拉回。此规则只作用于 PIE 动作覆盖；原始动画与预览不变。

---

## 4. 影响范围

- **Schema & 协议**：`crates/dojo-schema/src/commands.rs`、`src/engine/runtime/RuntimeProtocol.ts`、`src/engine/scripting/sdk.ts`、`crates/dojo-script-abi/src/host_js.rs`
- **Rust 内核**：`crates/dojo-physics/src/{world.rs, character_controller.rs}`、`crates/dojo-runtime/src/{lib.rs, player_anim.rs, player_hud.rs, vfx_bridge.rs}`、`crates/dojo-runtime/src/shaders/hud_*.wesl`、`crates/dojo-runtime/assets/hud/*`
- **前端与输入桥接**：`src/engine/runtime/{WasmRuntimeKernel.ts, BrowserPieScripts.ts, PiePlayerHudStore.ts}`、`src/engine/scripting/ScriptRunner.ts`、`src/ui/viewport/{ViewportInputController.ts, ViewportPanel.tsx}`、`src/ui/viewport/hud/{PlayerCombatHud.tsx, SkillIcons.tsx, player-hud.css}`
- **数据表与战斗脚本**：`assets/schemas/GameDataSchemas.ts`、`assets/data/SchoolGirlAbilities.dtable.json`、`assets/scripts/combat/*`、`assets/scripts/abilities/schoolgirl/*`、`assets/scripts/TrainingDummy.ts`
- **VFX 与场景**：`assets/vfx/VFX_{Attack_Hit,Defend_Spark,DragonKick_Hit,QiBurst_Hand,QiBurst_Explode,BlackHole,Qi_Explosion}.dvfx.json`、`assets/prefabs/Player_SchoolGirl.dprefab.json`、`assets/scenes/SchoolGirl_Locomotion.dscene.json`
