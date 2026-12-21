# dsh-plugin-selfevo 0.0.6

跨会话**技能库 + 两阶段记忆 + 复核队列 + 看门狗**，给 DeepSeek Harness（DSH）用。独立实现，只用 Node 内置模块。

## 安装

标准 bundle（`package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml` 的 `insert id:selfevo`）。

```powershell
# 方式 A：npm
dsh plugin --profile desktop add dsh-plugin-selfevo

# 方式 B：本地目录（GUI 插件管理器）
plugin_manager install_bundle  target=E:\path\to\dsh-plugin-selfevo
```

装完重载即生效；数据默认落 `~/.dsh/selfevo/`（`DSH_HOME` 优先，可用 `dataDir` 覆盖）。

## 工具（12 个）

| 工具 | 作用 |
|---|---|
| `skill_manage` | create / patch / list / pin（提请钉住）/ feedback（success/fail/used 推进状态） |
| `skill_recall` | 关键词打分检索（0.6 关键词 + 0.2 使用频率 + 0.2 新近度，pinned +0.1） |
| `memory_note` / `memory_search` | 追加长期事实 / 检索（raw + summary + pinned，命中强化） |
| `journal` | 第一人称工作日志（当时怎么想） |
| `review_queue` | list / approve / reject：钉住与归档只有 approve 才生效 |
| `selfevo_maintain` | 手动维护：压缩 + 生命周期迁移 + 体检报告 |
| `kb_search` / `kb_list` | 知识库检索 / 概况（对话 + 文件；主人可用 chat 指定好友） |
| `kb_add_file` | 把好友发来的文件存进他的知识库（路径或 URL） |
| `kb_ingest` | 手动把聊天记录增量导入知识库 |
| `kb_sync` | 增量扫描 DSH/Claude Code/Codex 对话写入全源档案（仅主人） |

## 0.0.4 变更：陌生人隔离

- 新增 `isolateSocialChats`（默认 `true`）：**aurabot-social（群聊/陌生人）的每个 QQ 会话各用一份独立技能+记忆库**，落在 `<dataDir>/scopes/chat-<chatId>/`，与主库（GUI、主人私聊、子智能体）互不可见。
- 映射来源：`~/.dsh/plugins-data/aurabot/sessions.json`（`chatId → sessionId → level`）；可用 `aurabotSessionsPath` 覆盖。`level === 'full'`（主人私聊）与未登记会话走主库。
- `selfevo_maintain` 与 30 分钟 curator 会遍历主库 + 所有 scopes：各自压缩记忆、迁移生命周期、写当日体检报告。
- 关闭隔离：`isolateSocialChats: false` 恢复"所有人共用一份库"。

## 0.0.6 变更：把"自记录"往"自进化"推一步

- **recall 自动记账**：`skill_recall` 命中后自动给命中的技能写一条 `used`（同一会话同一技能 10 分钟内去重），技能不再永远是 draft，召回打分里的"使用频率"维度开始有数据。`success` 仍由模型显式 `feedback` 上报，避免虚增。
- **nudge 降噪**：同一会话 30 分钟内只提醒一次；提醒里点名 2 个最近更新的技能（"现有技能：X、Y——先 skill_recall 看是否相关"），从泛泛提示变成可执行提示。
- **文件链路**：好友消息里出现 `[文件 名字]` / `[闪传文件：名字]` 时，自动记到 `<scope>/kb/pending-files.jsonl`，并给该会话一条 nudge 提醒"取下载地址后 kb_add_file"；`kb_list` 会显示 `pendingFiles`。已入库的同名文件自动不再算 pending。
- `selftest` 扩到 **63 项**（自动记账/去重、nudge 冷却、候选技能、文件待入库、全源档案三源入档与检索）。
- **全源对话档案（新）**：自动读入本机所有 agent 的对话 —— **DSH 会话**（`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`，多帧 zstd）、**Claude Code**（`~/.claude/projects/*/*.jsonl`）、**Codex**（`~/.codex/sessions/**/*.jsonl` + `archived_sessions`）——规范化成统一格式落 `archive/{dsh,claude-code,codex}.jsonl`，增量（按文件 offset / DSH seq 水位）。同步改为**协作式异步**（每处理一批 `setImmediate` 让出事件循环，不阻塞 DSH 宿主）；**默认不后台自动同步**（`archiveAutoSync: false`），由 `kb_sync` 手动触发（单次 `maxMs` 默认 5 秒，上限 60 秒，`full: true` 跑到追平）。
- **跨源检索**：`kb_search` 新增 `archive: true`（可加 `source: dsh|claude-code|codex`、`sinceDays`），主库/主人会话可用，陌生人会话禁止；`kb_list` 返回 `archive` 统计。用于回答"某个 agent 软件里以前怎么解决的"。
- **stale 判据修正**：`max(文件 mtime, 最近使用时间)`，用过（recall/feedback）的技能不会仅因文件旧被标 stale。
- **自动激活**：被 recall 使用达到 `autoActivateAfterUses`（默认 3）次的 draft 技能自动转 `active`（不需要显式 success）。
- **待入库文件再提醒**：有未解决的 pending 文件时，该会话每次 `turn/end` 会重新提示（文案变化或超过 1 小时才重写），不再只提醒一次。
- 说明：Antigravity 的对话是 protobuf 二进制（`.db` 里的 steps/gen_metadata），Quick / Claude Desktop 的对话在云端或 IndexedDB，本版未纳入；如需可再加适配器。

## 0.0.5 变更：实盘跑了两天后的修复

- **修复 nudge 从不触发**：`turn/end` 事件的 `reason` 是 `{ kind: "completed" }` 对象而不是字符串，原来 `reason === "completed"` 永远为假，导致"这轮步骤多、没 recall 技能"的提醒一次都没发出。现在兼容字符串与对象两种形态。
- **修复对话自动导入写错位置**：`turn/end` 触发的自动导入没有切到会话对应的 scope，直接把陌生人的聊天写进了主库。现在按 `chatId` 落到 `scopes/chat-<chatId>/kb/`；已把历史误入主库的 250 行迁移回各自的库（主库剩 0 行）。
- 使用指引补充：用过技能且成功后 `skill_manage feedback outcome=success` 记账，否则技能永远是 draft、也不会进入 stale/归档生命周期。

## 0.0.4 变更：陌生人隔离 + 每个好友的知识库

**隔离**：
- 新增 `isolateSocialChats`（默认 `true`）：aurabot-social 的每个 QQ 会话各用一份独立技能+记忆库，落在 `<dataDir>/scopes/chat-<chatId>/`，与主库（GUI、主人私聊、子智能体）互不可见。
- 映射来源：`~/.dsh/plugins-data/aurabot/sessions.json`（`chatId → sessionId → level`），可用 `aurabotSessionsPath` 覆盖。`level === "full"`（主人私聊）与未登记会话走主库。

**知识库（KB）**：
- 每个陌生人 QQ 会话一份 `<dataDir>/scopes/chat-<chatId>/kb/`：`dialogue.jsonl`（对话/提问存档）、`files.jsonl`（文件清单）、`files/`（实际文件）、`chat.json`（chatId + 昵称）。
- 对话自动导入：从 aurabot `chatlog/*.jsonl` 增量同步（按 `chatId` 过滤，`kb/ingest.state.json` 记水位，不重复）。
- 文件入库：`kb_add_file` 接受本机路径或 http(s) 地址（≤ `kbMaxFileMB`），文本类文件会抽取正文参与检索。好友发的 QQ 文件需要先由机器人用 `qq_api_call`（如 `get_group_file_url` / `get_private_file_url`）取到下载地址，再 `kb_add_file`；图片/语音不走 KB。
- 检索：`kb_search`（对话 + 文件名/备注/正文，关键词打分）；`kb_list` 看概况；`kb_ingest` 手动强制同步。
- 主人视角：在主库（GUI/主人私聊）调 `kb_list` 能看到全部好友/群清单，`kb_search`/`kb_list` 带 `chat`（如 `private:4797781`）可查某个好友的知识库；陌生人会话只能查自己的。

## 0.0.3 变更

- **运行态按会话隔离**：GUI、QQ 私聊、QQ 群聊、子智能体可能同时在线；计数、循环检测、慢调用计时、nudge 都按 `session.id` 分开，别的会话 `turn/end` 不会重置本会话计数。
- **与 aurabot QQ 共存**：同一宿主进程里 aurabot 的会话（`aurabot-private` / `aurabot-private-long` / `aurabot-social` / `aurabot-subagent`）**自动获得**这批全局工具和系统提示里的 selfevo 指引，技能/记忆库与 GUI 共用。
- 已知限制：`systemPrompt` 注入是宿主全局的，别的会话触发的 nudge 会以"最新一条"出现在所有会话上下文里（TTL 30 分钟，本会话任一 skill 调用即清）；无法按会话过滤（`AssembleContext` 只给 agent scope，不给 session）。

## 四层结构

- **L1 技能**：`<dataDir>/skills/<slug>/SKILL.md` + `usage.jsonl` 台账；状态 `draft → active → stale → archived`，`pinned` 永不归档；归档只改名 `.archived`。
- **L2 记忆**：`memory/raw.jsonl` 只追加、sha1 去重；`summary.md` 按"已消费字节"幂等压缩（不丢）；`pinned.md` 人工钉住；`hits.json` 命中强化。
- **L3 事件**：真实 `ctx.on('session/event')` —— `tool/call`（计时/循环检测）、`tool/result`（成败/慢调用）、`turn/end`（nudge 判定）；nudge 经 `systemPrompt` 动态上下文真正送达模型。
- **L4 看门狗**：每 30 分钟（空闲超阈值才动手）压缩记忆、迁移生命周期、写 `reports/YYYY-MM-DD.md` 体检报告。

## 与《Super-agent 设计探索》的五模块对应

| 文章模块 | 本插件 |
|---|---|
| 双层架构（Router / Worker） | Worker = 现有会话；插件只做最薄 Router：叫醒（nudge）、召回时选技能，不接管执行 |
| 事件驱动（过滤→路由→上下文→提前行动） | 三个 session 事件做过滤；召回打分做路由；nudge 动态注入做上下文重组；循环/慢调用即时提示换策略 |
| 面向人的交互 | review_queue：钉住/归档必须人 approve；journal 保留"当时怎么想" |
| 计算 / 状态 / 环境分离 | 状态全在 dataDir，可备份可重建；技能纯文本 |
| Watchdog | 惰性 curator + 循环检测 + 慢调用记录 + 每日体检报告 |

## 配置（cordis.patch.yml）

`dataDir`（默认 `~/.dsh/selfevo`）、`idleMinutes`、`staleAfterDays`、`archiveAfterDays`、`nudgeAfterToolCalls`、`nudgeTtlMinutes`、`loopRepeatThreshold`、`longCallMs`、`dailyReport`、`reportKeepDays`。

## 自测

```powershell
node selftest.mjs   # 26/26：工具、状态机、记忆、事件、nudge、强化、日报
```

## 限制

- 不做向量检索（关键词 + 权重），中文按滑动 2-gram。
- 不自动删除任何内容；记忆只追加。
- nudge 是提示不是强制，TTL 见配置。
- 审批（本插件 review_queue）之外，DSH 自身工具审批策略不受影响。
