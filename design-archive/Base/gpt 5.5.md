# LFP 当前玩法机制积木汇总（代码确认版）

> 目的：在推进怪物、装备、词条等量产前，先把当前项目里已经具备的系统能力整理成可讨论、可复用的“积木清单”。
>
> 范围：基于当前代码与已有设计文档整理，重点参考 `LFP/Source`、`LFP/TypeScript`、`LFP/Design/元素属性.md`。
>
> 结论口径：本文区分“已在代码落地”“架构已支持但内容未铺量”“设计有预期但当前未实现”。后续新增设计若影响这些规则，应同步更新本文或拆分到对应专题文档。

---

## 0. 总体架构：目前能量产的核心积木

当前 LFP 的玩法系统可以概括为：

- **GAS 属性 / 技能底座**：角色使用 `ULFPAbilitySystemComponent`、多个 `AttributeSet`、`GameplayEffect`、`GameplayAbility`、`AbilityTask`。
- **自研伤害结算**：`UDamageSubsystem` 统一处理伤害、治疗、蓝量、护盾、架势；元素伤害、暴击、异常累积、护盾绕过/破盾都在这里汇合。
- **元素异常 + 常驻词条实现状态**：每个角色出生会注入 `ElementAnomaly`、`ElementReaction`、`LevelUp` 三个常驻词条，它们把“异常值变状态”“元素反应”“升级成长”接入角色。
- **元素地表系统**：`UGroundSurfaceSubsystem` 持有权威地表 Layer，TS 反应器以事件订阅方式实现地表反应。
- **属性修饰器**：`UAttributeModifierComponent` 是装备、词条、异常状态修改 GAS 属性的统一入口。
- **词缀系统**：`ULFPAffixManagerComponent` 从装备生效状态与持久词缀收集词缀，按角色事件派发，支持被动属性、命中触发、受击触发、护盾破碎、升级等玩法。
- **技能系统**：GAS Ability + 自研 `SkillEvent` 时间轴 + TS async/await 技能脚本，能够做近战命中、扫掠、投射物、GameplayCue、自定义移动、不可选中、格挡窗口等。
- **等级系统**：等级不是独立属性，而是由 `TotalExp` 通过经验表推导，升级通过事件驱动词缀成长。

---

## 1. 元素属性和元素伤害

### 1.1 已有元素类型

代码中伤害元素定义在 `EDamageAttr`：

| 元素 | 代码枚举 | 当前定位 |
|---|---|---|
| 物理 | `Physical` | 稳定直伤、架势伤害、常规破韧入口；不累计元素异常。 |
| 火 | `Fire` | 直伤 + 火异常；火异常满后燃烧 DoT；可点燃毒地表。 |
| 冰 | `Ice` | 直伤 + 冰异常；异常值提供减速，满值冻结。 |
| 电 | `Lightning` | 直伤 + 电异常；对护盾有额外伤害；可与火地表合成 HotLightning。 |
| 毒 | `Poison` | 直伤 + 毒异常；毒伤绕过护盾直接扣生命；默认不暴击。 |

关键文件：

- `LFP/Source/LFP/GamePlay/Damage/DamageTakerInterface.h`
- `LFP/Source/LFP/GamePlay/Damage/DamageSubsystem.cpp`
- `LFP/Source/LFP/GamePlay/Ability/Attribute/LFPAttributeSet.h/.cpp`
- `LFP/Source/LFP/Character/Components/LFPHealthComponent.cpp`

### 1.2 单条伤害与一次伤害包

`FSingleDamage` 是一条伤害：

- `Attr`：元素属性。
- `Damage`：基础伤害值。
- `Type`：`DamageSource` / `DamageRider` / `DamageRiderAsSource`，用于区分主伤害和附带伤害。
- `bCanCrit`：是否可暴击。毒伤在伤害结算时会被强制排除暴击。
- `bCauseAnomaly`：是否累计元素异常。DoT / 反应 / 环境反应通常会关掉，避免自激励循环。

`FLFPDamageInfo` 是一次伤害包：

- 可包含多条 `FSingleDamage`，例如一次命中同时有火 + 电。
- 有 `DamageCauser`、`Instigator`、`Target`、命中点、命中法线。
- 有 `PostureScale`，架势伤害目前按实际生命伤害乘以该倍率追加。
- 支持整次伤害的 `bCanCrit`、`bGuaranteedCrit`。

### 1.3 当前伤害结算流程

`UDamageSubsystem::MakeDamage` 的大致顺序：

1. 校验目标是否实现 `ILFPDamageTakerInterface`。
2. 检查目标无敌、`PreHitByOthers` 等预命中逻辑。
3. 广播攻击者侧 `MakerModifyDamage`，允许词缀先修改输出。
4. 调用目标 `TakerModifyDamage`，角色侧会按抗性 / 减伤 / 易伤修改每条伤害。
5. 广播目标侧 `TakerModifyDamage`，允许受击方词缀继续修改。
6. 进行暴击判定：
   - 暴击率 / 暴伤来自攻击者 `ULFPCombatAttributeSet::CritRate`、`CritDamageMultiplier`。
   - 同一次伤害包共享一次暴击 roll，避免多元素同次命中出现割裂反馈。
   - 毒伤强制不暴击。
7. 根据伤害元素累计元素异常：
   - 非物理，且 `bCauseAnomaly=true`，且伤害大于 0 时累计。
   - 一次伤害包中每种元素最多累计一次异常。
8. 计算护盾 / 生命拆分：
   - 毒伤直接计入生命伤害，不打护盾。
   - 非毒伤先打护盾，溢出再打生命。
   - 电伤对护盾按 2 倍护盾伤害计算，溢出时再折算回生命伤害。
   - 如果目标处于 `ShieldInvalid`，护盾被视为 0 容量，非毒伤直接溢出到生命，但当前护盾值不被扣。
9. 通过配置的 Damage GameplayEffect 写入 Health / Shield / Posture。
10. 按实际生命损失追加架势条。
11. 调用 `OnTakeDamage`，触发死亡、跳字等后续表现。

### 1.4 抗性、减伤、易伤公式

`ULFPResistanceAttributeSet` 提供每个元素的三组防御类属性：

- `XResistance`：抗性，使用递减收益公式。
- `XDeduction`：直接减伤比例。
- `XVulnerability`：易伤比例。

当前最终修改逻辑在 `ULFPHealthComponent::TakerModifyDamage`：

```text
Damage *= (1 - DeductionCombined) * (1 + Vulnerability)

DeductionCombined = 1 - (1 - Resistance / (100 + Resistance)) * (1 - Deduction)
```

等价理解：

- 抗性越高，减伤越接近但不会轻易到 100%。
- `Deduction` 是额外直接减伤。
- `Vulnerability` 是最终乘区，当前负值会被 clamp 到 0，不能通过负易伤反向减伤。

---

## 2. 元素异常值和角色身上的元素反应

### 2.1 异常值属性

角色异常值在 `ULFPStatusAttributeSet`：

| 属性 | 说明 | 当前默认倾向 |
|---|---|---|
| `FireAnomaly / MaxFireAnomaly` | 火异常 / 上限 | 上限默认 100。 |
| `IceAnomaly / MaxIceAnomaly` | 冰异常 / 上限 | 上限默认 100。 |
| `LightningAnomaly / MaxLightningAnomaly` | 电异常 / 上限 | 上限默认 100。 |
| `PoisonAnomaly / MaxPoisonAnomaly` | 毒异常 / 上限 | 上限默认 100。 |
| `ElementAnomalyAccumulationRate` | 异常累积倍率 | 默认 1。 |
| `ElementAnomalyDecayDelay` | 停止累积后多久开始衰减 | 默认 5 秒。 |
| `ElementAnomalyDecayPerSec` | 衰减速度 | 默认 20 / 秒。 |
| `IsFrozen` | 是否冻结 | 0 / 1。 |

`UStatusEffectComponent::AccumulateElementAnomaly(Attr, BaseAmount=20)` 是异常累积入口。一次普通元素命中默认给对应元素 +20 基础异常，再乘以目标的 `ElementAnomalyAccumulationRate`。

### 2.2 火冰相克抵消

当前已实现火 / 冰互斥：

- 受到火异常增量时，优先扣除已有冰异常。
- 受到冰异常增量时，优先扣除已有火异常。
- 如果本次增量被完全抵消，则自身异常不增加，也不刷新本元素衰减计时。
- 电、毒目前没有相克抵消对象。

### 2.3 异常衰减与韧性

`UStatusEffectComponent::UpdateElementAnomalyDecay` 每帧处理衰减：

- 异常值会 clamp 到 `[0, Max]`。
- 距离最后一次该元素累积超过衰减延迟后，开始按秒衰减。
- 每种元素有对应 `XTenacity`：
  - 当前代码中韧性会让衰减延迟变短：`Delay * (1 - TenacityRate)`。
  - 也会让衰减速度变快：`DecayPerSec * (1 + TenacityRate)`。
  - 因此当前语义更接近“异常抵抗 / 恢复力”，不是“异常保持力”。

### 2.4 异常状态（常驻 ElementAnomaly 词条）

角色 `BeginPlay` 会通过 `AffixManagerComponent` 注入 `ElementAnomaly` 常驻词条。当前状态效果主要在 `ULFPAffix_ElementAnomaly` 中实现：

| 元素 | 触发条件 | 当前效果 |
|---|---|---|
| 火 | 火异常达到上限 | 燃烧 DoT：每次造成 `MaxFireAnomaly / 20` 的火伤，DoT 不暴击、不再累积异常。当前代码常量为每 1 秒结算一次。 |
| 毒 | 毒异常大于 0 | 中毒 DoT：每秒造成 `PoisonAnomaly / 20` 的毒伤。毒伤绕盾、不可暴击、不再累积异常。 |
| 冰 | 冰异常大于 0 | 减速：对 `BaseMoveSpeed` 施加乘性降低，数值为 `-(IceAnomaly/2)%`。 |
| 冰满 | 冰异常达到上限 | 设置 `IsFrozen=1`，角色 Tick 中会禁用输入并取消技能；未满后解除。 |
| 电 | 电异常 | 当前异常值可累计、可衰减、可参与冰电反应；单独“感电状态”的持续硬直 / 连锁尚未作为异常状态完整落地。 |

异常 VFX 也在该词条中维护：异常值大于 0 时生成对应 Niagara，并用 `SpawnRate = AnomalyValue / 20` 调整表现强度。

### 2.5 角色身上的元素反应（常驻 ElementReaction 词条）

角色 `BeginPlay` 还会注入 `ElementReaction` 常驻词条。目前已在代码落地的角色反应如下。

#### 2.5.1 火 + 毒：毒爆燃 / 化学爆炸

触发：目标受到火伤时，如果目标身上有毒异常值。

效果：

1. 读取当前毒异常值并立即清空。
2. 反应次数 = `floor(PoisonAnomaly / 20)`。
3. 每 0.2 秒结算一跳，每跳造成：
   - 5 点毒伤。
   - 5 点火伤。
4. 反应伤害不暴击、不再累积异常。
5. 每跳都会向地表系统广播一次 `PoisonDetonation` 专用事件，把角色脚下 / 相邻毒地表引爆。
6. 播放化学爆炸 VFX 与轻量镜头反馈。

该反应是当前角色异常与地表系统联动最完整的案例。

#### 2.5.2 冰 + 电：超导

触发：冰异常与电异常都达到各自上限。

效果：

- 进入超导状态时，给目标 `LightningVulnerability` 增加 `+1.0`，即雷电易伤 +100%。
- 任一异常不满时移除该加成。
- 当前实现是每 0.2 秒轮询检查。

#### 2.5.3 设计中但当前未完整落地的角色反应

`元素属性.md` 中已有设计表，但代码里尚未完整实现的包括：

- 冰 + 火：温差冲击。
- 火 + 电：超载。
- 冰 + 毒：寒毒。
- 电 + 毒：神经毒电（角色层面仅有闪电链对满毒目标扩散毒异常的局部玩法）。
- 物理 + 冰：碎冰。

后续量产时，如果要围绕这些反应设计怪物或装备，需要先补齐角色反应实现，或明确作为“地表 / 词缀专属联动”。

---

## 3. 元素地表和元素地表反应

### 3.1 地表类型

地表类型定义在 `EGroundAreaType`：

| 地表类型 | 说明 |
|---|---|
| `Fire` | 火焰地表。 |
| `Iced` | 冰霜地表。 |
| `Water` | 当前枚举保留；伤害映射里暂时按毒处理，设计语义需后续明确。 |
| `Lightning` | 电场地表。 |
| `Poison` | 毒性地表。 |
| `HotLightning` | 火 + 电合成的复合地表，会周期性召雷。 |

关键文件：

- `LFP/Source/LFP/GamePlay/GroundSurfaceSubsystem/GroundAreaBase.h`
- `LFP/Source/LFP/GamePlay/GroundSurfaceSubsystem/GroundSurfaceSubsystem.h/.cpp`
- `LFP/Source/LFP/GamePlay/GroundSurfaceSubsystem/GridGroundArea.h/.cpp`
- `LFP/Source/LFP/GamePlay/GroundSurfaceSubsystem/GroundElementReactor.h`
- `LFP/TypeScript/GroundReaction/TS_GroundReactor_*.ts`

### 3.2 当前地表架构

当前地表系统已经从 actor 持有权威格子，重构为子系统持有权威 Layer：

- `UGroundSurfaceSubsystem` 是地表数据真相。
- 最小单位是 `FGroundLayer`：某个全局格坐标上的某一种地表元素。
- 一格可以共存多个不同元素 Layer，但每格每种类型最多一个 Layer。
- 每个 Layer 有独立生命周期、世界高度、伤害值、visual owner、instigator。
- `AGridGroundArea` 主要是“区域生产者 + 可视化 owner”，负责铺格、注册 Layer、重建 Niagara / Decal / Debug 表现。
- 同类地表覆盖时保留剩余生命周期更长的那层。
- 反应产物如果没有明确 visual owner，会继承同格已有 Layer 的 owner；仍没有则挂到 ambient owner。

### 3.3 地表伤害

地表伤害由 `UGroundSurfaceSubsystem` 统一 Tick：

- 默认 `DamageInterval = 0.5` 秒。
- 子系统遍历场上可受击 Pawn，映射到其所在格。
- 对所在格的每个元素 Layer 各结算一次伤害。
- 高度上有施效容差：默认上方 200、下方 50；如果 owner area 配置了 `EffectHeight / EffectBelow` 则使用配置。
- 普通地表映射为对应元素伤害。
- `HotLightning` 每次地表伤害同时结算火伤 + 电伤。
- 地表伤害走 `DamageSubsystem`，因此会自然触发元素异常、护盾规则、抗性减伤等。

### 3.4 地表反应架构

地表反应采用事件总线 + 反应器策略对象：

- 每当一个元素地表格落定，子系统广播 `FGroundElementEvent`。
- 事件包含：`EventTag`、`ElementType`、`OriginCell`、`OverlappedTypes`、`Radius`、`Instigator`、`Magnitude`、`ChainDepth`。
- 反应器继承 `UGroundElementReactor`，自行声明订阅哪些事件 Tag。
- 子系统只负责路由、空间查询、生命周期、定时事件、伤害调度，不写具体元素配对表。
- 链式反应用 `PostElementEvent(Event, Delay)` 延迟扩散，`MaxChainDepth=32` 做兜底收敛。

新增地表反应的标准方式：新增一个 TS 反应器 `extends ue.GroundElementReactor`，实现 `GetSubscribedEventTags` 与 `OnGroundElementEvent`，再在配置里追加到 `DefaultReactorClasses`。

### 3.5 已实现的地表反应

| 组合 | 文件 | 当前规则 |
|---|---|---|
| 火 + 毒 | `TS_GroundReactor_Poison.ts` | 毒爆炸：火事件遇到毒格，或毒落在火旁 / 火上，毒格爆炸，造成 5 毒 + 5 火范围伤害，毒格转火格，并延迟向外链式点燃邻近毒格。也订阅角色毒爆燃专用事件。 |
| 火 + 冰 | `TS_GroundReactor_Ice.ts` | 融化：火与冰重叠时火冰都消失；相邻时冰消失、火保留。 |
| HotLightning + 冰 | `TS_GroundReactor_Ice.ts` | 热雷视作强火：同格或相邻冰会被覆盖 / 消耗，HotLightning 保留。 |
| 火 + 电 | `TS_GroundReactor_HotLightning.ts` | 相邻或重叠时，参与的火 / 电格转为 `HotLightning`；HotLightning 数量越多，随机落雷频率越高。 |
| HotLightning 召雷 | `TS_GroundReactor_HotLightning.ts` | 每帧累积预算，频率 = HotLightning 格数 × `FrequencyCoefficient`（默认 0.1）。落雷对半径 `StrikeRadius`（默认 100cm）内目标造成电 + 火伤害并播放特效。当前代码为 5 电 + 10 火。 |
| 电 + 毒 | `TS_GroundReactor_NeuralPoison.ts` | 毒沿电扩散：毒在相邻 / 同格电格上叠加一层毒，电不消失；新毒格延迟继续向周围电格扩散。每个电格最多叠一层毒。毒层寿命取源毒地表 actor 的 `LifeTime`。 |

### 3.6 设计中但当前未完整落地的地表反应

- 冰 + 电：超导区域，目前设计文档有预期，但没有独立 TS 反应器完整实现。
- 冰 + 毒：寒毒地表，目前设计文档有预期，但没有独立 TS 反应器完整实现。
- Water 地表语义需要明确：当前枚举存在，但伤害映射暂时落到毒。

---

## 4. 角色属性、生命值、蓝、架势条、减伤与属性修饰器

### 4.1 AttributeSet 分类

当前角色主要属性分布在以下 AttributeSet：

#### `ULFPHealthAttributeSet`

| 属性 | 说明 |
|---|---|
| `Health / MaxHealth` | 生命与上限。 |
| `Shield / MaxShield` | 护盾与上限。 |
| `Mana / MaxMana` | 蓝量与上限。 |
| `Stamina / MaxStamina` | 耐力与上限。 |
| `Posture / MaxPosture` | 架势条与上限。 |
| `LastAddPostureTs` | 最近增加架势时间。 |
| `PostureCoolDown` | 架势击破后的冷却。 |
| `PostureDecayFastTime` | 多久未加架势后转入快速衰减。 |

所有当前值会在 `PostGameplayEffectExecute` 中 clamp 到合法范围。`Posture` 从未满被打到满时会广播 `OnPostureStagger`。

#### `ULFPRegenAttributeSet`

| 属性 | 说明 |
|---|---|
| `CommonManaCostRate` | 通用蓝耗倍率。 |
| `CommonStaminaCostRate` | 通用耐力消耗倍率。 |
| `HealthRegenPerSec` | 生命回复。 |
| `ManaRegenPerSec` | 蓝量回复。 |
| `StaminaRegenPerSec` | 耐力回复。 |
| `ShieldRegenDelay` | 受盾伤后多久开始回盾。 |
| `ShieldRegenPerSec` | 护盾回复。 |
| `PostureDecayFastPerSec` | 架势快速衰减速度。 |
| `PostureDecaySlowPerSec` | 架势慢速衰减速度。 |

回复通过常驻 Regen GameplayEffect + MMC 实现：

- 耐力消耗后 1 秒内不回复耐力。
- 护盾受伤后，在 `ShieldRegenDelay` 内不回复护盾。
- 架势在击破冷却内不衰减；冷却后按慢速 / 快速规则衰减。

#### `ULFPStatusAttributeSet`

管理冻结状态与元素异常值，见第 2 节。

#### `ULFPResistanceAttributeSet`

管理五种元素的抗性、异常韧性、减伤、易伤，见第 1.4 节。

#### `ULFPCombatAttributeSet`

| 属性 | 说明 |
|---|---|
| `BaseAttackPower` | 基础攻击力，默认 50。 |
| `CritRate` | 暴击率，clamp 到 `[0,1]`。 |
| `CritDamageMultiplier` | 暴击倍率，最低 1，默认 2。 |
| `BaseMoveSpeed` | 基础移动速度，默认 778。 |
| `TotalExp` | 总经验，等级由它推导。 |

### 4.2 属性变化事件

`ULFPHealthComponent` 会用 `AttributeChangeNotifier` 以 0.1 秒间隔广播：

- `OnHealthChanged`
- `OnManaChanged`
- `OnStaminaChanged`
- `OnShieldChanged`
- `OnPostureChanged`

护盾破碎不走 0.1 秒节流，而是在 Tick 中每帧检测 `Shield` 从大于 0 到 0，并广播 `OnShieldBreak`。

这些事件都是词缀可订阅的积木。

### 4.3 Attribute Modifier 公式

`UAttributeModifierComponent` 是当前装备 / 词缀 / 异常状态修改属性的统一入口。它注册某个 GAS 属性和基础值后，所有 modifier 都按以下公式聚合后写回 GAS：

```text
无 Override 时：
EffectiveBase = BaseValue + ΣBaseAdditive
FinalValue    = EffectiveBase * (1 + ΣMultiplicative) + ΣAdditive
```

优先级：

1. `Final Override`：最高优先级，直接 `FinalValue = OverrideValue`。
2. `Base Override`：替换公式输入的 Base，但外层乘法 / 加法仍生效。
3. `BaseAdditive`：加进基础值，享受乘性加成。
4. `Multiplicative`：乘性层，多个直接求和。
5. `Additive`：最终外加，不享受乘性加成。

设计使用建议：

- “最大生命 +12%”用 `MultiplicativeValue=0.12`。
- “最大生命 +50”且希望吃百分比加成，用 `BaseAdditiveValue=50`。
- “最终额外 +50”且不吃百分比，用 `AdditiveValue=50`。
- “某状态下强制移速为 0”用 `Final Override`，但要注意优先级和移除。
- TS 词缀必须保存 `ApplyModifier` 返回的 ID，并在注销时 `RemoveModifier`，避免残留。

---

## 5. 词缀机制：改变属性和玩法机制的能力

### 5.1 词缀数据与生命周期

词缀基类是 `ULFPAffixBase`，配置行是 `FLFPAffixConfigRow`。

配置行包含：

- `AffixClass`：词缀类，C++ / 蓝图 / TS 生成类均可。
- `Level`：等级字段。
- `DisplayName` / `Description`。
- `DefaultAttributes`：词缀实例的命名数值参数。
- `MaxStackCount`：同一实例可堆叠上限。
- `MaxCount`：同 ID 词缀可存在数量上限，0 表示无限。
- `bIsDebuff`：是否 debuff。

词缀实例有：

- `AffixID`
- `AffixInstanceID`
- `Level`
- `StackCount`
- `Attributes`
- `DescriptionTemplate`
- 启用状态 `bEnabled`

### 5.2 词缀来源

`ULFPAffixManagerComponent` 附在角色上，当前收集两类词缀：

1. **装备 / 物品驱动词缀**
   - `ULFPItem::Affixes` 挂载词缀实例。
   - 只有 `item.IsEffective() == true` 时才参与生效。
   - Inventory / Item effective / Item affixes 变化会触发 reconcile。

2. **持久词缀**
   - 通过 `AddAffixByName` 直接创建，存入 `PersistentAffixes`。
   - 与装备状态无关。
   - 当前角色出生默认注入：`LevelUp`、`ElementAnomaly`、`ElementReaction`。

### 5.3 词缀可订阅事件

当前 `ELFPAffixEvent` 支持：

| 事件 | 用途 |
|---|---|
| `OnDefended` | 成功防御 / 格挡后触发。 |
| `PreSpawnProjectile` | 投射物生成前。 |
| `OnSpawnProjectile` | 投射物生成后，可做附魔、绑定爆炸逻辑。 |
| `OnApplyAttack` | 攻击命中并应用攻击时，可做附加伤害、链式伤害、回复等。 |
| `OnDead` | 死亡。 |
| `OnHealthChanged` | 生命变化。 |
| `OnManaChanged` | 蓝量变化。 |
| `OnStaminaChanged` | 耐力变化。 |
| `OnPostureChanged` | 架势变化。 |
| `OnShieldChanged` | 护盾变化。 |
| `OnTriggerUnselectable` | 触发不可选中 / 无敌窗口。 |
| `OnShieldBreak` | 护盾破碎。 |
| `TakerModifyDamage` | 受击方修改伤害。 |
| `MakerModifyDamage` | 攻击方修改伤害。 |
| `OnLevelUp` | 升级。 |

TS 词缀通常实现：

- `GetSubscribedEvents()` 返回关心的事件。
- `OnEvent_<事件名>()` 响应事件。
- `BP_OnAffixRegistered()` 注册属性 modifier 或启动 timer。
- `BP_OnAffixUnregistered()` 清理 modifier / timer / 状态。

### 5.4 当前已有词缀积木

当前 `LFP/TypeScript/Affix` 下已有较多可复用词缀，可按量产方向分组。

#### 属性被动类

| 文件 | 当前能力 |
|---|---|
| `TS_Affix_CarbonLining.ts` | 最大生命百分比提升。 |
| `TS_Affix_HighCapacityBattery.ts` | 最大护盾提升。 |
| `TS_Affix_LightweightFrame.ts` | 基础移动速度提升。 |
| `TS_Affix_SharpHoning.ts` | 基础攻击力提升。 |
| `TS_Affix_EfficientSynthesizer.ts` | 耐力回复提升。 |
| `TS_Affix_AgileShield.ts` | 护盾回复延迟降低。 |
| `TS_Affix_PowerShield.ts` | 护盾回复速度提升。 |
| `TS_Affix_DamageDeduction.ts` | 随机一个伤害类型的减伤提升。 |

#### 资源转换 / 护盾机制类

| 文件 | 当前能力 |
|---|---|
| `TS_Affix_BatteryToShield.ts` | 蓝量转护盾方向的周期性机制。 |
| `TS_Affix_BatteryCharger.ts` | 护盾损失转蓝。 |
| `TS_Affix_ShieldVent.ts` | 护盾破碎时释放冲击波。 |
| `TS_Affix_ShieldInvalid.ts` | 令护盾失效的 debuff / 状态类能力。 |
| `TS_Affix_InvincibleShield.ts` | 护盾相关的无敌 / 保护类机制。 |

#### 元素附魔 / 命中触发类

| 文件 | 当前能力 |
|---|---|
| `TS_Affix_FireEnchant.ts` | 命中附加火焰伤害，投射物火焰附魔 / 爆炸逻辑。 |
| `TS_Affix_IceEnchant.ts` | 命中附加冰霜伤害，投射物冰霜附魔 / 爆炸逻辑。 |
| `TS_Affix_PoisonEnchant.ts` | 毒附魔方向能力。 |
| `TS_Affix_LightningEnchant.ts` | 投射物闪电附魔；命中触发闪电链；若主目标毒异常满，则给链到目标叠毒异常。 |
| `TS_Affix_LightningHitNextAttack.ts` | 闪电命中影响下一击方向的机制。 |
| `TS_Affix_PoisonDebuff.ts` | 毒 debuff 方向能力。 |
| `TS_Affix_WeakSpotInsight.ts` | 弱点 / 命中收益方向能力。 |

#### 防御 / 闪避 / 特殊触发类

| 文件 | 当前能力 |
|---|---|
| `TS_Affix_CapacitorRiposte.ts` | 不可选中 / 防御窗口后反击或电容反馈。 |
| `TS_Affix_PoseShadowDecoy.ts` | 触发不可选中时生成影子 / 诱饵方向能力。 |
| `TS_Affix_NunProtection.ts` | 保护类能力。 |
| `TS_Affix_NunReward.ts` | 特定触发后的奖励类能力。 |
| `TS_Affix_RubberMan.ts` | 橡胶人方向特殊机制。 |
| `TS_Affix_ExtendAttackDistance.ts` | 攻击距离扩展方向。 |

#### 成长类

| 文件 | 当前能力 |
|---|---|
| `TS_Affix_LevelUpEvolution.ts` | 订阅 `OnLevelUp`，每升一级提高基础攻击、最大生命、最大蓝，并回满生命 / 蓝。 |

### 5.5 装备 / 物品与词缀

`ULFPItem` 当前支持：

- `Attributes`：物品实例自带命名属性，可用于描述模板与具体效果。
- `Affixes`：挂在物品上的词缀实例。
- `DefaultAffixes`：配置默认词缀。
- `RandomAffixPool`：随机词缀池。
- `RollRandomAffixes()`：按物品 `Level` 决定随机词缀数量，清掉旧词缀后从池里抽取。
- `FitInSlotTags` / `EffectiveSlotTags`：能放在哪些槽、在哪些槽生效。
- `SetEffective()`：决定词缀是否被角色 AffixManager 收集。

量产装备时，推荐把“稳定属性”做成物品 `Attributes` 或默认词缀，把“机制变化”做成词缀类，并通过 `RandomAffixPool` 做随机词条池。

---

## 6. 技能系统：主要使用 GAS

### 6.1 技能系统组成

关键文件：

- `LFP/Source/LFP/GamePlay/Ability/LFPAbilitySystemComponent.h/.cpp`
- `LFP/Source/LFP/GamePlay/Ability/LFPGameAbilityBase.h/.cpp`
- `LFP/Source/LFP/Character/Components/LFPSkillComponent.h/.cpp`
- `LFP/Source/LFP/GamePlay/Ability/LFPAbilityTargetDataComponent.h/.cpp`
- `LFP/Source/LFP/GamePlay/Ability/Task/LFPAbilityTask_*.h/.cpp`
- `LFP/TypeScript/Ability/*.ts`

角色侧主要组件：

- `ULFPAbilitySystemComponent`：GAS ASC 封装。
- `ULFPSkillComponent`：技能槽、攻击 / 防御 / 冲刺入口、技能事件执行、命中检测。
- `ULFPAbilityTargetDataComponent`：TargetData / CustomData 同步。
- `ULFPHealthComponent`：资源、属性与经验。
- `ULFPAffixManagerComponent`：把技能命中、投射物生成、升级等事件转发给词缀。

### 6.2 技能槽

`ESkillSlot` 当前包含：

- `Slot1`
- `Slot2`
- `Slot3`
- `Slot_Ultimate`
- `Slot_Defend`
- `Slot_Attack`
- `Slot_Dash`
- `Slot_DashAttack`

`ULFPSkillComponent::SkillMap` 维护槽位到 Ability Class 的映射，`UseSkill(Slot)` 触发 GAS Ability。

### 6.3 技能基类能力

`ULFPGameAbilityBase` 继承 `UGameplayAbility` 并支持 Tick。当前提供：

- `ManaCost` / `StaminaCost`，成本通过 MMC 乘上 `CommonManaCostRate` / `CommonStaminaCostRate`。
- `bApplyCostOnActivate` 控制是否激活时扣资源。
- 冻结相关控制：
  - `bCancelByFrozenStatus`
  - `bCanActivateUnderFrozenStatus`
- 激活时禁用输入类型：`InputToDisableOnActivate`。
- 激活期间禁止打断：`bForbidInterruptOnActive`。
- TargetData / CustomData 提交与等待。
- `SpawnProjectile`，会与词缀 `PreSpawnProjectile` / `OnSpawnProjectile` 联动。
- `OnHit` / `OnPredictingHit`：服务端玩法命中与客户端预测表现分离。
- `ObjectMap` / `ClassMap` / `VectorMap`：给 TS / 蓝图技能挂资源和参数。

### 6.4 SkillEvent 时间轴

`ULFPSkillComponent` 定义了自研技能事件，用动画 Notify / NotifyState 或能力脚本排入事件队列。当前事件类型包括：

| 事件 | 能力 |
|---|---|
| `HitDetection` | 按配置表做一次命中检测。 |
| `HitSweep` | NotifyState 窗口内逐帧扫掠，避免快速挥击穿透，且同一窗口内去重。 |
| `SpawnProjectile` | 生成投射物。 |
| `FullyAimed` / `AimToIdle` | 瞄准状态切换。 |
| `AllowNextAttackStage` | 连段输入窗口。 |
| `ForbidInterrupt` | 禁止打断窗口。 |
| `DisableInputs` | 禁用指定输入。 |
| `Defending` | 防御 / 格挡窗口。 |
| `GameplayCue` | 播放 GAS GameplayCue。 |
| `CustomMove` | 自定义移动。 |
| `Unselectable` | 不可选中 / 类无敌窗口。 |
| `Script` | 回调能力脚本自定义事件。 |
| `SnapToTarget` | 向目标吸附 / 贴近。 |

这些事件有 `ExecutionPolicy`，可指定 Autonomous / Authority / Both，适配预测与权威结算。

### 6.5 TS 技能脚本范式

当前 TS 技能常用 async/await 写法，例如 `C03_Ability.ts`：

1. `K2_ActivateAbility` 中等待 TargetData：`DefaultCommitAndWaitTargetData(this)`。
2. 创建并激活 AbilityTask，如 `LFPAbilityTask_PlayMontageAndWait`、`LFPAbilityTask_TurnToRotation`。
3. 用 `ToPromise(Delegate)` 等待 Montage blend out、任务完成或取消。
4. 在 `OnHit` 中调用 `SkillComponent.PerformAttackDamage` 或自定义伤害。
5. 结束时 `K2_EndAbility()`，`K2_OnEndAbility` 清状态。

这套范式适合铺量技能，但需要注意：高频 Tick、密集跨语言调用、复杂搜索应尽量放 C++，TS 适合组合流程、少量事件响应和配置驱动逻辑。

---

## 7. 角色等级系统

### 7.1 等级来源

等级不是一个单独存储的 Attribute，而是由 `ULFPCombatAttributeSet::TotalExp` 推导：

- `TotalExp` 存总经验。
- `ULFPLevelExpSubsystem` 读取 `LevelExpTable`。
- `CalculateLevelFromExp(TotalExp)` 返回满足累计经验要求的最高等级。

关键文件：

- `LFP/Source/LFP/GamePlay/Ability/Attribute/LFPLevelExpConfig.h/.cpp`
- `LFP/Source/LFP/GamePlay/Ability/Attribute/LFPAttributeSet.cpp`
- `LFP/Source/LFP/Character/Components/LFPHealthComponent.cpp`
- `LFP/TypeScript/Affix/TS_Affix_LevelUpEvolution.ts`

### 7.2 经验获取

`ULFPHealthComponent::AddExp(Amount, Source)`：

- 只在 authority 上执行。
- 动态创建 instant GameplayEffect，给 `TotalExp` 做 Additive。
- 如果是玩家角色，会播放经验获取表现。

### 7.3 升级事件

当 `TotalExp` 变化后，`ULFPCombatAttributeSet::PostGameplayEffectExecute` 会：

1. Clamp `TotalExp >= 0`。
2. 通过 `LevelExpSubsystem` 计算新等级。
3. 与缓存等级比较。
4. 变化时广播 `ULFPCharacterDelegates::OnLevelUp(OldLevel, NewLevel)`。
5. AffixManager 转发给订阅 `OnLevelUp` 的词缀。

当前默认注入的 `LevelUp` 词缀会让玩家每次升级获得成长：

- 基础攻击力百分比提升。
- 最大生命百分比提升。
- 最大蓝百分比提升。
- 升级当帧回满生命和蓝。

---

## 8. 面向量产的设计结论

### 8.1 已经适合直接量产的积木

1. **五类伤害属性**：物理 / 火 / 冰 / 电 / 毒。
2. **护盾差异化**：毒绕盾、电强破盾、ShieldInvalid 令护盾失效。
3. **暴击体系**：暴击率、暴伤、必暴、毒不暴击。
4. **元素异常值**：四元素异常累积、火冰抵消、衰减、异常韧性。
5. **异常状态**：火燃烧、毒 DoT、冰减速 / 冻结。
6. **部分角色反应**：火毒毒爆燃、冰电超导。
7. **地表系统**：火 / 冰 / 电 / 毒 / HotLightning，支持共存 Layer、生命周期、统一伤害。
8. **地表反应**：火毒爆炸、火冰融化、火电热雷、电毒蔓延、热雷召雷。
9. **属性修饰器**：支持加法、基础加法、乘法、BaseOverride、FinalOverride。
10. **装备词缀**：被动属性、命中触发、投射物附魔、护盾破碎、升级成长等都已有范式。
11. **技能底座**：GAS Ability + SkillEvent + TS async，足够铺普通攻击、技能、怪物技能和 Boss 技能。
12. **等级成长**：TotalExp 推导等级，OnLevelUp 驱动成长词缀。

### 8.2 量产前建议补齐或明确的点

1. **角色反应矩阵未完全实现**：火冰、火电、冰毒、电毒、物冰仍需要明确是否做角色层反应。
2. **电异常单独状态不完整**：目前主要作为异常值与超导材料，感电 / 短麻痹 / 连锁还需机制落地。
3. **Water 地表语义不清**：代码枚举存在，但伤害映射到毒，应决定是否保留水、改名、或补水系规则。
4. **火异常结算注释与代码常量不一致**：注释提到火 0.3 秒一跳，但当前 `kFireEvery=10`、基础 tick 0.1，即 1 秒一跳。后续调平衡前应确认预期。
5. **地表反应缺冰电 / 冰毒完整 TS 反应器**：设计文档已有预期，代码还未铺齐。
6. **TS 性能边界**：地表大规模链式、密集 AoE 查询、每帧高频逻辑如果成为量产常态，应迁移到 C++ 或做批处理接口。

### 8.3 后续铺量的推荐方法

- **怪物量产**：优先通过 `AttributeSet` 初始表 + 技能槽 + 少量专属词缀组合，而不是为每个怪写新 C++。
- **装备量产**：稳定数值走物品属性 / 属性词缀；机制变化走 TS 词缀；随机池用 `RandomAffixPool`。
- **词条量产**：优先复用 `ELFPAffixEvent`，新增触发点时再扩展事件枚举与 `ULFPCharacterDelegates`。
- **元素玩法量产**：角色身上用异常 / 反应词缀，场景区域用 GroundSurface，二者通过事件外溢连接，避免中心配对表膨胀。
- **技能量产**：技能流程放 TS，命中 / 伤害 / 搜索 / 高频 Tick 放 C++ 或现有 SkillEvent。
