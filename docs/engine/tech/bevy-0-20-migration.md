# Bevy 0.20：双端渲染内核迁移

**状态：已在浏览器 WebGPU 与原生 Vulkan 软件适配器验证；观察到 GPU 资源创建次数回归，见下表。** 工作区从 Bevy 0.15.3 / wgpu 23 迁移至 Bevy 0.20.1 / wgpu 30。目标是让同一套渲染代码继续承载 WebGPU 编辑器和原生播放器，而不是替换 Dojo 的场景格式、动画管线或 React 编辑器。工作区的 `glam` 与 `bevy_math` 对齐，使动画、物理和渲染之间继续直接交换数学类型。

## 需要保持的行为

- **材质与特效**：旧版 Bevy shader 的 `#import` 不能作为 0.20 的纯 WGSL 加载。使用 WESL 模块，并通过 `constants::MATERIAL_BIND_GROUP` 获取材质绑定组编号。VFX 专用顶点 shader 的句柄与 WESL 导入名必须指向同一份 shader；网格和 billboard 两种管线都要验证。采样器的 WebGPU 特性检查仍按设备缓存，不因改用 `BindGroupBuilder` 而退回每帧枚举设备特性。
- **相机与折射**：HDR 与屏幕空间透射在 0.20 是独立相机组件。保留编辑视口的深度预通道、HDR、透射和 Bloom，否则编译虽然可能通过，折射或发光的材质仍会显示错误。
- **场景与描边**：glTF 场景资产使用 `WorldAsset` / `WorldAssetRoot`。选中描边须在动画模型异步加载后仍跟随其轮廓，仅在编辑相机显示，且不被场景前景遮挡、不盖过 Gizmo。不可用禁用描边或替换成包围盒来通过编译。

## iPad WebGPU 的 PBR 着色器兼容性

iPad 实机可以创建 WebGPU 设备、实例化 WASM 并加载 Playground，但在 `pbr_opaque_mesh_pipeline` 编译时报 `'texture_2d<f32>' cannot be used as the type of a 'let'`。Bevy 0.20.1 的 PBR 模块将纹理和采样器绑定赋给局部 `let` 再采样；桌面 Chromium 的成功结果不能覆盖该编译器差异。

`dojo-web` 在启动时覆盖 Bevy 内嵌的 `pbr_fragment`、`pbr_prepass`、`pbr_prepass_functions` 三个 WESL 模块，WebGPU 的非 bindless 材质直接将原绑定传给采样函数。保留 Bevy 模块路径、采样方式和管线布局，不改原生宿主或浏览器 GPU API。覆盖文件取自 `bevy_pbr 0.20.1`；升级时必须对照上游三份源文件重新核对，在 iPad 上验证常规材质、蒙皮材质与选中描边后再决定是否移除覆盖。

修复后的 release 包通过桌面 WebGPU 的 Playground 与两轮 Play/Stop；实际创建的 46 个 shader 模块中检查到 4 个引用 PBR 基色纹理的模块，未再出现该绑定别名。iPad 修复效果须单独回测。

## Safari WebGPU 的适配器元数据兼容性

部分 iPad Safari 能正常创建设备并提交 WebGPU 指令，但不提供 `GPUAdapterInfo.subgroupMinSize` / `subgroupMaxSize`。wgpu 30.0.2 的 WebGPU 绑定把两者直接读为 Rust `u32`；wasm-bindgen 开发构建会对 `undefined` 抛错，Bevy 在初始化渲染器时中断（空场景同样无法到达首帧）。发布构建没有这条类型断言，但也不能依赖隐式数字转换。

`tools/build_wasm.mjs` 在发布暂存产物前只给这两个生成的 getter 加空值回退，使用 wgpu 的 `AdapterInfo::new` 默认范围（4–128）。有实际值时原样传递；不修改浏览器 API 原型，不改变设备特性或限制请求，也不影响原生构建。升级 wgpu 或 wasm-bindgen 时重新核对 getter 和默认值，若上游已能处理缺失字段则移除兼容处理。回归验证应同时覆盖正常 WebGPU、缺少两字段时的开发包首帧，以及 iPad Safari 真机。

## 验收方法

`cargo tree --locked -p dojo-web --target wasm32-unknown-unknown -i bevy` 与 `cargo tree --locked -p dojo-player -i bevy` 检查两个宿主的实际依赖。`npm run verify:scene` 包含无头原生内核与多轮 PIE 验证，但**不会**编译原生播放器或证明材质可绘制。另需构建 release WASM、构建播放器，在两个宿主加载项目资产，检查模型、LFP 材质、VFX 和适用的编辑态描边。

性能比较须使用相同的浏览器、图形适配器、场景、视口尺寸、构建配置和采样窗口；等待资源完成加载并预热，记录帧间隔 p99 及 `createBuffer`、`createBindGroup`、`createTexture` 计数。没有实际渲染帧的采样作废，不能用 0 FPS 页面的 rAF 当基线。软件适配器数据不可外推到真机。

## 开发服务器运行时的 WASM 产物更新

生成的 `dojo_web.js`、`dojo_web_bg.wasm` 与类型声明是一套产物。构建先输出到仓库 `.tmp/` 下的暂存目录；完整构建成功后再发布。替换整套产物前应停止 Vite，替换完成再启动，避免请求跨越两个构建版本。单个文件也应先完整写入临时文件，再通过同文件系统的 `rename` 替换，不能直接 `cp` 覆盖正在被服务的文件。`awaitWriteFinish` 只缓和监听事件抖动，不能保证挂载盘上的截断／写入窗口不会被读取。

曾出现磁盘上的 JS 已更新，但跨进程写入共享盘未触发 Vite 文件监听：Vite 持续返回旧的 JS 转译结果，而同一路径下的二进制已经更新，导致 WASM 导入函数无法链接。开发中间件现在将 `wasm-pack --target web` 生成的独立 ESM 直接从磁盘提供，跳过 Vite 转译缓存；只对原子发布的 `dojo_web.version` 和未版本化路径禁用缓存。页面按同一联合内容哈希请求 `versions/<hash>/dojo_web.js` 与 `dojo_web_bg.wasm`，两者均为 `immutable`，过期目录返回 404 而非回退到最新文件。自动整页刷新优先使用 Vite 的文件监听，并只对版本文件低频轮询兜底；两路通知合并，版本变化才刷新。不轮询整个工作区。生产打包不变，也不在运行时补造缺失的导入函数。

`node tools/verify_wasm_dev_serving.mjs` 用禁用文件监听的 Vite 复现缓存场景，验证发布前后版本隔离、HTTP 缓存头与 304、旧版清理、JS 与 WASM 联合实例化和整页刷新通知。浏览器验收应在新的页面动态导入 HTTP 返回的模块并调用 `default({ module_or_path: Response })`，不能只检查磁盘文件。

## 实测记录

从 `b0438f6`（0.15.3）和迁移工作树（0.20.1）分别用相同工具链 `cargo build --locked --release` + `wasm-bindgen 0.2.130 --target web` 生成对照包，两边均未运行 Binaryen。复用相同 Vite 页面和 Chrome 156.0.8078.79 / SwiftShader，每次使用新的浏览器上下文。Playground 编辑态、页面 900×600、画布宿主 462×166、DPR 1；至少 60 次 `getCurrentTexture` 后采集 180 个 rAF 间隔。

| Bevy | 帧间隔 p99 | createBuffer | createBindGroup | createTexture | getCurrentTexture |
|---|---:|---:|---:|---:|---:|
| 0.15.3 | 500 ms | 1272 | 6335 | 9 | 181 |
| 0.20.1 | 400 ms | 1855 | 7982 | 9 | 181 |

**观测到资源创建回归**：相同呈现次数下，buffer 增加 46%，bind group 增加 26%，texture 不变。这些是设备创建调用总量，不是存活资源数或泄漏证明。软件适配器上的 p99 单次未变差，但共享主机负载不恒定，不能据此认定真机帧率提升。

原生 release 播放器在 Xvfb / Mesa 22.3.6 lavapipe（Vulkan）运行 `--assets <仓库绝对路径>/assets --scene scenes/Playground.dscene.json --exit-after-frames 100`，完成 100 帧并正常退出。实际画面显示角色、场景、粒子；日志确认替换了蒙皮网格的 LFP 材质并绑定了 93 骨骼。WebGPU 编辑器显示同一场景，选中 `player_spawn` 时实际呈现黄色角色轮廓，取消选择后完成两轮 Play/Stop。两端均未以硬件 GPU 验证。

**描边调度**：保留单采样深度蒙版与静态网格的投影 AABB 裁剪。蒙版视图在 `PrepareAssets` 中更新：必须晚于 `collect_visible_cpu_culled_entities`（它也会清空非相机视图的新增／移除列表），早于 `check_prepass_views_need_specialization`。太早会使连续切换选择时预通道仍绘制旧网格，裁剪区域却已跟随新物体；太晚则会错过特化。保留未变的网格队列，只按选中子树的差异增删。Bevy 的相机调度不会访问不带相机的蒙版视图，而 GPU 路径的网格实例数据又按视图生成，因此仅排入深度绘制还会得到空蒙版。GPU 输入准备好后、实际相机渲染前，为蒙版视图单独执行 Bevy 的直接网格预处理；CPU 路径和无选中网格时不增加这步。复合仍在编辑相机色调映射之后、Gizmo 相机之前执行。

Linux 上可用 `cargo test -p dojo-render --features bevy/x11,bevy/multi_threaded gpu_preprocessed_selection_outlines_an_occluded_mesh -- --ignored` 运行离屏像素回归测试。它需要支持 GPU 网格预处理的适配器，验证两个被遮挡的物体直接 A → B → A 切换时只有当前一侧出现黄色轮廓，取消选择后两侧均无轮廓。浏览器回测应从 Playground 的 Outliner 选 Player，再直接点视口中的踏石；不要先点空白，这会销毁旧蒙版并掩盖队列更新问题。

迁移前保留的编辑器 WASM（SHA-256 `656502b06d6c612f0aa662069736df375491ccc0bb605ae6cce30e56bb6c0b56`）在 Chrome 156.0.8078.79 / SwiftShader 下做过一次 Playground 静止采样：页面 900×600、DPR 1、画布宿主 462×166，至少获取 50 次帧纹理后采集 180 个 rAF 间隔。结果 p99 为 300 ms，`createBuffer` / `createBindGroup` / `createTexture` 分别为 1272 / 6335 / 9 次。这是旧产物的软件渲染观测，未核实其 release 构建配置；不能把它与不同配置的新包比较来判断回归。
