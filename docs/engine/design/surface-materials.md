# Material 资产、组件槽位与 WESL

## 为什么只保留一种材质

旧的表面材质用 GLB 内的纹理编号，换模型就无法正确解析；另一种叠加资产又把「使用方式」误当成了材质类型，模型上的绑定影响所有实例。现在资产只描述着色和纹理，网格负责默认槽位，组件决定如何绘制。**本体槽和 Overlay 都引用同一个 `material` 资产类型（`.dmat.json`）**，不再有独立 Overlay 资产、选择器过滤或专属编辑器。

## 编辑与预览

- Content Browser → New Material 创建普通材质。双击材质打开独立工作区，默认同时显示 **预览球、WESL 源码和 Details**；JSON 是附加页签。每个材质页签独占一个预览会话，球作为该会话的子实体继承可见性，只画这一份材质，不加载角色、不读角色的 Overlay、也不把编辑器草稿应用到其他页签。
- 内置 `builtin:lfp` 显示实际 WESL，只读；Create WESL Copy 生成可编辑的项目副本。项目 WESL 可在页内直接编辑。多个材质可共用同一份程序，修改并保存该程序会影响引用它的所有材质；调材质参数只修改当前 `.dmat.json`。颜色选择器用 sRGB，通道数据用线性空间。保存前检查磁盘基线与 WESL 语法，先保存关联程序再保存材质；不是跨文件事务。保存触发资产热更新，不重写 GLB。
- 模型编辑器 Material Slots 配置 `.dmesh.json` 的 `materialSlots`，从唯一 glTF 材质名映射到默认 `.dmat.json`。清除绑定回退到导入材质。这里没有 Overlay 设置。
- 在 **Prefab 或场景 → Model Mesh** 中，Materials 列出实际槽名及生效材质，可直接打开材质、覆盖或清除；Overlay Material 选择额外绘制的普通材质，默认 None。按槽位勾选 Include in overlay。场景里的 Prefab 实例走已有属性覆盖、撤销及恢复机制，不回写 Prefab 或模型。组件示例：

```json
{
  "type": "modelMesh",
  "props": {
    "asset": "models/SKM_UEFN_Mannequin.glb",
    "materialOverrides": [{ "slot": "M_UEFN_Mannequin", "material": "materials/M_UEFN_Mannequin.dmat.json" }],
    "overlayMaterial": "materials/Shield.dmat.json",
    "overlayExcludedSlots": []
  }
}
```

玩法可用 `ctx.world.setMeshOverlay(ctx.entity, { mode: 'material', binding: { material: 'materials/Shield.dmat.json' } })` 临时覆盖。`{ mode: 'none' }` 强制关闭，`{ mode: 'default' }` 恢复该组件的配置。实例状态随实体销毁，不传播给子级玩法实体。

## 资产格式与迁移

v2 示例：

```json
{
  "version": 2,
  "shader": "builtin:lfp",
  "textures": [{ "path": "textures/Fabric.png" }],
  "material": { "pbrMetallicRoughness": { "baseColorTexture": { "index": 0 }, "metallicFactor": 0 } }
}
```

- `material` 保留 glTF PBR 记录与扩展，编号只引用该文档的 `textures`；每项是 `assets/` 相对图片路径，允许携带 glTF `sampler`。新导入的骨骼 GLB 按唯一槽名提取，PNG/JPEG 按内容哈希独立保存，重导不覆盖已编辑的材质。不支持自动提取的记录保留原 GLB 渲染。已有绑定用 `node tools/convert_model_materials.mjs models/xxx.glb` 迁移，保留原先的参数与项目 shader。`--verify` 检查已转换材质和图片依赖。旧的 `textureModel` 不再是材质属性。
- `shader` 为 `builtin:lfp` 或带 `fragment` 入口的项目 `.wesl`。可选 `vertexShader` 使用顶点入口，未指定时用标准 Bevy 顶点程序。深度、阴影与选中预通道不执行任意自定义 forward 逻辑。WESL 编译和绑定验证由实际渲染器执行。
- 内置 LFP 与 SchoolGirl 身体、头发的 LFP 副本使用编译期光照变体。原先在 fragment 中按 `lfp.enabled` 分支，导致 Adreno 840 上出错的管线同时包含完整 Bevy PBR 和 LFP 光照。`FragmentKey` 以合并渲染特性开关后的有效模式区分缓存；关闭风格化时仅对 forward fragment 定义 `DOJO_STANDARD_PBR`，开启时不定义。两种 WESL 输出共享透明裁切、Unlit 和后处理，保留各自曝光计算。模式切换可能首次创建另一条管线，但不为连续参数生成变体，也不改变 uniform 布局、材质格式、顶点或预通道。项目自定义 WESL 可使用同一条件，旧程序仍能读取 `lfp.enabled`。用 `npm run verify:material-ui` 检查两种实际提交的 WGSL 只含对应光照路径；驱动兼容性仍须安卓真机验证。
- `materials/Shield.dmat.json` 和 `materials/Disturbance.dmat.json` 是普通材质，引用 `materials/Energy.wesl`。颜色和透明度用 Base Color RGBA；`parameters` 提供 `intensity`、`rimPower`、`amplitude`（米）、`frequency`、`speed`。该程序使用预乘混合，振幅为零时输出 HDR 加法边缘，否则沿蒙皮后的法线扰动。`materials/UnselectablePhase.dmat.json`（引用 `materials/UnselectablePhase.wesl`）用于 `Unselectable` 态单 Pass 替换角色本体：保持 `AlphaMode::Opaque`，在片元用屏幕空间 4×4 Bayer Dither 镂空去实体化并保留源材质贴图/裁切与轻量场景光照、将色彩压低饱和度至冷银灰、沿 Fresnel 轮廓拉高保留率并叠加冷银白边缘光与慢速相位扫光（同时过滤极低 alpha 的角膜层），彻底避免多层头发/裙摆半透自遮挡。配套的 `materials/UnselectableAfterimage.dmat.json`（引用 `materials/UnselectableAfterimage.wesl`）用于 PIE 位移残影快照，按 `globals.time` 时钟在 GPU 端平滑淡出与 Dither 消散（`rim_noise.z` 负值编码生成时间戳、`rim_noise.w` 为寿命），生命周期内零每帧 `Assets::get_mut()`。`materials/BlurOverlay.dmat.json` 保留为普通可选叠加资产。LFP uniform 为 100，附加参数（含源材质线性 `source_color`）为 101，源网格基础色贴图/裁切纹理和采样器为 102/103。其他程序不必使用这些绑定。

## 运行时与取舍

`dojo-render::material_reader` 将独立材质临时构造成单材质 glTF 文档，复用 Bevy 导入和 `StandardMaterial` 转换，不再劫持 GLB 读取或把纹理编号解释为另一个模型的资源。同一 `.dmat.json` 按路径共享 `LfpStyleMaterial`；每个模型组件按槽位应用引用。Overlay 取同一材质生成只用于第二次绘制的变体（`overlay_variant`），保留源网格的蒙皮、Morph、双面设置、基础色、基础色贴图、裁切参数和可见性（非 Mask 源材质的 `alpha.x` 仍保持 `-1`，不触发裁切），跟随布料替代输出，不投影、不可选。不透明材质作为第二层会遮住本体，半透明效果需要合适的材质；需要真正去实体化（如 `Unselectable` 相位态）时，应走 `phase_base_variant` 临时替换本体材质（单 Pass `Opaque` + 屏幕空间 Dither）并在退出时无损恢复，而非叠在实心本体之上。每个命中槽位的普通 Overlay primitive 增加一次绘制，未启用时没有额外绘制。脚本可动态引用材质，因此 Native 打包收集项目材质及纹理、程序依赖，代价是也可能包含未静态引用的资产。
