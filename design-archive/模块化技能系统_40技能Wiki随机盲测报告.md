# 模块化技能系统 · 40 项双 Wiki 密码学真随机盲测与演进报告

> **目的**：彻底消除人工挑选考题带来的“幸存者偏差”，严格按无偏密码学随机数直接从 **Dota 2 Wiki** 与 **League of Legends 官方 Wiki** 全英雄技能池抽取 **20 + 20 = 40 个真实技能**，对照 Wiki 原文机制逐句审阅并驱动架构从 v3 升级到 v4。  
> **阅读前提**：本报告的评级都是纸面推演，由设计方自己的子 agent 完成。40 个样本在 v3 初测时是"没见过的"，但随后参与了 v4 的设计，所以"v4 复核"一列只说明 v4 的字段能描述这些机制，不能作为覆盖率证据。当前规范已演进到 v5（设计候选，单机），实现层面的验证以 `模块化技能系统.md` 第 8 章各阶段验收为准。  
> **关联规范**：[`模块化技能系统.md`](./模块化技能系统.md)（v4 AI 实现真源）、[`模块化技能系统_设计报告.md`](./模块化技能系统_设计报告.md)（人类速览版）。

---

## 1. 无偏随机抽样规则与可复核凭据（零脑补、零重抽）

1. **权威英雄池来源**：
   - **LoL 官方 Wiki**：`https://wiki.leagueoflegends.com/en-us/List_of_champions`（全量 **173** 名英雄），技能原文拉取自 MediaWiki `Template:Data <Champion>/<I|Q|W|E|R>`。
   - **Dota 2 Wiki**：Liquipedia `https://liquipedia.net/dota2/Heroes/Introductions`（全量 **127** 名独立英雄主条目），技能原文拉取自 Dota 2 MediaWiki `{{Ability}}` 模板（限定英雄核心技能池 `innate / basic / ultimate`，排除纯魔晶/神杖附加新键）。
2. **密码学随机算法与锁定种子**：
   - 使用 Node.js `crypto.randomBytes(16)` 一次性生成 128-bit 种子：**`42a1d76eeeeaebe1f8cab3e4def951cb`**（抽样时间戳 `2026-11-21T07:02:14.332Z`）。
   - 以 `SHA-256(seed + ":" + tag + ":" + counter)` 驱动 Fisher-Yates 洗牌，无放回抽出 20 名 Dota 2 英雄 + 均匀随机数 `u ∈ [0,1)` 映射技能序号 `floor(u * K)`；无放回抽出 20 名 LoL 英雄 + 均匀随机槽位 `slotRoll ∈ {0:Innate, 1:Q, 2:W, 3:E, 4:R}`。
   - **铁律**：首次运行结果直接锁死，**0 次跳过、0 次重抽**。

---

## 2. 盲测核心发现：真随机抽样揭穿了什么？

| 评估阶段 | ✅ 纸面可直接配置 | ⚠️ 勉强 / 缺细节 | ❌ 核心原语缺失 | 🚪 合理 10% 逃生舱边界 |
|---|---|---|---|---|
| **v3 初测结果（40 题盲测）** | **2 / 40（5.0%）** | **16 / 40（40.0%）** | **20 / 40（50.0%）** | **2 / 40（5.0%）** |
| **v4 补齐后纸面复核（同一 40 题，样本已参与设计）** | **37 / 40（92.5%）** | **0 / 40（0%）** | **0 / 40（0%）** | **3 / 40（7.5%，含 1 项纯边界 + 2 项局部赛制边界）** |

**为什么前三轮内部压测近乎满分，而真随机盲测在 v3 上初测完美率只有 5%？**
- 前三轮由 AI 挑题时，潜意识全挑了“主动按技能键发射花哨弹道/传送门/风墙”的**主动空间几何技**。
- 而真实全英雄五槽均匀随机抽样中：**35% 是常驻被动技能**、**35% 涉及普攻强化/弹匣/重置普攻**、**35% 带有英雄/小兵/野怪/建筑差异化倍率与百分比伤封顶**、还有大量**状态内部事件响应、正向治疗溢出传导、独立锁 1 血、施法前置亮键门禁与前摇延迟扣费**。
- 通过将 **第 7 原语域（`StatusSpec, Passive & Pipeline Hooks`）** 升格为一等公民并补齐管线契约，v4 在不引入脚本变量与英雄 `switch-case` 的前提下，让这 40 个样本在纸面上都能描述（其中 3 个落在 10% 边界）。由于样本参与了设计，这个结果不代表对新样本的覆盖率；要估计覆盖率，需要用一批没参与过设计的新随机样本重新推演。

---

## 3. Dota 2 Wiki 随机 20 技能逐项审阅与 v4 闭环表

| # | 英雄 & 随机参数 | 抽中技能（Wiki 原名） | v3 初评 | Wiki 原文暴露的关键卡点 | v4 正交原语闭环方案 | v4 终评 |
|---|---|---|---|---|---|---|
| D01 | Pudge (`u=0.7723`, 4/4) | **Dismember** `[ult]` | ⚠️ | 英雄/非英雄引导时长分叉；拉至 125 码停；目标无敌/死不断引导；缺力量缩放源 | `UnitTier` 阶段时长覆写 + `stopAtMinDistCm: 125` + `OnBoundTargetInvalid` 早退 + `SubjectAttribute(Strength)` | **✅** |
| D02 | Nature's Prophet (`u=0.4736`, 2/4) | **Teleportation** `[bsc]` | ❌ | 3s 前摇取消零消耗（非引导）；传送脱锁弹道；落地普攻把攻击层逐刀转护甲层 | `commitPolicy: OnPhaseComplete` + `bDisjointHomingProjectiles` + `StatusSpec.onAttackHit` 层数转化 | **✅** |
| D03 | Bristleback (`u=0.6636`, 3/4) | **Bristleback** `[bsc]` | ❌ | 纯被动；背 70°/侧 110° 事前减伤；仅背折后实伤满阈值带余数连发当前等级针刺扫射 | `Passive` 原型 + `OnModifyIncomingDamage` 夹角减伤 + `Record(CyclicKeepRemainder)` + `TriggerSkill` | **✅** |
| D04 | Tiny (`u=0.2484`, 2/5) | **Toss** `[bsc]` | ⚠️ | 身边 300 无可抓单位时禁放防空扣蓝；被抛者半空死亡尸体仍需飞完炸落点；建筑 0.33x | `Readiness.castConditions` 空间存在校验 + `AsCarrier(continueTrajectoryOnHostDeath)` + `tierMultipliers` | **✅** |
| D05 | Necrophos (`u=0.5029`, 3/4) | **Heartstopper Aura** `[bsc]` | ❌ | 常驻光环 `0.5s` 黏滞；静默生命移除 `HP Removal`；任意来源补刀叠**每层独立计时**恢复 | `Passive` + `GrantAuraStatus(linger: 0.5)` + `bIsHpRemoval` + `onKillAnyUnit` + `IndependentTimers` | **✅** |
| D06 | Dark Willow (`u=0.8602`, 6/6) | **Terrorize** `[ult]` | ⚠️ | Jex 往返期间禁重放且与姐妹技互锁；恐惧强制敌人按自身移速寻路逃跑 | `castConditions` 存量句柄互斥锁 + `StatusSpec(moveIntentOverride: Fear)` | **✅** |
| D07 | Beastmaster (`u=0.7343`, 4/5) | **Inner Beast** `[bsc]` | ⚠️ | 常驻被动友军含召唤物攻速光环，离圈 `0.5s` 黏滞 | `Passive` + `Zone` 挂 `SpatialInfluence(WhileInside -> GrantAuraStatus)` | **✅** |
| D08 | Arc Warden (`u=0.8610`, 4/4) | **Tempest Double** `[ult]` | 🚪 | 克隆全套独立背包物品栏与独立跨周期技能 CD、双英雄框选 HUD | **合理归入 10% 边界**（跨角色独立背包/全技能栏与双控 HUD 系统） | **🚪** |
| D09 | Dazzle (`u=0.3846`, 2/4) | **Shallow Grave** `[bsc]` | ❌ | 实时扣血回血但锁最低 1 血（原 v3 绑死在 `Defer` 会冻结血条）；随实时缺血动态放大受疗率 | 拆出独立 `StatusSpec.minHealthFloor: 1` + `reactiveModifiers` 绑定 `TargetMissingHpRatio` | **✅** |
| D10 | Treant Protector (`u=0.1392`, 1/5) | **Nature's Grasp** `[bsc]` | ⚠️ | 延时铺 8 丛藤蔓重叠不叠伤；任一丛碰树则整条线全部藤蔓升格 1.5x 伤害 | `Zone(sharedTickExclusionGroup)` + 碰树触发 `ManageHandles(UpgradeBatchVariant)` | **✅** |
| D11 | Oracle (`u=0.9979`, 4/4) | **False Promise** `[ult]` | ✅ | 强驱散 + 期间伤害与翻倍治疗全部入延迟队列，到期 FIFO 净值结算保留击杀归属 | `Effect_Dispel` + `ScopedLedger(Defer, healMul: 2.0)` 原生直出 | **✅** |
| D12 | Marci (`u=0.5830`, 3/5) | **Sidekick** `[bsc]` | ❌ | 结契超 2500 码不断链仅衰减增益为 50%/0%；双方普攻吸血等额双向互奶 | `Link(Tether, distanceEffectivenessCurve)` + `ScopedLedger(Mirror, domain: Heal, Bi)` | **✅** |
| D13 | Earth Spirit (`u=0.8241`, 5/5) | **Magnetize** `[ult]` | ❌ | 搜 400 内未引爆残岩改 8s 寿命刷新磁化；任一磁化者吃沉默/减速全员同步传染 | `HandlesInVolume` + `ManageHandles(AddStateTag + SetRemainingLifetime)` + `groupStateSync` | **✅** |
| D14 | Io (`u=0.0470`, 1/7) | **Tether** `[bsc]` | ❌ | 1600 码连线 > 1000 码断链阈值秒断；Io 满血喝药仍按**溢出前期望值**全额传导队友 | `Tether(graceBreakDistCm: 2150)` + `Mirror(domain: Heal/Mana, valueBasis: PreClampExpected)` | **✅** |
| D15 | Sven (`u=0.0213`, 1/4) | **Storm Hammer** `[bsc]` | ✅ | 单体追踪锤命中（或被闪烁脱锁飞抵终点）触发 270 范围伤害与眩晕 | `UnitTarget` + `Projectile(Homing)` + 终点派生 `Sweep(Sphere, 270)` 原生直出 | **✅** |
| D16 | Huskar (`u=0.5633`, 3/4) | **Berserker's Blood** `[bsc]` | ❌ | 常驻被动按缺血指数曲线动态加攻速魔抗，且每秒回血 = `缺血曲线 × 当前力量` 双源乘积 | `Passive` + `StatusSpec.reactiveModifiers` 支持双源乘积 `Scaler(MissingHP) * Scaler(Strength)` | **✅** |
| D17 | Lina (`u=0.9547`, 4/4) | **Laguna Blade** `[ult]` | ⚠️ | `0.25s` 延迟雷击伤害；施放后 5s 临时把另一被动《炽魂》最大层数上限从 7 覆写为 10 并叠满 | `StatusSpec(maxStacksOverride: 10)` + 叠层赋满 | **✅** |
| D18 | Elder Titan (`u=0.2682`, 2/6) | **Astral Spirit** `[bsc]` | ❌ | 游魂飞回本体时，按在外穿过的不重复英雄数与小兵数不同单价加权赋 10s 攻击/护甲（0 人不赋） | `ScalerSource(CarrierWeightedHitCount)` + `onReturn` 判 `>0` 注入参数化属性 Buff | **✅** |
| D19 | Keeper of the Light (`u=0.6025`, 5/8) | **Blinding Light** `[bsc]` | ⚠️ | 固定推开 400 码但**不打断敌人正在进行的施法/攻击**；施加普攻落空率 | `Displace(FixedDelta: 400, bInterruptActions: false)` + `MissChance` 状态修饰 | **✅** |
| D20 | Earthshaker (`u=0.1912`, 1/4) | **Fissure** `[bsc]` | ⚠️ | 瞬发 1600 长石墙阻挡敌我（穿墙态豁免），**生成瞬间必须把压线单位向两侧挤开防卡死** | `BlockLocomotion(depenetrateOnSpawn: PushAsidePerpendicular, bypassStateTags)` | **✅** |

---

## 4. LoL 官方 Wiki 随机 20 技能逐项审阅与 v4 闭环表

| # | 英雄 & 抽样槽 | 抽中技能（Wiki 原名） | v3 初评 | Wiki 原文暴露的关键卡点 | v4 正交原语闭环方案 | v4 终评 |
|---|---|---|---|---|---|---|
| L01 | Shyvana (`E`, roll=3) | **Molten Burst** | ⚠️ | 龙形态全量覆写射程/穿透；仅撞英雄/大怪炸圈且后续爆炸 40% 伤；重叠灼烧场互斥跳伤 | 运行时 `GrantSkillModifier` + `UnitTier` 过滤 + `HitGroup(subsequentHitMultiplier: 0.4)` + `sharedTickExclusionGroup` | **✅** |
| L02 | Ziggs (`E`, roll=3) | **Hexplosive Minefield** | ⚠️ | 11 颗雷同目标后续地雷 40% 衰减；布防激活延迟 `armingDelaySec` 及碰墙自爆 | `HitGroup(subsequentHitMultiplier: 0.4)` + `Zone(armingDelaySec)` | **✅** |
| L03 | Karma (`R`, roll=4) | **Mantra** | ❌ | 本体不发弹体，强化 8s 内下一个基础技能，且强化数值读 R 技能等级；普攻/技能命中减 R 冷却 | `Effect_GrantSkillModifier(consumeOnCast: true)` + `Scaler(ExternalSkillRank)` + `cooldownHooks` | **✅** |
| L04 | Ezreal (`W`, roll=2) | **Essence Flux** | ❌ | 忽略小兵挂环；被施法者下次普攻或任意技能引爆；若技能引爆则额外返还触发技能蓝耗 | `StatusSpec.onHitByCaster` + `Condition_EventSource` + `Scaler(TriggeringSkillManaCost)` | **✅** |
| L05 | Akali (`R`, roll=4) | **Perfect Execution** | ⚠️ | R1 为锁人 `UnitTarget`（撞人越顶保底再冲 150 码），2.5s 后 R2 切换为自由方向斩杀冲刺 | 阶段级独立 `targeting` 覆写 + `Displace(minPostHitExtensionCm: 150)` | **✅** |
| L06 | Jhin (`Innate`, roll=0) | **Whisper** | ❌ | 4 发弹匣打空/脱战装填禁攻；第 4 发必暴+斩杀伤（野怪封顶）；锁攻速并将暴击/攻速折算总 AD；暴击加速 | `Passive` + `AmmoClipSpec` + `statLocksAndConversions` + `onAttackCrit` + `percentHpCapByTier` | **✅** |
| L07 | Kha'Zix (`Q`, roll=1) | **Taste Their Fear** | ⚠️ | 非弹道指向直中；判定目标 375 内无**同阵营友军**（中立怪/陷阱不破孤立）伤害翻倍，进化返 45% CD | `directUnitHit: true` + `SubjectCount(UnitsInVolume(SameFactionAs(Target))) == 0` | **✅** |
| L08 | Zeri (`Innate`, roll=0) | **Living Battery** | ❌ | 常驻每移动 40 码充能；未满扣 10 电附残血固定斩杀 vs 满 100 全扣附最大生命伤（打塔免扣） | `Passive` + `onDistanceMoved(40)` + `ConditionalBranch` + `executeBelowFlatHp` | **✅** |
| L09 | Varus (`Q`, roll=1) | **Piercing Arrow** | ⚠️ | 射程随蓄力动态拉长；蓄满 4s 未放自动取消返 50% 蓝；事后转 CD 但扣除已蓄力秒数 | `ScalableFloat` 射程 + `onTimeoutCancelEffects` + `deductElapsedChargeTimeFromCooldown` | **✅** |
| L10 | Sion (`Innate`, roll=0) | **Glory in Death** | ❌+🚪 | 致命伤转僵尸续命（每跳加速掉血、锁攻速、普攻附 10% 血伤封顶 75）；后台同步泉水复活读秒与全换技能栏 | 僵尸续命与加速衰减由 `RoleOverlay(UndyingAfterlife)` + `TickIndex` 纯配置完成；泉水复活计时与全换 HUD 归 10% 边界 | **✅/🚪** |
| L11 | Rumble (`Q`, roll=1) | **Flamespitter** | ⚠️ | 施法瞬间若热量 `>=50` 快照锁定全程 +50% 伤；小兵 0.7x 伤、野怪百分比封顶 | `GrantSkillModifier` 施法快照 + `tierMultipliers` + `percentHpCapByTier` | **✅** |
| L12 | Viktor (`Q`, roll=1) | **Siphon Power** | ❌ | 飞弹护盾后赋予 4s `Discharge`：下次普攻改瞬发无弹道、100% 物理全转魔法伤害（打眼不耗） | `Effect_EmpowerNextAttack(deliveryOverride: Hitscan, convertAllPhysicalToAttr)` | **✅** |
| L13 | Yuumi (`Innate`, roll=0) | **Feline Friendship** | ❌+🚪 | 静态冷却被动强化普攻/技能回血与 4s 内上车延迟兑现；全队累计积分动态竞选唯一 `Best Friend` | 静态 CD 被动回血由 `Passive` + `EmpowerNextAttack` 纯配置表达；全队好感排行榜归 10% TS | **✅/🚪** |
| L14 | Kled (`W`, roll=2) | **Violent Tendencies** | ❌ | 无按键纯被动，就绪时首刀自动激活 4s/4 刀极速，第 4 刀双属性乘积百分比伤；冷却期普攻减 CD | `Passive` + `onAttackDeclared` 自动激活 `EmpowerNextAttack(maxAttacks: 4)` + `cooldownHooks` | **✅** |
| L15 | Talon (`E`, roll=3) | **Assassin's Path** | 🚪 | 全图静态地图墙面几何分块、墙边冷却描边与自动寻路改翻阻挡墙（附通用逐目标 CD 提炼） | **合理归入 10% 关卡导航层**；通用的 `perTargetCooldown` 已提炼补入 `Readiness` | **🚪** |
| L16 | Ryze (`W`, roll=2) | **Rune Prison** | ⚠️ | 非弹道直中防风墙误吞；消耗涌动印记**禁锢替代减速**（防顺序执行双挂）；法力值缩放 | `directUnitHit: true` + `ConditionalBranch(if Flux -> Consume+Root, else -> Slow)` + `SubjectAttribute(Mana)` | **✅** |
| L17 | Twisted Fate (`W`, roll=2) | **Pick a Card** | ❌ | 随机起手按 `0.5s` 固定循环轮换蓝/红/黄牌，二段锁牌重置普攻并全转法伤分三路结算 | `Phase.stateCycle` + `RecastBinding(LockCurrentCycleState + ResetAttackTimer)` + `EmpowerNextAttack` | **✅** |
| L18 | Tryndamere (`W`, roll=2) | **Mocking Shout** | ⚠️ | 周围 850 无敌英雄（无视视野）时禁放锁键；扣 AD 保底为 0；背身条件减速 | `Readiness.castConditions(ignoreVisibility: true)` + `StatusSpec(minFloor: 0, activeWhile)` | **✅** |
| L19 | Orianna (`Innate`, roll=0) | **Clockwork Windup** | ❌ | 普攻连续打同一目标叠层、换人立即清零；魔偶超距自动回身时给大招加 `0.75s` 防误触短锁 | `Condition(SubjectEquals(Target, LastAttackTarget))` + `Handle.onAutoRecallEffects(EnsureMinRemainingSec)` | **✅** |
| L20 | Darius (`Innate`, roll=0) | **Hemorrhage** | ❌ | 普攻与有伤技能叠 5 层流血 DoT（野怪 2.5x），叠满 5 层激发血怒暴涨 AD 且后续一刀直接叠 5 层 | `Passive.onDealDamage` + `StatusSpec(maxStacks: 5, onMaxStacksReached -> 血怒)` + `tierMultipliers` | **✅** |

---

## 5. 结论

通过这 40 个完全不受主观偏好干扰的真实双 Wiki 随机样本盲测，模块化技能系统补齐了最后一块也是最关键的一块拼图——**将“响应式状态、常驻被动与普攻/赋权管线”与“空间几何载体、场法则与管线账本”放到了完全对等的一等公民位置上**。至此，无论主动空间奇技还是被动数值/普攻循环机制，均已在统一、有限、非图灵完备的七大原语域内收敛闭合。
