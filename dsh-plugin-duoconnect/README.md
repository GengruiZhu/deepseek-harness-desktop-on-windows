# dsh-plugin-duoconnect

DSH（DeepSeek Harness）与其它 coding agent 的**双向桥**，标准 DSH bundle 插件格式。

## 两个方向

| 方向 | 机制 |
|---|---|
| **外部 agent → DSH** | 插件在 `127.0.0.1:47821` 开一个带 Bearer 令牌的 MCP 服务端（`/mcp`，同时给脚本提供 `/rpc`）；外部 agent 调 `dsh_prompt` 把任务交给 DSH，等回合结束拿回文本 |
| **DSH → 外部 agent** | 插件注册 `duoconnect_agents` / `duoconnect_call` / `duoconnect_endpoint` 三个工具；DSH 模型可直接把任务交给配置好的 `claude` / `codex` / `gemini` / 自定义 CLI |

## 接入其它 agent

插件启动后把连接信息写到 `~/.dsh/duoconnect/state.json`（含端口、令牌），并复制一份 stdio 桥到同目录。

**HTTP 客户端（Claude Code 等）**：

```json
{
  "mcpServers": {
    "dsh": {
      "type": "http",
      "url": "http://127.0.0.1:47821/mcp",
      "headers": { "Authorization": "Bearer <state.json 的 token>" }
    }
  }
}
```

**只支持 stdio 的客户端（Codex / Antigravity / Gemini CLI 等）**：

```json
{
  "mcpServers": {
    "dsh": {
      "command": "node",
      "args": ["C:/Users/<you>/.dsh/duoconnect/duoconnect-mcp.mjs"],
      "env": { "DUOCONNECT_STATE": "C:/Users/<you>/.dsh/duoconnect/state.json" }
    }
  }
}
```

也可以让 DSH 自己告诉你准确的路径：调用 `duoconnect_endpoint` 工具。

## 配置外部 agent

编辑插件行配置（`cordis.patch.yml` 的 `config.outbound.agents`），或用设置里的插件配置界面。默认已带三个常见 CLI（命令不存在时 `duoconnect_call` 会明确返回 spawn 错误）：

```yaml
outbound:
  agents:
    - name: claude
      command: claude
      args: ["-p", "{prompt}"]
      timeoutMs: 600000
    - name: codex
      command: codex
      args: ["exec", "{prompt}"]
    - name: gemini
      command: gemini
      args: ["-p", "{prompt}"]
```

`args` 里的 `{prompt}` 替换成任务文本；**没有** `{prompt}` 时任务写进子进程 stdin。每个 agent 还可配 `cwd`、`env`、`timeoutMs`。

## 安装

这是本地目录型 bundle：用 DSH 的插件管理器（Plugins → Add plugin）选择本目录，或让 agent 调 `plugin_manager` `install_bundle` 指向这个绝对路径。安装后插件行 `duoconnect` 出现在插件列表。

## 安全边界

- 只监听回环地址；除 `/health` 外全部要求 Bearer 令牌。
- 令牌首次启动随机生成，存在用户目录（600 权限），不写日志、不进仓库。
- 入站任务默认新建会话，不打扰你正在聊的窗口。
- 出站命令按配置原样执行（不经 shell），超时结束子进程。

## 限制

- MCP 只实现 `initialize` / `tools/list` / `tools/call` / `ping`；没有 resources、prompts、SSE。
- 会话需要人工审批时 `dsh_prompt` 以 `reason: "input-required"` 提前返回，不会替你点同意。
- 外部 agent 必须能非交互运行并把结果写到 stdout。
- Windows 的 npm `.cmd` shim 会被解析成真实可执行文件/Node 脚本再直接 spawn（不经 shell）；解析失败才退回 `cmd.exe`，此时任务需走 stdin。

## 0.1.1 — 复用旧会话的权限对齐（修 input-required）

- 旧会话（如 GUI 里建的）可能是 `workspace-write + approval ask`。外部 agent 通过 `dsh_prompt` 复用它时，工具一旦申请 `sandbox_permissions: danger-full-access` 就会挂起 `approval/asked`；这张审批卡只在那个会话的 DSH 界面里出现，外部点不到，调用就一直等到 `input-required`。
- 现在 `dsh_prompt` 在复用会话（传了 `sessionId`）之前，会调用 DSH 的 `permissionPresets.setPreset({ sessionId, preset })` 把权限预设对齐到 **DSH 当前默认预设**（`catalog().defaultPreset`，你的环境是 `danger-full-access + never`，与 DuoConnect 新建会话一致）。调用方可以用 `permissionPreset` 参数覆盖，或传 `keep` 保持原样；配置项 `inbound.reusePermissionPreset` 也可改默认值。
- 返回体里新增：`permission: { before, preset, applied }`（本次复用是否做了对齐）；`pendingInput: ['approval']` 与 `hint`（当会话仍在等 GUI 审批时直接返回，不再白等到超时）。
- 如果旧会话已经遗留了 `approval/asked` 卡片：仍要人工在 DSH 里处理，或先 `dsh_cancel` 那个回合再重试（`dsh_prompt` 现在会提前把它报出来）。

## 0.1.2 — 修复回显旧回合 + 连接稳定性

- **修回显旧回合（根因）**：`service.state(request, signal)` 必须带 `AbortSignal`（DSH 的 readState 开头就是 `signal.throwIfAborted()`）。之前的 `service.state({ sessionId })` 抛 TypeError 被 catch 吞掉 → `afterSeq` 永远 undefined、`waitForTurnStart` 永远白等 5 秒。现在所有 state 调用都带 `AbortSignal.timeout(...)`，afterSeq 正确。
- **按 seq 取最新助手文本**：DSH `wait` 的 `output.records` 是 newest-first（seq 倒序）；`extractAssistantText` 不再按数组顺序覆盖，改为在 `seq > afterSeq` 的记录里取 seq 最大的 non-empty assistant/message。`maxMessages` 12 → 50。
- **排队/竞态**：`waitForTurnStart(service, sessionId, afterSeq)` 以 cursor 前进或 running 为准，不再用 active；若目标会话上一回合还在跑，先等它到 idle，再快照 afterSeq、发 prompt、等新回合，避免停在前一个回合的 idle 边沿。
- **长任务断连**：stdio 桥不再用 global fetch（undici 默认 headersTimeout 300 秒），改用 `node:http(s).request` 无隐式超时；DSH HTTP server 设 `requestTimeout=0`、`headersTimeout=0`、`keepAliveTimeout=65000`。
- **桥接并发**：去掉全局串行 queue，dsh_prompt 在跑时 dsh_cancel / dsh_health / dsh_sessions / ping 照常回包。
- **非 2xx 应答**：401/400/413/500 等 HTTP 错误转成带原 id 的标准 JSON-RPC error，不再把裸 JSON 写回 stdout。
- **自愈**：桥每次 forward 重新读 state.json（端口/token 变化即时生效），连接失败或 401 时重试一次；插件卸载时 `server.closeAllConnections()` 并只在 startedAt 仍是本实例时写 stoppedAt，避免热重载 EADDRINUSE / 旧实例覆盖新 state。
