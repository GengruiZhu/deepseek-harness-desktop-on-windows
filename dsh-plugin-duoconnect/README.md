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
