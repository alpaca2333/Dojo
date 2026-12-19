# 风格化 LUT 处理方案

## 背景

为了在不改动大量材质的前提下快速验证整体画面风格，可先通过后处理 LUT 做统一调色。当前以 `LUT_Neutral.png` 这类 Unreal 常用横向 3D LUT 展开图作为输入，输出同尺寸 PNG，供后续导入 Unreal 并挂到 Post Process Volume / Camera 后处理里测试。

## 首版方向

采用“轻量 toon / 漫画化调色”，但不直接把画面压成纯色块，避免丢失技能特效、地表元素、UI 颜色编码的可读性。

首版处理包含：

1. **3D LUT 邻域合并**：按 LUT 的三维格点合并相邻颜色，例如 `merge=2` 会把每个 `2x2x2` 颜色邻域折叠成同一个输出色，减少连续渐变，形成更明确的色块边界。
2. **亮度分段**：对 luminance 做有限 banding，使明暗层次更像手绘分层。
3. **轻微加饱和与加对比**：强化元素特效和角色识别，但避免过曝。
4. **阴影 / 高光冷暖分离**：阴影偏蓝紫，高光偏暖黄，形成更鲜明的风格化倾向。

## 推荐参数

默认推荐先使用 `stylized` 预设：

- `merge=2`
- `luma_bands=6`
- `luma_band_strength=0.65`
- `saturation=1.22`
- `contrast=1.12`
- `tint_strength=0.10`
- `shadow_tint=#1B234A`
- `highlight_tint=#FFE2A3`

更强的 `toon` 预设仅用于方向测试，可能让 UI、特效、暗部细节过度色块化，需要进游戏实机验证。

## 工具位置

脚本：`LFP/Tools/style_lut.py`

示例：

```bash
python3 LFP/Tools/style_lut.py /Users/alpaca/Desktop/LUT_Neutral.png --preset all -o LFP/Import/LUT_Stylized.png
```

会生成 `soft / stylized / toon` 三个方向的 PNG 变体。

## 后续验证点

- 在室内 / 室外 / 高特效战斗场景中检查暗部是否糊成一片。
- 检查火、冰、雷、毒等元素颜色编码是否仍然可辨识。
- 检查 UI 是否被后处理过度影响；如果 UI 色彩被 LUT 破坏，需要调整后处理链路或 UI 渲染策略。
- 如果后续需要运行时动态切换风格，不建议在 TypeScript 高频改 LUT 参数；应尽量走 Unreal 后处理资产 / 材质参数集合，避免跨语言调用带来的长尾消耗。
