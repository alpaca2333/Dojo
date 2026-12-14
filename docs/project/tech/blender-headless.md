# Blender 无头建模工具链

## 边界与取舍

建模不能依赖某台机器的用户目录或临时脚本。仓库跟踪 `tools/blender/` 下的安装、执行和自检入口，运行时按需安装到已忽略的 `.dojo/blender/`，不增加普通编辑器初始化成本。删除 `.tmp/` 不影响安装，但会删除其中的模型与预览。不要把唯一一份正式源文件留在那里。

每个任务用独立 Blender 后台进程执行，默认禁止自动运行文件内嵌脚本，不需要 DISPLAY。代价是没有持续存在的视口或未保存状态。使用 `.blend` 交接状态、相机渲染 PNG 检查外观；不要依赖 UI 区域或视口截图。默认限制 6 个线程、单任务 300 秒，较重的工作应分批处理。

## 安装与验收

在 Linux x86_64 仓库根目录执行 `bash tools/blender/setup.sh`。需要 Bash、curl、GNU tar、xz、sha256sum、Python 3.10+（含 venv 和 pip）及 Blender 运行库。安装器下载 Blender 4.5.17 LTS 发行包，按固定 SHA-256 校验后解压，使用独立 venv 安装 MCP Python SDK。无需 sudo。若启动时报告缺少动态库，用 `ldd .dojo/blender/blender-*/blender | grep 'not found'` 排查。

`bash tools/blender/run.sh verify` 用真实 stdio 客户端初始化、列工具并调用 `run_blender`，在独立目录 `.tmp/blender/verify-<随机后缀>/` 生成 `smoke.blend`，重新打开并用 Cycles CPU 输出 `preview.png`。以退出码 0 和 `BLENDER_SMOKE_OK` 为通过标准。输出路径见成功标志所在行。

## 调用

直接执行 `bash tools/blender/run.sh run tools/blender/smoke.py` 与 MCP 共用执行器。脚本路径从仓库根目录解析，仅接受 `tools/blender/` 和 `.tmp/blender/` 下的 `.py`，完整日志保存在 `.tmp/blender/`。任务间请使用不同输出目录。

需要通过 MCP 调用时，将以下条目合并进客户端的服务器配置，工作目录设为仓库根目录（若客户端不支持指定工作目录，则改用 `run.sh` 的绝对路径）：

```json
{
  "mcpServers": {
    "dojo-blender": {
      "command": "bash",
      "args": ["tools/blender/run.sh", "serve"]
    }
  }
}
```

调用 `run_blender`，传入 `{"script":"tools/blender/smoke.py"}`。这是按需启动的独立 stdio 服务，不改变 `npm run mcp` 的 Dojo 编辑器工具集。路径限制并非沙箱，显式执行的 Python 仍有宿主用户的完整权限；不要接入不可信客户端或执行未经审核的脚本。
