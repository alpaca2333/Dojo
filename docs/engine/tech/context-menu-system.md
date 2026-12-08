# 自定义右键菜单系统技术文档

对应设计文档：[docs/engine/design/context-menu.md](../design/context-menu.md)

## 架构概览

```text
main.tsx
└── <ContextMenuProvider>                # src/ui/primitives/ContextMenu.tsx
    ├── 全局 window contextmenu (bubble)  # 兜底静默拦截 + 豁免放行
    ├── 全局关闭/键盘监听                  # mousedown(capture) / Escape / Arrow / blur / resize
    ├── Portal (.dojo-popover-menu.dojo-context-menu)
    └── <App />
        ├── AssetBrowser / AnimTimeline / DojoDockWorkspace / PropertyRow / App Tabs
        │   └── 调用 useContextMenu().openContextMenu(e, options)
        └── ViewportPanel (编辑模式)
            └── pointerdown/move/up 位移判定 (<= 4px) -> openContextMenuAt(x, y, options)
```

## 核心模块与 API

文件位置：`src/ui/primitives/ContextMenu.tsx`

### 数据结构复用
菜单项直接复用 `src/ui/primitives/PopoverMenu.tsx` 导出的 `PopoverMenuItem` 与 `PopoverMenuSection`，避免重复定义模型与样式。

```ts
export interface ContextMenuOptions {
  sections: PopoverMenuSection[];
  minWidth?: number;        // 默认 176
  closeOnSelect?: boolean;  // 默认 true
}

export interface ContextMenuApi {
  openContextMenu: (
    e: React.MouseEvent | MouseEvent,
    options: ContextMenuOptions,
  ) => void;
  openContextMenuAt: (
    x: number,
    y: number,
    options: ContextMenuOptions,
  ) => void;
  closeContextMenu: () => void;
  isOpen: boolean;
}
```

### 工具函数
- `isDevNativeMenuBypass(e: { shiftKey?: boolean }): boolean`：在 `import.meta.env.DEV && Boolean(e.shiftKey)` 时返回 `true`，全链路（含引擎相机与 React 组件）统一放行浏览器原生菜单。
- `isNativeEditableTarget(target: EventTarget | null): boolean`：识别 `<textarea>`、文本类 `<input>`、`contenteditable` 以及 `[data-native-context-menu="true"]`，避免拦截文本编辑右键。

## 事件流与跨平台细节

### 1. 冒泡优先级与全局兜底
- React 18 将合成事件委托在 `#root` 节点，触发时机早于 `window` 冒泡阶段。
- 业务组件通过 `onContextMenu` 调用 `openContextMenu(e, options)` 时：
  1. 若命中 `isDevNativeMenuBypass(e)`，关闭已有自定义菜单并直接返回，不调用 `preventDefault()`，放行原生菜单。
  2. 否则将底层原生事件记录到 `handledEventRef`，调用 `e.preventDefault()` 与 `e.stopPropagation()`，阻止父级组件覆盖更细粒度的内层菜单，并打开菜单。
- `ContextMenuProvider` 在 `window` 注册冒泡阶段 `contextmenu` 监听：
  - 若 `handledEventRef.current === e`，说明已由 `openContextMenu` 接管，清空标记并返回。
  - 否则关闭已有自定义菜单；若未 `defaultPrevented` 且未命中 `isDevNativeMenuBypass(e)` 与 `isNativeEditableTarget(e.target)`，调用 `e.preventDefault()` 静默屏蔽原生菜单。

### 2. macOS / Windows 平台差异处理
- **macOS**：`contextmenu` 在右键 `mousedown` 时立即触发；**Windows / Linux**：`contextmenu` 在 `mouseup` 后触发。
- **3D 视口拖拽与单击区分**：
  - 引擎层（`SpringArmCamera`、`AssetPreviewScene`）均在 canvas 上监听 `contextmenu` 并调用 `e.preventDefault()`（命中 `isDevNativeMenuBypass` 时放行），同时在 `Shift + RMB`（DEV）时不触发相机 Orbit 拖拽。
  - `ViewportPanel` 在 `.dojo-viewport-canvas-host` 监听 `pointerdown (button === 2)`，随后在 `window` 上追踪 `pointermove` 与 `pointerup`（兼容 canvas `setPointerCapture`）。非 Playground 编辑视口仅在指针与起点距离未超过 `4px` 且未使用 Preview 飞行按键时，在 `pointerup` 调用 `openContextMenuAt(e.clientX, e.clientY, ...)`；指针取消或失焦时不弹菜单。
- **时间轴拖拽防冲突**：`AnimTimeline` 中所有拖拽/刷帧 `onPointerDown` 处理器均限定 `e.button === 0`，防止右键点击 Notify / Keyframe 时误触发拖拽。

### 3. 浮层协调与定位防溢出
- 菜单 Portal 挂载至 `document.body`，使用类名 `dojo-popover-menu dojo-context-menu`（`z-index: 9500`）。
- 现有 `App.tsx`（Content Drawer 外部点击关闭）与 `DojoDockWorkspace.tsx`（侧边抽屉外部点击关闭）均已豁免 `.dojo-popover-menu`，因此从抽屉内右键弹出并点击菜单项不会导致抽屉提前关闭。
- 打开后在 `useLayoutEffect` 中测量实际 `offsetWidth` / `offsetHeight`，按 `pad = 8px` 约束在可视窗口内；支持空间不足时向左上翻转。

## 新模块接入指南

1. 在组件中引入 `useContextMenu`（按需引入 `isNativeEditableTarget`）。
2. 在目标元素绑定 `onContextMenu`：

```tsx
const { openContextMenu } = useContextMenu();

<div
  onContextMenu={(e) => {
    if (isNativeEditableTarget(e.target)) return;
    openContextMenu(e, {
      sections: [
        {
          title: 'Item',
          items: [
            { id: 'rename', label: 'Rename', onSelect: handleRename },
            { id: 'delete', label: 'Delete', danger: true, onSelect: handleDelete },
          ],
        },
      ],
    });
  }}
/>
```

3. 若某区域需要强制保留浏览器原生右键菜单，可在元素上添加 `data-native-context-menu="true"`。
