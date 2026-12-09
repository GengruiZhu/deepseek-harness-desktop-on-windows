# SelfEvo（自进化技能 + 记忆）

跨会话沉淀：把可复用流程写成技能，把过程事实写成记忆，并在该写技能时主动提醒模型。

## 组成

- **技能层**：`<dataDir>/skills/<slug>/SKILL.md`（frontmatter：description / tags / status / version / successes）+ `usage.jsonl` 台账。
- **记忆层**：`memory/raw.jsonl` 只追加、sha1 去重；`summary.md` 按"已消费字节"幂等压缩（不丢）；`pinned.md` 人工钉住；`hits.json` 记录检索命中次数用于强化。
- **事件层**：监听真实 DSH `session/event`（`tool/call` / `tool/result` / `turn/end`），做循环检测、慢调用记录、nudge 判定。
- **看门狗**：每 30 分钟（空闲超过 `idleMinutes` 才动手）压缩记忆、迁移生命周期、写每日体检报告。
- **Router（最薄一层）**：通过 `systemPrompt` 注册使用指引 + 动态上下文，把 nudge 真正送到模型；不接管对话。

## 工具

| 工具 | 作用 |
|---|---|
| `skill_manage` | create / patch / list / pin（提请钉住）/ feedback（success/fail/used 推进状态） |
| `skill_recall` | 关键词打分检索（0.6 关键词 + 0.2 使用频率 + 0.2 新近度，pinned +0.1） |
| `memory_note` / `memory_search` | 追加长期事实 / 检索（raw + summary + pinned） |
| `journal` | 第一人称工作日志（当时怎么想） |
| `review_queue` | list / approve / reject：钉住与归档只有 approve 才生效 |
| `selfevo_maintain` | 手动跑维护：压缩 + 迁移 + 体检报告 |
| `kb_search` / `kb_list` / `kb_add_file` / `kb_ingest` | 知识库：检索/概况/入库文件/导入对话 |

## 数据位置

默认 `~/.dsh/selfevo/`（可用配置 `dataDir` 覆盖）：

```
selfevo/
├── scopes/chat-<chatId>/   ← 陌生人 QQ 会话的独立库（isolateSocialChats）
├── skills/<slug>/SKILL.md
├── usage.jsonl
├── kb/{dialogue.jsonl,files.jsonl,chat.json,files/}   ← 知识库（每个好友/群一份）
├── memory/{raw.jsonl,summary.md,pinned.md}
├── journal.md
├── review-queue.json
├── nudge.json
├── curator.state.json
├── watchdog.log
└── reports/YYYY-MM-DD.md
```

包内 `skills/` 只作为首次运行的 seed（复制到 dataDir，不覆盖已有）。

## 配置（cordis.patch.yml）

`dataDir` / `idleMinutes` / `staleAfterDays` / `archiveAfterDays` / `nudgeAfterToolCalls` / `nudgeTtlMinutes` / `loopRepeatThreshold` / `longCallMs` / `dailyReport` / `reportKeepDays` / `isolateSocialChats` / `aurabotSessionsPath` / `kbEnabled` / `aurabotChatlogDir` / `kbMaxFileMB` / `kbTextExtractKB`。

## 与《Super-agent 设计探索》的对应

| 文章模块 | 本插件 |
|---|---|
| 双层架构（Router / Worker） | Worker = 现有会话；插件只做最薄 Router：叫醒（nudge）、召回时选技能，不接管执行 |
| 事件驱动（过滤→路由→上下文→提前行动） | `session/event` 三个事件过滤；`skill_recall` 打分路由；nudge 通过 systemPrompt 动态上下文重组织；循环/慢调用在问题发生时就提示换策略 |
| 面向人的交互 | review_queue：钉住/归档必须人 approve；journal 保留"当时怎么想" |
| 计算 / 状态 / 环境分离 | 状态全在 dataDir（可备份可重建）；技能纯文本；无可抛弃的隐式状态 |
| Watchdog | 惰性 curator + 循环检测 + 慢调用记录 + 每日体检报告 |

## 限制

- 不做向量检索（关键词 + 你给的权重），中文按滑动 2-gram；命中强化只影响打分，不改写 raw。
- 不自动删除任何内容：归档只是改名 `.archived`；记忆只追加。
- nudge 是"提示"不是"强制"，模型可以忽略；上限见配置。
- 审批（本插件的 review_queue）之外，DSH 自身的工具审批策略不受影响。
