# 移动端触屏外壳与摇杆操控设计

本文档约定 Dojo 在手机 / 平板上的设备判定、仅保留 Viewport 的极简外壳，以及「摇杆控制方向 + Gait 控件切换 Walk / Run / Sprint + Target Lock 切换」的移动输入规范。

---

## 1. 背景 / 问题

Dojo 的 React 编辑器依赖桌面键鼠：

- 顶栏、Dock、资产浏览器、Inspector 等面板占据大量屏幕空间，手机上无法使用；
- 角色移动完全由 `WASD / 方向键 + Shift` 的**数字输入**驱动，手机没有物理键盘；
- 触屏没有鼠标右键拖拽相机，也没有 Shift 冲刺键。

首个阶段目标：**检测到手机时只保留 3D Viewport，并提供屏幕移动摇杆、步态切换、Target Lock 与跳跃控件**。

步态选择不依赖摇杆推程：摇杆只负责方向（过死区即全速），Walk / Run / Sprint 由独立控件显式切换。这样手感可预期，也避免拇指推程与动画分桶互相干扰。

---

## 2. 设备判定

判定集中在 `src/ui/mobile/mobileDetection.ts`，只使用能力检测，不做 User-Agent 嗅探：

```ts
const MOBILE_POINTER_QUERY = '(pointer: coarse) and (hover: none)';
const isMobile =
  matchMedia(MOBILE_POINTER_QUERY).matches && navigator.maxTouchPoints > 0;
```

- `pointer: coarse` + `hover: none` 表示主输入设备是触摸而非鼠标；带触摸屏但主指针为鼠标的二合一笔电仍进入桌面编辑器。
- 同时要求视口 `max-width: 1024px`：即使某台触屏 PC 的输入设备报告 coarse / 无 hover，桌面大屏也不会进入移动外壳（手机横竖屏与常见平板仍覆盖）。
- 监听指针与尺寸媒体查询的 `change` 以及 `orientationchange`，Chrome DevTools 设备模拟切换、窗口缩放时无需刷新。
- 调试覆盖参数（切换桌面编辑与移动试玩入口，不改变场景运行规则）：
  - `?mobile=1`：设备模拟时强制移动端外壳（仍受 `max-width: 1024px` 尺寸守卫约束）；
  - `?mobile=0`：强制桌面外壳。
- **普通桌面（鼠标 / 触控板）不会渲染移动外壳或摇杆**。若在电脑上看到摇杆，检查地址栏是否残留 `?mobile=1`，或关闭 DevTools 的设备模拟。

## 3. 仅保留 Viewport 的移动端外壳

`App.tsx` 在**全部 Hook 执行完毕之后**按 `isMobile` 分支渲染：

```tsx
if (isMobile) {
  return (
    <div className="dojo-shell dojo-shell-mobile">
      <MobileViewportShell engine={engine} snap={snap} />
      {toast && ...}
    </div>
  );
}
```

- **不挂载** `DojoDockWorkspace`、资产浏览器、Inspector 与任何资产编辑器页签，因此移动端没有 Dock 布局开销，也没有 20Hz 快照驱动的无关面板重绘。
- `MobileViewportShell` 加载 `DEFAULT_SCENE_PATH`（`scenes/Playground.dscene.json`），通过 `openSceneSession` → `activateSceneSession` → `enterPlayMode` 自动进入试玩，不再初始化硬编码的旧 Playground。手机因此与桌面点击 Play 一样使用场景里的实体、预制体、脚本和角色动画配置，无需维护第二份关卡。
- 试玩会话使用独立 ID，不与同一资产的桌面编辑页签共用。外壳卸载时中止启动并释放会话和 PIE 世界；加载失败显示错误，不回退到旧 Playground。
- `ViewportPanel mode="scene_editor" chromeless` 继续通过 `DojoEngine.attachViewport()` 挂载共享画布。`chromeless` 保留 `ScreenMessageOverlay`，但不挂载视口工具栏、编辑手势和桌面的 PIE 触屏 HUD；移动外壳在场景运行且存在可控角色后自行显示触控控件。
- 移动端 CSS（`src/styles/mobile-controls.css`）：
  - 全屏 `100%` + `#000` 背景，`overscroll-behavior: none`；
  - canvas、摇杆与步态控件 `touch-action: none/manipulation`，禁止滚动、双指缩放与下拉刷新；
  - 摇杆 / 步态控件位置使用 `env(safe-area-inset-*)` 避让刘海 / 底部手势条；
  - `index.html` viewport meta 增加 `maximum-scale=1, user-scalable=no, viewport-fit=cover`。

> 说明：移动端只停止渲染编辑器 UI，`App` 内的资产目录、页签与 Toast 等 React 状态仍保留；退出移动模式（或调试参数变化）后可回到原桌面布局。

### 3.1 触摸不进入指针锁定

`SpringArmCamera` 原先把任意 `pointerdown` + `button === 0` 视为鼠标点击并调用 `requestPointerLock()`。触摸 / 触控笔生成的 PointerEvent 同样是 `button === 0`，一旦手机浏览器接受 pointer lock，后续触摸流会被当作鼠标捕获，屏幕摇杆将收不到 `pointermove`。

因此双层防护：

- `SpringArmCamera.onPointerDown` 只处理 `pointerType === 'mouse'`，触摸 / 触控笔直接返回；
- `requestPointerLock()` 在 `(pointer: coarse)` 主指针设备上直接 no-op（防止其他调用入口在手机上重新捕获指针）。

移动端相机视角后续通过独立的触屏拖拽 / 右摇杆实现，不复用鼠标 Pointer Lock。

### 3.2 编辑器 PIE：按实际输入切换触屏 HUD

平板和二合一设备常在同一次试玩中交替用手指与鼠标／触控板，设备检测无法描述当前操作方式。因此 **Scene / Prefab 的活动 PIE 视口**（包括暂停态）初始不显示触屏 HUD；首次在画布区域触摸后，显示与移动试玩共用的摇杆、Target Lock、步态和跳跃控件，并释放该画布的鼠标指针锁定。编辑器布局和工具栏不切换。

- 鼠标或触控板的指针移动、按下或滚轮隐藏 HUD，立刻清掉摇杆方向；用 `PointerEvent.pointerType` 区分输入，触摸后合成的传统鼠标事件不会把 HUD 隐藏。再触摸视口可重新显示，当前 PIE 内保留步态选择。
- 停止 PIE 或离开活动视口时卸载监听及 HUD；重新进入从隐藏状态开始。切换状态归属视口 UI，不写入引擎运行态。
- 控件在画布容器内布局，矮视口使用紧凑尺寸。仅控件本身接收点击，其他区域仍可与画布交互；移动端独立试玩外壳有可控角色时直接显示控件，不等待首次触摸。

### 3.3 iPad Safari 选中高亮屏蔽

**问题**：iPad / iPadOS Safari 在桌面外壳（横屏 iPad 宽度常超过 `1024px` 尺寸守卫）中用手指拖拽 Viewport 时，浏览器会把整块 WebGPU `<canvas>` 当作可选中元素，在视口上绘制蓝色选区框。这与相机拖拽、双指推拉、Gizmo 拖拽在视觉上完全重叠，手指一停也无法取消。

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
- PIE 和移动端试玩消费物理键盘的 `Space` 时，同步取消浏览器默认滚动（含长按重复）；兼容 iPad 仅报告键值的外接键盘。输入框、按钮和 `Ctrl/Cmd + Space` 等组合键仍由各自控件处理，编辑态不全局禁用空格滚动。
- 支持第二根手指在摇杆保持移动时点按跳跃；同时跳跃方向沿用当前摇杆输入。

### 4.4 双指操作与事件隔离

- 摇杆**不使用 `setPointerCapture`**，而是在 `window` 上跟踪当前 `pointerId` 的 `pointermove / pointerup / pointercancel`。触摸 pointer capture 在部分移动浏览器上会干扰第二根手指对 Gait 控件的点按。
- Gait 控件的 `pointerdown` 会 `stopPropagation()`，避免触摸被下方 canvas 或摇杆逻辑处理。
- Jump 按钮同样在 `pointerdown` 阶段 `stopPropagation()` 并立即触发，摇杆的 window 级 pointer 跟踪只处理自己的 `pointerId`，因此双指同时移动 + 跳跃互不干扰。
- 移动端 Toast 改为顶部居中且 `pointer-events: none`。桌面原 Toast 位于右下角，会与右下角的 Gait 控件重叠并吞掉点按。

### 4.5 摇杆组件（`MobileJoystick`）

- 仅跟踪一个 `pointerId`；第二个手指落在 Gait 控件上不会被摇杆抢走。
- `pointermove` 期间**不触发 React state**：摇杆位移直接写 `knob.style.transform`，避免 60–120Hz 触摸流引起整棵应用重渲染。
- `pointerup / pointercancel / window.blur / visibilitychange` 均复位摇杆并清空引擎输入。
- 摇杆为固定左下角浮动控件（横屏矮屏自动缩小），不参与 3D 事件；canvas 之上独立覆盖层，触摸不会被相机或引擎键盘监听捕获。

## 5. 涉及文件

```text
src/ui/mobile/mobileDetection.ts       # 设备能力判定 + 响应式 Hook + ?mobile 覆盖
src/ui/mobile/MobileJoystick.tsx       # 方向摇杆（零 React 高频重渲染）
src/ui/mobile/MobileGaitSelector.tsx   # Walk / Run / Sprint 步态切换控件
src/ui/mobile/MobileTargetLockButton.tsx # Target Lock / Free Look 切换
src/ui/mobile/MobileJumpButton.tsx     # 跳跃按钮（边沿触发）
src/ui/mobile/MobileViewportShell.tsx  # 仅 Viewport 的移动端外壳
src/ui/mobile/MobilePlayerControls.tsx # 共用触屏 HUD 和步态状态
src/ui/mobile/PieTouchControls.tsx     # 活动 PIE 视口的输入切换
src/ui/viewport/ViewportPanel.tsx      # 挂载 PIE 触屏 HUD / 移动端 chromeless
src/ui/viewport/useViewportSelectionGuard.ts # iPad Safari 选中高亮 / 手势缩放守卫
src/ui/icons/DojoIcons.tsx             # 新增 IconJump
src/engine/DojoEngine.ts               # setVirtualMoveInput / setVirtualMoveGait / requestJump
src/engine/camera/SpringArmCamera.ts   # 触摸 / coarse pointer 禁用指针锁定
src/styles/mobile-controls.css         # 移动外壳、摇杆、Gait 控件与安全区样式
src/App.tsx                            # 移动端分支渲染
index.html                             # viewport meta（禁缩放 + 安全区）
```

## 6. 取舍与原因

- **为何用能力检测而不是 UA**：UA 字符串在 iPadOS、Android WebView、桌面设备模拟间不可靠；指针精度 + 触摸点数直接反映输入方式。
- **为何移动端彻底不挂载 Dock**：仅用 CSS 隐藏面板仍会保留 Dock 布局监听与快照订阅，手机上纯属浪费主线程；条件渲染从结构上消除开销。
- **为何 Gait 改为显式控件而不是摇杆推程**：摇杆推程同时承担方向与速度档位时，Walk / Run / Sprint 的切换点只能靠拇指位置猜测，容易误触发分库；显式三档控件状态可见、可精确点选，摇杆则专注于方向。
- **方向仍以单位向量送入引擎**：MM 轨迹、转向与 Root Motion 步进都以单位方向为前提；速度统一交给 Gait 对应的 `targetMaxSpeed`，语义更清晰。
- **键盘逻辑保持不变**：触屏控件只影响 `virtualMoveGait`，桌面 `Shift / Alt` 路径完全独立，避免回归。

## 7. 后续规划

- 右侧相机摇杆（yaw / pitch）与单指拖拽视角；
- 攻击触屏按钮（复用 `attackQueued`）；
- 横屏 / 竖屏 HUD 自适应与可自定义摇杆位置、大小。
