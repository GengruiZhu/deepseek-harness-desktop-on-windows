# 自进化插件设计稿（思路独立实现）

> 实现状态：**0.0.2 已按本稿全部落地**（事件层、nudge 注入、数据目录、状态机、强化、日报）。
> 与初稿的差异和修复记录见 [README.md](README.md) 的"0.0.2 修了什么"。

## 骨架：四层 + 两个回路

```
L1 技能层   skills/<slug>/SKILL.md   （frontmatter: description/tags/status/version/successes）
            data/usage.jsonl          （使用台账：used / success / fail）
L2 记忆层   data/memory/raw.jsonl     （只追加、去重、带 scope+weight）
            data/memory/summary.md    （按字节水位幂等压缩）
            data/memory/pinned.md     （钉住的事实，不进压缩）
L3 事件层   tool_result → 记账 / 循环检测 / 慢调用告警
            turn_end    → 判断该不该 nudge（写技能），并落一条摘要记忆
L4 看门狗   every 30min：空闲≥阈值才 consolidate + 生命周期迁移；手动 selfevo_maintain 可强制
```

## 技能状态机
`draft →(首次 success) active →(14 天未动) stale →(30 天) archived`；累计 3 次 success 直接 `pinned`（永不归档）。
只做改名归档（`<slug>.archived`），从不删除。

## 召回打分（可调）
`0.6×关键词 + 0.2×使用频率 + 0.2×新近度(+0.1 pinned)`，关键词按中英混排 2-gram 切分，不做向量。

## 记忆的三档
1. pinned：人工/高置信，永远参与检索
2. summary：后台压缩产物，按天分块，追加写，不覆盖
3. raw：原始层，写入时 sha1 去重，consolidate 按字节 offset 消费（幂等，可重放）

## 事件路由的判定
- turn_end 且 工具调用 ≥8、本轮没 recall 过技能、任务成功 → nudge 一次（只提示，不强制）
- 同一 `tool+参数哈希` 连续 3 次 → 循环告警（写 watchdog.log，不杀进程）
- 单次工具 >10 分钟 → 慢调用记录（用于复盘哪类操作该后台化）

## 和 Super-agent 五模块的对应
| Super-agent | 本插件 |
|---|---|
| 双层架构 | DSH 会话=Worker；插件只做 Router 最小职责（叫醒整理 / 召回时选技能） |
| 事件驱动 | tool_result / turn_end 两个事件；过滤靠阈值，路由靠打分 |
| 面向人的交互 | 不接管；nudge 文案写给模型看，不打扰人 |
| 计算/状态/环境分离 | 状态全在 data/（可备份可重建）；技能纯文本；无隐式数据库依赖 |
| Watchdog | 生命周期迁移 + 循环检测 + 慢调用记录 + 每日体检报告 |

## 已验证
`node -e` 冒烟：create/patch/recall/feedback（draft→active）、记忆去重、search、maintain 全通。

## 下一步（可选）
1. 接 Router 真层：把“叫醒整理”升级为“派子任务”
2. 技能组合：SKILL.md 里允许 `depends_on`，召回时闭包展开
3. 体检报告落成每日 markdown，供人翻


## 人脑行为（这版加的重点）

机器味来自三件事：什么都记、什么都自动、决定都是二值的。所以加了三层“人味”：

1. **记忆有取舍和遗忘**：写入时带 `weight` 和 `why`（为什么值得记）；检索分数 = 相似度 × 重要性 × 遗忘衰减 × 强化次数。半衰期 7~67 天，重要的事记得久，常被翻出来的会被强化。
2. **复核队列**：自动钉住、自动归档全部改成“排队等人点头”（`review_queue`）。技能连续成功 3 次只是**建议**钉住，归档也只是建议；`approve` 才真的动。默认不做不可逆决定。
3. **工作日志**：`journal` 工具写第一人称日志（为什么这么做、哪里别扭、下次怎么省事），和技能互补——技能记“怎么做”，日志记“当时怎么想的”。

## 状态机（修订）
`draft →(首次 success) active →(14 天) stale →(30 天) 建议归档(排队)`；`3 次 success → 建议钉住(排队)`。
任何 pin / archive 都需要人 `approve`，模型只能 submit。
