# LFP 项目核心机制与积木汇总

本篇文档通过深入分析 LFP 核心代码（C++ 与 TypeScript），将我们目前已经实现并落地的核心玩法机制进行系统性汇总。该文档将作为后续怪物设计、装备设计、词条铺量以及数值平衡讨论的坚实基础。

---

## 一、 元素属性与元素伤害系统

### 1. 元素定位与设计逻辑
当前项目已实现物理、冰、火、电、毒五种属性。每种元素在伤害结算和对护盾/生命的作用规则上具有差异化的定位：

| 元素 | 核心战斗定位 | 护盾伤害倍率 | 生命伤害倍率 |
| :--- | :--- | :--- | :--- |
| **物理 (Physics)** | 稳定直伤、破韧、受击打断与终结 | 100% | 100% |
| **冰 (Ice)** | 控场减速、动作延迟、冻结易伤 | 100% | 100% |
| **火 (Fire)** | 持续伤害 (DoT)、引爆、压制护盾回复 | 100% | 100% |
| **电 (Lightning)**| 强力破盾、连锁电击、短暂硬直 | **200% (翻倍破盾)** | 100% |
| **毒 (Poison)** | 绕盾输出、持续生命侵蚀、地表陷阱 | **不作用/极弱** | **直接穿透护盾作用于生命** |

### 2. 元素伤害结算公式 (Damage Formula)
在 C++ 属性集 `ULFPResistanceAttributeSet` 中，定义了标准的 ARPG 减伤与易伤计算模型：
$$ActualDamage = \left(1 - \frac{Resistance}{100 + Resistance}\right) \times (1 - Deduction) \times (1 + Vulnerability) \times BaseDamage$$

*   **抗性 (Resistance)**：数值型抗性。使用收益递减公式（即 $1 - \frac{R}{100+R}$）转化为减伤比例。
*   **减免率 (Deduction)**：百分比直减。取值范围 $[0, 1]$（例如 `PhysicsDeduction`，0.08 代表 8% 直减）。
*   **易伤率 (Vulnerability)**：百分比承伤放大。取值范围 $\ge 0$（例如雷电易伤 `LightningVulnerability`，1.0 代表承伤增加 100%）。

---

## 二、 元素异常值与角色元素反应

### 1. 元素异常值 (Anomaly Accumulation) 机制
所有非物理元素伤害均会为角色累计对应的元素异常值：
*   **存储机制**：角色上的 `ULFPStatusAttributeSet` 维护有四种异常值属性：`FireAnomaly`、`IceAnomaly`、`LightningAnomaly`、`PoisonAnomaly`，其上限通常默认为 100（可由对应的 `Max*Anomaly` 修正）。
*   **修正参数**：支持 `ElementAnomalyAccumulationRate`（异常积蓄速度乘数）。
*   **自动衰减**：在最后一次受到对应属性伤害后，延迟 `ElementAnomalyDecayDelay`（默认 5 秒），异常值将以每秒 `ElementAnomalyDecayPerSec`（默认 20 点）的速度开始衰减。
*   **火冰相克抵消**：火与冰互为对立元素。当角色累积冰/火异常值时，会优先扣除对立的火/冰异常值；只有当对立异常值清空后，剩余积蓄量才会累加到自身上。

### 2. 已落地的角色元素反应 (C++ 核心结算)
为了确保反应性能及跨端复制的可靠性，角色身上的反应逻辑统一编写在 `ULFPAffix_ElementReaction` 的 C++ 词条中：

#### ① 火 × 毒 ＝ 「温差/化学爆炸 (Chemical Explosion)」
*   **触发条件**：目标身上携带有大于 0 的毒异常值（`PoisonAnomaly`），且受到任意火属性伤害。
*   **反应逻辑**：
    1.  **就地清空**：立刻将目标的 `PoisonAnomaly` 清零。
    2.  **分段爆发 (Ticks)**：计算 $ReactionTicks = \lfloor PoisonAnomaly / 20 \rfloor$。即每 20 点毒素异常转化为 1 次爆炸伤害跳数。
    3.  **伤害结算**：通过定时器以 $0.2s$ 的间隔，依次执行 $ReactionTicks$ 次伤害。每次爆发固定造成 **5 点毒属性伤害** 和 **5 点火属性伤害**。该伤害被强制标记为不暴击 (`bCanCrit=false`) 且不产生新的异常积蓄 (`bCauseAnomaly=false`)，防止自循环无限引爆。
    4.  **地表外溢**：每次爆发结算时，向地表系统广播一次专属的「毒爆燃」事件（见下文地表反应），使身体反应能够点燃地表上的毒气格子，完成“角色反应向地表外溢”的闭环。
    5.  **视觉与震屏**：每次爆炸均会在目标骨骼上附着生成 Niagara 特效，并对附近角色施加 `SmallExplosion` 镜头抖动。

#### ② 冰 × 电 ＝ 「超导状态 (Superconductive)」
*   **触发条件**：角色的 `IceAnomaly` 与 `LightningAnomaly` 同时达到满值上限（误差容差 0.1 内）。
*   **反应逻辑**：
    1.  **易伤附加**：一旦判定双异常值同时填满，系统将通过属性修饰器组件，对目标添加 $\mathbf{+100\%}$ **雷电易伤**（`LightningVulnerability += 1.0`）。
    2.  **状态轮询**：在权威端通过词条 Tick（默认每 $0.2s$ 一次）轮询检测双异常状态。
    3.  **幂等移除**：只要任意一方异常值因时间自然衰减回落到上限以下，该超导雷电易伤立刻撤销。整个附加与撤销过程做严格幂等处理，防止异常抖动。

---

## 三、 元素地表与地表反应系统

LFP 实现了一套极具扩展性的、解耦的、**涌现式地表化学反应框架**（`UGroundSurfaceSubsystem`）：

### 1. 地表架构要点
*   **稀疏图层建模 (Sparse Layer)**：所有地表格子数据全部收敛在 `UGroundSurfaceSubsystem` 中，不依赖具体的 Actor。每个格子（Cell，由 `FIntPoint` 全局格子坐标标识）拥有其对应的元素层，独立管理 `LifeTime`。
*   **Actor 解耦渲染**：`AGridGroundArea` 只作为格子的生产者和粒子渲染的 Carrier（如 Niagara/Decal），无倒计时，无权威数据。
*   **事件驱动反应**：格子生成、改变时，子系统只会广播离散的全局事件（如 `LFP.GroundReaction.Event.Fire`），表明“这里发生了火事件”；具体的反应行为由继承自 `UGroundElementReactor` 的 TS 单例反应器进行订阅、计算并实现空间 8-邻接查询与连锁传播。

### 2. 已落地的地表反应 (TS 实现)

#### ① 火 ＋ 毒 ＝ 「毒爆炸 (Poison Explosion)」
*   **反应器**：`TS_GroundReactor_Poison` (订阅 `Fire` / `Poison` / `PoisonDetonation` 事件)
*   **反应机制**：
    *   **重叠与相邻判定**：当火地表格子与毒地表格子同格（共存）或 8-邻接相邻时触发。
    *   **爆炸结算**：对半径内角色造成 **5 毒 + 5 火 AoE 伤害**，该伤害不产生暴击和异常积蓄。
    *   **格子转化**：将原本的毒格子直接更改为**火格子**（由子系统的 `SetCellType` 执行不变量去重）。
    *   **异步链式扩散**：新转化而来的火格子会作为新源点，延迟 $(0 \sim 0.4s)$ 的随机时间后再次向地表子系统广播一个 `Fire` 事件。该设计使爆炸不会在同一帧瞬间结算，而是像骨牌一样，以不规则的自然边缘、随时间一圈一圈向外进行波浪式连锁引爆！

#### ② 火 ＋ 电 ＝ 「热柱召雷 (Hot Lightning 复合地表)」
*   **反应器**：`TS_GroundReactor_HotLightning` (订阅 `Fire` / `Lightning` 事件)
*   **反应机制**：
    *   **合成机制**：只要火格子与电格子相邻或重叠，则将参与的所有火/电格子就地合成为 `HotLightning` 复合地表。
    *   **召雷预算机制 (Budget)**：在反应器的每帧 Tick 中，根据场上属于自己 Owner 的所有 `HotLightning` 地表格子数量进行落雷预算累加：
        $$strikeBudget += DeltaTime \times HotLightningCount \times FrequencyCoefficient$$
        （默认频率系数 `FrequencyCoefficient` 为 0.1）。
    *   **雷击伤害**：只要 Budget 满 1.0，则随机挑选一个 `HotLightning` 格子，并在其头顶垂直落雷（播放雷击 Niagara FX），对半径 $100cm$ 内的所有角色造成 **5 点电伤害 + 10 点火伤害**，并播放镜头抖动。

#### ③ 角色反应与地表连锁的外溢闭环 (毒爆燃)
在角色受击产生「火 × 毒」化学爆炸时，C++ 词条每次结算会向地表子系统广播一次 **`LFP.GroundReaction.Event.PoisonDetonation` (毒爆燃专用刺激事件)**：
*   **高解耦性**：该事件的 `ElementType` 标记为 `Fire`（使毒地表反应器能完全复用已有的火引爆代码逻辑），但其独立的 EventTag 保证了该事件**仅被** `TS_GroundReactor_Poison` 反应器路由，而不会触发合成 `HotLightning` 反应。
*   **就地引爆**：地表反应器在接收到该事件后，会对角色**脚底（重叠）**以及**身边 8-邻接（相邻）**的毒格子进行就地爆炸，使角色体内的爆炸无缝点燃周围的环境毒气地表，形成极具观赏性的连锁效果。

---

## 四、 角色属性与修饰器系统 (GAS + Component)

LFP 的角色基本属性基于 Unreal Engine 的 GAS 架构（`AttributeSet`），并设计了极为灵活的运行时属性修饰器。

### 1. 属性集设计落地 (Gameplay Attribute Sets)

#### ① ULFPHealthAttributeSet (生存核心)
*   `Health` / `MaxHealth`：当前生命值与最大生命值。
*   `Shield` / `MaxShield`：护盾与最大护盾。**护盾可完美吸收常规伤害，并在存在期间免疫角色的受击打断与硬直**（除特殊破盾技能或毒素绕盾外）。
*   `Mana` / `MaxMana`：法力值。用于限制高阶技能使用。
*   `Stamina` / `MaxStamina`：耐力值。用于闪避、翻滚等机动动作的限制。
*   `Posture` / `MaxPosture`：架势条/韧性条。**当 Posture 填满时触发失衡（Stagger）状态并广播 `OnPostureStagger` 委托**。当超过 `PostureDecayFastTime` 秒未受到攻击或获得新架势积蓄时，架势值将以 `PostureDecayFastPerSec` 的高速度开始衰减，否则以 `PostureDecaySlowPerSec` 衰减。

#### ② ULFPRegenAttributeSet (恢复与消耗控制)
*   `HealthRegenPerSec` / `ManaRegenPerSec` / `StaminaRegenPerSec`：生命、魔法、耐力的秒级自然恢复。
*   `ShieldRegenDelay` (默认 3s)：在护盾受击扣减后，需要等待多少秒护盾才开始自动充能。
*   `ShieldRegenPerSec`：护盾每秒的自动回复量。
*   `CommonManaCostRate` / `CommonStaminaCostRate`：技能蓝耗/耐力消耗百分比修饰系数（默认 1.0）。

#### ③ ULFPResistanceAttributeSet (抗性与免伤)
*   元素特定的 `Resistance`（递减型防御值系数）。
*   元素特定的 `Deduction`（直减比例）。
*   元素特定的 `Vulnerability`（易伤乘数比例）。
*   元素特定的 `Tenacity`（韧性值，用于缩减对应元素异常状态的持续时长与影响效果）。

#### ④ ULFPCombatAttributeSet (战斗与成长)
*   `BaseAttackPower` (基础攻击力)：所有输出技能的算力底子。
*   `CritRate` (暴击率)：范围 $[0, 1]$。
*   `CritDamageMultiplier` (暴击伤害乘数)：默认值为 2.0（即暴击造成 200% 伤害）。
*   `BaseMoveSpeed` (基础移动速度)：默认 778 cm/s。
*   `TotalExp` (累积总经验值)：角色成长和等级计算的唯一源真相。

### 2. 属性修饰器组件 (UAttributeModifierComponent)
这是一个专门在运行时为角色属性提供高动态性、支持复杂公式及优先级合并的轻量级框架。所有计算结果会自动同步到所有者 ASC 对应的 `AttributeSet` 属性上。

#### 属性计算核心公式：
当没有激活 Override 时，属性的最终值计算如下：
$$EffectiveBase = BaseValue + TotalBaseAdditive$$
$$FinalValue = EffectiveBase \times (1 + TotalMultiplicative) + TotalAdditive$$

#### 计算优先级与层级 (Precedence)：
1.  **Final Override (最终值覆盖)**：若激活，直接强行将该属性的最终值锁定为 `OverrideValue`，直接**绕过并屏蔽** Base/Additive/Multiplicative 层的计算。当存在多个 Final Override 时，由 `OverridePriority` 决胜负，高优先者胜出。
2.  **Base Override (基础值覆盖)**：若激活，它将用 `BaseOverrideValue` 替换公式里的基础值（取代 $BaseValue + TotalBaseAdditive$），但随后的 **乘性层 (Multiplicative)** 和 **外加成层 (Additive)** 依然会在其之上正常应用计算。
3.  **Base Additive (基础加成值)**：累加进 $EffectiveBase$ 中。**可享受乘性放大效果**。若 Base Override 激活，则该层被完全屏蔽。
4.  **Additive (外加成值)**：直接加到公式最外层。**不享受任何乘性百分比放大**。

---

## 五、 词缀 (Affix) 机制

词缀系统（`ULFPAffixManagerComponent` + `ULFPAffix`）是 LFP 项目中拼装装备、塑造角色 BD 玩法、提供怪物技能特征的**最核心积木**。

### 1. 词缀分发与事件订阅机制
词缀不直接绑定角色的委托，而是通过向词缀管理器声明其所订阅的 `ELFPAffixEvent` 事件列表。词缀管理器会根据映射表（DispatchTable），在底层动态绑定到角色自身的委托上。一旦委托触发，管理器会通过 C++ 反射直接分发，安全、解耦、防止内存遗留。

目前已经落地的、可供词缀订阅的 **事件清单 (Trigger Hooks)** 包含：
*   `OnDefended` (成功防御时)
*   `PreSpawnProjectile` / `OnSpawnProjectile` (弹道投掷物生成前/后)
*   `OnApplyAttack` (执行物理/近战攻击判定命中时)
*   `OnDead` (角色死亡时，可执行复活、爆炸、死后分身等逻辑)
*   `OnHealth/Mana/Stamina/Posture/ShieldChanged` (核心生存数值变化时，用于触发濒死爆发或按比例增伤)
*   `OnShieldBreak` (护盾被击碎瞬间，可触发无敌或核聚变反击)
*   `OnTriggerUnselectable` (完美闪避触发无敌帧瞬间，可触发残影或时空断裂)
*   `TakerModifyDamage` (受击伤害修正前，**权威端**，可用于减伤、反伤、触发化学反应)
*   `MakerModifyDamage` (造成伤害修正前，可用于吸血、暴击加成、异常附加、特定属性附魔)
*   `OnLevelUp` (角色等级提升时，用于触发成长属性升级或特效)

### 2. 现有词缀积木库示例
项目代码中已经基于 TS/C++ 实现了大量的词缀模板，可以直接拿来复用或通过配置数据进行铺量：

*   **T1 数值修饰词缀**：
    *   `TS_Affix_DamageDeduction`（动能缓冲）：创建时随机赋予一种抗性直减率（如物理、电等），增加 `Deduction` 属性。
    *   `TS_Affix_RubberMan`（橡胶人）：直接增加 $80\%$ 的雷电抗性减免值。
    *   `TS_Affix_SharpHoning`（磨刀锋刃）：增加基础攻击力与物理直伤。
    *   `TS_Affix_HighCapacityBattery`（高能电池）：增加最大盾量上限。
*   **T2 局部机制改变/条件触发词缀**：
    *   `TS_Affix_Fire/Ice/Lightning/PoisonEnchant`（元素附魔）：使伤害制造者在触发 `MakerModifyDamage` 时，为攻击额外附带相应元素的额外判定并施加元素异常。
    *   `TS_Affix_PoseShadowDecoy`（时空残影）：完美闪避（`OnTriggerUnselectable`）触发时，就地生成一个诱饵嘲讽 Actor（`BP_Explode_PoseShadow_C`），其继承所有者的部分属性并在一段时间后发生毒/火相加的自毁爆炸。
    *   `TS_Affix_ShieldVent`（护盾过载）：护盾破碎时（`OnShieldBreak`）或者完美阻挡时触发大范围电击/击退冲击波。
*   **T3 构筑级核心词缀**：
    *   `TS_Affix_LevelUpEvolution`（升级进化）：每次升级（`OnLevelUp`）时，为基础攻击力、最大生命值和最大魔法值赋予一个永久且相互独立的乘性 Modifier（例如每级 +25%），并瞬间回满生命值与魔法。
    *   `TS_Affix_ShieldInvalid`（肉身成圣）：禁用护盾并将其清零，但换取极高额的基础属性加成（生命/攻击大增），彻底改变战斗节奏。

---

## 六、 技能系统 (GAS + Puerts 异步流)

LFP 项目的技能和主动招式完全基于 **Unreal Engine Gameplay Ability System (GAS)** 搭建，并且通过 Puerts 在 TypeScript 中进行了极高开发效率的异步混入。

### 1. C++ 基础支撑层 (`ULFPGameAbilityBase`)
*   **生命周期管理**：整合了 `ASC`、`MovementComponent`、`LFPCharacter` 及动画 `AnimInstance` 的快速缓存与验证。
*   **动作锁定与打断限制**：提供了 `InputToDisableOnActivate` 数组，在技能激活时自动锁死指定输入类型（如移动、攻击等），并通过 `bForbidInterruptOnActive` 声明是否允许被其他动作强制打断。并在冰冻状态触发时，由 `bCancelByFrozenStatus` 决定是否强行打断当前技能。
*   **时间轴技能事件事件流 (Skill Events)**：底层维护了一个有序队列 `TArray<FSkillEventEntry> SkillEvents`。可以通过 C++ Native Tick 在指定的绝对/相对世界时间触发具体的伤害点、投掷物生成点、或特效播放点，并提供了 `OnHit` (服务端伤害逻辑) 与 `OnPredictingHit` (客户端表现预测) 的分发入口。

### 2. TS Puerts 层的异步逻辑流 (`blueprint.mixin`)
通过 `blueprint.mixin`，技能可以直接在 TypeScript 中书写极为优雅和不易出错的 **异步逻辑 (Async/Await)**。

#### 技能拼装示例 (基于 `GA_C03_Attack_TS`)：
1.  **异步获取目标方向**：通过 `DefaultCommitAndWaitTargetData(this)`，异步挂起等待客户端/AI 的射击朝向与位置选择。
2.  **异步播放动画并同步朝向**：同时激活 `LFPAbilityTask_PlayMontageAndWait` (播放拉弓动画) 和 `LFPAbilityTask_TurnToRotation` (使角色旋转保持朝向目标坐标)。
3.  **多路等待与结束**：利用 `ToPromise(PlayMontageTask.OnBlendOut)` 等待动画播放结束后，调用 C++ 端的 `FinishAttack()` 清理并调用 `K2_EndAbility()`。整个过程完全不需要在 Blueprint 蓝图中连线，极易维护。

---

## 七、 角色成长与等级系统

LFP 项目拥有一套简练且与词缀、属性系统深度打通的等级系统。

### 1. 经验收集与存储
*   角色的总经验值存储在 `ULFPCombatAttributeSet::TotalExp` 属性中（GAS 的基础属性）。

### 2. 全局等级换算器 (`ULFPLevelExpSubsystem`)
*   **数据驱动**：世界子系统会在 BeginPlay 时读取配置项 `LevelExpTable` 指向的 DataTable，每行数据定义为 `FLFPLevelExpRow`（包括 `Level` 和该级所需的累积总经验值 `CumulativeExpRequired`）。
*   **高效缓存检索**：子系统在初始化时对配置表进行排序并构建 TArray 缓存。外部查询时支持 $O(\log N)$ 二分检索。
*   **API 接口**：
    *   `CalculateLevelFromExp(int64 TotalExp)`：输入当前经验，返回满足 $CumulativeExpRequired \le TotalExp$ 的最高等级。
    *   `GetCumulativeExpForLevel(int32 Level)`：获取到达指定等级所需的累积总经验。
    *   `GetMaxLevel()`：获得当前配置下的最高等级上限。

### 3. 等级跃迁与回调广播 (Level-Up Broadcast)
1.  当角色身上应用了增加 Exp 的 Gameplay Effect 导致 `TotalExp` 发生改变时，C++ 端的 `ULFPCombatAttributeSet::PostGameplayEffectExecute` 将会被触发。
2.  属性集计算最新的 Level 并与 `CachedLevel` 缓存对比。如果发生改变，则修改 `CachedLevel` 并通过 `ULFPCharacterDelegates` 广播 `OnLevelUp(OldLevel, NewLevel)` 多播委托。
3.  **玩法连锁**：角色身上的各种被动/主动词条在监听到 `OnLevelUp` 后，即可根据 Old/New Level 的差值执行永久的属性强化 Modifier 更新，或触发等级膨胀机制（如 `TS_Affix_LevelUpEvolution` 词缀）。

---

## 八、 量产铺量设计（积木拼装指南）

上述机制全部代码已落盘稳定，在后续进行怪物、装备、词条设计时，我们可以视这些核心机制为一套套“积木”进行组合：

1.  **怪物设计**：
    *   利用 `UAttributeModifierComponent` 为精英怪/Boss 赋予特殊的“抗性”、“受击直减百分比”以调节基础生存空间。
    *   使用 `Posture` 机制调节怪物的韧性。小怪高 PostureDecay 易破韧，精英怪配合 `IsFrozen` (脆化/降速) 提供破韧大易伤窗口。
    *   为怪物的攻击技能挂载 `TS_Affix_LightningEnchant` 或地表生成 GE，从而使怪物具有“铺设电场”和“雷电麻痹”的能力，逼迫玩家改变走位。
2.  **装备设计**：
    *   普通装备提供 T1 级属性直加（绑定在装备上的属性直接利用修饰器添加即可）。
    *   传奇装备提供 T2/T3 级规则改变词条。例如将完美闪避生成残影（`TS_Affix_PoseShadowDecoy`）作为核心武器的自带特效，并使玩家在周围铺设 `Poison` 地表，形成完美闪避引爆满地毒气的强大 Build。
3.  **词条组合与涌现 (Emergence)**：
    *   地表反应完全独立，玩家通过弓箭技能在远端铺设火、毒、电地表，引爆地表火焰扩散链；
    *   当怪物走到玩家面前时，玩家通过完美闪避生成诱饵并破盾击碎，护盾击碎瞬间引发核聚变电场（`ShieldVent`），电场和周围的火瞬间合成 `HotLightning`（热柱召雷）形成天雷大 AoE；
    *   这些效果都不需要我们单独编写特定的“组合连线代码”，只需各自扮演好“积木”的功能，便能在运行时自然结合，让玩家感受到无穷的战斗深度。
