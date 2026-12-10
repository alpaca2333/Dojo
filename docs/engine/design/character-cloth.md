# 角色附件布料与骨骼碰撞资产

## 1. 背景、方案与边界

角色需要头发和无裙骨裙子的统一二次运动，并与自己的身体碰撞。采用低模表面代理 + 渲染网格绑定，不要求裙骨；头发使用窄带/表面代理，裙子使用保留褶皱的简化表面，走相同算法。SchoolGirl 裙子是首个已配置实例。本次不实现逐根毛发、布料自碰撞、头发相互碰撞、环境碰撞或 ragdoll 关节系统。

- 纯 Rust `dojo-cloth` 实现 XPBD 距离/对角弯曲约束、动画参考位置的最大位移与回弹、运动学球体/胶囊接触，不依赖 Bevy、Rapier 或浏览器。
- `.dcloth.json` 描述模型、低模代理、权重和参数，引用 `.dphysics.json`；模型 `.dmesh.json` 的 `clothAsset` 绑定布料。
- 身体碰撞体绑定骨名，使用骨骼局部端点与半径。它们不是角色移动胶囊，也不向 Rapier 添加动力学刚体。
- CPU 求解降低双端接入复杂度，但变形和网格上传仍随高模顶点数增长；选择低模模拟不等于高模变形没有成本。

## 2. 运行时与状态归属

`crates/dojo-runtime/src/cloth.rs` 负责资产加载、骨骼解析和 Bevy 接入。模拟在动画/IK 与全局变换传播后执行，输入当前参考位置和随骨骼运动的身体碰撞体。默认由代理顶点的 `sourceVertex` 提供蒙皮影响；可选 `referenceBone` 将整片代理改为由指定骨骼的 `global * inverseBind` 驱动，避免裙摆直接继承大腿蒙皮拉扯。其 `position` 始终是代理自身的网格局部位置，而非强制等于原顶点。骨名在实例创建时解析，未知或不属于该 primitive 的 skin 时拒绝接管，保留原网格。

高模在初始化时通过 `SurfaceBinding::bind_mesh` 绑定到静止代理的最近三角形，保存重心坐标及静止态细节偏移。绑定先对高模按 1µm 重合顶点焊缝 + 三角形连通性划分连通分量，并借助代理顶点的 `sourceVertex` 将各代理三角形映射回所属高模分量；每个高模顶点仅在自身连通分量对应的代理三角形内搜索（仅当分量无映射代理面时回退全表），避免多缕头发跨缕错绑到相邻发缕导致拉扯出长三角形。偏移表达在由边方向和插值法线构建的正交局部基中；运行时只随局部基旋转并按实例统一尺度缩放，不随三角形边的伸长放大。细长代理三角形的非正交逆矩阵曾把毫米级细节放大到米级，因此改为正交基；重心锚点仍跟随代理形变。共享法线使相邻三角形之间的褶皱传输更连续；退化法线回退到面法线，避免无效逆矩阵。绑定作为只读拓扑缓存共享（缓存键含代理位置、`sourceVertex` 与拓扑），代理法线缓冲属于实例，每帧不分配或搜索三角形/骨名。

**修正原因与取舍**：原实现每帧重算“高模蒙皮位置减代理蒙皮参考面”的偏移，DragonKick 中该残差超过半米，模拟后又把坏蒙皮带回高模。现不再输入高模动画位置进行变形；Simulate 关闭时才显示原始蒙皮，便于 A/B 对照。`referenceBone` 对裙子可选骨盆、对头发可选头部，不在共享实现中写 SchoolGirl 特判；未设置时保留原有代理蒙皮参考路径。

可选 `blendReferenceByWeight` 只混合**动画参考目标**：0 权重点使用原网格蒙皮，1 权重点使用 `referenceBone`，中间平滑插值。缺省 false 保留整片骨参考；未设置骨参考时仍全部使用原蒙皮。这让固定区贴合实际蒙皮骨骼，又避免自由裙摆直接继承大腿拉扯；不是把模拟结果混回动画。

求解步长为 1/240s，最多追赶 16 步，保持原 1/15s 的追赶时长上限。Reset 有身体代理时先做 8 轮静态约束松弛，不推进时间、不施加重力、不产生速度，再从零计步，避免初始穿插投影变成人造冲量。接触阻尼/摩擦使用相对碰撞表面的速度；胶囊端点运动提供平移与垂直于轴的角速度，不能表示绕轴自转或球体自转。现有 `damping` 仍是世界速度阻尼，并不是 UE 的 local damping。

活动区域仍有最终逐顶点身体接触投影，避免代理安全而高模偏移进入身体。**此投影及粗代理求解仍有局部拉伸/相对代理的反向面，不保证表面连续性或完整三角面无穿透。** 静止绑定修正了主要放大来源，不等于最终形变质量全部验收通过；分阶段测量与剩余缺陷见验证记录 §7–8。

仅接管选定 primitive：隐藏原始蒙皮网格，创建实例专属非蒙皮输出网格，CPU 更新位置、法线及有 UV 的切线基，不修改共享 Mesh，也不重复 GPU 蒙皮。复用顶点/法线/骨骼矩阵缓冲；暂停且参考姿态未变、隐藏页签时不写 Mesh。输出与原模型使用相同渲染层与材质。

- **可变状态**：粒子、速度、求解器、骨骼 Entity 引用、输出 Mesh 都属于实例组件，随预览或 PIE 实体树销毁。宿主不缓存跨局模拟状态。
- **只读缓存**：以原 Mesh 与代理位置/拓扑为键缓存高模绑定，最多 64 组；权重和显示开关不重编译绑定。
- **预览隔离**：配置按 owner ID 隔离。修改文档、模拟开关、Reset 增加实例版本；单纯切换碰撞/权重显示不重建模拟。
- **播放连续性**：自然循环保留粒子位置、速度与积分历史，不能把循环内时间回退当成 Seek。预览 session 用 `timeline_revision` 标记显式 Seek（包括同时间 Seek）、换片/换角色，以及异步资源就绪后首次应用新姿态；`ClothPlaybackClock` 消费该标记。Reset、重新激活或求解器检测到真实位置跳变时仍重置；PIE 没有预览 revision，继续检测单调时钟的不连续。暂停不累积隐藏时间。大帧间隔限制积分时长，不声称在软件渲染低帧率下保持完整实时时间精度。
- **编辑器生命周期**：使用 `useAssetEditorLifecycle`，磁盘加载和切页激活分离；切页保留文档、选择、动画与播放位置。磁盘加载只准备本页数据，由激活回调挂载视口；迟到的动作加载只更新该页缓存，不能修改其他 owner 的预览，关闭页签使待完成请求失效。布料/碰撞编辑器预览抑制根平移、保留根旋转，避免跑出视野；不修改动画资产或 PIE 的根运动设置。
- **场景风场（`windZone` / `assets/prefabs/WindZone.dprefab.json`）**：提供独立 `windZone` 内置组件（`strength` 稳态风强、`turbulence` 随机阵风/扰动幅度、`turbulenceFrequency` 阵风频率），风向沿实体局部 `+Z` 轴，可直接旋转实体调整方向并支持 Prefab 实例属性覆盖。Edit 视口为每个启用的 `windZone` 渲染不可投射阴影的 3D 青色箭头 Gizmo（箭身随 `strength` 缩放，两侧风纹随 `turbulence` 展开，可直接点击拾取、选中描边与旋转）；PIE 中隐藏箭头并由 `step_cloth` 按当前 PIE 域采集所有可见 `WindZoneComponent`，在 `ClothSolver::advance_with_wind` 内以确定性多频时空行波叠加至自由粒子加速度（固定 0 权重点不受影响，帧循环零堆分配且严格隔离 Edit/PIE）。

## 3. 资产格式（version 1）

路径均相对于 `assets/`，不能包含绝对路径、反斜杠、`..` 等。长度单位为米，权重范围 0–1。

### `.dcloth.json`

顶层：`version: 1`、`name`、`modelPath`、`physicsAsset`、`surfaces`。

每个 surface：

| 字段            | 含义                                                                       |
| --------------- | -------------------------------------------------------------------------- |
| `id`, `name`    | 稳定标识与显示名称                                                         |
| `mesh`          | glTF 子资产标签，例如 `Mesh0/Primitive14`，不能重复接管                    |
| `referenceBone` | 可选非空骨名；整片代理的刚性动画参考。缺省时使用 `sourceVertex` 的蒙皮影响 |
| `blendReferenceByWeight` | 可选 boolean，缺省 false；按自由度从原蒙皮参考过渡到指定骨参考 |
| `vertices`      | `{position: [x,y,z], sourceVertex, weight}`                                |
| `triangles`     | 代理三角形顶点索引三元组                                                   |
| `settings`      | 以下求解参数                                                               |

参数：`maxDistance`、`animationDrive`、`damping`、`stretchCompliance`、`bendCompliance`、`thickness`、`friction`、`gravity: [x,y,z]`、`iterations`。Compliance 越小越硬；`iterations` 为 1–32，`friction` 为 0–1，其余标量有限且非负。

**权重是自由度，不是结果混合率**：0 为动画参考固定点（设置 `referenceBone` 时跟随该骨参考），其余点最大活动半径为 `weight * maxDistance`。回弹与碰撞在求解阶段处理，不能末尾简单混回原动画而重新穿身体。碰撞优先于距离限制，因此冲突时可能略超最大位移；固定区不会为消除穿透而移动，应通过身体代理/权重配置避免冲突。

每个 surface 要有至少一个 0 权重点，3–4096 个代理点、1–16384 个非退化三角形；单资产最多 32 个 surface。空 `surfaces` 用于新建待配置资产。运行时校验源顶点范围、primitive、骨名与模型一致性，错误配置不应使整个角色消失。

### `.dphysics.json`

顶层：`version: 1`、`name`、`modelPath`、`colliders`，最多 128 个碰撞体。

每个 collider：`id`、`bone`、`shape: "sphere" | "capsule"`、`start: [x,y,z]`、`end: [x,y,z]`、`radius`、`enabled`。球体使用 `start` 为中心；胶囊使用两端点。端点跟随骨骼完整变换，半径按变换的最大轴缩放保守处理。未知骨名拒绝绑定，而非默默附到根骨。

### 引用、重命名与打包

资产扫描识别 `cloth` / `physics`。引用索引记录 `.dmesh → cloth`、`cloth → model/physics`、`physics → model`，用于现有引用查询与重命名管线。原生打包沿模型元数据收集 cloth 和 physics，检查模型一致性；缺失依赖报错，不静默生成无布料包。浏览器和原生使用同一 Rust 求解/绑定代码。

## 4. 编辑操作

1. **现成示例**：打开 `assets/cloth/SchoolGirl_Skirt.dcloth.json`；或运行 `assets/scenes/SchoolGirl_Locomotion.dscene.json`。SchoolGirl 模型元数据已绑定，不需要再次配置。
2. **新模型**：模型编辑器 → `Cloth & Body Collision` → `Create Cloth Setup`，创建同目录 cloth/physics 资产；保存模型以持久化 `clothAsset`。也可选择已有匹配模型的 cloth。
3. **导入代理**：布料编辑器 `Import proxy JSON` 接受单个 surface JSON（上述字段），以 ID 新增/替换。代理需由 DCC 或生成脚本提供；此版本不是自动重拓扑工具。`tools/seed_schoolgirl_cloth.py` 是 SchoolGirl 制作脚本，不是通用自动衣物识别器。
4. **绘制权重**：`Weight Paint` 提供 Front XY / Side ZY / Top XZ 投影画布、目标权重和画笔半径。拖动将笔刷范围设为目标权重，蓝色固定、红色自由；会穿透绘制投影重叠的前后顶点，不能用它假定仅选中可见正面。支持保留固定点的邻域平滑、按 Fixed Y / Free Y 的 smoothstep 渐变、Undo/Redo。松开后更新运行预览；保存后重新打开可恢复。
5. **参考与求解参数**：Details 的 `Reference bone` 选择稳定参考骨骼；清除恢复 `Source vertex skinning`。支持 Undo/Redo 与保存重载，不受权重绘制影响。随后调整最大位移、动画回弹、阻尼、Compliance、厚度、摩擦、迭代数和重力。
6. **身体配置**：`Open Physics Asset`，通过 `+ Collider` 创建，列表选择，Details 选择骨名/球体或胶囊/启用状态，编辑局部端点与半径；`Body collision` 显示随骨骼运动的线框，列表高亮当前选中项。支持删除、Undo/Redo、保存。目前通过数值控件调整，不提供碰撞体专用 3D 拖拽 Gizmo。
7. **运行检查**：选择模型动作，使用 Play/Pause/Reset、Proxy weights、Body collision、Simulate 检查。编辑期间修改仅在该预览生效，保存后新的 PIE 才按磁盘资产初始化。

## 5. SchoolGirl 配置与限制

- 裙子 `Mesh0/Primitive14`：2109 代理点、4012 三角形，绑定 4818 个渲染顶点，无裙骨要求。制作脚本在 12mm 单元内折叠相连边，检查 link condition、边界和面朝向；不能把空间接近但不相连的褶皱层直接焊接。
- 头发 `Mesh0/Primitive2`：已切换为动画蓝图 Phase 2 `bone_dynamics` 骨骼链物理（驱动模型既有 `loose_l_01..03`、`loose_mid_01..03`、`loose_r_01..03` 走原生 GPU 蒙皮，并复用 `SchoolGirl_Body.dphysics.json` 身体碰撞体与 `WindZone` 风场，详见 `docs/engine/design/programmable-anim-pipeline.md` 第 5 节）；`SchoolGirl_Skirt.dcloth.json` 仅保留裙子表面代理。
- 参考设为 `pelvis` 并开启 `blendReferenceByWeight`；Y ≥ 1.18m 固定，至 Y ≤ 1.08m 渐变为完全自由。原模型腰口主要由 `spine_01/spine_02` 蒙皮，不能把固定腰口也强制跟随骨盆；自由裙摆仍不直接继承大腿蒙皮。
- 9 个身体代理：左右大腿/小腿、骨盆、躯干、颈部（`neck_01`）、上背部（`spine_03`）胶囊及头部球体；同一资产由裙子与头发共用，颈部与上背胶囊位于裙子腰口之上以承托后背长发且不干扰裙子。
- 当前裙子候选参数：最大位移 0.4m、回弹 10、阻尼 1.5、伸长 compliance `1e-7`、弯曲 compliance `1e-4`、碰撞厚度 0.009m、摩擦 0.03、8 次迭代。厚度是身体接触间隙，不是几何厚度，也不提供自碰撞；加大它不能单独解决收卷或完整表面穿透。
- **取舍与验收状态**：旧的平滑代理、宽固定区和强抗弯曾压住部分收卷，却使裙子像硬壳。新候选保留真实褶皱并提高求解频率，代价是 CPU 成本明显增加；加密平滑代理的对照也增加了响应，不能把改善全部归因于褶皱形状。静态参考平移试验已经有惯性滞后、过冲和衰减，但实际 PIE 仍发现腰口/局部穿透；权重混合参考与新增头发代理的画面尚待复验，**未通过最终视觉验收**。历史的取消循环重置与抗弯调参记录仍见验证文档 §9。
- 身体是粗略代理，不等于真实皮肤网格；贴近实际身体的手工拟合仍影响观感。离散顶点投影不保证整片三角形零穿透，高速/初始深穿透、相互重叠碰撞体和固定区冲突仍是限制。无自碰撞时裙摆或发片之间可能自交。

验证命令、动作和性能结果见 [布料验证记录](../tech/character-cloth-validation.md)。
