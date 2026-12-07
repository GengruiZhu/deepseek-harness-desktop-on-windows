# DuoConnect —— DSH 与其它 agent 的双向桥

DuoConnect 把两个方向接在同一个插件里：

- **入站（外部 agent → DSH）**：插件在 `127.0.0.1` 上开一个带令牌的 MCP 服务端。外部 agent（Claude Code、Codex、Gemini CLI、Antigravity、任意 MCP 客户端）把任务发给 DSH，DSH 在自己的会话里执行，结果原样返回。
- **出站（DSH → 外部 agent）**：插件给 DSH 注册工具，让 DSH 的模型直接把任务交给外部的 Claude Code / Codex / Gemini / 自定义 CLI，并拿回它的输出。

## 入站：三种接法

插件启动后会写一份连接信息到 `~/.dsh/duoconnect/state.json`（含端口与令牌，权限 600），并输出到 DSH 的 `duoconnect_endpoint` 工具里。

### 1) HTTP MCP（支持 Streamable HTTP 的客户端）

```json
{
  "mcpServers": {
    "dsh": {
      "type": "http",
      "url": "http://127.0.0.1:47821/mcp",
      "headers": { "Authorization": "Bearer <state.json 里的 token>" }
    }
  }
}
```

### 2) stdio 桥（只支持 stdio 的客户端，如 Claude Code / Codex / Antigravity）

插件自带 `bin/duoconnect-mcp.mjs`，它读 `state.json` 或环境变量把 MCP stdio 调用转发给上面的 HTTP 服务：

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

插件会把桥脚本同步到 `~/.dsh/duoconnect/duoconnect-mcp.mjs`，路径以 `duoconnect_endpoint` 的返回为准。

### 3) 直接 HTTP JSON（给脚本用）

`POST /rpc`，同样带 Bearer：

```json
{ "op": "prompt", "text": "帮我把仓库跑一遍测试" }
```

返回 `{ "sessionId": "...", "reason": "idle", "text": "..." }`。其它 op：`sessions`、`cancel`、`state`。

## 入站工具

| MCP 工具 | 作用 |
|---|---|
| `dsh_prompt` | 把任务交给 DSH：新建（或复用）一个会话，等它跑完，返回最终回复 |
| `dsh_sessions` | 列出当前 DSH 会话，可复用已有会话 |
| `dsh_cancel` | 取消某个会话正在跑的回合 |
| `dsh_health` | 健康检查：端口、版本、进程 |

`dsh_prompt` 每次默认**新建会话**，不打扰你正在聊的窗口；传 `sessionId` 才复用。

## 出站工具（DSH 模型可见）

| 工具 | 作用 |
|---|---|
| `duoconnect_agents` | 列出配置好的外部 agent 与入站连接信息 |
| `duoconnect_call` | 调用外部 agent：`{ agent, prompt, cwd?, timeoutMs? }`，返回它的 stdout/stderr 与退出码 |
| `duoconnect_endpoint` | 返回入站 URL、令牌文件路径、可直接抄给其它 agent 的 MCP 配置 |

外部 agent 在 `cordis.patch.yml` 的 `outbound.agents` 里配置；`args` 中的 `{prompt}` 会替换成任务文本，没有 `{prompt}` 时任务写进 stdin。

## 配置

```yaml
- id: duoconnect
  name: dsh-plugin-duoconnect
  config:
    inbound:
      host: 127.0.0.1
      port: 47821          # 0 = 随机端口
      waitTimeoutMs: 600000
      maxOutputChars: 60000
    outbound:
      agents:
        - name: claude
          command: claude
          args: ["-p", "{prompt}"]
          timeoutMs: 600000
```

## 安全边界

- 服务只监听回环地址；除 `/health` 外都要求 Bearer 令牌。
- 令牌在首次启动时随机生成，保存在用户目录，不写进仓库或日志。
- 入站会话默认新建，不会把外部任务混进你正在用的对话。
- 出站调用使用配置里的命令原样执行（不经 shell 解析），超时会结束子进程。

## 限制

- 入站 MCP 只实现 `initialize` / `tools/list` / `tools/call` / `ping`，不提供 resources、prompts、SSE 推送与采样。
- 需要目标会话自己完成工具审批时，`dsh_prompt` 会以 `reason: "input-required"` 提前返回，不会替你点同意。
- 外部 agent 必须是可非交互运行、把结果写到 stdout 的 CLI。
- Windows 上 npm 安装的 CLI 是 `.cmd` shim：插件会解析 shim 并直接启动真实可执行文件/Node 脚本（不经 shell），因此 `{prompt}` 参数里的引号、`%` 等字符不会造成命令注入；shim 解析失败时才退回 `cmd.exe`（此时要求把任务放 stdin）。
