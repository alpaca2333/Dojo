# LFP 项目核心机制与积木总结 (Technical Design Document)

为了推进 LFP 项目的量产，进行怪物、装备、词条和技能的铺量设计，本设计文档通过对 C++ 与 TypeScript (Puerts) 底层源码的细致分析，对项目目前已有的、可用于积木式搭建的核心玩法机制进行全面汇总。

---

## 1. 元素属性与元素伤害系统 (Elemental Attributes & Damage)

### 1.1 元素定位与机制设计
项目中定义了五种核心元素属性，其数据在 C++ 层的枚举 `EDamageAttr` 以及 GameplayTags 中均有对应：

| 元素 | GameplayTag 标识 | 定位与机制特色 | 护盾与生命结算规则 |
| :--- | :--- | :--- | :--- |
| **物理** (Physical) | `LFP.Damage.Element.Physical` | 稳定直伤、破韧、终结 | 对护盾 100% 伤害，对生命 100% 伤害。 |
| **火** (Fire) | `LFP.Damage.Element.Fire` | 持续 DoT、范围引爆、区域封锁 | 对护盾 100% 伤害，对生命 100% 伤害。 |
| **冰** (Ice) | `LFP.Damage.Element.Ice` | 速度控制、硬直、脆化易伤 | 对护盾 100% 伤害，对生命 100% 伤害。 |
| **电** (Lightning) | `LFP.Damage.Element.Lightning` | 破盾、连锁传导、短控 | 对护盾 **200% 双倍破盾伤害**，对生命 100% 伤害。 |
| **毒** (Poison) | `LFP.Damage.Element.Poison` | 绕盾输出、持续消耗、区域陷阱 | **绕盾机制**：直接作用于生命，不被护盾吸收或弱作用于护盾。且默认不参与暴击。 |

### 1.2 伤害数据模型与多元包
一次伤害流转的核心数据结构为 `FLFPDamageInfo`，其支持单次传递一组多元伤害包：
- **`DamageList` (`TArray<FSingleDamage>`)**：一次攻击可以由多段、异种元素的单点伤害共同组成。每段单点伤害 `FSingleDamage` 包含：
  - `Attr` (`EDamageAttr`)：具体元素属性。
  - `Damage` (`float`)：伤害基础数值。
  - `Type` (`EDamageType`)：分为 `DamageSource` (直接攻击/技能伤害源)、`DamageRider` (依赖于伤害源产生的附加伤害)、`DamageRiderAsSource` (可再度衍生附加伤害的乘骑伤害源)。
  - `bCanCrit` (`bool`)：该段伤害是否允许暴击（例如毒伤害或特定 DoT 会在结算时被强制设为 `false`）。
  - `bCauseAnomaly` (`bool`)：该段伤害是否累加对应的元素异常值（DoT 和环境地表反应伤害通常关闭此项，防止自激励的套娃堆叠）。
- **暴击控制参数**：
  - 角色属性：`CritRate` (暴击率) 与 `CritDamageMultiplier` (暴击伤害倍率，默认 2 倍即 +100%)。
  - `bCanCrit` (单段或整体控制是否允许暴击)。
  - `bGuaranteedCrit`：**必定暴击机制**。调用方可以直接指定（例如完美格挡后的一击、首发攻击优势等），强制忽略 `CritRate` 随机判定进行暴击伤害放大。

### 1.3 核心抗性与减伤公式
伤害在应用前，会经历 `ULFPResistanceAttributeSet` 的抗性修饰。属性集中每个元素都包含 **Resistance（基础抗性）、Deduction（直接百分比减免值）、Vulnerability（易伤比例）**，其最终的伤害结算公式为：
$$\text{ActualDamage} = \left( 1 - \frac{\text{Resistance}}{100 + \text{Resistance}} \right) \times (1 - \text{Deduction}) \times (1 + \text{Vulnerability}) \times \text{Damage}$$
- **量产应用**：
  1. 通过配置怪物/装备的 `Resistance` 实现基础减伤。
  2. 通过词缀、特殊状态（如超导）修改 `Vulnerability` (易伤) 实现特定属性增伤。
  3. 通过 `Deduction` (直接减免) 实现绝对的机制护盾或绝对霸体。

---

## 2. 元素异常值与角色元素反应 (Character Anomaly & Reactions)

### 2.1 元素异常值累积与衰减
在属性集 `ULFPStatusAttributeSet` 中，火、冰、雷、毒具有对应的异常值及上限（默认 100）：
- **异常累积速率**：受 `ElementAnomalyAccumulationRate`（累积系数，默认 1.0）修饰。
- **对立元素抵消机制（火冰相克）**：
  - 冰与火互为相克。当受到冰伤害需要累加冰异常时，会**优先等量扣除当前已有的火异常值**，扣完后若有剩余，才累加到冰异常上；受到火伤害同理。
- **时间衰减机制**：
  - 当角色在 `ElementAnomalyDecayDelay`（衰减延迟，默认 5 秒）内未受到该属性的任何伤害，其对应的异常值将以每秒 `ElementAnomalyDecayPerSec`（默认 20 点）的速度迅速回落。

### 2.2 核心异常状态结算
角色（含敌人）出生时便会持久注入 `ULFPAffix_ElementAnomaly` 词缀。该词缀以 0.1s 为基础 Tick，分频结算以下异常玩法逻辑：
- **燃烧 (火异常满)**：只有当火异常值累计达到上限（100）时进入。每 0.3s 触发一次伤害，数值为 `(火异常上限/20)`（即 5 点），并压制护盾回复。
- **中毒 (毒异常持续 DoT)**：无需累计满，采用**连续正比模型**。每 1.0s 造成一次无视护盾、直接扣减生命的毒素伤害，数值为 `(毒素当前异常值/20)`。
- **冰霜与冻结 (冰异常速度控制)**：采用连续正比减速。每 1.0s 轮询，角色移动速度会按照 `(冰异常值/2)%` 进行直接削减（通过 `AttributeModifierComponent` 应用）。当冰异常值满 100 时，触发冻结状态（`IsFrozen = 1`，播放冻结特效且角色行动完全受限）。

### 2.3 角色身上的元素反应（化学反应）
在 `ULFPAffix_ElementReaction`（仅在权威端运行结算，结果通过 GAS 同步）中实现了高内聚、高解耦的化学反应：
- **火 × 毒（化学爆炸 / 毒燃）**：
  - **触发条件**：当角色身上拥有毒素异常值，且受到火焰属性的有效伤害（`TakerModifyDamage`）时。
  - **结算机制**：按 `floor(当前毒素异常值 / 20)` 算出爆炸段数，每隔 0.1s 触发一跳。每跳对角色造成 5 毒 + 5 火伤害，并立刻清空其身上累积的毒素异常值。播放爆炸特效（`ChemicalExplosionNiagara`）。
  - **地表反应外溢**：在每次爆炸结算时，向地表子系统广播一个专用的刺激事件「毒爆燃」(`LFP.GroundReaction.Event.PoisonDetonation`)，原点为角色当前脚下的网格。这会引爆附近的毒地表（实现人-地合一的连锁反应）。
- **冰 × 电（超导）**：
  - **触发条件**：冰异常值与电异常值同时达到上限（100）时。
  - **结算机制**：对自身施加 +100% 的雷电易伤（即 `LightningVulnerability += 1.0`），使受到的雷电伤害直接翻倍。当任意一属性回落到上限以下，该雷电易伤加成立刻移除。整个过程采用幂等处理，避免属性漏减。
- **物理 × 冰（碎冰）**：
  - 冻结目标受到物理重击时，会触发额外的物理爆发伤害，并解除冻结状态。

---

## 3. 元素地表与地表化学反应 (Ground Surface & Reactor)

本项目的地表系统是一套**极其先进、高物理涌现性、完全事件解耦**的架构：

```
+-------------------------------------------------------------+
|                  UGroundSurfaceSubsystem                    |
|       (稀疏网格存储 Layer, 统一伤害结算, 生命周期到期队列)        |
+-------------------------------------------------------------+
        ^                                            |
        | 1. AGridGroundArea 注册铺地                 | 3. 定期轮询角色
        | 2. Reactor 反应修改格子                     |    计算地表伤害
        |                                            v
+------------------+   4. 广播事件   +------------------------+
| AGridGroundArea  | --------------> | UGroundElementReactor  |
|  (视觉渲染/Decal)  | <------------- | (TS编写,全世界单例策略) |
+------------------+   5. 调用 API   +------------------------+
                       修改/扩散格子
```

### 3.1 核心数据与运行不变量
- **唯一真理模型**：地表数据全部存储于 `UGroundSurfaceSubsystem` 内部的稀疏 Layer 集合中（以全局网格 Lattice 进行换算，不与任何 actor 耦合）。支持**共存模型**（一格内可同时并存多个不同元素类型的 Layer，但在同一网格上，同种元素类型的 Layer 至多只有一层）。
- **视觉所有权托管 (Visual Owner)**：`AGridGroundArea` 只负责扮演“地表生成器”。格子落定后，它从子系统拉取名下的格子 snapshot 来渲染 Niagara 和 Decal。当其名下无存活 Layer 时自毁。反应产生的新格子（如叠加的毒层）可自动继承同格旧 Layer 的 Owner，确保必定能被正确渲染。
- **伤害归一结算（角色驱动）**：不采用 overlapping 检测。子系统每隔固定时间周期，检索场景中的角色，换算其网格坐标，对其脚下存在的所有 Layer 分别结算一次伤害，性能开销仅与角色数量相关。
- **生命周期统一**：每个 Layer 独立记录到期时间，由子系统的时间到期队列（最小堆）统一驱动删除。

### 3.2 已实现的四种地表地壳反应（基于 TS 反应器）
反应器全部采用 TypeScript (Puerts) 编写，通过继承 `ue.GroundElementReactor` 并在 `DefaultGame.ini` 中配置注册，实现零耦合：

1. **火 × 毒 = 毒爆炸 (`TS_GroundReactor_Poison`)**：
   - 当火事件（或角色身上外溢的毒爆燃事件 `PoisonDetonation`）发生时，检测其重叠或相邻的毒地表格子。
   - 对毒格范围半径（格子大小）内所有可受击角色造成 5 毒 + 5 火的环境伤害（强制不暴击、不累积异常，防无限循环）。
   - 在爆炸网格世界中心加入随机 jitter 偏移，播放爆炸粒子 `ExplosionFX`。
   - 对 2 米内角色的玩家播放 `SmallExplosion` 镜头抖动增加物理打击感。
   - 将该毒格的状态转化为火格（`SetCellType`），并延迟（在 0 至 0.4 秒内随机）向子系统广播新的火事件（`PostElementEvent`），从而形成**表现极度自然、带延时扩散的链式连锁爆炸**。
2. **火 × 电 = 热柱召雷 (`TS_GroundReactor_HotLightning`)**：
   - 当火格与电格重叠或相邻相遇时，二者合成为 `HotLightning`（热雷复合地表）层。
   - **异步 Ticking 机制**：该反应器重写了 `TickReactor` 通用周期回调。只要场上存在 `HotLightning` 格子，每帧就会根据公式：$\text{落雷频率(次/秒)} = \text{HotLightning 数量} \times \text{系数 (默认 0.1)}$ 累加落雷预算。
   - 当预算满 1.0 时，随机抽取一个 `HotLightning` 格子降下雷击，播放落雷特效，并对半径 `StrikeRadius`（默认 100cm）内角色造成 5 电 + 10 火环境伤害并引发镜头抖动。
3. **电 × 毒 = 毒沿电网络扩散 (Poison Diffusion)**：
   - 当毒格落定在电格旁边或重叠时，毒素会在电格上**叠加一层毒层**（此时电与毒共存，电不消失，角色在该格上同时承受电和毒的结算）。
   - 该毒层会以该格为源，在下一个 Tick 周期继续寻找相邻的纯电格蔓延，沿着整片电场网络呈逐圈向外蔓延扩散的效果。
4. **火 × 冰 = 融化**：
   - 相邻或重叠相遇时，重叠的网格直接变为空（融化清空）；相邻时，冰格直接消失，火格得以保留。

---

## 4. 角色状态属性集与属性修饰器 (Character Stats & Modifiers)

角色属性架构设计高度模块化，分为五个大类的 `AttributeSet`：

### 4.1 属性集划分与控制维度
- **`ULFPHealthAttributeSet`（生命状态集）**：
  - `Health` / `MaxHealth`：核心生命值。
  - `Shield` / `MaxShield`：护盾系统。
  - `Mana` / `MaxMana`：法力值。
  - `Stamina` / `MaxStamina`：耐力值。
  - `Posture` / `MaxPosture`：架势条/韧性。受到伤害时根据 `PostureScale` 累加。满值时触发 `OnPostureStagger` 广播，使角色进入短暂受击瘫痪硬直。具有在脱战/未受击一段时间后先慢速衰减、超出延迟时间 `PostureDecayFastTime` 后再快速衰减的物理倒计时机制。
- **`ULFPRegenAttributeSet`（恢复与消耗集）**：
  - 管理法力恢复速度 `ManaRegenPerSec` 与耐力恢复速度 `StaminaRegenPerSec`。
  - 控制耐力消耗率 `CommonStaminaCostRate` 与法力消耗率 `CommonManaCostRate`（例如装备或技能可提供耗蓝/耗体打折）。
  - 控制护盾回复延迟 `ShieldRegenDelay`（受击后多久未受伤开始回盾）及每秒护盾回复速率 `ShieldRegenPerSec`。
- **`ULFPStatusAttributeSet`（异常状态控制集）**：
  - 控制角色当前四种元素异常值、异常累计效率、异常在脱战后的起步衰减延迟与衰减速度。
- **`ULFPResistanceAttributeSet`（抗性防护集）**：
  - 存储物理及火冰雷毒的 Resistance (抗性值)、Deduction (直接百分比减免，如 0.2 代表 20% 免伤) 与 Vulnerability (易伤系数，如 1.0 代表受击承受伤害翻倍)。
- **`ULFPCombatAttributeSet`（核心战斗属性集）**：
  - `BaseAttackPower`：基础攻击力。
  - `CritRate`：暴击率 (0 ~ 1.0)。
  - `CritDamageMultiplier`：暴击倍率 (默认 2.0 即双倍)。
  - `BaseMoveSpeed`：基础移速（默认 778 cm/s）。
  - `TotalExp`：角色拥有的总累计经验值。

### 4.2 属性修饰器组件 (`UAttributeModifierComponent`)
- 支持动态在角色身上挂载、卸载加减成 Modifier。例如冰属性异常值触发的移动速度百分比扣减、词缀提供的临时攻击力提升或易伤状态等，都可以利用此组件提供的高性能 Modifier 机制进行热插拔和精确运算。

---

## 5. 词缀机制 (Affix System)

词缀是 LFP 项目用来改变属性、篡改伤害结算、增加机制玩法的核心积木：

```
       +------------------------------------+
       |          ULFPAffixBase             |
       |  (ID, StackCount, Attributes,      |
       |   GetSubscribedEvents(), Tick)     |
       +------------------------------------+
                        |
                        v
       +------------------------------------+
       |             ULFPAffix              |
       |  (提供 BlueprintNativeEvent         |
       |   同名 OnEvent_XXX 接口供覆盖)       |
       +------------------------------------+
          /             |            \
         v              v             v
[ElementReaction] [ElementAnomaly] [LightningProjectile]
```

### 5.1 基础数据与生命周期
- **`ULFPAffixBase` 基类特征**：
  - 拥有 `AffixID`（用于去重/查表）、`StackCount` (层数，支持最大层数限制 `MaxStackCount` 以及动态增减层数 `IncreaseStack`/`DecreaseStack`)。
  - 内置 `Attributes` (`TMap<FName, float>`)，其数值可通过数据表进行初始化。
  - 支持描述模板 `DescriptionTemplate`，利用`${Name#Style}`语法自动提取 `Attributes` 内容动态拼接成高可读性的策划/UI 提示。
  - 支持运行时通过 `SetEnabled` 彻底开启/禁用。
  - 支持启动周期性的 Tick 行为：`StartAffixTick(Interval)`。
- **词缀监听事件 (`ELFPAffixEvent`)**：
  词缀可通过 `GetSubscribedEvents` 声明自己关心的事件：
  - 战斗事件：`OnDefended` (成功格挡)、`PreSpawnProjectile` / `OnSpawnProjectile` (弹道生成前后)、`OnApplyAttack` (攻击命中目标)。
  - 属性改变事件：`OnHealthChanged`, `OnManaChanged`, `OnStaminaChanged`, `OnPostureChanged`, `OnShieldChanged`, `OnShieldBreak` (破盾时)。
  - **伤害篡改管道（核心）**：`TakerModifyDamage` (作为受击者修改即将承受的伤害包)、`MakerModifyDamage` (作为施击者修改即将造成的伤害包)。可在此篡改元素属性、暴击倾向或为伤害包增减段数。
  - 角色事件：`OnDead` (死亡)、`OnLevelUp` (角色升级)。

### 5.2 词缀管理器 (`ULFPAffixManagerComponent`)
- **合流对齐 (Reconcile) 机制**：
  - **物品/装备驱动 (Item-Driven)**：组件会自动扫描角色拥有的 `UInventoryComponent`，收集所有激活状态（`bEffective == true`）的装备/道具，提取其挂载的词缀。
  - **持久注入驱动 (Persistent-Driven)**：通过调用 `AddAffixByName` 强行挂载在组件上，多用于天赋、角色被动或全局基础机制。
  - 管理器在背包变动或穿脱装备时，会将这两路来源合流为“期望词缀集”，与“当前生效词缀集”作 Diff 比对，实现增量安装、减量卸载。
- **性能优化 (Lazy Binding & Handler Cache)**：
  - **延迟绑定**：仅在有词缀需要某事件时才去监听 `ULFPCharacterDelegates` 对应委托。
  - **函数缓存**：首次加载时，在权威端验证词缀中反射函数的参数签名，签名兼容则写入 `HandlerCache`。事件派发时直接检索缓存进行高速反射调用，屏蔽了运行时签名校验的冗余开销。
- **死后自我销毁**：角色死后，管理器会强制清空并锁死所有注册词缀，防止死后垃圾逻辑运行。

---

## 6. 技能系统 (GAS + Puerts TS Mixin)

技能系统充分发挥了 **Unreal Gameplay Ability System (GAS)** 在服务器同步、预测上的强大实力，并融合了 **Puerts TypeScript 的极速迭代与优雅异步逻辑**。

### 6.1 TS + Blueprint Mixin 技能架构
- **零蓝图节点地狱**：蓝图仅保留空资产（如 `/Game/Blueprints/Ability/C03/GA_C03_Attack_TS`），通过 TypeScript 中使用 `blueprint.tojs` 载入蓝图 Class，并调用 `blueprint.mixin(..., {objectTakeByNative: true})` 强行将 TS 类混入。
- 所有的生命周期事件（`K2_ActivateAbility`、`K2_OnEndAbility`、`OnHit`）全部在 TS 类的成员函数中实现，Unreal 引擎在调用对应的 GAS 蓝图技能时，会自动调用执行混入的 TS 逻辑。

### 6.2 优雅的 Async / Await 异步游戏流
- 传统的 C++ 或蓝图 GAS 在等待“动画播放完”、“等待客户端同步目标数据”时往往需要编写大量的异步回调、事件委托，导致逻辑支离破碎。
- LFP 技能系统充分利用了 TypeScript 的协程机制：
```typescript
async K2_ActivateAbility() {
    // 1. 等待并同步客户端上传的目标位置数据 (非阻塞异步挂起)
    let [TargetData, bIsCancelled] = await DefaultCommitAndWaitTargetData(this);
    if (bIsCancelled) { this.K2_EndAbility(); return; }

    // 2. 唤起播放蒙太奇任务
    let PlayMontageTask = ue.LFPAbilityTask_PlayMontageAndWait.CreateLFPPlayMontageAndWaitProxy(this, 'None', AttackMontage);
    PlayMontageTask.ReadyForActivation();

    // 3. 唤起转朝向任务
    let TurnTask = ue.LFPAbilityTask_TurnToRotation.LfpKeepFacingLocation(this, 'None', TargetData.TargetLocation, new ue.Rotator(0, 1000, 0));
    TurnTask.ReadyForActivation();

    // 4. 等待动画混合退出 (使用 ToPromise 工具包装 UE 委托)
    await ToPromise(PlayMontageTask.OnBlendOut);

    // 5. 完成技能，自我收尾
    this.SkillComponent.FinishAttack();
    this.K2_EndAbility();
}
```

### 6.3 丰富的 AbilityTask 积木
在 TS 中可以组合调用多种强大的 Task 积木：
- **`LFPAbilityTask_PlayMontageAndWait`**：高级蒙太奇播放器。
- **`LFPAbilityTask_TurnToRotation.LfpKeepFacingLocation`**：手感修正器。可在攻击动作中强制玩家以设定转速（如每秒 1000 度）平滑地持续朝向目标。
- **`AbilityTask_ApplyRootMotionMoveToForce`**：RootMotion 位移处理器。在突刺、闪避、突切等需要精细动作物理位移的技能中，强力修改角色的速度矢量。

### 6.4 打击感与震屏机制
- 打击碰撞检测发生时，会自动调用 `OnHit`。
- 通过 `this.SkillComponent.PerformAttackDamage` 进行最终的数值伤害应用。
- 如果受击者是角色，会自动从配置 ClassMap 中提取 `HitCameraShake` 资产，并通过控制器的 `ClientStartCameraShake` 发起打击屏幕震动，提供极佳的攻击回馈。

---

## 7. 角色等级与经验系统 (Progression & Leveling)

### 7.1 数据驱动配置
- 使用 `FLFPLevelExpRow` 结构体行来定义升级规则：
  - `Level`：等级。
  - `CumulativeExpRequired`：达到该等级所需要的**累计总经验值**（非本级差额经验）。
- 全局的升级表在 `DefaultGame.ini` 中对 `ULFPLevelExpSubsystem::LevelExpTable` 进行配置（例如配置为软对象引用：`/Game/Blueprints/DataTables/DT_LevelExp.DT_LevelExp`）。

### 7.2 经验推导子系统 (`ULFPLevelExpSubsystem`)
- 该系统作为一个 `WorldSubsystem` 运行。
- 在 `WorldBeginPlay` 时，它会自动读取经验 DataTable 并按升序重建有序的经验-等级映射缓存数组 `CachedLevelTable`。
- 提供核心的 BlueprintPure 计算服务：
  - `CalculateLevelFromExp(TotalExp)`：以 $O(\log N)$ 的时间复杂度快速推导该总经验值所能达到的最高级别。
  - `GetCumulativeExpForLevel(Level)`：获取升至某级所需要的累计总经验。
  - `GetMaxLevel()`：获取当前表配置的最大等级。

### 7.3 升级闭环与词缀连通 (LevelUp Flow)
角色的经验储存在属性集 `CombatAttributeSet` 的 `TotalExp` 属性中。其流转与闭环链路如下：

```
[增加经验 AddExp]
       |
       v
[Instant GameplayEffect 修改 TotalExp]
       |
       v
[CombatAttributeSet::PostGameplayEffectExecute 拦截]
       |
       v
[ULFPLevelExpSubsystem::CalculateLevelFromExp(TotalExp) 计算新等级]
       |
       +---> [如果新等级 > 缓存旧等级] ---> [更新等级缓存]
                                              |
                                              v
                                   [触发 OnLevelUp 委托广播]
                                              |
                                              v
                                   [ELFPAffixEvent::OnLevelUp 派发]
                                              |
                                              v
                                   [触发各词缀(如成长被动)升级逻辑]
```
- **量产应用**：
  在 `LFPHealthComponent` 中，为策划提供了便捷的辅助 API：`GetLevel()` 获取等级、`GetExpForCurrentLevel()` 获取本级进度经验、`GetExpNeededForNextLevel()` 获取距升级所需的经验、`AddExp(Amount)` 增添经验。可以通过在装备、被动中监听 `OnLevelUp` 制作升级全屏震爆、属性点奖励、甚至“等级突破爆发”等升级被动玩法。

---

## 总结：后续怪物与装备设计可用的「积木」

有了这套高内聚、重组合的底层架构，我们在后续的量产铺量阶段，可以通过自由组合这些“积木”设计出极具趣味的怪物与装备：

1. **词缀 × 异常 (Affix & Anomaly)**：
   - 制作“电磁干扰”怪物：自带电词缀，每秒为周围玩家累积雷电异常。
   - 制作“毒性传染”武器：物理命中时将自身当前 50% 毒素异常转移/传染给目标。
2. **技能 × 地表 (Skill & Ground)**：
   - 制作“铺霜冰龙”：技能投射物穿过火焰地表获得元素反应消减，降落在地面铺设冰霜地表，当其撞击到电场上时，引起超导区域。
   - 制作“燃毒引爆流”法杖：施放毒气技能铺毒地表，再用小火球技能触发角色毒燃，进而引发大范围延迟链式毒爆炸。
3. **等级 × 属性 (Leveling & Combat)**：
   - 制作“成长型遗物”词缀：玩家每升一级，该装备额外 +2% 暴击率，并改变伤害修饰中的 Vulnerability (易伤) 参数。
   - 制作“架势碎裂爆发”怪物：每当怪物的架势条被玩家击碎打入 Stagger 瘫痪时，触发“熔岩外溢”，在脚下生成临时火焰地表并引发向外链式爆炸。

本篇文档明确了当前的各项功能拼图，后续的所有怪物、装备、词条在策划表落盘和具体实现时，应全力基于这些定义好的架构和接口进行组装。
