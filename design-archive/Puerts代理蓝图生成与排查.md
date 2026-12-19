# Puerts 代理蓝图生成与排查

TS 类继承引擎 UClass 并 `export default` 时，PuertsEditor 会在 `Content/Blueprints/TypeScript/<模块路径>/` 下生成同名代理蓝图。生成逻辑全在 `Plugins/Puerts/PuertsEditor/CodeAnalyze.ts`（产物 `Content/JavaScript/PuertsEditor/CodeAnalyze.js`），由编辑器启动时的 JsEnv 跑。

## 生成条件

`onSourceFileAddOrChange` 里逐条判定，任何一条不满足就静默跳过：

- 文件被 `tsconfig.json` 的 `include` 覆盖（本工程是 `TypeScript/**/*`）
- 该文件当前**没有任何** ts 语法/语义诊断错误
- 有 `export default <标识符>` 形式的默认导出（不能是 `export default class ...` 匿名式）
- 导出的类名与文件名完全一致
- 有且仅有一个基类，且基类能解析出原生 UClass（不能继承蓝图，不支持 Subsystem）

## 状态缓存

`LFP/ts_file_versions_info.json` 记录每个 ts 文件的 md5 / `processed` / `isBP`。编辑器启动时按此表跳过未变更的文件。**文件不在这个表里，就等于 Puerts 完全没看见它。** 排查时先查这个表。

## macOS：新建文件不会被自动发现（已修）

`UPEDirectoryWatcher` 转发的是 UE 的 DirectoryWatcher 事件。macOS 侧 `DirectoryWatchRequestMac.cpp` 在合并 FSEvents 标志时，Modified 的优先级高于 Created，而新写入的文件通常同时带 `ItemCreated | ItemModified`，于是**新建的 ts 文件永远以 Modified 上报，不会出现在 added 列表里**。

`CodeAnalyze.ts` 原本只在 `added` 非空时才重读 tsconfig，而 modified 分支又有 `if (fileName in fileVersions)` 守卫，新文件两头落空，被静默丢弃。表现就是：新写的 TS 脚本怎么改都不生成代理蓝图，必须重启编辑器（启动时重读 tsconfig）才会补上。

现已修正为：modified 列表里出现未登记过的 `.ts` / `.tsx` / `.mts`（排除 `.d.ts`）时，同样触发 `syncFileList()` 重读 tsconfig。

## 控制台命令

编辑器控制台可用 `Puerts <子命令> <参数>`：

| 命令 | 说明 |
| --- | --- |
| `Puerts ls [正则]` | 列出已登记文件的 md5 / processed / isBP |
| `Puerts compile <md5>` | 按 `ls` 里的 md5 重新编译 |
| `Puerts gen <文件名或路径片段>` | 强制重新编译并生成代理蓝图 |

`gen` 会先重读 tsconfig 纳入新文件，再刷新 md5 绕过「版本没变就跳过」的缓存，最后跑一遍蓝图生成并回写 `ts_file_versions_info.json`。文件名支持不带扩展名的类名（如 `Puerts gen TS_Item_BatteryRegen`）或路径片段。watcher 漏事件时用它手动补救。

## 改 CodeAnalyze.ts 之后

`CodeAnalyze.ts` 不在工程 tsconfig 的 include 里，工程的 `tsc --watch` 不会编它。需要手动编译并把产物拷到两处 Content 目录：

```bash
cd LFP/Plugins/Puerts/PuertsEditor
node ../../../Content/JavaScript/PuertsEditor/node_modules/typescript/bin/tsc -p tsconfig.json --outDir /tmp/pebuild
cp /tmp/pebuild/CodeAnalyze.js{,.map} ../Content/JavaScript/PuertsEditor/
cp /tmp/pebuild/CodeAnalyze.js{,.map} ../../../Content/JavaScript/PuertsEditor/
```

注意：

- 运行时用的是 `Content/JavaScript/PuertsEditor/node_modules/typescript`（4.9.5），别用工程根的 5.9.3 编译，5.x 已删掉 `node.decorators` 等 CodeAnalyze 依赖的 API。
- 编译会报一批 `Property 'XXX' does not exist on type 'PEBlueprintAsset' / 'FileSystemOperation'`，那是 `Typing/ue` 没导出 PuertsEditor 专用类的历史遗留，纯类型报错，不影响 emit。
- 改完必须**重启编辑器**。Puerts 的热重载走 V8 `Debugger.setScriptSource`，只能原地替换函数体；一旦新增了闭包内的函数声明（作用域结构变了）就会失败，而且 `hot_reload.js` 不检查返回值，失败是无声的。
