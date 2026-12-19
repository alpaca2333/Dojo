---
name: pi-subagent
description: >-
  当需要从当前 Antigravity 会话拉起外部 `pi` CLI 子 Agent 并行干活、使用 `pi` 侧配置的异构模型
  （如 `openai-codex/gpt-6.3-astra:high`、`gpt-6.2-sol`、`deepseek`、`xai` 等）、
  或被其他 skill（如 `blender`）要求通过 `pi` 子 Agent 执行任务时使用。
  提供无头防卡死启动规范、异步并行与决策唤醒闭环（回合式 Session 续跑与 RPC 事件哨兵两种模式）。
---

# `pi` 子 Agent 编排与并行协作规范

Antigravity 原生 `invoke_subagent` 只能拉起 AGY 内部子 Agent，无法调用外部 `pi` CLI 或 `pi` 侧配置的模型/扩展。当需要拉起 `pi` 子 Agent 时，通过 `run_command` 以无头子进程方式调度，并利用“后台任务退出即主动唤醒”机制实现**零轮询并行协作 + 决策即时感知**。

## 前置检查（不确定时再跑）

```bash
command -v pi
pi auth check --provider openai-codex --json < /dev/null
```

## 必须遵守的防踩坑红线

1. **禁止裸跑进入 TUI**：无头调用必须带 `-p`（方案 A）或 `--mode rpc`（方案 B）。
2. **必须显式处理项目信任（`-a` 或 `-na`）**：工作目录存在 `.pi/` 时（例如本仓库 `.pi/settings.json`），未显式传 `-a` / `-na` 会弹出交互式 Trust 确认界面导致进程永久卡死。
   - 需要继承仓库 `.pi/settings.json`（如 `dojo-cache` 的 `shellCommandPrefix`）时传 `-a`（`--approve`）；
   - 纯代码阅读/不需要项目配置时传 `-na`（`--no-approve`）。
3. **关闭 stdin**：方案 A 命令末尾一律加 `< /dev/null`，防止子进程等待终端输入。
4. **收紧工具边界**：
   - 只读调研/代码审查：`--tools read,grep,find,ls`
   - 读写执行（方案 A）：保留默认工具并加 `--exclude-tools ask_question`，避免无人值守时阻塞等待交互提问。
   - 无需扩展/MCP 时追加 `--no-mcp --no-extensions --no-skills --no-prompt-templates` 降低启动延迟。
5. **会话与状态一律落盘到 `.tmp/`**：禁止写入 `/dev/shm` 或污染 `~/.pi/agent/sessions/`；一次性任务用 `--no-session`，多轮续跑用 `--session-dir .tmp/pi-subagents/sessions --session-id <task-id>`。
6. **并发写文件必须隔离工作区**：主控与 `pi`（或多个 `pi`）同时修改同一仓库时，必须先切独立 `git worktree` 或划分只读边界，禁止共用同一工作树并发改写同一批文件。

---

## 方案 A（推荐默认）：回合式异步后台 + Session 续跑

适用于 90% 场景（调研、评审、独立开发、带明确拍板点的多轮协作）。原理：**把“需要决策”和“任务完成”都变成子进程退出事件**，从而触发 AGY 的即时被动唤醒，无需轮询。

### 第 1 步：后台启动子 Agent（主控继续干活）

调用 `run_command` 时设置 `WaitMsBeforeAsync: 500` 与合理的 `NotificationTimeoutSeconds`（如 `180`），立刻将 `pi` 放入后台：

```bash
mkdir -p .tmp/pi-subagents/sessions
pi -p -na \
  --session-dir .tmp/pi-subagents/sessions \
  --session-id <task-id> \
  --model openai-codex/gpt-6.2-sol:high \
  --tools read,grep,find,ls \
  --no-mcp --no-extensions --no-skills --no-prompt-templates \
  --append-system-prompt '你是被主控 Agent 拉起的无头 pi 子 Agent。严格遵守汇报协议：
1. 若遇到需要主控拍板的分歧/阻塞/高风险决策，不要自行猜测，立即停止并输出：
STATUS: NEED_DECISION
QUESTION: <一句话问题>
OPTIONS:
- A: <选项A>
- B: <选项B>
RECOMMEND: <推荐选项及理由>
2. 若完成任务，输出：
STATUS: DONE
RESULT: <结构化结论与产物路径>' \
  "<具体任务描述>" < /dev/null
```

> 说明：
> - 可写构建任务将 `-na` 改为 `-a`，去掉 `--tools read,grep,find,ls`，并加上 `--exclude-tools ask_question`。
> - 首次使用新的 `--session-id` 时，stderr 会输出 `Warning: No project session found with id '...'; creating a new session with that id.`，属正常现象。

### 第 2 步：收到唤醒后处理决策或结果

`pi` 退出后系统会自动唤醒主控并附带输出：
- 若为 `STATUS: DONE`：核对产物/改动，结束任务。
- 若为 `STATUS: NEED_DECISION`：主控自行拍板或向用户确认，然后**沿用完全相同的 `--session-dir` 与 `--session-id`** 再次后台拉起，直接传入决策内容。`pi` 会自动加载上一轮完整上下文继续执行，无需重读文件：

```bash
pi -p -na \
  --session-dir .tmp/pi-subagents/sessions \
  --session-id <task-id> \
  --model openai-codex/gpt-6.2-sol:high \
  --tools read,grep,find,ls \
  --no-mcp --no-extensions --no-skills --no-prompt-templates \
  "主控决策：<你的决策与补充约束>。请基于已有上下文继续完成任务，按协议汇报。" < /dev/null
```

---

## 方案 B（重度实时控制）：`pi --mode rpc` 长驻 + 事件哨兵

当需要在子 Agent 运行**中途实时纠偏（`steer`）、急停（`abort`）或接管交互确认（`extension_ui_request`）**时，使用内置零依赖桥接脚本 [pi-rpc.mjs](./scripts/pi-rpc.mjs)。

该脚本基于 `.tmp/pi-subagents/<name>/` 下的磁盘 `inbox.jsonl` 与 `events.jsonl` 通信（不依赖 Unix socket，兼容 FUSE 工作区且无路径长度限制）。

### 标准操作序列

1. **以守护任务启动 RPC 进程**（`run_command` 设 `IsDaemon: true`, `WaitMsBeforeAsync: 1500`）：
   ```bash
   node .agents/skills/pi-subagent/scripts/pi-rpc.mjs start <name> \
     --cwd <workdir> -- \
     -na --no-session --model openai-codex/gpt-6.2-sol:high \
     --no-mcp --no-extensions --no-skills --no-prompt-templates
   ```
2. **发送任务并挂起后台事件哨兵**（`run_command` 设 `WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 180`）：
   ```bash
   node .agents/skills/pi-subagent/scripts/pi-rpc.mjs send <name> prompt "<任务>" && \
   node .agents/skills/pi-subagent/scripts/pi-rpc.mjs wait <name> --timeout 180
   ```
   - `wait` 默认监听 `extension_ui_request,agent_end,process_exit`；
   - 主控此时可继续做其他工作；一旦 `pi` 发起决策请求或本轮结束，`wait` 立刻打印 JSON 摘要并 `exit 0`，自动唤醒主控。
3. **中途干预或响应决策**：
   - 运行中纠偏：`node .agents/skills/pi-subagent/scripts/pi-rpc.mjs send <name> steer "<新方向>"`
   - 急停：`node .agents/skills/pi-subagent/scripts/pi-rpc.mjs send <name> abort`
   - 回复 `extension_ui_request`（`select`/`input`）：`send <name> reply <requestId> "<value>"`
   - 回复 `confirm`：`send <name> confirm <requestId> true`（或 `false`）
   - 下发下一轮并继续监听：再次执行 `send <name> prompt "..." && wait <name>`。
4. **收尾关闭守护进程**（必须执行，避免残留后台进程）：
   ```bash
   node .agents/skills/pi-subagent/scripts/pi-rpc.mjs stop <name>
   ```

---

## 验证与收尾清单

- 确认所有 `pi` 子任务与 `pi-rpc.mjs` 守护进程均已正常退出（可用 `manage_task` `list` 核查）。
- 若使用了独立 `git worktree`，先合并或提取确认交付的改动，再移除 worktree。
- 验证完毕后按需清理 `.tmp/pi-subagents/` 下的临时会话与日志目录，避免提交未跟踪临时文件。
