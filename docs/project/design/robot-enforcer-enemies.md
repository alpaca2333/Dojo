# A.R.I.S.E. Tactical Security Droid ("Robot Enforcer") 敌人家族设计与落地

## 背景与目标

为 Dojo Playground 构建一套完整可用的硬表面战术安保机器人敌人家族，覆盖：
1. 原型概念设定、Blender 刚性骨骼蒙皮主模型（28 骨 / `1.800 m` 身高 / 6 件模块化装备）与 13 段零跳变衔接动画；
2. 4 种兼具配色/自发光区分与独特外形挂件、差异化 AI 战斗行为的战术变体；
3. 高美感二次元风格化特效（16 个 `.dvfx.json` + 2 个材质 Overlay + 4 组 Camera Shake）；
4. 纯 TypeScript + DataTable 业务分层，直接落地 `assets/scenes/Playground.dscene.json`。

### 造型迭代（拟人装甲 → 硬朗喜剧废土机械 `CCTV-Toaster Junk-Cop`）

- **问题**：初代 `AR-09` 主体偏向全包拟人紧身装甲，`53°` 广角平滑 + `WEIGHTED_NORMAL` 与大倒角导致轮廓过于圆润柔和、缺乏机械裸露缺口与喜剧反差感。
- **选定方案**：在 **28 根骨骼坐标、层级、`inverseBindMatrices` 与 13 段 `.danim` 100% 字节级不变**的前提下，采用 **方案 A（`CCTV-Toaster Junk-Cop`）** 重制高精细硬表面网格：
  - 将平滑折角阈值收紧至 `25°` 并移除 `WEIGHTED_NORMAL`，全面改为锐利折面、凹槽百叶、外凸六角螺栓、裸露双液压腰杆（`piston_l/r`）、细管四肢与残缺歪斜铆接铁皮（`M_Robot_Frame` 裸露占比约 `54.50%`）。
  - 主体细节扩充至 **`26,036` 三角面**（`45,348` 刚性顶点），同步重制 6 件喜剧工业风挂件（电击双叉棍 `5,248` / 脉冲射钉步枪 `4,304` / 超大监控探头 `3,072` / 铁笼燃烧瓶 `3,848` / 双燃料桶背包 `4,948` / 高压锅警灯自爆核 `4,140` 三角面），并对变体涂装材质（`M_Robot_*Armor*` / `*Secondary*`）调高哑光粗糙度至 `0.54–0.60`。
- **取舍与原因**：相比重做骨架并重烘 13 段 `.danim`，锁死 28 骨 Rest Pose 并保持武器原点/枪口 `[0, 0.09, 0.63]` 与 `Slam` 砸地高度约束，可让全部 13 段动画、4 个 Prefab、AI 脚本与 16 个 VFX 零改动直接复用，仅替换 `.glb` 模型与微调材质粗糙度即可完成彻底换皮升级。
- **影响范围**：`assets/models/RobotEnforcer/*.glb`、`assets/models/RobotEnforcer/materials/M_Robot_*.dmat.json` 及 `docs/project/design/assets/robot-enforcer/`；`SK_RobotEnforcer.dmesh.json`、`assets/animations/RobotEnforcer/*.danim`、Prefab、AI 脚本与场景文件保持不变。

## 选定方案与分层架构

### 1. 概念原型与 3D 资产管线

- **概念原画**：[`docs/project/design/assets/robot-enforcer/01_concept_sheet.png`](assets/robot-enforcer/01_concept_sheet.png)（方案 A：`CCTV-Toaster Junk-Cop` 正/侧/背三视图及四变体挂件方案）。
- **Blender 主体与挂件**：经独立无头 `pi` 子 Agent（`openai-codex/gpt-6.3-astra:high`）于 `/data1/Projects/blender-test/robot_enforcer` 构建并完成高精细硬表面精修：
  - 主体骨骼网格：`assets/models/RobotEnforcer/SK_RobotEnforcer.glb`（`26,036` 三角面、`25°` 硬折面）及绑定描述 `SK_RobotEnforcer.dmesh.json`（`rootBone: "root"`，`pelvisBone: "pelvis"`，28 骨刚性权重 `1.0`，脚底 glTF `Y = 0.000 m`，正面 `+Z`）。
  - 模块化装备：`SM_Robot_StunBaton.glb`（5,248 tris）、`SM_Robot_PulseRifle.glb`（4,304 tris）、`SM_Robot_OpticPod.glb`（3,072 tris）、`SM_Robot_MolotovCanister.glb`（3,848 tris）、`SM_Robot_AmmoPack.glb`（4,948 tris）、`SM_Robot_VolatileCore.glb`（4,140 tris），统一共用 `M_Robot_Armor` / `M_Robot_ArmorSecondary` / `M_Robot_Frame` / `M_Robot_Emissive` 四通道材质槽，各 Prefab 通过 `boneAttach` + `materialOverrides` 实现零重复导出换装。
  - 模型与装备四视图渲染检验：[`docs/project/design/assets/robot-enforcer/02_blender_model_turntable.png`](assets/robot-enforcer/02_blender_model_turntable.png)。
  - 高精细硬表面局部特写（变焦镜头、百叶检修门、双液压腰杆、夹爪与靴底齿纹）：[`docs/project/design/assets/robot-enforcer/03b_blender_detail_closeup.png`](assets/robot-enforcer/03b_blender_detail_closeup.png)。

### 2. 13 段动画与零跳变状态拓扑

全部 13 段既有 `.danim` 动画位于 `assets/animations/RobotEnforcer/*.danim`（60 Hz 采样，28/28 骨骼匹配度 100%，与新网格兼容性经 `audit.py` + `compatibility.json` 逐字节校验一致）：
- **基准收敛姿态闭环**（经 `588` 次衔接对比最大角度误差 `0.000°` / 位置误差 `0.000 m`，`240 Hz` 全动作 `3,147` 次采样最小脚底高度 `-4.655 mm`）：
  - `Idle` (`1.60s`, Loop) ↔ `Run_Start` (`0.42s`) → `Run_Loop` (`0.68s`, Loop) → `Run_Stop` (`0.48s`) → `Idle`
  - `Idle` ↔ `Charge_Start` (`0.36s`) → `Charge_Loop` (`0.46s`, Loop) → `Attack_SelfDestruct` (`0.72s`)
  - 所有攻击（`Baton_Swing` `0.92s`、`Baton_Slam` `1.12s`、`Rifle_Shoot` `1.05s`、`Throw` `1.08s`）与受击 `Hit_React` (`0.40s`) 均从 `Idle` 起势并精准收敛回 `Idle`；`Death` (`1.10s`) 播放完毕通过 `holdEnd: true` 保持倒地（`fallenY` 上界 `0.348 m`）。
  - 关键帧 Notify 精确对齐（如 `AttackStrike @ 0.38s`、`SlamImpact @ 0.52s` 砸地 `-4.091 mm`、`AimLockStart @ 0.08s`、`RifleFire @ 0.44s / 0.62s`、`ThrowRelease @ 0.50s`、`Detonate @ 0.66s`）。
  - 全部 13 段动作 65 帧关键姿态检查表：[`docs/project/design/assets/robot-enforcer/03_blender_anim_contact_sheet.png`](assets/robot-enforcer/03_blender_anim_contact_sheet.png)。

### 3. 四种变体与玩法机制 (`assets/data/RobotEnforcerVariants.dtable.json`)

| 变体 ID / Row | 外观配色 & 自发光（哑光铁皮涂装） | 挂件 (`boneAttach`) | 核心 AI 与交互特色 |
|---|---|---|---|
| `Melee_Arc` (`Enemy_Robot_Melee`) | 钴蓝哑光铁皮 + 珍珠白歪斜副板 + 电青 `#2de2ff` | 右手 `SM_Robot_StunBaton` (`weapon_r`) | 持棍电弧常驻、近身二连挥击 + 第三段双手跃砸 AoE；攻击命中处于 `Defend` 格挡窗口的玩家时触发弹反火花与自身硬直 |
| `Ranged_Pulse` (`Enemy_Robot_Ranged`) | 橄榄板岩灰 + 暗钛灰 + 翡翠绿 `#4dff91` | 右手 `SM_Robot_PulseRifle` + 头部右侧 `SM_Robot_OpticPod` (`head_accent`) | 保持 5.5–12m 射程与掩体横移绕墙，锁定瞬间从真实枪口骨生成 `VFX_Robot_Laser_Telegraph` 瞄准线并两连发等离子弹 |
| `Grenadier_Pyro` (`Enemy_Robot_Grenadier`) | 危险橙黄 + 炭灰 + 熔岩橙 `#ff7b1c` | 背部 `SM_Robot_AmmoPack` (`back_mount`) + 右手 `SM_Robot_MolotovCanister` | 出手瞬间隐藏手上燃烧瓶并按弹道方程抛射至目标地面：红圈预警 (`DangerZone`) → 玻璃爆裂 (`Molotov_Burst`) → 4.5s 燃烧火池持续伤害 |
| `Bomber_Overload` (`Enemy_Robot_Bomber`) | 暗红深绯 + 黄黑警示 + 超临界红粉 `#ff2e55` | 背部高压锅警灯核 `SM_Robot_VolatileCore` (`back_mount`) | 发现玩家即切换狂暴冲刺并启用 `RobotOverload.dmat.json` 能量外罩与背部尾焰，贴近 2.2m（或残血濒死）触发 0.72s 内爆倒计时后高伤炸裂与退散击飞并自毁 |

### 4. 纯 TS 模块分层与 PIE 隔离

- **Schema 与 DataTable**：`assets/schemas/GameDataSchemas.ts` 定义 `Game.RobotVariantConfig`；`assets/data/RobotEnforcerVariants.dtable.json` 集中管理数值、动画与 VFX 路径。
- **行为脚本**：
  - `assets/scripts/enemies/robot/RobotLocomotion.ts`：PIE 隔离的 6 态平滑位移与动画衔接控制器（胶囊体贴墙滑动、小队软分离、地形射线贴地、compare-before-write 减少无效脏写入）。
  - `assets/scripts/enemies/robot/RobotProjectileManager.ts`：等离子飞弹射线扫掠与抛物线燃烧瓶/火焰池 DoT 管理器（复用 `solveProjectileLaunchVelocity`）。
  - `assets/scripts/enemies/robot/RobotEnforcerAI.ts`：四变体共享 AI 状态机，无 `Math.random()`、无模块级可变全局状态，`onDestroy` 中完整停播销毁所有 VFX、重置 Mesh Overlay 并恢复子道具显隐。
- **场景落地**：放置于 `assets/scenes/Playground.dscene.json` 空旷的 `-X / -Z` 庭院区域，并附带静态战术掩体墙 `robot_cover_wall`。

## 实机 WebGPU 验收成果

- 编辑器四变体近距离同屏（含哑光铁皮质感、大小眼监控头、裸露双液压杆与模块化挂件）：[`04_playground_squad_edit_and_pie.png`](assets/robot-enforcer/04_playground_squad_edit_and_pie.png)
- 近战变体 (`ARC-01`) 挥棍高压电弧劈砍与受击火花：[`05_combat_melee_baton.png`](assets/robot-enforcer/05_combat_melee_baton.png)
- 远程变体 (`SNI-02`) 头侧监控瞄具 + 射钉脉冲步枪锁定激光与等离子弹：[`06_combat_ranged_laser.png`](assets/robot-enforcer/06_combat_ranged_laser.png)
- 投弹变体 (`PYR-03`) 抛投燃烧瓶爆裂与火焰池范围预警：[`07_combat_grenadier_molotov.png`](assets/robot-enforcer/07_combat_grenadier_molotov.png)
- 自爆变体 (`KMK-04`) 高压锅警灯核超载自毁球形火球与冲击波：[`08_combat_bomber_explosion.png`](assets/robot-enforcer/08_combat_bomber_explosion.png)
