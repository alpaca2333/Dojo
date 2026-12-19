# 历史设计文档归档（LFP / 原 UE 阶段）

本目录用于单独存放项目早期（LFP / UE + Puerts 阶段）的原始设计文档、草稿、原型页面与多模型整理的机制汇总，**仅作历史思路与设定查询参考**。

> [!NOTE]
> - 正式的 Dojo 引擎与项目文档仍统一维护在 `docs/{engine,project}/{design,tech}/`。当本目录内容与 `docs/` 或当前代码冲突时，以 `docs/` 与代码实现为准。
> - 本目录保留原始压缩包内的目录结构与文件名（已修正 Windows ZIP 的 GB18030 中文编码）；原包中 `Represent/Represent.zip` 与 `Represent/` 同级 8 个文件字节完全一致，已省略以免重复占用仓库体积。

---

## 目录结构

- **根目录（`design-archive/`）**：相对成型的系统设计、玩法积木、技能架构、关卡与渲染方案，以及少量 UE / Puerts 工程备忘。
- **`Represent/`**：面向展示的玩法说明（Markdown / 交互 HTML / 本地静态服务脚本 + 5 张配图）。
- **`Draft/`**：演进中的分模块草稿（角色/怪物、战斗、装备、渲染、系统、UI 原型、搜打撤循环等）。
- **`Base/`**：4 份由不同模型整理的核心机制与玩法积木汇总，便于横向对照。

---

## 按主题速查

### 1. 总览、核心玩法循环与机制积木

| 文件 | 说明 |
| --- | --- |
| [Represent/玩法说明.md](Represent/玩法说明.md) | LFP 玩法总览（产品定位、单次 Run、区域循环、战斗体验） |
| [Represent/玩法说明.html](Represent/玩法说明.html) | 玩法说明图文展示页（配套 `Areas.png`、`Clones.png`、`Contracts.png`、`ItemSlots.png`、`TalentTree.png` 及 [host.py](Represent/host.py)） |
| [游戏需求文档.md](游戏需求文档.md) | 游戏整体需求文档（TS 业务框架、角色控制、属性资源、战斗核心等） |
| [游戏积木.md](游戏积木.md) | LFP 当前玩法机制积木汇总（代码确认版） |
| [Draft/搜打撤.md](Draft/搜打撤.md) | 搜打撤玩法设计（循环、凤凰计划克隆体与死亡结算、网状战区） |
| [Draft/DFM_GPT5.6SOL.md](Draft/DFM_GPT5.6SOL.md) | 玩法循环结论（凤凰计划、战斗与恢复、消耗品与金钱） |
| [Draft/DFM_Gemini3.6Flash.md](Draft/DFM_Gemini3.6Flash.md) | 搜打撤（Extraction）核心设计方案（区域递进、Hades-like 节点分支） |
| [Draft/MainRule.md](Draft/MainRule.md) | 核心 Build 与战斗系统规范（资源、装备槽位、损伤标签、元素反应） |
| [Draft/MainRule copy.md](Draft/MainRule%20copy.md) | 装备位早期备份稿 1 |
| [Draft/MainRule copy 2.md](Draft/MainRule%20copy%202.md) | 装备位早期备份稿 2 |
| [Base/claude 4.8 opus.md](Base/claude%204.8%20opus.md) | LFP 核心机制与积木汇总（Claude 版） |
| [Base/deepseekv4pro.md](Base/deepseekv4pro.md) | LFP 核心战斗机制与量产搭建积木汇总（DeepSeek 版） |
| [Base/gemini 3.5 flash.md](Base/gemini%203.5%20flash.md) | LFP 项目核心机制与积木总结（Gemini 版） |
| [Base/gpt 5.5.md](Base/gpt%205.5.md) | LFP 当前玩法机制积木汇总（GPT 代码确认版） |

### 2. 技能系统、角色与怪物

| 文件 | 说明 |
| --- | --- |
| [模块化技能系统.md](模块化技能系统.md) | 模块化技能系统架构与数据规范（v5.1，单机 / 支持 Mod） |
| [模块化技能系统_设计报告.md](模块化技能系统_设计报告.md) | 模块化技能系统人类速览版设计报告 |
| [模块化技能系统_技术实现.md](模块化技能系统_技术实现.md) | 模块化技能系统工具链、代码地图与实现约定 |
| [模块化技能系统_40技能Wiki随机盲测报告.md](模块化技能系统_40技能Wiki随机盲测报告.md) | Dota 2 / LoL 40 技能密码学随机盲测与规范演进报告 |
| [无影拳.md](无影拳.md) | C02 大招「无影拳」流程、参数、格挡规则与模块化版本 |
| [Draft/Characters/剑术大师.md](Draft/Characters/剑术大师.md) | 角色设计：剑术大师（剑意机制、技能与连招） |
| [Draft/Characters/徒手格斗家.md](Draft/Characters/徒手格斗家.md) | 角色设计：徒手格斗家（拳势机制、技能与连招） |
| [Draft/Characters/怪物设计总纲.md](Draft/Characters/怪物设计总纲.md) | 怪物 NPC 设计总纲（三层体系、战术功能杂兵、五系元素画像） |
| [Draft/Characters/怪物_底盘复用方法论.md](Draft/Characters/怪物_底盘复用方法论.md) | 怪物底盘复用方法论（怪物家族与决策变体） |
| [Draft/Characters/怪物_安保机器人族.md](Draft/Characters/怪物_安保机器人族.md) | 怪物家族：废土故障安保机器人（共享底盘、变体清单） |
| [Draft/Characters/怪物_悬浮无人机族.md](Draft/Characters/怪物_悬浮无人机族.md) | 怪物家族：悬浮无人机（悬浮特性、破韧表现、变体复用） |

### 3. 战斗、元素、物理反馈与控制

| 文件 | 说明 |
| --- | --- |
| [元素属性.md](元素属性.md) | 元素属性设定（定位、异常值、异常状态、角色元素反应） |
| [Draft/Combat/战斗核心.md](Draft/Combat/战斗核心.md) | 战斗核心系统（状态机与取消、韧性与控制、资源管理） |
| [Draft/Combat/元素交互.md](Draft/Combat/元素交互.md) | 元素交互系统（基础属性、反应矩阵、视觉反馈规范） |
| [Draft/Systems/元素地表系统.md](Draft/Systems/元素地表系统.md) | 元素地表系统（网格对齐、视觉表现、多地表交互） |
| [受击物理反馈.md](受击物理反馈.md) | 受击物理反馈（程序化骨骼弹簧受击方案与接入调试） |
| [角色自定义移动.md](角色自定义移动.md) | 角色自定义移动位移约定与避坑清单 |
| [Draft/Systems/镜头锁定系统.md](Draft/Systems/镜头锁定系统.md) | 镜头锁定系统（可锁定判定、目标死亡自动切换、旋转键切目标） |
| [鼠标选点碰撞.md](鼠标选点碰撞.md) | 鼠标选点碰撞通道、Cursor 阻挡规则与查询入口 |

### 4. Build、天赋、属性、装备、词条与背包

| 文件 | 说明 |
| --- | --- |
| [天赋树.md](天赋树.md) | 天赋树设计（核心定位、与装备/词条边界、设计风险、存档原则） |
| [装备.md](装备.md) | 装备系统设计（核心槽位定义、装备通用规则） |
| [Draft/Equipment/主武器设计.md](Draft/Equipment/主武器设计.md) | 主武器设计方案（暗物质震荡锤、特斯拉线圈鞭、冻星切割锯、异生物黏液喷雾器） |
| [Draft/Equipment/护盾装备.md](Draft/Equipment/护盾装备.md) | 护盾装备设计（核心属性维度、Archetype + 单纯形预算随机方案） |
| [词条.md](词条.md) | 词条分级简表（T1 起基础修饰词条） |
| [Draft/词条草稿.md](Draft/词条草稿.md) | 词条脑暴池子与已落地词条清单 |
| [Draft/Systems/词条系统.md](Draft/Systems/词条系统.md) | 词条与机制系统（底层维度、分级投放、数值计算、堆叠上限） |
| [Draft/Systems/词条分级思考.md](Draft/Systems/词条分级思考.md) | 词条五级定位、分级原则与数值边界 |
| [Draft/Systems/属性修饰器组件.md](Draft/Systems/属性修饰器组件.md) | 属性修饰器组件（数据结构与接口设计） |
| [Draft/Systems/技能嵌入系统.md](Draft/Systems/技能嵌入系统.md) | 技能嵌入系统（物品与技能的绑定配置） |
| [Draft/Systems/角色属性.md](Draft/Systems/角色属性.md) | 角色属性系统（基础属性、属性类型与抗性） |
| [Draft/角色属性.md](Draft/角色属性.md) | 角色属性系统设计（含资源恢复机制） |
| [Draft/Systems/背包系统.md](Draft/Systems/背包系统.md) | 背包系统设计（结构、核心机制、UI 布局草图） |
| [Draft/Systems/物品使用.md](Draft/Systems/物品使用.md) | 物品使用流程（最小版延迟生效、配置与关键决策） |

### 5. 关卡与场景

| 文件 | 说明 |
| --- | --- |
| [关卡地图编辑器.md](关卡地图编辑器.md) | 关卡地图编辑器设计（首版边界、坐标契约、几何表示、Prefab Catalog） |
| [关卡概念渲染.md](关卡概念渲染.md) | LACUNA-7 关卡概念渲染与实现结构 |
| [空间站室内关卡.md](空间站室内关卡.md) | 空间站室内关卡设计（推荐方向、现有资源复用、货运舱样板） |

### 6. 渲染、着色器、UI 与调试

| 文件 | 说明 |
| --- | --- |
| [LFPStyle_角色轮廓边缘光设计.md](LFPStyle_角色轮廓边缘光设计.md) | LFP Style 二次元角色轮廓边缘光（Rim Light）算法与决策 |
| [漫画黑洞.md](漫画黑洞.md) | 漫画黑洞特效（资产、坐标、光线步进） |
| [Draft/Rendering/像素化后处理.md](Draft/Rendering/像素化后处理.md) | 世界锚定像素网格后处理方案（`Mat_Pixelized_Fabel`） |
| [Draft/Rendering/风格化LUT.md](Draft/Rendering/风格化LUT.md) | 风格化 LUT 调色方向与推荐参数 |
| [Draft/Rendering/风格化贴图简化.md](Draft/Rendering/风格化贴图简化.md) | 风格化贴图简化处理管线与预设 |
| [Draft/Rendering/风格化贴图后处理_soft.hlsl](Draft/Rendering/风格化贴图后处理_soft.hlsl) | soft 档屏幕后处理 Custom 节点 HLSL 代码 |
| [世界空间富文本.md](世界空间富文本.md) | 世界空间富文本（`LFPRichText` 组件、离线字体 Bake、HDR 材质） |
| [世界血条与护盾条.md](世界血条与护盾条.md) | 世界空间敌人血条与护盾条（抗锯齿、CustomData 约定、显示规则） |
| [角色面板UI结构.md](角色面板UI结构.md) | 角色面板 UI 结构（面板划分、生命周期契约、物品详情宿主） |
| [Draft/UI/ItemDetailPrototype.html](Draft/UI/ItemDetailPrototype.html) | 物品详情面板交互原型（HTML） |
| [LFPDebug面板.md](LFPDebug面板.md) | LFPDebug 调试面板结构与富文本说明 |

### 7. 原引擎（UE / Puerts）工程备忘

| 文件 | 说明 |
| --- | --- |
| [Puerts代理蓝图生成与排查.md](Puerts代理蓝图生成与排查.md) | Puerts 代理蓝图生成条件、状态缓存与排查命令 |
| [Puerts构造与PostConstruct.md](Puerts构造与PostConstruct.md) | Puerts 构造与 `PostConstruct` 时机及写法约定 |

### 8. 附带图片与辅助脚本（`Represent/`）

- [Represent/Areas.png](Represent/Areas.png)
- [Represent/Clones.png](Represent/Clones.png)
- [Represent/Contracts.png](Represent/Contracts.png)
- [Represent/ItemSlots.png](Represent/ItemSlots.png)
- [Represent/TalentTree.png](Represent/TalentTree.png)
- [Represent/host.py](Represent/host.py)
