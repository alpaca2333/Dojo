# 元素地表系统（Elemental Surface System）架构与技术决策

本文档沉淀 Dojo 元素地表系统（火、冰、电、毒四元素及六大两两反应）的架构边界、零拷贝跨语言协议、渲染管线与性能权衡。

---

## 1. 背景与问题

需要在 Dojo 中支持任意形状（圆形、圆环、条带/轨迹、扇形、多边形及沿地形蔓延）的火、冰、电、毒元素地表及其六大两两反应，同时满足两项强约束：
1. **160 Hz WebGPU 性能红线（6.25 ms 帧预算）**：不能逐格实例化 VFX 实体（会击穿 Draw Call 与 BindGroup 重建上限），也不能逐格执行 Rapier 物理 Overlap。
2. **玩法可扩展性与 AI 友好**：元素反应规则、数值配置与战斗联动需与 `Health.ts`、`SkillComponent.ts`、`AffixSystem.ts` 保持同一套 TypeScript 玩法生态，允许无需重编 WASM 即可热修改或扩展。

---

## 2. 选定方案：Rust 通用渲染原语 + TypeScript 零 GC 玩法系统

### 2.1 职责切分

| 层级 | 归属目录 | 职责 |
| :--- | :--- | :--- |
| **TypeScript Gameplay 系统** | `assets/scripts/combat/elemental/`、`assets/data/ElementalSurfaces.dtable.json` | 0.4m 稀疏分块 2.5D 网格（SoA TypedArray）、5 种几何光栅化、整局静态地形高度缓存、6 大元素反应求解器、$O(K)$ 活体实体脚底点查、伤害/易伤结算（对接 `Health.ts`）、燃烧瓶火池迁移与 PIE 调试笔刷。 |
| **零拷贝线性内存桥接** | `crates/dojo-web/src/surface_staging.rs`、`WasmRuntimeKernel.ts`、`BrowserPieScripts.ts`、`dojo-script-abi` | 沿用 `damage_staging.rs` 范式，提供 3 组稳定指针线性内存视图（Delta `16 B/格`、Burst `32 B/条`、GroundBatch `16 B/点`），零 JSON 序列化、零 GC；Native QuickJS 侧提供同构 `world.surfaceField` 接口。 |
| **Rust 通用渲染原语** | `crates/dojo-render/src/{elemental_surface.rs, shaders/elemental_surface.wesl}`、`crates/dojo-runtime/src/{surface_field.rs, surface_field_vfx.rs}` | 不硬编码具体游戏反应逻辑，仅维护 4 通道 `256×256 Rgba8Unorm` GPU 状态场纹理（原地 `write_texture`）、1 格羽化外扩的桶化贴地网格（1 DC）以及全局共享合批粒子/短雷电 Ribbon 池（`BillboardBatch` + `LightningArcMaterial`）。 |

### 2.2 四通道共存模型与六大元素反应

单元格采用 4 通道位掩码（`Fire=0, Ice=1, Electric=2, Poison=3`）+ 独立 `ttl[4]`，原生表达互斥与共生复合态：

1. **火 + 冰（湮灭）**：接触即直接双消清零，并在格心爆发洁白蒸汽（`BURST_STEAM`）。
2. **火 + 电（热电引雷）**：共存置 `SURFACE_FLAG_THERMO_ELECTRIC`；按 `clamp(base / sqrt(count), min, base)` 随机选格，先出 `0.35s` 地面汇聚预警环（`BURST_THUNDER_WARN`），到期高空劈下分形主雷（`BURST_THUNDER_STRIKE`）造成圆形 AOE 伤害与轻震屏。
3. **火 + 毒（燃爆）**：接触瞬间清毒、写入/刷新火地表，产生单格小范围 AOE（同目标 `0.15s` 防抖）+ 橙绿燃爆火球火星（`BURST_IGNITE_BLAST`），并沿 8 邻域毒格按 `0.045s/跳`（每跳附带 `±50%` 确定性抖动，打散整齐波前）BFS 链式引爆。
4. **冰 + 电（超导链电）**：共存置 `SURFACE_FLAG_SUPERCONDUCT`，脏时懒 BFS 维护 8 连通分量 `superconductGroup`。当站在超导冰面上的单位受到非超导伤害（含电地表跳伤或外部攻击）时，沿连通冰面向同片冰面上的其他同阵营单位弹射冰蓝超导电弧（`BURST_SUPERCONDUCT_ARC`），传导比例伤害（`0.25s` 冷却防抖）并施加临时易伤（`Health.ts` 的 `combat:applyVulnerability`，默认 `+15% / 2.0s`）。
5. **冰 + 毒（冻毒延寿）**：共存置 `SURFACE_FLAG_CRYO_POISON`，首次叠加为毒追加 `+3.0s`（单格去重）；冰存在期间毒 TTL 衰减严格冻结为 `0`，冰消散或湮灭后毒恢复正常倒计时。
6. **电 + 毒（感电蔓延）**：毒接触电格后沿 8 邻域「有电无毒」格按配置速度（默认 `2.4 m/s = 6 格/秒`）BFS 波前蔓延，前沿标记 `SURFACE_FLAG_SPREAD_FRONT`，继承来源/阵营，严格止步于非电边界。

### 2.3 关键性能设计与零跨界开销保证

- **稳态 0 字节、0 次跨 WASM 调用**：视觉淡入/淡出平滑插值由 Rust `SurfaceFieldMirror` 按 `pie_dt` 执行；TS 仅在离散状态变化（激活、反应变态、进入淡出量化阈值、移除）时通过 `(w2, w3)` 精确比对发出 Delta。实测 1,020 个 0.4m 活跃格稳态燃烧期间，每帧跨 WASM Delta 数量严格为 `0`。
- **100% SoA TypedArray + 32 位整数键**：Chunk（16×16 格）全部使用并行 TypedArray，格键与块键打包为 32 位整型，实体 ID 与阵营 intern 为 `u16`，热路径零对象/字符串分配。实测 **1,020 格 × 600 步总耗时 `~9 ms`（平均 `0.015 ms/步`）**。
- **$O(K)$ 活体实体反向点查**：不对几百个地表格做物理 Overlap，而是每 `onFixedUpdate` 遍历缓存的活体 `Health` 实体白名单，用脚底坐标做一次 $O(1)$ 格查找 + `1.25m` 高度容差校验（跳跃离地自动免疫）。
- **混合双层视觉（0 BindGroup 重建）**：
  - 贴地层（1 DC）：`elemental_surface.wesl` 采用 4-tap 三次 B-Spline 滤波重建连续场 + 双频 Domain Warp 消除 0.4m 网格阶梯，以 Voronoi 负曲率提取冰晶切面微法线（对齐场景主光产生视角闪光），并以快慢双时钟混合实现酸液膨胀破裂气泡与冻毒凝固感；通过 `ElementalSurfaceLiveSlot` 原地 `write_buffer` / `write_texture`，零 BindGroup 重建。首次绘制时，地表与粒子通过延迟命令显示同帧创建、还不能查询的实体，不能依赖下一次拓扑变化来显示；若 GPU 纹理尚未绑定，镜像保留并合并脏区，待绑定后再消费。
  - 火池不再把每条石缝等亮描边。地表专用 `builtin://noise/surfaceRock` 保留 R 通道 F1 距离场（与原灰度贴图一致），G 通道存 F2−F1，复用原采样槽。世界坐标固定大熔沟和细碎岩壳，两股不同方向的噪声驱动炭床明暗、熔流宽度和断续的热边，避免岩块随时间漂移。
  - 火舌采用脚点锚定的 Billboard，贴地起势、卷曲分叉、末段断开上飘。`VFX_FLAG_FLAME_PROFILE` 仅用于火焰批次：style.y 为归一化寿命，custom_uv.x 为虚拟年龄秒数，custom_uv.w 为随机种子。着色器按高度偏转上升噪声，用同一燃料场分出橙边、金黄焰身和白热芯。style.y 为负的燃爆沿用原遮罩，不拆批、不逐帧更新材质。
  - 元素辨识（冰 / 电 / 毒 V1 风格化）：冰面去掉高频蜂窝网格，改为低频大尺度琉璃冰面（冷蓝紫深底→冰青→锐利放射冰裂纹），外沿由 `SurfaceVfx_IceCrystals`（1 DC，稳态 0 重建）按外法线斜刺生长多面体 3D 冰晶簇，并在冰面内部按确定性稀疏簇状分布补生更低矮微倾的内区冰晶丛，配 `star4` 四角星芒冰闪。电场底面压低底色不透明度至极通透（`~0.08–0.14` 轻电离薄辉，彻底去掉浑浊深蓝底糊），地面裂纹与 3D 贴地短电弧统一加深为高饱和电钴蓝/宝蓝色调；贴地电弧采用世界米等密度高频微折（`~0.125m/段`、每条 8–16 折，正 `sharpness` 高频等离子抖动）与全帧率四阶段物理生命周期（`write_polyline_lifecycle`：0–18% 梯级先导疾速窜过起止点 → 18–46% 回击爆闪与二次复燃闪烁 → 46–100% 贝内特缩颈变细 + 逐段异步断链碎裂成游离残光电珠并平滑热升归零），彻底消除硬生生闪现/突兀消失。毒池改用浓稠深梅紫赛璐珞底面、硬边荧光酸绿流纹与外沿飞溅毒滴，去掉平铺空心圆环，由 `SurfaceVfx_AcidBubbles`（1 DC）在液面实时鼓起多尺度漫画月牙高光 3D 酸泡并在炸裂时迸溅荧光绿液滴，辅以纤细卷缕毒气。
  - 热雷轰击改用单道红蓝双色等密度等离子闪电 + 双色落点电火花飞溅组合：`crates/dojo-render/src/vfx_builtins.rs` 新增平滑解析交叉截面贴图 `builtin://mask/lightningBeam`（中心白热芯 + 指数辉光 + 纵向柔边），`crates/dojo-runtime/src/vfx_bridge/cel_thunder.rs` 在世界米制坐标系（`Transform::scale == Vec3::ONE`）内以单 Draw Call Additive 同轴双层带（纯白高能内芯 + 饱和彩色外晕）渲染 4 层结构：紧绷高密主电弧（`~0.18m/折`、摆幅 `≤ 0.25m`，支持通过 `midColor` + `secondaryColor` 沿世界米周期红蓝交替）、一蓝一红两条按 `~1.9–2.35m` 周期反复分合的缠绕副环、继承母节点配色的极细树枝状电须及二级分叉（`~0.85m/条`），以及红蓝交替游离电离子微火花（`~2.8 颗/米`）；长短任意变化均保持恒定折弯密度、振幅与光晕比例。`BURST_THUNDER_WARN` 不再渲染地面红/粉预警圈；`assets/vfx/VFX_ThermoThunderStrike.dvfx.json` 组合单道红蓝双色高空主雷、红蓝双色落点星芒爆闪、4 条红蓝交替贴地短电须（同用 `builtin/cel_thunder`），以及红黄相间的三层细长爆炸电火花飞溅（采用 `radialSoft` 柔和圆头拉伸，取代笨重菱形：抛物线高速喷涌纤细红/金黄火花线、低角贴地弹射细长火花线、卷曲扰动残留红/金黄细火星），在 `ElementalSurfaceManager.ts` 结算 `thermo_strike` 时生成并自动销毁。
  - 立体粒子、几何与短雷电层：`surface_field_vfx.rs` 复用 `BillboardBatch`（小火舌+火星、贴地轻寒雾、`star4` 四角星芒冰闪与电火花、Premultiplied 暗紫底+荧光绿亮边卷缕毒气、蒸汽与贴地预警环）、`LightningArcMaterial`（18 Hz 动漫抽帧满地主次短雷电、高空分叉天雷与冰蓝超导弧）以及 2 组桶化动态 3D 几何批次（`SurfaceVfx_IceCrystals` 边缘多面体冰晶簇、`SurfaceVfx_AcidBubbles` 多尺度高光酸泡），严格面积自适应限流、Power-of-2 桶化缓冲、零运行时材质修改，全部遵循 PIE `Time<Virtual>` 慢动作与暂停。

---

## 3. 取舍与原因

- **为何不将反应规则硬编码在 Rust**：与 `Health.ts` 的架构决策一致，元素反应高度依赖战斗数值、易伤、受击事件与技能联动；将规则保留在 TS 并通过零拷贝线性内存驱动 Rust 通用渲染原语，既保持了 `0.015 ms/步` 的极速，又避免每次微调玩法都要重编 WASM。
- **为何选择 0.4m 2.5D 单层网格而非 3D 体素**：256×256 场纹理（仅 256 KiB）在 0.4m 格宽下可单窗覆盖 `102.4m × 102.4m`，足以完整覆盖大型战斗场地；配合 1 格羽化外扩与 Cubic B-Spline 采样，既贴合斜坡/台阶又无锯齿，内存与采样开销远低于稀疏体素。

---

## 4. 影响范围

- **Rust 渲染与运行时**：`crates/dojo-render/src/{lib.rs, vfx_material.rs, vfx_builtins.rs, elemental_surface.rs, shaders/elemental_surface.wesl, shaders/vfx_uber.wesl}`、`crates/dojo-runtime/src/{lib.rs, surface_field.rs, surface_field_vfx.rs}`、`crates/dojo-web/src/{lib.rs, surface_staging.rs}`、`crates/dojo-script-abi/src/{lib.rs, host_js.rs}`、`crates/dojo-script-qjs/src/lib.rs`。
- **TS 桥接与玩法**：`src/engine/scripting/{sdk.ts, ScriptRunner.ts}`、`src/engine/runtime/{WasmRuntimeKernel.ts, BrowserPieScripts.ts}`、`assets/schemas/GameDataSchemas.ts`、`assets/data/ElementalSurfaces.dtable.json`、`assets/scripts/Health.ts`、`assets/scripts/combat/elemental/{ElementalSurfaceTypes, ElementalSurfaceGrid, ElementalReactionSolver, ElementalSurfaceManager, ElementalSurfaceTestBrush}.ts`、`assets/scripts/enemies/robot/RobotProjectileManager.ts`、`assets/scenes/Playground.dscene.json`。
- **验证门禁**：`tools/verify_elemental_surface.mjs`（`npm run verify:surface`）。
