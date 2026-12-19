# Puerts 构造与 PostConstruct

TS 直接继承引擎 UClass（如 `class TS_Affix_ElementalTrail extends ue.LFPAffix`）时，Puerts 会生成蓝图代理类。对象构造分两段，对应两个可选钩子。

## 时机

`NewObject` 顺序：

1. C++ 父类 `ClassConstructor`（`ULFPAffix` / `UObject`）
2. TS `Constructor()`（`ClassConstructor` 末尾，`TsConstruct`）
3. `PostConstructInit`：从 CDO / 父类 CDO 拷属性
4. `PostInitProperties`
5. TS `PostConstruct()`（`UTypeScriptGeneratedClass::PostInitInstance`）
6. 若从档案加载：随后 `Serialize` / `SerializeDefaultObject`，会再盖一层已存盘的值

因此：

- `Constructor()` 里改 UPROPERTY / 蓝图成员，会被第 3 步 CDO 拷贝盖掉。
- `PostConstruct()` 里改 UPROPERTY，实例上会留下（CDO 值已在，可再改）。
- 加载 CDO 时，第 6 步仍会用 uasset 里的 Class Defaults 盖掉 `PostConstruct()` 对 CDO 的修改。要持久化默认值，改 Class Defaults 或配置表，不要指望 `PostConstruct` 写进 CDO 档案。

## 不要用 Constructor 当默认值真源

实现 `Constructor()` 会把生成类 `HasConstructor=true`。Puerts 会给本类属性打 `SkipSerialization | Transient | InstancedReference`，代理蓝图 Class Defaults 每次生成/编译都会丢。

`PostConstruct()` **不会**开这个开关。需要读/改 CDO 拷过来的值时，写 `PostConstruct`，不要写 `Constructor`。

`Constructor()` 只适合初始化不会进 UPROPERTY 的纯 JS 字段。

## 词条额外回调

`ULFPAffixBase` 创建路径（`AddAffixFromConfigRow`）在 `NewObject`（含 `PostConstruct`）之后才写配置行，再调 `OnAffixCreated`：

1. `PostConstruct`：对象上是 Class Defaults
2. 配置行写入 `Attributes` / `DescriptionTemplate` / `AffixName` 等
3. `OnAffixCreated`：看到的是表数据
4. `BP_OnAffixRegistered`：Manager / Owner / World 可用

词条逻辑优先 `OnAffixCreated` / `BP_OnAffixRegistered`。只有「按蓝图 Class Defaults 再改一刀、且不被配置行覆盖的字段」才用 `PostConstruct`。

## 写法

```ts
class TS_Affix_Example extends ue.LFPAffix {
    PostConstruct(): void {
        // CDO 已拷到 this，可改 UPROPERTY；不要 super.PostConstruct()
        // 父类若也是 TS 且实现了 PostConstruct，引擎会按继承链先父后子各调一次
    }
}
```

不要 `super()` / `super.Constructor()` / `super.PostConstruct()`。C++ 父类构造和父类 TS `PostConstruct` 都已自动跑过。
