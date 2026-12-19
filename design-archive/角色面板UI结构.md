# 角色面板 UI 结构

角色详情原本是一个大控件 `WTS_CharacterDetail`，把角色属性、背包、装备、技能嵌入全塞在同一棵控件树里。
现已拆成**三个独立面板 + 一层外壳**：三个面板既能被外壳内嵌（表现与拆分前完全一致），也能各自单独创建使用。

## 1. 面板划分

| 面板 | 蓝图路径 | TS 文件 | 职责 |
|---|---|---|---|
| 角色属性 | `/Game/Blueprints/UI/Inventory/WTS_HUD_Character` | `TypeScript/UI/HUD_Character.ts` | 等级 / 经验、生命·护盾·电池·体力及其回复速度、战斗属性、五元素抗性与减免 |
| 背包 | `/Game/Blueprints/UI/Inventory/WTS_HUD_Inventory` | `TypeScript/UI/HUD_Inventory.ts` | 主背包网格 `InventorySlotMain` + 装备竖栏（主武器 / 发明 / 外骨骼 / 植入体 I·II）；物品详情宿主。全息玻璃顶栏「装备与背包」/ `LOADOUT`，装备栏与网格左右分栏 |
| 技能嵌入 | `/Game/Blueprints/UI/Inventory/WTS_HUD_SkillEmbedding` | `TypeScript/UI/HUD_SkillEmbedding.ts` | `SkillRow0/1/2` 三行强化槽，对应 `Slot1 / Slot2 / Slot_Ultimate`；全息玻璃顶栏「技能嵌入」/ `SKILL EMBED`，每行右侧 3 个六边形嵌入槽 |
| 外壳 | `/Game/Blueprints/UI/Inventory/WTS_CharacterDetail` | `TypeScript/UI/CharacterDetails.ts` | 背景 + 模糊、角色/天赋页签与 `ContentSwitcher`、`TalentPage`；内嵌上面三个面板 |

外壳里三个子控件的变量名是 `CharacterPanel` / `InventoryPanel` / `SkillEmbedPanel`，都挂在 `ContentSwitcher` 第 0 页的 `CanvasPanel_1` 下。
天赋页（`ContentSwitcher` 第 1 页）仍是外壳的 `TalentPage`，不参与本次拆分。

```mermaid
flowchart TD
  Shell["WTS_CharacterDetail 外壳"]
  Shell --> C["WTS_HUD_Character"]
  Shell --> I["WTS_HUD_Inventory"]
  Shell --> S["WTS_HUD_SkillEmbedding"]
  PC["BP_LFPPlayerController.ToggleWorldCharacterDetails"] --> Shell
  Standalone["任意调用方: Create + AddToViewport"] -.-> C
  Standalone -.-> I
  Standalone -.-> S
```

## 2. Open / Destruct 契约

三个面板都**数据自给自足**：各自用 `GameplayStatics.GetPlayerCharacter` 解析 `InventoryComponent` /
`LFPHealthComponent` / `LFPSkillComponent`，各自订阅与解绑自己的委托。外壳不做数据注入。

- `Open()`：解析组件、做一次全量刷新、按需订阅增量更新委托。可重复调用，委托只绑一次。
- `Destruct()`：执行所有解绑闭包。子面板现在可以独立销毁，不解绑会让委托回调打到已死对象。
- `Open()` **不改自身 Visibility**。内嵌时可见性由外壳统一控制；独立使用时由调用方 `AddToViewport` 决定。
- 独立世界面板：`Open()` 之后再 `PlayOpenReveal()` 正播 `SizeIn`（背包是不传宿主的 `Open()` 自己播）；`PlayCloseAnim` 反播，播完 PC 才 Collapsed。外壳内嵌只调 `Open()`，不播——关键帧按各面板 DrawSize 打，嵌进去对不上。实现见 `TypeScript/UI/WorldPanelReveal.ts`。

各面板绑定的委托：

| 面板 | 订阅 |
|---|---|
| `WTS_HUD_Character` | `LFPCharacterDelegates` 的 `OnHealthChanged / OnShieldChanged / OnManaChanged / OnStaminaChanged / OnLevelUp`；`AttributeModifierComponent.OnAttributeModified` |
| `WTS_HUD_Inventory` | 六个槽各自的 `InventoryComponent.OnInventoryUpdated` |
| `WTS_HUD_SkillEmbedding` | `LFPSkillComponent.OnSkillMapChanged`、`InventoryComponent.OnInventoryUpdated` |

所有刷新都是事件驱动（数值变化时才广播，底层已做 0.1s 节流），**没有任何每帧逻辑**。
解绑统一用「注册时压入一个解绑闭包，Destruct 时逐个执行」的方式收口，避免为每种委托签名各写一份成员引用。

> puerts 陷阱：mixin 对象由 native 构造，**TS 类字段初始化器不会执行**，成员运行时初值是 `undefined`。
> 数组/对象成员必须在首次使用前惰性初始化（见各面板 `Open()` 开头对 `Unbinders` 的处理）。

## 3. 物品详情宿主规则

背包格子右键弹出的 `WTS_ItemDetail` 需要随「打开它的那个面板」一起关闭。宿主关系抽在
`TypeScript/UI/ItemDetailHost.ts`：

- `IItemDetailHost`：`RegisterItemDetail` / `UnregisterItemDetail` / `PresentItemDetail`。
- `SetActiveItemDetailHost` / `GetActiveItemDetailHost` / `ClearActiveItemDetailHost`：全局单个活动宿主。
- `ItemDetailHostState`：宿主共用状态（登记列表 + `CloseAll`），外壳与背包面板都用它，避免重复实现。
- **展示**：`PresentItemDetail` 把详情 `AddChildToCanvas` 到宿主根 Canvas（`AbsoluteToLocal` 定位），与世界
  `WidgetComponent` 同空间；**不再** `AddToViewport`。外壳当宿主时转发到内嵌 `InventoryPanel`。
- **防裁切**：挂上后 `ForceLayoutPrepass` 量出详情期望尺寸，相对控件树根（≈ WidgetComponent render target）
  的可视矩形定位——优先点击点为左上角，右侧/下侧不够则翻到对侧，再夹紧；面板比可视区还大时钉在原点，
  露出尽可能多的内容。

抽成独立模块也是为了断开 `CharacterDetails` ↔ `HUD_Inventory` 的运行时循环依赖。

宿主由谁充当：

- **外壳内嵌**：外壳 `Open()` 里 `SetActiveItemDetailHost(this)`，并以 `InventoryPanel.Open(this)` 把自己传下去。
  物品详情的生命周期跟着外壳走，与拆分前一致。
- **背包面板独立使用**：`InventoryPanel.Open()` 不传宿主，面板把自己登记为宿主，并监听自身
  `OnVisibilityChanged`，折叠/隐藏时关闭所有物品详情。

`InventoryCell.ts` 只认 `GetActiveItemDetailHost()`，不关心宿主具体是谁。

## 4. 独立使用一个面板

```ts
const Cls = ue.Class.Load('/Game/Blueprints/UI/Inventory/WTS_HUD_Inventory.WTS_HUD_Inventory_C');
const W = ue.WidgetBlueprintLibrary.Create(WorldContext, Cls, PC) as unknown as WTS_HUD_Inventory;
W.AddToViewport();
W.Open();          // 不传宿主 = 自己当物品详情宿主
// 关闭：W.RemoveFromParent()，UMG 会调用 Destruct 完成解绑
```

## 5. 世界空间挂载与距离缩放

`BP_LFPPlayerController`（TS）负责创建交互面板的 `WidgetComponent` 并写入 DrawSize / Scale / 偏移；朝向与位移在 C++ `ALFPPlayerController::Tick` → `OrientWorldPanel`：

- **位置**：角色位置 + 相机右/上偏移（`OffsetRight` / `OffsetUp`），位置做 VInterp。使用读条额外把 `OffsetUp` 加在胶囊顶端，Pivot 中下，贴在角色正上方。
- **旋转**：Yaw 朝镜头，Pitch = `Layout.Tilt`。
- **缩放**：`WorldScale = Layout.Scale × (相机到面板距离 / 800)`。`800` 与默认 `CameraBoom.TargetArmLength` 对齐；拉远/拉近时屏幕上大致等大。
- TS 打开/关闭交互面板时调 `RegisterWorldPanel` / `SetWorldPanelTracking`；只有 `bOpen` 的面板才会被 C++ 每帧对齐。

`Layout.Scale` 仍是各面板在参考距离下的基准倍率，不要把距离补偿写进常量。
当前交互面板（外壳 / 角色 / 背包 / 技能嵌入）的 `Scale` 都是 0.3，差异只体现在 `DrawWidth/DrawHeight` 与偏移上。使用读条同样 0.3，但不走开合动画与鼠标交互。
因为世界缩放一致，**同一个字号在不同面板里屏幕上一样大**，跨面板排版可以直接比字号，不需要按面板换算。

## 5.1 射线只打 UI

世界面板视觉上盖在场景最上面，但 `WidgetInteractionComponent` 默认走 `ECC_Visibility`。引擎 `PerformTrace` 用 `LineTraceMultiByChannel`，碰到第一个 Block Visibility 的**非 Widget** 物体就停——墙、角色、地面、天赋树节点都会把射线挡在面板前面，看起来点得到、实际点不到。

因此项目加了专用 Trace 通道 `WorldUI`（`ECC_GameTraceChannel2`，默认 **Ignore**）：

- 场景物体不响应这条通道，不会挡住 UI 射线。
- 交互世界面板 `Ignore` 全通道，只 `Block` `Visibility` + `WorldUI`（`ULFPWorldWidgetComponent::ConfigureInteractiveCollision`，Register 时再写一遍）。
- `WidgetInteraction.TraceChannel = WorldUI`。
- 使用读条保持 `NoCollision`，不参与这条射线。

`Visibility` 不再用于攻击 / 选点（那些走专用 `Cursor` 通道，见《鼠标选点碰撞》）。点在打开的面板上时 LMB 仍由 `bAllowWorldWidgetPointer` 先交给 WidgetInteraction。多块交互面板叠在同一条射线上时，仍取最近的那块。

**右键不透传**：RMB 同时走两条路径——TS Tick `UpdateWidgetPointerInput` 转给 WidgetInteraction（背包格子弹详情），Enhanced Input 仍会进 `OnTriggerDefence`。因此 `OnTriggerDefence` 在 `bAllowWorldWidgetPointer` 且光标落在任一交互 `WidgetComponent` 上时直接 return，不格挡。判定用 `GetHoveredWidgetComponent()`，不用 `IsOverHitTestVisibleWidget()`：顶栏、内边距这类 SelfHitTestInvisible 区域也算点在面板上。`WTS_HUD_Inventory.OnMouseButtonDown` 额外把空白处右键标成 Handled，避免 Slate 侧 Unhandled。点在面板外的 RMB 仍正常格挡。

## 5.2 SizeIn 窗口开合

三个独立世界面板共用同一套遮罩展开：外层 `SB_OpenClip`（`ClipToBounds`）被动画改宽高，内层 `SB_Content` 钉在最终尺寸上，避免展开途中内容重排。生长原点是左下（与 WidgetComponent Pivot 一致）。

| 面板 | DrawSize | `SizeIn` 终值 |
|---|---|---|
| 角色属性 | 600×800 | 600×800 |
| 背包 | 800×800 | 800×800 |
| 技能嵌入 | 800×650 | 800×650 |

UMG 关键帧是绝对像素，必须和上表一致。打开正播、关闭反播；`LFPPlayerController.CloseWorldPanel` 等 `PlayCloseAnim` 结束再藏面板。外壳内嵌跳过动画，只把实测父级尺寸写回两个 SizeBox。

## 6. 全息玻璃视觉规范

角色属性、技能嵌入两个面板统一走同一套「透明、细线、少辉光」的全息玻璃语言，新增面板照此对齐。

| 元素 | 取值 |
|---|---|
| 面板底色 | `RGB(0.06, 0.10, 0.16)`，**Alpha 0.07**，`DrawAs=RoundedBox`，圆角 2 |
| 面板描边 | `RGB(0.56, 0.88, 0.96)`，Alpha 0.45，宽度 1 |
| 面板内边距 | Border 16/14 + 内层容器 8/6 |
| 四角标记 | **两条 Image 细杠拼成 L**（横 20×2 + 竖 2×20），色 `RGB(0.56,0.88,0.96)` Alpha 0.75，四边留白 3 |
| 主要文字 | 近白 `RGB(0.96,0.98,1.0)`；面板标题 30，数值 26~30 |
| 次要文字 | 淡青 `RGB(0.55,0.78,0.88)` Alpha 0.72；字段标签 20~24 |
| 分隔线 | Image + `RoundedBox` 无描边，`ImageSize=(1,1)` 横向 Fill，色同描边色 Alpha 0.16 |

约束：**空白区域不铺色也不铺纹理**（不要碳纤底纹、电路网格、扫描线）；辉光只允许出现在图标与已嵌入芯片上，不做整块面板的 bloom；颜色只在资源条填充与元素名上出现，面板本身保持无彩。

**「细」只针对线条与色块，不针对字号。** 面板在世界空间按 0.3 缩放后字会明显变小，正文低于 20 在游戏里已不可读；
装饰性符号字（`⌜⌝⌞⌟`、`◆` 等）在 Roboto / UI_Font 下会渲染成豆腐方块，需要线框时一律用 Image 拼，不要用符号字。

`WTS_HUD_Character` 的落地结构（自上而下）：顶栏 `角色 … LV n` + 经验细轨（`SB_Exp` 高 6）→ 分隔线 →
生命 / 护盾 / 电池 / 体力四行「标签 + 数值 + 8px 细轨」→ 分隔线 → 攻击力 / 暴击率 / 暴击伤害 / 移动速度
**横排四列无边框**（原 2×2 卡片式 Border 已移除）→ 分隔线 → 五元素抗性一排。
分隔线控件为 `Sep_Vitals` / `Sep_Combat` / `Sep_Resist`，原先三个空 TextBlock 分节占位已删除。

`WTS_HUD_Inventory` 的落地结构：`Root` → `RootOverlay`（Border `InventoryRoot` + 8 张四角细杠）→ `VB_InventoryPanel`，
自上而下为顶栏 `VB_Header`（`◆` / 装备与背包 / `LOADOUT`）→ 主体 `HB_Body` → 底部提示 `TxtInventoryHint`。
`HB_Body` 横向三段：左侧装备竖栏 `VB_EquipmentSlots`（五个 `HB_Equip_*` 行，每行 = 88×88 槽 + **标签在槽右侧**、不再压在槽下方）、
中间 1px 竖分隔 `SB_BodyDivider`、右侧背包网格 `InventorySlotMain` 占 Fill。原先包住装备栏的圆角 Border `EquipmentSlotPanel` 已删除，
装备栏不再是独立卡片，与网格共用同一块面板底。

格子是**纯线框**，不铺深色底：`WTS_InventoryCell` 的 `ImgBackground` 描边 `RGB(0.56,0.88,0.96)` Alpha 0.55 / 宽 1 / 圆角 2，
填充同色但只有 Alpha 0.25 且默认被乘成 0（原先是 3px 纯黑粗描边的灰块）；`WTS_InventorySlot` 网格底不填充，只留 Alpha 0.15 的外框；
`WTS_InventorySlot_Single` 自己的圆角底已置为全透明，装备槽的框由内部 cell 提供，避免双层框。

**`bUseBrushTransparency` 必须关掉**：置 true 时 Slate 会用填充的 alpha 覆盖描边 alpha
（`DrawElementTypes.cpp` 的 `CopyWithNewOpacity(InTint.A)`），填充一透明描边就跟着没，且整个元素会被 `ShouldCull` 剔掉，做不出线框。
关掉之后描边是常量，控件 `ColorAndOpacity.A` 只作用在填充上——`InventoryCell.ts` 的四个 alpha 常量
（空 0 / 有物品 0.4 / hover 1）由此变成「填充强度」，空格子 0 即纯线框，hover 才浮出一层淡青。

## 6.1 世界面板的磨砂玻璃底

**UMG 的 `BackgroundBlur` 在世界空间面板里是无效的。** Slate 的模糊是一个 post-process pass，
输入取「当前正在绘制的那张纹理」（`AddSlatePostProcessBlurPass` 的 `InputTexture`）。
`WidgetComponent` 把控件画进它自己的 RenderTarget，这张 RT 开局被清成 `SetBackgroundColor` 的全透明，
场景根本不在里面，模糊采不到东西。外壳 `WTS_CharacterDetail` 里那个 `BackgroundBlur_135` 就是这么白挂着的。

真磨砂走材质：`/Game/Materials/UI/Widget3DPassThrough_LFP`（从引擎 `Widget3DPassThrough` 拷出来改的）。
Surface + Translucent + Unlit 的材质可以用 `SceneColor` 节点采到面板背后的不透明场景
（`HLSLMaterialTranslator::SceneColor` 只拦非 Surface 域和移动端非延迟），用多点采样平均模拟模糊。

- **采样**：32 个 `SceneColor` 节点，`inputMode=OffsetFraction`，黄金角螺旋分布
  （每点转 137.508°，半径 `0.022 × (i/N)^0.65`，屏幕比例），求和后乘 1/32。
  最早用的是两圈六边形 13 点，规则排列 + 半径太小，高对比场景（地板网格线）会露出条纹状重影。
- **逐像素抖动**：`ScreenPosition` 走两路 `frac(sin(dot) × 大数)` hash 得到 [-1,1] 的二维随机向量，
  乘 `JitterRadius`（默认 0.004，约等于一个采样间距）后加到每个采样偏移上，接进 SceneColor 的输入。
  作用是让相邻像素采到不同的点，把规则重影打散成颗粒噪点。
  注意该输入引脚名由 `InputMode` 枚举动态生成（见 `UMaterialExpressionSceneColor::GetInputName`），
  当前模式下是 `OffsetFraction`，不是节点列表里显示的 `UVs`。
- **高光钳制**：每个 `SceneColor` 后面接一次 `MF_ClampSceneColor(采样, MaxSceneColor)`（默认 0.8）
  再进求和链。`SceneColor` 取的是 tonemap 之前的线性 HDR，火焰、法术这类自发光像素动辄几十上百，
  32 点平均下来一个点就能把整块面板顶爆成一片纯白/纯黄。钳制必须逐点做——先平均再钳只是把爆块削平，
  形状还在。低于阈值的正常场景完全不受影响。
  函数做的是**等比削顶**：`Color × MaxValue / max(maxComponent(Color), MaxValue)`，
  分母那道 `Max` 兼作「不超标就原样返回」的开关，同时避免除零，比 `Min(ratio,1)` 少一个节点。
  最早用的是逐通道 `Min`，那样 `(60,40,5)` 的橙色火焰会被削成 `(2,2,2)`，亮处去饱和发白；
  等比缩放保色相。
- **玻璃染色**：模糊结果按 `GlassTintAmount`（默认 0.35）向 `GlassTint`（默认面板底色）插值，
  进一步压掉残留结构。
- **玻璃遮罩**：`SlateUI.A × 20` 再 Saturate。面板底 alpha 只有 0.07，乘 20 后整块面板区域都算玻璃；
  面板外与展开动画裁掉的区域 alpha=0，不出玻璃——所以玻璃会跟着 `SizeIn` 一起展开，不需要额外处理。
- **合成**：`Opacity = UIa + Glass×(1-UIa)`；`Emissive = (UIrgb×UIa + Blur×Glass×(1-UIa)) / max(Opacity, 1e-4)`，
  除以总覆盖度是为了把预乘结果还原回 UE 半透明混合期望的非预乘色。
- **可调**：`GlassStrength`（0.9）、`JitterRadius`（0.004）、`MaxSceneColor`（0.8）、
  `GlassTintAmount`（0.35）、`GlassTint`。
  采样半径与分布写死在 32 个 Constant2Vector 上，要改得回材质图重算。

改这张材质图要注意：它有 200 多个节点，每次 `set_properties`（尤其是给 `MaterialFunctionCall`
赋 `materialFunction`）都会触发一次整材质重建，单次约 7~10 秒。用 MCP 批改时**一批不要超过 6 个节点**，
中途不要 `recompile`，全部改完再编译一次——一口气跑 8 个以上会把编辑器卡死。

**为什么不可能做到真正的毛玻璃**：Slate 的 `BackgroundBlur`、网页 `backdrop-filter` 都是多趟——
先降采样再做可分离高斯，每个输出像素综合成千上万个源像素。材质是单趟、每像素独立，只能直接点采样：
半径 40px 的圆盘约 5000 像素，32 个采样点只覆盖 0.6%，出来的是「32 份错位场景叠加」而不是真模糊，
要平滑则采样数需随半径**平方**增长。`SceneColor` 采的那张拷贝也没有 mip 链，没法靠低 mip 取巧。
所以这套只能做到「带颗粒的半透明玻璃」；要真毛玻璃得上 SceneCapture + 多趟 RT 高斯，属于独立特性。

挂接在 `LFPPlayerController.EnsureWorldPanel`：`Comp.TranslucentMaterial = 材质` 必须在 `RegisterComponent()`
**之前**赋值，组件注册时才按这个槽建 MID。面板是 `Transparent` + `SetTwoSided(true)`，对应 `TranslucentMaterial`
槽（单面走 `TranslucentMaterial_OneSided`），材质本身也已改成 TwoSided。

已知限制：`SceneColor` 取的是场景颜色缓冲，**挡在面板前面的物体也会被采进来**（俯视角一般无所谓）；
缓冲里不含其它半透明物体；模糊半径是屏幕空间常量，面板拉远时相对自身会显得更糊。

## 7. 注意事项

- 三个面板的 mixin 在 `TypeScript/UI/Inventory.ts` 的 `ExtendInventory()` 中注册，
  统一 `objectTakeByNative: true`。
- 外壳蓝图 EventGraph 里保留了一个**空的** `Open` 自定义事件。它原本的实现（给 `InventorySlotMain`
  设置背包组件）早已被 TS mixin 覆盖，且引用了已移走的控件，拆分时清空了函数体。不要再往里加逻辑。
- `BP_LFPPlayerController` 的 `CharacterDetailsUI` 仍指向外壳 `WTS_CharacterDetail`，
  `ToggleWorldCharacterDetails` 无需改动。
- 改动任一面板的控件树后，需要在编辑器里重新生成 Puerts TS 声明，否则 `Typing/ue/ue_bp.d.ts`
  里缺少新的 BindWidget 属性，TS 侧会报 `Property ... does not exist`。


## 相关文档

- 技能嵌入的数据层与交互细节：[技能嵌入系统.md](Draft/Systems/技能嵌入系统.md)
- 装备槽与词条：[装备.md](装备.md)
- 天赋页与 3D 天赋树：[天赋树.md](天赋树.md)
