---
name: blender
description: >-
  当存在任何 3D 建模、动画、绑定、材质、渲染或其他 Blender 相关需求时使用。
  必须启动独立的 `pi` 子 Agent（模型 `openai-codex/gpt-6.3-astra:high`）前往
  `/data1/Projects/blender-test` 并结合已配置的 Blender MCP 进行处理。
---

# Blender 工作区、MCP 与 `pi` 子 Agent 强制规范

- **Blender 工作目录**：`/data1/Projects/blender-test`
- **MCP 支持**：环境已配置 `blender` MCP，优先通过 Blender MCP 工具操作场景、建模、动画和渲染。
- **使用原则**：任何 3D 建模、动画、模型修改、绑定或相关资产制作需求，都在 `/data1/Projects/blender-test` 目录内进行。若任务明确针对本仓库 `tools/blender/run.sh` 的无头脚本/自检管线，则同步遵守根目录 `AGENTS.md` 中的无头 Blender 规范。

## 强制要求：必须启动 `pi` 子 Agent 执行

所有 Blender 建模、绑定、材质、动画与渲染任务**必须启动独立的 `pi` 子 Agent** 完成，不得直接在主控会话或 AGY 原生 `invoke_subagent` 中替代执行（AGY 原生子 Agent 不支持外部 `pi` CLI 及 `gpt-6.3-astra` 模型）。

启动、并行协作与决策闭环严格遵循 [pi-subagent](../pi-subagent/SKILL.md) 规范，并固定以下 Blender 专属参数：

- **工作目录**：`/data1/Projects/blender-test`
- **模型与思考强度**：`--model openai-codex/gpt-6.3-astra:high`
- **防卡死选项**：显式传 `-na`（若 `/data1/Projects/blender-test/.pi/` 后续新增项目配置且需启用则改传 `-a`）、`--exclude-tools ask_question`、`< /dev/null`
- **会话持久化**：`--session-dir /agentdrive/Anydev/Projects/dojo-dev/.tmp/pi-subagents/blender-sessions --session-id <task-id>`（便于多轮建模修改与决策续跑）
- **MCP 保留**：不要盲目追加 `--no-mcp`，保持 `pi` 默认 MCP 能力可用

### 推荐后台启动模板（方案 A：异步并行 + 决策唤醒）

通过 `run_command` 设 `WaitMsBeforeAsync: 500` 与 `NotificationTimeoutSeconds: 300` 后台启动，主控可继续处理其他任务，等待子 Agent 汇报 `NEED_DECISION` 或 `DONE` 时被系统自动唤醒：

```bash
mkdir -p /agentdrive/Anydev/Projects/dojo-dev/.tmp/pi-subagents/blender-sessions
cd /data1/Projects/blender-test && \
pi -p -na \
  --session-dir /agentdrive/Anydev/Projects/dojo-dev/.tmp/pi-subagents/blender-sessions \
  --session-id blender-<task-id> \
  --model openai-codex/gpt-6.3-astra:high \
  --exclude-tools ask_question \
  --append-system-prompt '你是负责 Blender 3D 资产制作的无头 pi 子 Agent，工作目录为 /data1/Projects/blender-test。
1. 遇到造型/比例/拓扑/材质/渲染方向需要拍板时，不要擅自猜测，立即停止并输出：
STATUS: NEED_DECISION
QUESTION: <一句话问题>
OPTIONS:
- A: <选项A>
- B: <选项B>
RECOMMEND: <推荐选项及理由>
2. 每次完成阶段性建模或修改前，务必保存 .blend 并渲染预览图，最后输出：
STATUS: DONE
RESULT: <改动摘要、.blend 路径与渲染预览图路径>' \
  "<具体 Blender 任务描述>" < /dev/null
```

### 续跑与实时纠偏

- **决策续跑**：主控收到 `STATUS: NEED_DECISION` 唤醒并拍板后，沿用同一个 `--session-dir` 与 `--session-id` 再次后台拉起，直接传入决策内容继续执行。
- **中途实时纠偏**：若长时建模任务需要中途 `steer` 纠偏或急停，按 [pi-subagent](../pi-subagent/SKILL.md) 方案 B 使用 `node /agentdrive/Anydev/Projects/dojo-dev/.agents/skills/pi-subagent/scripts/pi-rpc.mjs start blender-<id> --cwd /data1/Projects/blender-test -- -na --model openai-codex/gpt-6.3-astra:high`。
- **人工交互式接管**：仅当用户明确要求亲自进入 TUI 交互时，才运行 `cd /data1/Projects/blender-test && pi --model openai-codex/gpt-6.3-astra:high`。
