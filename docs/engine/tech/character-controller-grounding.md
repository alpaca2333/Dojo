# CharacterController 接地与双模态运动设计

本文档记录 `CharacterController` 从单路径 Rapier KCC 重构为 UE `UCharacterMovementComponent` 风格双模态控制器的核心架构决策。

## 背景 / 问题

此前 `CharacterController` 在贴地状态下每帧向 `Rapier.KinematicCharacterController.computeColliderMovement` 施加持续的向下贴地速度（如 `verticalVelocity = -1.5`），并直接将 `kcc.computedGrounded()` 作为接地真值输出给 `DojoEngine` 与 `MotionMatchingController`。

在实测中该方案存在三个结构性缺陷：
1. **平地掠射幽灵法线**：持续向下压迫导致胶囊每帧在极近距离（`toi ≈ 1e-5`）与地面发生掠射，Rapier 0.14 底层 Parry3D GJK 数值精度退化会周期性在纯平地面产生倾斜 13°~39° 的错误接触法线；KCC `slide` 沿假斜坡把水平速度向上投影弹起 `5~26mm`，次帧 `computedGrounded()` 返回 `false`，造成 1~2 帧 `InAir → OnGround` 闪烁并触发 Motion Matching `interrupt_on_database_change` 强切。
2. **初始状态与 `verticalVelocity === 0` 漏洞**：构造或 `teleport()` 后垂直速度为 `0` 且 Rapier Query BVH 未预热，导致开局/重置首帧误判 `InAir` 或微穿地。
3. **水平移动与接地判定强耦合**：依赖 KCC 水平 Sweep 的副产物判定接地，对帧率（60/120/144/240Hz）与 `timeScale` 高度敏感。

## 选定方案

对标 UE 5.8 `UCharacterMovementComponent`（`PhysWalking` / `PhysFalling` / `FindFloor` / `AdjustFloorHeight`），将 `CharacterController` 收敛为精简、自成体系的双模态控制器：

1. **悬浮缓冲死区与零视觉浮空**：
   - 物理胶囊底端 `capsuleBottomY` 在接地态保持悬浮于地面上方 `[MIN_FLOOR_DIST=0.015m, MAX_FLOOR_DIST=0.025m]`（目标 `TARGET_FLOOR_DIST=0.020m`），严格大于 `KCC_OFFSET=0.010m`，从物理上消除平地水平移动时的地面掠射。
   - 对外暴露的脚底坐标统一为 `position.y = capsuleBottomY - TARGET_FLOOR_DIST`，视觉与 Foot IK 严丝合缝贴地，起跳/落地无跳变。
2. **显式双模态步进（`stepGrounded` / `stepFalling`）**：
   - **`stepGrounded`（对标 `PhysWalking`）**：垂直速度清零，将水平位移按当前可行走地面法线 `floorNormal` 投影为沿坡平行位移（平地 `dy === 0`）；关闭 KCC `snapToGround` 与 `autostep`，仅借 KCC 处理障碍物滑行；水平扫掠被阻挡时调用显式上台阶 `stepUp`（见第 3 条）；移动后调用独立垂直 `findFloor`（下探 `MAX_STEP_HEIGHT + MAX_FLOOR_DIST`），命中可行走地面且超出死区时做高度对齐，未命中则当帧立即切入 `falling`。
   - **`stepFalling`（对标 `PhysFalling`）**：积分重力执行 3D 扫掠（不使用 `autostep`）；撞顶清零上升速度；仅在 `verticalVelocity <= 0` 时用短距离垂直 `findFloor`（`MAX_FLOOR_DIST + 0.01`）判定着陆并切回 `grounded`。
3. **帧率无关的显式上台阶 `stepUp`（禁用 Rapier `autostep`）**：
   - **问题**：Rapier `autostep` 只在“单帧水平扫掠距离足够让胶囊落到踏面之上”时才生效，因此其行为直接取决于每帧位移量。实测 0.18m 台阶、1.75m/s 行走时：60Hz（0.029m/帧）可登上，90Hz 开始退化，120Hz（0.0146m/帧）与 144Hz（0.0073m/帧）**永久卡死在台阶立面**（每帧被抬升 `2~11mm` 后又被 `findFloor` 死区拉回，净位移为 0）。
   - **方案（纯垂直抬升，零水平补偿）**：仅在水平扫掠进度 `< KCC_BLOCKED_PROGRESS_RATIO(0.9)` 且当前地面为平地（`rampY === 0`）时触发 `stepUp()`：
     1. 向上 `castShape` 头部净空检查（不足 `MAX_STEP_HEIGHT` 直接放弃，避免钻进低矮空间）；
     2. 用**平底圆盘探针**（`RAPIER.Cylinder` + `probeStepTreadHeight`，对标 UE `bUseFlatBaseForFloorChecks`）从脚底上方 `MAX_STEP_HEIGHT` 处向下扫掠，测量前方真实踏面高度 —— 球形胶囊底端在探出踏面之前只能触到台阶**棱角**（棱角法线也可能被判为可行走），只用胶囊会把 0.38m 的台阶误判成 0.32m 以内而爬上去；
     3. 仅当上升量落在 `(MIN_STEP_UP_RISE, MAX_STEP_HEIGHT]` 时，把胶囊底端**只沿 Y 抬到 `踏面 + TARGET_FLOOR_DIST`**；水平位置一毫米都不加。
   - **抬升后的“悬挑支撑”`resolveOverhangTreadSupport`**：抬升后胶囊球底位于踏面之上，此时常规胶囊 `findFloor` 只能看到脚下地面（`dist > MAX_FLOOR_DIST`），死区会把角色拉回地面，形成“抬升→拉回”的拉锯。因此在“胶囊底端仍悬挑在刚登上的那块踏面之上”的窗口内，用平底探针提供地面（`overhangTreadY` 记录踏面高度，探针结果需与之一致，容差 `OVERHANG_TREAD_TOLERANCE=0.03m`）。由于胶囊底已高于踏面顶面，随后几帧的常规水平扫掠不再被台阶立面阻挡，角色以**正常速度**走上踏面；一旦胶囊扫掠自身找到可行走面（`dist <= MAX_FLOOR_DIST`）或踏面不再匹配，悬挑状态立刻清除，回到常规接地路径。`teleport()` / 跳跃 / `stepFalling` 均会清除该状态。
4. **独立垂直探地 `findFloor`（零 GC）**：
   - 复用半径微缩 `FLOOR_SWEEP_SHRINK=0.015m`、总高不变的 `RAPIER.Capsule`，通过 `PhysicsWorld.castSolidShape` 执行纯垂直向下扫掠（防止贴垂直墙时侧壁阻塞探地）；起始穿透或台阶边缘退化时，用复用的 `RAPIER.Ray` 经 `castSolidRay` 做中心向下探测兜底。
5. **物理世界 BVH 预热与即时同步**：
   - `PhysicsWorld.buildTestGym()` 末尾执行一次 `timestep = 0` 的 `world.step()` 预热静态几何 BVH。
   - `CharacterController` 构造与 `teleport()` 立即 `setTranslation(..., true)` + `propagateModifiedBodyPositionsToColliders()` 并调用 `snapInitialFloor()`，确保第 0 帧即处于稳定贴地状态。

## 实体几何查询与触发区重叠

Rapier 的 sensor 不施加接触响应，但默认仍会被 KCC 扫掠和场景查询命中；此外，默认碰撞类型不会检测运动学角色与固定触发区的重叠。仅设置 `isTrigger` 或只修扫掠都不足以让自动门工作。

- **查询**：角色行走／腾空移动、探地和台阶检查，以及相机避障和 Foot IK 射线，都经 `PhysicsWorld` 的实体几何查询接口统一使用 `EXCLUDE_SENSORS`。触发区既不阻挡角色，也不提供地面或遮挡；普通碰撞体仍可被命中。新增用于阻挡、支撑或避障的查询应复用这些接口，而不是直接调用 Rapier 查询。
- **事件**：在角色胶囊上启用与固定和运动学刚体的碰撞检测类型，让 `world.step()` 产生真实的 sensor enter/exit 事件。只在角色侧启用，而不是全局扩展检测范围，避免滑门的门板与自己的触发区重叠时误触发。`isTrigger` 与脚本信号契约保持不变。
- **回归**：`npm run verify:scene` 使用真实角色胶囊进入触发区、原地跳跃落地并穿过门，验证门板抬升与回落、真实的 enter/exit、开关门信号，以及实体射线始终忽略触发区。

## 取舍与原因

- **为何不在 `DojoEngine` 加延时防抖（如连续 N 帧才进 `InAir`）**：延时防抖治标不治本，无法消除平地微弹起本身，还会给走下高台/悬崖引入不可接受的状态延迟；从物理层解耦水平扫掠与垂直探地可做到平地 0 误闪且起跳/掉崖 0 帧延迟。
- **为何仍保留 Rapier KCC 做水平位移**：完全手写 3D 多面滑行会引入大量几何代码，保留 KCC 仅负责障碍物 Slide，接管接地、高度吸附与上台阶，可在 ~450 行内保持架构精简且自成体系。
- **为何不再使用 Rapier `autostep`**：它把“能否上台阶”绑定在每帧水平位移长度上（内部无固定探针距离），在高刷新率下静默失效，且无法约束真实踏面高度（只用胶囊时棱角接触会越过 `MAX_STEP_HEIGHT`）。显式实现后上台阶行为与帧率、`timeScale` 完全解耦，并可用 `npm run verify:cc` 固化回归。
- **为何上台阶不做任何“前向补偿”（重要教训）**：第一版实现为了让胶囊尽快落到踏面上，在抬升的同时给了 `0.09m` 的**固定前向探针位移**。结果单帧水平位移被放大 3~12 倍（60Hz：0.029→0.12m，144Hz：0.0073→0.10m），实际表现就是“上台阶瞬间明显加速、角色飞出去”。当前实现改为**纯垂直抬升 + 悬挑支撑窗口**：水平位移始终等于正常行走步长（`npm run verify:cc` 会断言 `maxHorizontalSpeed < 1.15 × 目标速度`），代价仅是每个台阶当帧不做水平移动（等价于真实撞到台阶那一下），以及当帧最多 `MAX_STEP_HEIGHT` 的垂直抬升。
- **已知取舍：单帧垂直抬升**：站上台阶必然要在某一帧把脚底抬到踏面高度（UE `StepUp` 同样是瞬时吸附）；该抬升量通过 `stepUpAssistY` 从对外 `velocity` 中扣除，因此不会产生垂直速度尖峰去污染 Motion Matching 查询或弹簧臂相机。
## 影响范围

- `src/engine/physics/CharacterController.ts`
- `src/engine/physics/PhysicsWorld.ts`
- `tools/verify_character_controller.mjs`（`npm run verify:cc`：60/90/120/144/240Hz 及 0.3m/s 慢走上台阶回归、**上台阶不得放大水平速度**、超 `MAX_STEP_HEIGHT` 不可攀爬、平地/掉落状态回归）
