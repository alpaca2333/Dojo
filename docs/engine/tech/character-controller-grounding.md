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
   - **`stepGrounded`（对标 `PhysWalking`）**：垂直速度清零，将水平位移按当前可行走地面法线 `floorNormal` 投影为沿坡平行位移（平地 `dy === 0`）；关闭 KCC `snapToGround`，仅借 KCC 处理障碍物滑行与 `autostep` 上台阶；移动后调用独立垂直 `findFloor`（下探 `MAX_STEP_HEIGHT + MAX_FLOOR_DIST`），命中可行走地面且超出死区时做高度对齐，未命中则当帧立即切入 `falling`。
   - **`stepFalling`（对标 `PhysFalling`）**：关闭 `autostep`，积分重力执行 3D 扫掠；撞顶清零上升速度；仅在 `verticalVelocity <= 0` 时用短距离垂直 `findFloor`（`MAX_FLOOR_DIST + 0.01`）判定着陆并切回 `grounded`。
3. **独立垂直探地 `findFloor`（零 GC）**：
   - 复用半径微缩 `FLOOR_SWEEP_SHRINK=0.015m`、总高不变的 `RAPIER.Capsule` 执行纯垂直向下 `world.castShape`（防止贴垂直墙时侧壁阻塞探地），并在起始穿透或台阶边缘退化时用复用 `RAPIER.Ray` 做中心向下射线兜底。
4. **物理世界 BVH 预热与即时同步**：
   - `PhysicsWorld.buildTestGym()` 末尾执行一次 `timestep = 0` 的 `world.step()` 预热静态几何 BVH。
   - `CharacterController` 构造与 `teleport()` 立即 `setTranslation(..., true)` + `propagateModifiedBodyPositionsToColliders()` 并调用 `snapInitialFloor()`，确保第 0 帧即处于稳定贴地状态。

## 取舍与原因

- **为何不在 `DojoEngine` 加延时防抖（如连续 N 帧才进 `InAir`）**：延时防抖治标不治本，无法消除平地微弹起本身，还会给走下高台/悬崖引入不可接受的状态延迟；从物理层解耦水平扫掠与垂直探地可做到平地 0 误闪且起跳/掉崖 0 帧延迟。
- **为何仍保留 Rapier KCC 做水平位移与 `autostep`**：完全手写 3D 多面滑行与自动跨台阶会引入大量几何代码，保留 KCC 仅负责障碍物 Slide 与上台阶、接管接地与高度吸附，可在 ~350 行内保持架构精简且自成体系。

## 影响范围

- `src/engine/physics/CharacterController.ts`
- `src/engine/physics/PhysicsWorld.ts`
