# LFP 核心战斗机制与量产搭建积木汇总（DeepSeek V4 Pro 奠基文档）

本篇文档通过深度分析项目底层源码（C++ 与 TypeScript），将目前 LFP 已经稳固实现并可用于“怪物、装备、词缀、技能”大批量产（铺量设计）的所有底层积木机制进行系统性汇总。该文档将作为后续策划团队进行量产细节讨论和数值配置的底层权威真相。

---

## 一、 元素属性和元素伤害 (Element & Damage System)

在底层架构中，所有的元素伤害、目标判断以及元素类型均已完成 GameplayTag 化的解耦注册，并由 `UDamageSubsystem` 统一权威结算。

### 1. 元素分类与标签定义
项目底层原生支持 5 种核心元素类型，通过 `FLFPTags` 完成引擎级的原生标签绑定：
- **物理 (Physical)**: `LFP.Damage.Element.Physical`
- **火 (Fire)**: `LFP.Damage.Element.Fire`
- **冰 (Ice)**: `LFP.Damage.Element.Ice`
- **毒 (Poison)**: `LFP.Damage.Element.Poison`
- **雷/电 (Lightning)**: `LFP.Damage.Element.Lightning`

### 2. 伤害结算目标与类型
在投递伤害信息结构 `FLFPDamageInfo` 时，底层的伤害不仅可以扣减生命，还能高精准度、多维度地作用于角色的不同状态槽：
- **作用目标标签 (`LFP.Damage.Target`)**:
  - `Health` (直接作用于生命值)
  - `Shield` (直接扣减护盾值)
  - `Posture` (作用于架势值，即削韧)
- **伤害来源类型 (`EDamageType`)**:
  - `DamageSource`: 直接伤害源（可触发异常积加、暴击、受抗性减免）。
  - `DamageRider`: 附带或环境伤害（如反应伤害、地表结算，默认不参与暴击，不累积元素异常，避免自激励循环）。

### 3. 五大元素的战斗量产定位
基于目前伤害底层的结算表现，铺量设计时可遵循如下规则：
- **物理**: 稳定直伤、破韧、高削架势值（Posture），也是触发特定物理终结的基础。
- **冰**: 控制、减速、直至触发冰冻，是控场流的核心。
- **火**: 持续伤害、区域引爆，具有压制护盾回复的隐藏时间窗口。
- **电**: 200% 破盾系数，天然的护盾克星，支持连锁电击与短暂硬直控。
- **毒**: 绕盾，直接穿透护盾作用于生命值（Health），量产时可设计用于针对高护盾怪、持续消耗型机制。

---

## 二、 元素异常值和角色身上的元素反应 (Character Anomaly & Reactions)

角色的元素异常系统直接建立在 GAS 的 `ULFPStatusAttributeSet` 之上，其累积与消退完全由底层 C++ 实时权威维护并同步至客户端。

### 1. 异常值的量产控制积木 (Attributes)
每个角色都拥有独立的异常积加和控制阀门，策划可通过以下属性直接进行怪物的个性化设计或装备的抗性搭建：
- **当前值与上限值**:
  - `FireAnomaly` / `MaxFireAnomaly` (火异常/上限)
  - `IceAnomaly` / `MaxIceAnomaly` (冰异常/上限)
  - `LightningAnomaly` / `MaxLightningAnomaly` (电异常/上限)
  - `PoisonAnomaly` / `MaxPoisonAnomaly` (毒异常/上限)
- **速率与衰减控制**:
  - `ElementAnomalyAccumulationRate`: 异常累积系数（默认 1.0，怪物的抗性可以通过调低此系数或提高最大上限实现）。
  - `ElementAnomalyDecayDelay`: 停止受击后，异常值开始衰减的延迟（默认 5s）。
  - `ElementAnomalyDecayPerSec`: 异常值每秒衰减速度（默认 20点/秒）。

### 2. 异常的核心运转规则
- **火冰互克抵消**: 火与冰属于对立元素。当受到冰伤时，会优先抵扣当前已累积的 `FireAnomaly`，扣空后多余的伤害才开始累积 `IceAnomaly`；火伤亦然。物理伤害不累积任何异常。
- **Boss 脆化替代**: 底层逻辑已限制，对精英和 Boss 怪物不触发完全冻结（`IsFrozen`），而会自动转化为减速、易伤（脆化）或削减架势韧性。

### 3. 已实现的“角色身上”元素反应
目前由 C++ 词缀 `ULFPAffix_ElementReaction` 在受击事件 `TakerModifyDamage` 触发时，实时权威结算以下两大反应：
1. **火 × 毒 = 毒爆燃 (PoisonDetonation / 化学爆炸)**:
   - **触发条件**: 身上持有毒异常值（`PoisonAnomaly > 0`）的角色，受到火元素（`Fire`）伤害。
   - **结算逻辑**: 立刻清空 `PoisonAnomaly`，按照 `floor(毒异常值 / 20)` 换算为多跳爆炸。每 0.2s 一跳（即一 Tick），每跳造成 **5点毒 + 5点火** 伤害。该爆炸伤害本身强制 `bCauseAnomaly=false` 与 `bCanCrit=false`（不自激励、不暴击）。
   - **外溢机制**: 底层会在每一跳爆炸结算时，向角色当前踩踏的全局地表格子广播一个 `LFP.GroundReaction.Event.PoisonDetonation` 专用地表反应事件（原点为角色当前坐标，携带 Overlapped 其它地表类型），从而把角色身上的反应**完美、无缝外溢至元素地表**（直接引爆附近地表的毒格子，见下章）。
2. **冰 × 电 = 超导 (Superconductivity)**:
   - **触发条件**: `IceAnomaly` 和 `LightningAnomaly` 同时达到上限（在 0.1 容差内）。
   - **结算逻辑**: 通过一个 0.2s 频率的幂等轮询 Tick，只要判定双满，立刻对角色自身施加 `LightningVulnerability += 1.0`（雷电易伤 +100%）。只要任何一个异常值回落，易伤效果幂等移除。
   - **应用场景**: 玩家可利用此反应建立“雷属性大爆伤”BD 构筑。

---

## 三、 元素地表和元素地表反应 (Elemental Ground System)

LFP 拥有一套极具表现力和涌现性的“网格化元素地表系统”。该系统完全遵循**事件驱动、反应器订阅、逻辑与表现彻底解耦**的设计理念。

### 1. 地表运行架构
- **稀疏 Layer 数据模型**: 地表数据由世界单例 `UGroundSurfaceSubsystem` 统一维护，坐标映射至 2D Lattice 离散网格。不再由 overlapping 物理碰撞体实时扣血，而是由子系统固定 Tick 角色，按 (角色所在格, 元素层) 进行固定间隔扣血和异常值累积。
- **共存模型**: 同一个全局格子内，可以同时并存多个不同类型的元素地表（例如电和毒）。
- **解耦反应器 (`UGroundElementReactor`)**: 每种反应行为都是用 TS 继承 C++ 编写的独立单例，并在 `DefaultGame.ini` 中动态挂载。新增任何反应无需修改底层 C++ 或地表 Subsystem 核心代码。

### 2. 已实现的地表反应积木
1. **火 + 毒 = 毒爆炸 (Poison Explosion)**:
   - **触发与连锁**: 毒反应器（`TS_GroundReactor_Poison`）订阅了 `Fire`、`Poison` 及角色反应外溢的 `PoisonDetonation`。当格子重叠或 8-邻接发生火/毒相遇时，触发毒爆。
   - **效果**: 造成 5 毒 + 5 火伤害，将该格毒地表强制转化为火地表。
   - **链式传播**: 转化后，格子会生成一个延迟的 `Fire` 事件（延迟为 0 到 0.4 秒的随机值，使传播边缘自然起伏），自动引爆相邻的毒格，向外呈涟漪状自动链式引爆，最终依靠链式最大深度和格子物理边界收敛。
   - **细节表现**: 爆炸带有 2 米球形重叠伤害，并对波及内的角色播放 `SmallExplosion` 镜头抖动与 Niagara 爆炸特效。
2. **火 + 冰 = 融化 (Melt)**:
   - **效果**: 重叠相遇时该格冰、火双层直接被清空抹除；相邻时冰格消失，火格保留。
3. **火 + 电 = 热柱召雷 (HotLightning)**:
   - **效果**: 相邻或重叠时，合成复合地表 `HotLightning`。合成后，系统根据 HotLightning 的格子总量按比例触发随机落雷（对半径 1 米范围内的角色造成 10电 + 10火 伤害）。
4. **电 + 毒 = 毒沿电扩散 (Poison Electro-Diffusion)**:
   - **效果**: 毒会沿着电场的相邻网络圈圈扩散。扩散后的格子同时具备电、毒共存地表效果（各自结算伤害与异常值累加）。叠加毒层的寿命取源毒格的生命周期。

---

## 四、 角色属性与属性修饰器 (Attributes & Modifier Component)

角色的全部数值通过四个细分的 AttributeSet 进行管理，并搭载了一个极其强大的属性修饰器，完美解决了装备、Buff、词条动态堆叠的“数值污染”和“相互冲突”难题。

### 1. 属性集 (Attribute Sets)
- **`ULFPHealthAttributeSet` (核心生存与状态槽)**:
  - `Health` / `MaxHealth` (生命/上限)
  - `Shield` / `MaxShield` (护盾/上限)
  - `Mana` / `MaxMana` (法力值蓝量/上限)
  - `Stamina` / `MaxStamina` (耐力体力/上限)
  - `Posture` / `MaxPosture` (架势韧性条/上限)
- **`ULFPRegenAttributeSet` (回复与速率修饰)**:
  - `HealthRegenPerSec` (生命每秒回复)
  - `ManaRegenPerSec` (法力每秒回复)
  - `StaminaRegenPerSec` (体力每秒回复，默认10)
  - `ShieldRegenDelay` / `ShieldRegenPerSec` (护盾受击停止回复延迟，默认3秒 / 每秒回复速度)
  - `PostureDecaySlowPerSec` / `PostureDecayFastPerSec` (架势值慢速/快速消退速度，默认1秒和3秒)
  - `PostureDecayFastTime` (架势未增加后转为快速消退的触发等待时间，默认 4s)
  - `CommonManaCostRate` / `CommonStaminaCostRate` (通用蓝耗/耐力消耗倍率)
- **`ULFPResistanceAttributeSet` (抗性与伤害计算)**:
  - 抗性系: `PhysicsResistance`, `IceResistance`, `FireResistance`, `LightningResistance`, `PoisonResistance`
  - 减伤系: `PhysicsDeduction`, `IceDeduction`, `FireDeduction`, `LightningDeduction`, `PoisonDeduction` (直接按 0~1 的百分比做绝对值减免)
  - 易伤系: `PhysicsVulnerability`, `IceVulnerability`, `FireVulnerability`, `LightningVulnerability`, `PoisonVulnerability`
  - 韧性系: `IceTenacity`, `FireTenacity`, `LightningTenacity`, `PoisonTenacity` (用于减免对应异常值累积速度)
- **`ULFPCombatAttributeSet` (核心战斗面板)**:
  - `BaseAttackPower` (基础攻击力，默认 50)
  - `CritRate` (暴击率，[0, 1])
  - `CritDamageMultiplier` (暴击伤害倍率，默认 2，即 +100% 暴击伤害)
  - `BaseMoveSpeed` (移动速度，单位 cm/s，默认 778)
  - `TotalExp` (累计获取的总经验值)

### 2. 核心公式与结算规则
- **最终伤害结算公式**:
  $$\text{ActualDamage} = (1 - \frac{\text{Resistance}}{100 + \text{Resistance}}) \times (1 - \text{Deduction}) \times (1 + \text{Vulnerability}) \times \text{Damage}$$
- **架势与破韧 (Stagger)**: 当 `Posture` 满额时，广播 `OnPostureStagger` 委托并触发 Stagger 状态。
- **护盾自动恢复**: 底层记录 `LastTakeShieldDamageTs`，无伤生存超过 `ShieldRegenDelay` 秒后，自动开始按 `ShieldRegenPerSec` 进行能量护盾回复。

### 3. 属性修饰器组件 (`AttributeModifierComponent`)
无需直接修改 Base 属性。所有词条、临时 Buff 均通过创建 `FAttributeModifier` 直接向此组件申请应用，支持以下多层公式架构：
- **完整结算公式**:
  $$\text{FinalValue} = \text{EffectiveBase} \times (1 + \sum \text{MultiplicativeValue}) + \sum \text{AdditiveValue}$$
  - **`BaseAdditiveValue` (前置基础加算)**: 作用于 `EffectiveBase`。例如：武器装备的基础面板加攻（+20 基础攻击力），**能**享受后续的百分比加成。
  - **`MultiplicativeValue` (乘算倍率)**: 百分比提升。例如：药水、Buff 提升的 +10% 攻击力。
  - **`AdditiveValue` (后置外层加算)**: 作用于乘算之后的最终值。例如：一些非成长性的固定数值加成（+10 固伤）。
- **特殊修饰逻辑**:
  - **`BaseOverride` (基础覆盖 + 优先级)**: 强制将公式的 `BaseValue` 改为覆盖值，并拥有 `BaseOverridePriority` 裁决。
  - **`FinalOverride` (最终覆盖 + 优先级)**: 强行短路整个属性公式，直接让属性等于 `OverrideValue`（如冰冻时强制将 `BaseMoveSpeed` 终值设为 0，高优先级覆盖赢得表现）。

---

## 五、 词缀机制 (Affix System)

项目实现了一套极为精妙的“解耦、高性能、事件驱动”的词缀/词条系统。词缀由 `ULFPAffixManagerComponent` 实时管理，可以通过装备、技能等多种方式动态组合。

### 1. 词缀的双通道来源
1. **背包装备驱动 (Item-Driven)**: 装备在装备槽内（`MainWeapon`、`Invention`、`ExoSuit`、`Implants`芯片），当物品处于 `bEffective == true` 的生效状态时，管理器自动 reconcile 扫描装备上的 `Affixes` 列表，注册并激活。卸下或失效时自动反注册注销，非常利于量产高自由度的装备词条池。
2. **持久注入 (Persistent-Injected)**: 通过代码或配置直接调用 `AddAffixByName` 挂载在角色上的词条（如天赋、升级系统、永久被动），不随背包状态改变，具有强稳态。

### 2. 核心量产事件积木 (`ELFPAffixEvent`)
词缀不需要手动绑定角色的各个 Delegate，只需在 TS/C++ 的重写方法 `GetSubscribedEvents()` 中返回想要关心的事件，并在词缀中实现对应的 `OnEvent_<EventName>`，管理器即可在底层（带有签名安全校验和缓存机制）高效率反射分发：
- **生存/受击控制**:
  - `TakerModifyDamage` / `MakerModifyDamage`: **受击/攻击时权威端修改伤害信息的绝对核心位置**。
  - `OnDefended`: 成功招架/防御时触发。
  - `OnShieldBreak`: 护盾破碎时触发。
  - `OnDead`: 角色死亡时触发（会自动自动触发词条安全销毁）。
- **数值状态变更**:
  - `OnHealthChanged` / `OnManaChanged` / `OnStaminaChanged` / `OnPostureChanged` / `OnShieldChanged`: 对应生命、蓝量、精力、架势、护盾值变化时的钩子。
- **动作/弹道控制**:
  - `PreSpawnProjectile` / `OnSpawnProjectile`: 投射物生成前/后的控制（常用于分裂箭、雷电附魔弹弹乐等玩法词条）。
  - `OnApplyAttack`: 普攻/技能击中目标时触发。
- **系统/成长控制**:
  - `OnLevelUp`: 角色升级时触发（见第七章）。

### 3. 层叠层数控制
词缀自带 `StackCount` / `MaxStackCount`，支持词缀的自动堆叠。调用 `DecreaseStack()` 减层，减到 0 层时，词缀会自动调用 `RemoveSelf()` 从管理器中安全注销并清除相关属性修改，无残留。

### 4. 铺量分类规范 (结合策划文档 `词条.md`)
1. **T1 基础修饰词条**: 纯数值提升。继承 `ULFPAffix`，在 `BP_OnAffixRegistered` 中通过 `AttributeModifierComponent` 直接加减属性，不监听事件。
2. **T2 机制改变词条**: 局部规则变化。通过实现 `OnEvent_<EventName>` 引入资源置换（如耗血代替耗蓝）、条件触发（招架成功后必定暴击）。
3. **T3 核心构筑词条**: 彻底颠覆玩法形态。如“闪避动作替换为短距瞬移并在原地留诱饵炸弹”，或极致的属性置换。

---

## 六、 技能系统主要是 GAS (GAS-based Ability System)

技能系统使用虚幻引擎强大的 Gameplay Ability System (GAS) 作为数值与同步底层，但在其上封装了极度易用的异步 TS 状态驱动和事件序列轴。

### 1. 技能体系双层架构
- **ASC 容器 (`ULFPAbilitySystemComponent`)**: 支持多端同步，提供原生 GameplayCue 执行、主动打断、和安全取消接口（`CancelAllAbilities(Reason)` 分为指定能力打断、死亡强制打断、冰冻打断）。
- **技能基类 (`ULFPGameAbilityBase`)**:
  - 支持 **Frozen Status (冰冻)** 冲突逻辑：配置 `bCancelByFrozenStatus` (冰冻时是否强制取消技能) 和 `bCanActivateUnderFrozenStatus` (冰冻时是否能开启此技能)。
  - 支持 **Input Lock (输入锁)**: 激活时自动在 `InputToDisableOnActivate` 声明锁住移动、普攻等，结束时自动恢复，避免手感穿插。
  - 支持 **PlayRate 缩放**: `AdjustCurrMontagePlayRate` 临时调整动作播放速度，并在结束后恢复。

### 2. TS 混入 (Mixin) 与异步 Promise 开发模式
这是目前 LFP 技能开发最爽快的积木。传统 C++ GAS 中复杂的“等待目标点、等待事件、等待蒙太奇”回调地狱，在 TS 中全部被封装为扁平的 `async/await` 异步 Promise 逻辑：
```typescript
async K2_ActivateAbility() {
    // 1. 异步等待玩家在画面上确认技能施法目标点
    let [TargetData, bIsCancelled] = await DefaultCommitAndWaitTargetData(this);
    if (bIsCancelled) { this.K2_EndAbility(); return; }
    
    // 2. 转向目标，同时非阻塞异步播放动画
    let TurnTask = ue.LFPAbilityTask_TurnToRotation.LfpKeepFacingLocation(this, 'None', TargetData.TargetLocation, new ue.Rotator(0, 1000, 0));
    TurnTask.ReadyForActivation();
    
    let PlayMontageTask = ue.LFPAbilityTask_PlayMontageAndWait.CreateLFPPlayMontageAndWaitProxy(this, 'None', AttackMontage);
    PlayMontageTask.ReadyForActivation();

    // 3. 用优雅的 await 等待动画混合退出，随后完成技能
    await ToPromise(PlayMontageTask.OnBlendOut);
    this.SkillComponent.FinishAttack();
    this.K2_EndAbility();
}
```

### 3. 时间轴事件队列机制 (`SkillEvents`)
在 `ULFPGameAbilityBase` 中，技能可以在特定的世界时间打入 `FSkillEventEntry`。当技能 Tick 运行时，按时间顺序消化并执行：
- **`ESkillEventType` (已实现的时间轴事件)**:
  - `HitDetection`: 一次性范围碰撞检测（配置不同的 `Config` 支持 Box, Sphere, Capsule 等）。
  - `HitSweep`: **连续帧扫掠检测**（Notify State 期间，逐帧扫掠上一帧到当前帧的空间体积，防止高速挥刀或低帧率时穿模漏判定）。
  - `SpawnProjectile`: 延迟生成弹道投射物，支持指定骨骼、朝向和 Cone 夹角散射扩散。
  - `DisableInputs` / `AllowNextAttackStage`: 局部的输入禁用和动作连段/后摇取消窗口控制。
  - `Unselectable`: 技能期间令角色进入不可选中/无敌状态。
  - `CustomMove` / `SnapToTarget`: 强制强制位移、或位移突进到目标身上。

---

## 七、 角色等级系统 (Progression & Level Up)

角色等级属于高层成长系统的核心底层，它通过与 GAS 属性集、词缀事件系统的联动，实现了动态数值自升级与成长被动触发。

### 1. 经验计算子系统 (`ULFPLevelExpSubsystem`)
- **配置驱动**: 等级与累计所需经验由 `LevelExpConfig` 虚幻数据表定义（行结构为 `FLFPLevelExpRow`）。
- **稀疏二分缓存**: 子系统在 `Initialize` 时会自动拉取数据表，构建经过排序的 `CachedLevelTable(Level, CumulativeExpRequired)` 键值对数组，提供高效的二分分级检索。
- **属性映射**: 升级的核心源动力是 `ULFPCombatAttributeSet::TotalExp` 属性。
- **等级计算公式**:
  系统在 TotalExp 变化时，调用 C++ 快速查找：
  $$\text{CurrentLevel} = \max \{ L \mid \text{CumulativeExpRequired}_L \le \text{TotalExp} \}$$

### 2. 升级转换事件流 (`ELFPAffixEvent::OnLevelUp`)
- **状态维持**: `ULFPCombatAttributeSet` 内部持有 `CachedLevel`。当 `TotalExp` 变化引发计算得到的 `CurrentLevel` 变化时，触发等级变化状态转移，更新 `CachedLevel`。
- **广播机制**: 等级上升时，子系统会向角色的 `ULFPAffixManagerComponent` 广播一个 `OnLevelUp(OldLevel, NewLevel)` 词缀事件。
- **量产玩法涌现**:
  - 策划可以直接通过编写 TS 词缀（如已实现的进化词缀 `TS_Affix_LevelUpEvolution`），监听升级事件，实现“升级时攻击力大幅飙升、升级时全状态回满、升级时随机触发进化分支选择”等极其丰富的 Roguelike 铺量成长机制。

---

## 💡 怪物、装备、词条铺量量产指引

有了上述这些已经完全闭环并且表现稳定的“积木”，我们后续进行铺量时，可以按下述规范高速构建：

1. **怪物设计铺量**:
   - **基础模板**: 填充 `ULFPHealthAttributeSet` (血量/架势条) 与 `ULFPCombatAttributeSet` (移速/基础攻)。
   - **抗性差异化**: 配置其 `ULFPResistanceAttributeSet`。例如“冰抗拉满但毒抗为负”的火系怪物，通过 `ElementAnomalyAccumulationRate` 降低特定异常。
   - **机制怪物**: 挂载 `ULFPAffixManagerComponent` 赋予怪物被动词条。如“当怪物护盾破碎时（监听 `OnShieldBreak`），在脚下触发一次大范围电场扩散地表”。

2. **装备与芯片设计铺量**:
   - **插槽结构**: 按 `MainWeapon` (绑定 TS GA 动作套件)、`Invention` (战术主动 GA)、`ExoSuit` (生存被动属性 Buff + 闪避 GA) 配置装备。
   - **词条配置**: 在 `AffixConfig` 数据表录入词缀，包含 T1 数值词条（挂载 `TS_Affix_DamageDeduction` 百分比减伤等）和 T2/T3 机制词条（附带 Niagara 的 `TS_Affix_LightningEnchant` 附魔芯片等）。
   - **芯片混搭**: Implants 槽可以插入任意 T3 级别 Build 永恒芯片（例如“雷冰超导期间，角色全属性提升 50%”，通过词缀监听状态实现）。

3. **技能与动作开发**:
   - 继承 `ULFPGameAbilityBase` 的蓝图类，通过 `blueprint.mixin` 直接混入 TS 逻辑，在 TS 里使用 `async/await` 极其畅快地写好蒙太奇连段与技能转向。
   - 在动画蒙太奇中，配好 AnimNotify，直接广播 `HitSweep` (连续扫掠连斩)、`SpawnProjectile` (向扇形区域倾泻弹药) 或 `GameplayCue` 特效，即可无缝联动底层伤害系统与地表系统。

---
*文档由底层代码审查自动生成并核对落盘，版本: DeepSeek-V4-Pro-奠基版 (2026-07-04)*
