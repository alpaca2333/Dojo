# 移动端编辑器入口与触屏操控设计

本文档约定 Dojo 在手机 / 平板上的编辑器入口、编辑态触摸手势和手动试玩时的触屏 HUD。

---

## 1. 背景 / 问题

原先手机会绕过编辑器并自动开始试玩，导致移动端无法直接编辑场景。现在入口统一为编辑器，触屏玩家在主动试玩时仍可使用摇杆、步态切换、Target Lock 与跳跃控件，无需外接键鼠。

步态选择不依赖摇杆推程：摇杆只负责方向（过死区即全速），Walk / Run / Sprint 由独立控件显式切换。这样手感可预期，也避免拇指推程与动画分桶互相干扰。

---

## 2. 统一编辑器入口

`App.tsx` 在手机、平板和桌面上挂载同一编辑器工作区，复用默认场景页签、Dock 布局和场景会话生命周期。启动停留在编辑态，不创建 PIE 世界；通过编辑器工具栏显式点击 Play 才进入 PIE。窗口尺寸、主指针和屏幕方向变化不会切换入口，旧 `?mobile=0/1` 参数不再生效。

统一入口省去额外的移动外壳和场景加载链路。手机沿用现有 Dock 布局，不另维护一套窄屏布局。

## 3. 视口触摸输入

编辑状态下沿用[编辑视口触摸手势](../../engine/design/world-scene-and-scripting-architecture.md)，触屏 HUD 仅用于手动进入的 PIE。

### 3.1 触摸不进入指针锁定

`SpringArmCamera` 原先把任意 `pointerdown` + `button === 0` 视为鼠标点击并调用 `requestPointerLock()`。触摸 / 触控笔生成的 PointerEvent 同样是 `button === 0`，一旦手机浏览器接受 pointer lock，后续触摸流会被当作鼠标捕获，屏幕摇杆将收不到 `pointermove`。

因此双层防护：

- `SpringArmCamera.onPointerDown` 只处理 `pointerType === 'mouse'`，触摸 / 触控笔直接返回；
- `requestPointerLock()` 在 `(pointer: coarse)` 主指针设备上直接 no-op（防止其他调用入口在手机上重新捕获指针）。

移动端相机视角后续通过独立的触屏拖拽 / 右摇杆实现，不复用鼠标 Pointer Lock。

### 3.2 编辑器 PIE：按实际输入切换触屏 HUD

平板和二合一设备常在同一次试玩中交替用手指与鼠标／触控板，设备检测无法描述当前操作方式。因此 **Scene / Prefab 的活动 PIE 视口**（包括暂停态）初始不显示触屏 HUD；首次在画布区域触摸后，显示摇杆、Target Lock、步态和跳跃控件，并释放该画布的鼠标指针锁定。编辑器布局和工具栏不切换。

- 鼠标或触控板的指针移动、按下或滚轮隐藏 HUD，立刻清掉摇杆方向；用 `PointerEvent.pointerType` 区分输入，触摸后合成的传统鼠标事件不会把 HUD 隐藏。再触摸视口可重新显示，当前 PIE 内保留步态选择。
- 停止 PIE 或离开活动视口时卸载监听及 HUD；重新进入从隐藏状态开始。切换状态归属视口 UI，不写入引擎运行态。
- 控件在画布容器内布局，矮视口使用紧凑尺寸。仅控件本身接收点击，其他区域仍可与画布交互。

### 3.3 iPad Safari 选中高亮屏蔽

**问题**：iPad / iPadOS Safari 在编辑器中用手指拖拽 Viewport 时，浏览器会把整块 WebGPU `<canvas>` 当作可选中元素，在视口上绘制蓝色选区框。这与相机拖拽、双指推拉、Gizmo 拖拽在视觉上完全重叠，手指一停也无法取消。

**根因**：

- `touch-action: none` 只约束浏览器的平移 / 缩放，**不约束文本或元素选择**；
- `user-select` 只写了无前缀版本（旧版 iPadOS 忽略），且 WebKit 对“替换元素”（canvas / img）的选择高亮存在继承缺口，父级 `user-select: none` 未必生效；
- 触摸选择是异步产生的（`selectionchange` 在手指抬起后才到达），仅靠 `preventDefault` 在部分版本仍会漏。

**分层方案**（三层叠加，任一层单独都不够）：

1. **基础样式**（`src/styles.css`）：`html / body / #root` 与 `.dojo-viewport-canvas-host`、host 内 `canvas` 同时声明无前缀与 `-webkit-` 前缀的 `user-select: none`，并加 `-webkit-touch-callout: none`（长按呼出菜单）、`-webkit-user-drag: none`（原生图片 / 画布拖拽）、`-webkit-tap-highlight-color: transparent`；host 的 `touch-action: none` 从触摸模式类提升为无条件基础样式（视口本就不允许原生滚动 / 缩放）。`html / body` 额外加 `overscroll-behavior: none` 关掉橡皮筋。
2. **事件守卫**（`src/ui/viewport/useViewportSelectionGuard.ts`）：在 host 上以捕获阶段拦截 `selectstart` / `dragstart`，并拦截 iOS 的 `gesturestart` / `gesturechange`（避免双指推拉视口时叠加浏览器缩放）。
3. **兜底清理**：只有“从视口开始的触摸手势”期间，监听 `document` 的 `selectionchange` 并 `removeAllRanges()`；`pointerup / pointercancel / blur` 结束时再清一次。

**边界**：守卫只作用于视口 host 且仅对触摸手势生效，Inspector 输入框、代码编辑器等视口外文本选择不受影响；`contextmenu` 仍由 `ContextMenu` 的全局兜底统一处理，避免和 `Shift + 右键` 的开发期原生菜单旁路冲突。

## 4. 触屏移动输入

### 4.1 引擎输入契约（`DojoEngine`）

```ts
// 屏幕空间：+x = 相机右方，+y = 相机前方；模长会被 clamp 到 1
engine.setVirtualMoveInput(x, y);
engine.clearVirtualMoveInput();

// 移动速度 / Gait 由独立控件决定（不影响键盘 Shift / Alt 逻辑）
engine.setVirtualMoveGait('walk' | 'run' | 'sprint');
```

- 引擎保存方向向量与 `virtualMoveActive`。每帧与键盘输入合并：
  - 摇杆激活时忽略 WASD / 方向键；
  - 方向通过 `SpringArmCamera.getPlanarBasis()` 转换为相机相对的移动向量；
  - `_moveInput` 归一到单位方向，避免破坏 `TrajectoryPredictor`、`RootMotionSteerer`、`CharacterController` 对方向向量的既有假设；
  - 引擎侧保留 `0.05` 的移动意图死区，低于该值不向控制器 / Motion Matching 传入方向。
- 窗口失焦、摇杆卸载或指针取消时调用 `clearVirtualMoveInput()`，避免残留移动指令。

### 4.2 摇杆只负责方向

- 摇杆原始半径经过 `0.12` 径向死区。
- 死区内输出 `(0, 0)`；一旦越过死区，方向立即以**满模长**输出，摇杆推程不再影响速度或 Gait。
- 摇杆视觉上仍可自由偏移，但只表达方向，不承担速度档位。

### 4.3 右侧控件：Gait、Target Lock 与 Jump

右侧竖排控件由 `dojo-mobile-right-controls` 统一承载，自上而下为 `TARGET LOCK` 开关、`WALK / RUN / SPRINT` 三档按钮、圆形 `JUMP` 按钮（最靠近右拇指）。

**Gait：**

| 控件 | Gait | 目标速度 |
| --- | --- | --- |
| `WALK` | `walk` | `2.0 m/s` |
| `RUN` | `run` | `5.0 m/s` |
| `SPRINT` | `sprint` | `7.0 m/s` |

- 摇杆移动时使用当前选中 Gait；切换控件后下一帧即更新 `targetMaxSpeed`，Motion Matching 按新 Gait 的分桶重新检索。
- 默认选中 `RUN`，与桌面端不按 Shift / Alt 时的默认步态一致。
- 蹲伏沿用原规则（walk 1.5、其余 2.1 m/s）；选中 Sprint 并移动会自动解除蹲伏。
- **Sprint 方向降级规则与桌面一致（GASP Strafe）**：Target Lock 下，摇杆方向与相机前方夹角超过 ±60°（`dot < 0.5`）时无法 Sprint，自动降为 Run；`targetMaxSpeed` 与 Motion Matching 分桶均按 Run 处理，避免 sideways / backward strafe 使用 Sprint 片段。
- **触屏切换使用 `pointerdown` 而不是 `click`**：一只手按住摇杆时，另一只手点按 Gait 按钮不会稳定产生合成 `click`；在 `pointerdown` 立即切换可保证双指同时操作可靠。鼠标仍可通过 `click` / 键盘焦点激活。
- `targetMaxSpeed` 同时传给 Motion Matching、`RootMotionSteerer` 与 `CharacterController`，无需改动 MM 内部通道。
- 键盘输入仍保持原有 `Shift = Sprint`、`Alt = Walk` 逻辑，不受该控件影响。

**Target Lock：**

- 点击调用 `engine.toggleRotationMode()`，在 `orient_to_movement`（Free Look）与 `strafe`（Target Lock）之间切换；引擎同时弹出 `Target Lock (Strafe) · ON/OFF` 屏幕提示。
- 按钮 active 状态直接读取 `snap.rotationMode === 'strafe'`，与桌面 Viewport 工具栏的 Target Lock 状态同源。
- Target Lock 开启时角色面向相机前方，摇杆输入按相机相对 8 方向做 Strafe。
- Target Lock 下 Sprint 受上述 ±60° 方向阈值约束，斜后 / 正后方向自动回退 Run。
- 使用 `pointerup` 触发而非 `click`：切换类操作不能同时绑定 pointerdown 与 click（否则会来回切两次）；pointerup 同样支持第二根手指在摇杆保持时点按，键盘 / 辅助技术仍走 `click`（`detail === 0`）。

**Jump：**

- 圆形 `JUMP` 按钮在 `pointerdown` 立即调用 `engine.requestJump()`，与桌面 `Space` 完全同源：设置 `jumpQueued`，下一模拟帧被 `CharacterController` / Motion Matching 消费；蹲伏状态下会同时解除蹲伏。
- 边沿触发：按下一次只请求一次跳跃，`click` 仅用于键盘 / 辅助技术（`detail === 0`），避免触屏 pointerdown 后再合成 click 造成二段跳。
- PIE 消费物理键盘的 `Space` 时，同步取消浏览器默认滚动（含长按重复）；兼容 iPad 仅报告键值的外接键盘。输入框、按钮和 `Ctrl/Cmd + Space` 等组合键仍由各自控件处理，编辑态不全局禁用空格滚动。
- 支持第二根手指在摇杆保持移动时点按跳跃；同时跳跃方向沿用当前摇杆输入。

### 4.4 双指操作与事件隔离

- 摇杆**不使用 `setPointerCapture`**，而是在 `window` 上跟踪当前 `pointerId` 的 `pointermove / pointerup / pointercancel`。触摸 pointer capture 在部分移动浏览器上会干扰第二根手指对 Gait 控件的点按。
- Gait 控件的 `pointerdown` 会 `stopPropagation()`，避免触摸被下方 canvas 或摇杆逻辑处理。
- Jump 按钮同样在 `pointerdown` 阶段 `stopPropagation()` 并立即触发，摇杆的 window 级 pointer 跟踪只处理自己的 `pointerId`，因此双指同时移动 + 跳跃互不干扰。

### 4.5 摇杆组件（`MobileJoystick`）

- 仅跟踪一个 `pointerId`；第二个手指落在 Gait 控件上不会被摇杆抢走。
- `pointermove` 期间**不触发 React state**：摇杆位移直接写 `knob.style.transform`，避免 60–120Hz 触摸流引起整棵应用重渲染。
- `pointerup / pointercancel / window.blur / visibilitychange` 均复位摇杆并清空引擎输入。
- 摇杆为固定左下角浮动控件（横屏矮屏自动缩小），不参与 3D 事件；canvas 之上独立覆盖层，触摸不会被相机或引擎键盘监听捕获。

## 5. 涉及文件

```text
src/ui/mobile/MobileJoystick.tsx       # 方向摇杆（零 React 高频重渲染）
src/ui/mobile/MobileGaitSelector.tsx   # Walk / Run / Sprint 步态切换控件
src/ui/mobile/MobileTargetLockButton.tsx # Target Lock / Free Look 切换
src/ui/mobile/MobileJumpButton.tsx     # 跳跃按钮（边沿触发）
src/ui/mobile/MobilePlayerControls.tsx # 触屏 HUD 和步态状态
src/ui/mobile/PieTouchControls.tsx     # 活动 PIE 视口的输入切换
src/ui/viewport/ViewportPanel.tsx      # 编辑手势与 PIE 触屏 HUD
src/ui/viewport/useViewportSelectionGuard.ts # iPad Safari 选中高亮 / 手势缩放守卫
src/ui/icons/DojoIcons.tsx             # 新增 IconJump
src/engine/DojoEngine.ts               # setVirtualMoveInput / setVirtualMoveGait / requestJump
src/engine/camera/SpringArmCamera.ts   # 触摸 / coarse pointer 禁用指针锁定
src/styles/mobile-controls.css         # 摇杆、Gait 控件与安全区样式
src/App.tsx                            # 统一编辑器入口
index.html                             # viewport meta（禁缩放 + 安全区）
```

## 6. 取舍与原因

- **为何 Gait 改为显式控件而不是摇杆推程**：摇杆推程同时承担方向与速度档位时，Walk / Run / Sprint 的切换点只能靠拇指位置猜测，容易误触发分库；显式三档控件状态可见、可精确点选，摇杆则专注于方向。
- **方向仍以单位向量送入引擎**：MM 轨迹、转向与 Root Motion 步进都以单位方向为前提；速度统一交给 Gait 对应的 `targetMaxSpeed`，语义更清晰。
- **键盘逻辑保持不变**：触屏控件只影响 `virtualMoveGait`，桌面 `Shift / Alt` 路径完全独立，避免回归。

## 7. 移动端战斗 HUD 双模式切换（Android / 浏览器触屏）

### 背景 / 问题
原 Bevy 战斗 HUD（`crates/dojo-runtime/src/player_hud.rs`）将血量/护盾/真气放在左下角、4 技能条放在底部居中，道具快捷栏（`InventoryUi.ts`）放在右下角。在手机端会与左下角摇杆严重重叠，且缺少右手拇指可达的普攻与弧形技能触控区；但桌面键鼠玩家仍需要保留原有左下血量 + 底部居中技能条 + 右下快捷栏布局。

### 选定方案
- **严格条件触发（不破坏桌面键鼠）**：
  - Android 原生包（`cfg!(target_os = "android")`）默认激活移动端战斗 HUD；
  - 桌面端与浏览器端默认保持原桌面键鼠 HUD，仅在视口收到真实 `touch` 事件时通过 `RuntimeCommand::SetPieHudMobileMode { enabled: true }` 切换至移动端战斗 HUD；收到真实 `mouse` 事件或滚轮时自动切回桌面 HUD 并释放全部虚拟触点。
- **移动端四象限布局（`player_hud.rs` + `InventoryUi.ts`）**：
  - **左上角**：血量 / 能量护盾 / 真气面板；
  - **右上角**：`InventoryUi.ts` 通过 `world.ui.isTouchLayout?.()` 自动将 1–4 快捷栏与背包入口挪至右上角避让右手战斗区；
  - **左下角**：原生 Bevy UI 多指虚拟摇杆（复用 `0.12` 径向死区与单位方向输出）；
  - **右下角**：ARPG 扇形战斗键区（大号「普攻」按钮 + 左上弧形排布的 4 技能槽 + 内侧「闪」「挡」辅助按钮），所有按钮均通过同一份 `MobileHudLayout` 几何数据渲染与多指命中测试。
  - **防重叠**：战斗 HUD 激活时，`MobilePlayerControls` 自动隐藏重复的 React 摇杆与右下角跳跃键，仅保留顶部居中紧凑的 `TARGET LOCK` + `WALK/RUN/SPRINT` 条。
- **零穿透多指输入**：`dojo-web` 暴露同步命中测试 `dojo_wasm_hit_test_hud(x, y)`，`ViewportInputController` 在 `touch` `pointerdown` 时即时区分 HUD 触点（发 `PieHudPointer`）与空白视口触点（支持单指水平旋转相机与点击 ScriptUi）。

### 取舍与原因
- 将移动战斗 HUD 与桌面战斗 HUD 合并进 `player_hud.rs` 同一棵 Bevy UI 树并在模式切换时原地调整 `Node` 样式，避免切模式时销毁重建材质或维护两套渲染逻辑，同时让未来 Android 原生包开箱即用同一套 HUD。

### 影响范围
- `crates/dojo-schema/src/commands.rs`、`crates/dojo-script-abi/src/{lib,host_js}.rs`
- `crates/dojo-runtime/src/{player_hud,lib}.rs`、`crates/dojo-web/src/lib.rs`
- `src/engine/runtime/{RuntimeProtocol,WasmRuntimeKernel,BrowserPieScripts}.ts`、`src/engine/DojoEngine.ts`、`src/engine/scripting/sdk.ts`
- `src/ui/viewport/ViewportInputController.ts`、`src/ui/mobile/{PieTouchControls,MobilePlayerControls}.tsx`、`src/styles/mobile-controls.css`
- `assets/scripts/ui/InventoryUi.ts`
