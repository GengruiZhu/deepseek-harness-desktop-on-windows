/**
 * dsh-plugin-selfevo 0.0.2 — 自进化闭环（独立实现，修复事件层/状态层/存储层）
 *
 * 四层：
 *   L1 技能层：<dataDir>/skills/<slug>/SKILL.md + usage.jsonl（draft/active/stale/archived/pinned）
 *   L2 记忆层：memory/raw.jsonl（只追加、sha1 去重）→ summary.md（按消费字节幂等压缩）+ pinned.md
 *   L3 事件层：ctx.on('session/event') → tool/call（循环检测/计时）、tool/result（成败/慢调用）、
 *              turn/end（nudge 判定）；nudge 通过 systemPrompt 动态 context 真正到达模型。
 *   L4 看门狗：30 分钟 curator（consolidate + 生命周期迁移 + 每日体检报告落盘）
 *
 * 只用 Node 内置模块；DSH 服务全部 ctx.get(...) 软取，缺服务时降级而不是加载失败。
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, appendFileSync, writeFileSync,
  renameSync, statSync, copyFileSync, unlinkSync, openSync, readSync, closeSync,
} from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join, dirname, basename } from 'node:path'
import { get as httpsGet } from 'node:https'
import { get as httpGet } from 'node:http'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

export const name = 'dsh-plugin-selfevo'
export const inject = ['tools']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const DEFAULTS = {
  dataDir: '',
  idleMinutes: 120,
  staleAfterDays: 14,
  archiveAfterDays: 30,
  nudgeAfterToolCalls: 8,
  nudgeTtlMinutes: 30,
  loopRepeatThreshold: 3,
  longCallMs: 10 * 60 * 1000,
  maxSkillChars: 6000,
  maxRecall: 5,
  maxNotesPerConsolidate: 80,
  dailyReport: true,
  reportKeepDays: 14,
  // 陌生人的 QQ 会话（aurabot-social）默认独立存储：每个聊天一份技能/记忆，不污染主库
  isolateSocialChats: true,
  // aurabot 的 chatId↔sessionId 映射文件；留空 = ~/.dsh/plugins-data/aurabot/sessions.json
  aurabotSessionsPath: '',
  // 每个陌生人 QQ 会话的知识库（聊天/提问存档 + 文件）
  kbEnabled: true,
  // aurabot 聊天记录目录（自动导入对话用）；留空 = ~/.dsh/plugins-data/aurabot/chatlog
  aurabotChatlogDir: '',
  // 知识库单文件上限（MB）与文本抽取上限（KB）
  kbMaxFileMB: 20,
  kbTextExtractKB: 512,
  // 对话自动导入的最小间隔（毫秒）
  kbImportThrottleMs: 15000,
  // recall 命中后自动记 used 的去重窗口（毫秒）
  autoUsedCooldownMs: 600000,
  // 同一会话两次「该写技能」提醒的最小间隔（分钟）
  nudgeCooldownMinutes: 30,
  // 自动激活：被 recall 使用达到多少次后 draft → active
  autoActivateAfterUses: 3,
  // 全源对话档案（DSH / Claude Code / Codex 的对话统一读入可检索）
  archiveEnabled: true,
  archiveAutoSync: false,
  archiveSyncIntervalMs: 20000,
  archiveSyncBudgetMs: 800,
  archiveSearchWindow: 30000,
  // 数据源目录覆盖（留空用默认：~/.dsh/sessions、~/.claude/projects、~/.codex/sessions）
  archiveDshDir: '',
  archiveClaudeDir: '',
  archiveCodexDir: '',
}

const STATUS = { draft: 'draft', active: 'active', stale: 'stale', archived: 'archived', pinned: 'pinned' }

const GUIDANCE = [
  '## selfevo（自进化技能库 + 记忆库）',
  '本会话有跨会话持久的技能库与记忆库，需要主动使用：',
  '- 复杂任务开始前：先 skill_recall 检索可复用流程（关键词用任务名/技术栈/现象）。',
  '- 任务成功后：若流程可复用 → skill_manage create（description 写清"什么时候该用"）；已有技能可补充 → patch。',
  '- 值得长期记住的项目事实/约定 → memory_note（带 weight 与 why）。',
  '- 复盘"当时为什么这么决定" → journal，写给以后的自己。',
  '- 待你拍板的钉住/归档在 review_queue list；模型只能建议，approve 才生效。',
  '- 用过某个技能并成功后，用 skill_manage feedback（outcome=success）记账；只是参考过记 used——否则技能永远是 draft。',
  '- 好友发来的文件：消息里会出现「[文件 名字]」，用 qq_api_call 取下载地址后 kb_add_file 存进他的知识库；聊天记录会自动进 kb。',
  '- 想翻某个好友说过什么/发过什么：kb_search；主人侧在 shared 会话用 chat 参数指定 chatId（kb_list 可看清单）。',
].join('\n')

const now = () => Date.now()
const iso = (t = now()) => new Date(t).toISOString()
const day = (t = now()) => iso(t).slice(0, 10)
const ensureDir = p => { if (!existsSync(p)) mkdirSync(p, { recursive: true }) }
const readText = (p, d) => { try { return readFileSync(p, 'utf8') } catch { return d } }
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }

/** Atomic-ish JSON write: temp + rename, fall back to direct write. */
function writeJson(p, v) {
  const body = JSON.stringify(v, null, 2)
  const tmp = `${p}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, body, 'utf8')
    try { renameSync(tmp, p) } catch { writeFileSync(p, body, 'utf8') }
  } catch {
    try { writeFileSync(p, body, 'utf8') } catch { /* read-only fs */ }
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

const hash = s => createHash('sha1').update(String(s)).digest('hex').slice(0, 16)

function tokenize(text) {
  const out = new Set()
  const src = String(text || '').toLowerCase()
  for (const m of src.matchAll(/[a-z0-9_]{2,}/g)) out.add(m[0])
  // 中文按滑动 2-gram 切分（比非滑窗更稳）
  for (const m of src.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const run = m[0]
    if (run.length === 1) { out.add(run); continue }
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2))
  }
  return out
}

function scoreText(qTokens, text) {
  if (!qTokens.size) return 0
  const t = tokenize(text)
  let hit = 0
  for (const q of qTokens) if (t.has(q)) hit += 1
  return hit / qTokens.size
}

/** 极简 frontmatter 解析：只支持 key: value 单行 */
function parseSkill(body) {
  const m = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { meta: {}, content: body }
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i < 0) continue
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return { meta, content: m[2] }
}

function renderSkill(meta, content) {
  const lines = ['---']
  for (const [k, v] of Object.entries(meta)) lines.push(`${k}: ${String(v ?? '').replace(/\n/g, ' ')}`)
  lines.push('---', '')
  return `${lines.join('\n')}${String(content || '').trim()}\n`
}

/** 状态归一：任何缺失/非法值都落到 draft，避免工具输出出现 undefined。 */
function normalizeStatus(meta) {
  const v = String(meta && meta.status || '').trim()
  return Object.prototype.hasOwnProperty.call(STATUS, v) ? v : STATUS.draft
}

export function apply(ctx, rawConfig = {}) {
  const cfg = { ...DEFAULTS, ...(rawConfig || {}) }
  const dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), '.dsh')
  const sharedRoot = (cfg.dataDir && String(cfg.dataDir).trim()) ? String(cfg.dataDir).trim() : join(dshHome, 'selfevo')
  const scopesRoot = join(sharedRoot, 'scopes')
  const sharedNudgePath = join(sharedRoot, 'nudge.json')

  // 存储根可切换：shared = 主库；scopes/<key> = 某个 QQ 你好友/群聊的独立库
  let dataDir, skillsDir, memDir, reportsDir, ledgerPath, rawPath, summaryPath, pinnedPath, hitsPath, statePath, nudgePath, logPath, journalPath, reviewPath, kbDir, kbDialogue, kbIndex, kbState, kbFilesDir, kbPending
  function bindRoot(root) {
    dataDir = root
    skillsDir = join(root, 'skills')
    memDir = join(root, 'memory')
    reportsDir = join(root, 'reports')
    ledgerPath = join(root, 'usage.jsonl')
    rawPath = join(memDir, 'raw.jsonl')
    summaryPath = join(memDir, 'summary.md')
    pinnedPath = join(memDir, 'pinned.md')
    hitsPath = join(memDir, 'hits.json')
    statePath = join(root, 'curator.state.json')
    nudgePath = sharedNudgePath
    logPath = join(root, 'watchdog.log')
    journalPath = join(root, 'journal.md')
    reviewPath = join(root, 'review-queue.json')
    kbDir = join(root, 'kb')
    kbDialogue = join(kbDir, 'dialogue.jsonl')
    kbIndex = join(kbDir, 'files.jsonl')
    kbState = join(kbDir, 'ingest.state.json')
    kbFilesDir = join(kbDir, 'files')
    kbPending = join(kbDir, 'pending-files.jsonl')
    for (const d of [root, skillsDir, memDir, reportsDir, kbDir, kbFilesDir]) ensureDir(d)
  }
  bindRoot(sharedRoot)

  const safeNs = s => String(s).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'unknown'
  function scopeRootFor(ns) {
    if (!ns || ns === 'shared' || ns === sharedRoot) return sharedRoot
    if (String(ns).startsWith(scopesRoot)) return ns
    return join(scopesRoot, safeNs(ns))
  }
  function withScope(ns, fn) {
    const prev = dataDir
    bindRoot(scopeRootFor(ns))
    try { return fn() } finally { bindRoot(prev) }
  }

  // ---------- 作用域解析：主人私聊 / GUI 用主库，陌生人 QQ 会话按 chatId 独立 ----------
  let aurabotMapCache = { at: 0, mtime: 0, map: new Map() }
  function socialScope(agentId) {
    if (!cfg.isolateSocialChats || !agentId) return { ns: 'shared' }
    const mapPath = (cfg.aurabotSessionsPath && String(cfg.aurabotSessionsPath).trim())
      ? String(cfg.aurabotSessionsPath).trim()
      : join(dshHome, 'plugins-data', 'aurabot', 'sessions.json')
    try {
      const st = statSync(mapPath)
      if (now() - aurabotMapCache.at > 5000 || aurabotMapCache.mtime !== st.mtimeMs) {
        const parsed = readJson(mapPath, {})
        const map = new Map()
        for (const [chatId, entry] of Object.entries(parsed.chats || {})) {
          if (entry && entry.sessionId) map.set(String(entry.sessionId), { chatId: String(chatId), level: String(entry.level || 'social'), title: String(entry.title || '') })
        }
        aurabotMapCache = { at: now(), mtime: st.mtimeMs, map }
      }
      const hit = aurabotMapCache.map.get(String(agentId))
      if (hit && hit.level !== 'full') return { ns: 'chat-' + safeNs(hit.chatId), chatId: hit.chatId, title: hit.title, level: hit.level }
    } catch { /* 没有 aurabot 映射文件 = 共享主库 */ }
    return { ns: 'shared' }
  }

  const runScoped = (exec, fn) => {
    const sc = socialScope(exec && exec.agent && exec.agent.id)
    return withScope(sc.ns, () => {
      if (sc.chatId) {
        try {
          const info = join(dataDir, 'kb', 'chat.json')
          if (!existsSync(info)) writeJson(info, { chatId: sc.chatId, title: sc.title || '' })
          maybeImportDialogue(sc.chatId)
        } catch { /* 知识库初始化失败不影响工具 */ }
      }
      return fn()
    })
  }

  // 首次运行时把包内 seed 技能复制到用户数据目录（不覆盖已有）
  try {
    const seedDir = join(PLUGIN_DIR, 'skills')
    if (existsSync(seedDir)) {
      for (const entry of readdirSync(seedDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dst = join(skillsDir, entry.name)
        if (existsSync(dst)) continue
        ensureDir(dst)
        for (const file of readdirSync(join(seedDir, entry.name), { withFileTypes: true })) {
          if (file.isFile()) copyFileSync(join(seedDir, entry.name, file.name), join(dst, file.name))
        }
      }
    }
  } catch { /* seed 复制失败不影响使用 */ }

  // 运行态按会话隔离：宿主可能同时跑 GUI、QQ 私聊、QQ 群聊、子智能体
  const runtimes = new Map()
  const runtimeFor = key => {
    const k = key || 'host'
    let r = runtimes.get(k)
    if (!r) {
      r = { turnToolCalls: 0, recentCalls: [], lastSkillRecallAt: 0, lastToolCallAt: 0, inflight: new Map() }
      runtimes.set(k, r)
    }
    return r
  }

  const log = line => { try { appendFileSync(logPath, `${iso()} ${line}\n`) } catch { /* ignore */ } }

  // ---------- L1 技能 ----------
  const slugify = s => String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
  const skillDir = slug => join(skillsDir, slug)
  const skillFile = slug => join(skillDir(slug), 'SKILL.md')
  const readSkill = slug => {
    const f = skillFile(slug)
    if (!existsSync(f)) return undefined
    const parsed = parseSkill(readText(f, ''))
    return { slug, meta: parsed.meta, content: parsed.content, status: normalizeStatus(parsed.meta), mtime: statSync(f).mtimeMs, file: f }
  }
  const listSkills = (includeArchived = false) => {
    const out = []
    let names = []
    try { names = readdirSync(skillsDir) } catch { return out }
    for (const dirName of names) {
      const archived = dirName.endsWith('.archived')
      if (archived && !includeArchived) continue
      const slug = archived ? dirName.slice(0, -'.archived'.length) : dirName
      const s = readSkill(archived ? dirName : slug)
      if (!s) continue
      out.push({ ...s, slug, archived })
    }
    return out.sort((a, b) => b.mtime - a.mtime)
  }

  function writeSkill({ op, name, description, content, tags, status } = {}) {
    let slug = slugify(name)
    if (!slug) throw new Error('name is required')
    const existing = readSkill(slug)
    if (op === 'patch' && !existing) throw new Error(`skill "${slug}" not found; use create`)
    const prev = existing ? { meta: existing.meta, content: existing.content } : { meta: {}, content: '' }
    const meta = { ...prev.meta }
    if (description !== undefined && String(description).trim()) meta.description = String(description).trim()
    if (tags !== undefined) meta.tags = String(tags || '').trim()
    if (status !== undefined) meta.status = normalizeStatus({ status })
    else meta.status = normalizeStatus(prev.meta)
    if (!meta.status) meta.status = STATUS.draft
    meta.updated = day()
    if (!meta.created) meta.created = day()
    meta.version = String(Number(prev.meta.version || 0) + 1)
    const merged = op === 'patch' && prev.content && content !== undefined
      ? `${prev.content.trimEnd()}\n\n${String(content).trim()}\n`
      : (content !== undefined ? String(content) : prev.content)
    ensureDir(skillDir(slug))
    writeFileSync(skillFile(slug), renderSkill(meta, merged.slice(0, cfg.maxSkillChars)), 'utf8')
    return { slug, status: normalizeStatus(meta), path: skillFile(slug) }
  }

  function recordUsage(name, outcome = 'used', note = '') {
    const slug = slugify(name)
    const s = readSkill(slug)
    if (!s) throw new Error(`skill "${slug}" not found`)
    const stats = ledgerStats()
    const prev = stats.get(slug) || { uses: 0, success: 0, fail: 0, lastUsed: 0 }
    prev.uses += 1
    if (outcome === 'success') prev.success += 1
    else if (outcome === 'fail') prev.fail += 1
    prev.lastUsed = now()
    try { appendFileSync(ledgerPath, `${JSON.stringify({ at: prev.lastUsed, slug, outcome, note: String(note || '').slice(0, 200) })}\n`) } catch { /* ignore */ }

    const meta = { ...s.meta, status: normalizeStatus(s.meta) }
    if (outcome === 'success') {
      meta.successes = String(Number(meta.successes || 0) + 1)
      if (meta.status === STATUS.draft) meta.status = STATUS.active
      if (Number(meta.successes) >= 3 && meta.status !== STATUS.pinned) {
        queueReview('pin-skill', { name: slug }, `连续成功 ${meta.successes} 次，建议钉住`, true)
      }
    }
    meta.updated = day()
    writeFileSync(skillFile(slug), renderSkill(meta, s.content), 'utf8')
    return { slug, status: normalizeStatus(meta), successes: meta.successes || '0', stats: { uses: prev.uses, success: prev.success, fail: prev.fail } }
  }

  function ledgerStats() {
    const stats = new Map()
    const text = readText(ledgerPath, '')
    if (!text) return stats
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        const o = JSON.parse(line)
        const cur = stats.get(o.slug) || { uses: 0, success: 0, fail: 0, lastUsed: 0 }
        cur.uses += 1
        if (o.outcome === 'success') cur.success += 1
        else if (o.outcome === 'fail') cur.fail += 1
        cur.lastUsed = Math.max(cur.lastUsed, o.at || 0)
        stats.set(o.slug, cur)
      } catch { /* ignore */ }
    }
    return stats
  }

  const autoUsedAt = new Map()
  /** recall 命中即记 used（同一会话同一技能去重），避免技能永远停留在 draft。 */
  function autoRecordUsed(slug, sessionKey) {
    if (!slug) return
    const k = sessionKey || 'host'
    const mapKey = k + ':' + slug
    const last = autoUsedAt.get(mapKey) || 0
    if (now() - last < (Number(cfg.autoUsedCooldownMs) || 0)) return
    autoUsedAt.set(mapKey, now())
    try { appendFileSync(ledgerPath, JSON.stringify({ at: now(), slug, outcome: 'used', note: 'auto:recall' }) + '\n') } catch { /* ignore */ }
    try {
      const s = readSkill(slug)
      const uses = (ledgerStats().get(slug) || {}).uses || 0
      if (s && s.status === STATUS.draft && uses >= (Number(cfg.autoActivateAfterUses) || 3)) {
        writeFileSync(skillFile(slug), renderSkill({ ...s.meta, status: STATUS.active }, s.content), 'utf8')
        log(`auto-activate ${slug} uses=${uses}`)
      }
    } catch { /* ignore */ }
  }

  function recallSkills(query, k = cfg.maxRecall) {
    const qTokens = tokenize(query)
    const stats = ledgerStats()
    const ranked = []
    for (const s of listSkills(false)) {
      if (s.status === STATUS.archived) continue
      const desc = s.meta.description || ''
      const kw = scoreText(qTokens, `${desc} ${s.meta.tags || ''} ${s.content.slice(0, 800)}`)
      const st = stats.get(s.slug) || { uses: 0 }
      const uses = Math.min(1, st.uses / 10)
      const ageDays = (now() - s.mtime) / 86400000
      const recency = Math.max(0, 1 - ageDays / 90)
      const pinBonus = s.status === STATUS.pinned ? 0.1 : 0
      const score = 0.6 * kw + 0.2 * uses + 0.2 * recency + pinBonus
      if (kw <= 0) continue
      ranked.push({
        slug: s.slug,
        status: s.status,
        description: desc,
        score: Number(score.toFixed(3)),
        kw: Number(kw.toFixed(3)),
        uses: st.uses,
        excerpt: s.content.slice(0, 400),
      })
    }
    return ranked.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(Number(k) || cfg.maxRecall, 20)))
  }

  // ---------- L2 记忆 ----------
  const seen = new Set()
  try {
    if (existsSync(rawPath)) {
      for (const line of readText(rawPath, '').split('\n').filter(Boolean)) {
        try { const o = JSON.parse(line); if (o.h) seen.add(o.h) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  function noteMemory(text, scope = 'project', weight = 0.5, why = '') {
    const body = String(text || '').trim().slice(0, 2000)
    if (!body) throw new Error('text is required')
    const h = hash(body)
    if (seen.has(h)) return { ok: true, deduped: true, bytes: 0 }
    seen.add(h)
    const w = Math.max(0, Math.min(1, Number(weight) || 0.5))
    const line = JSON.stringify({ at: now(), scope, weight: w, h, text: body, why: String(why || '').slice(0, 300), hits: 0 })
    appendFileSync(rawPath, `${line}\n`)
    return { ok: true, deduped: false, bytes: Buffer.byteLength(line) + 1 }
  }

  /** 按"已消费字节"推进 offset：每次最多消费 maxNotesPerConsolidate 条完整行，绝不跳过。 */
  function consolidate() {
    const state = readJson(statePath, { offset: 0, runs: 0, lastRunAt: 0 })
    if (!existsSync(rawPath)) return { consumed: 0 }
    const buf = readFileSync(rawPath)
    const start = Number(state.offset) || 0
    if (buf.length <= start) return { consumed: 0 }
    const slice = buf.subarray(start).toString('utf8')
    const lines = slice.split('\n')
    const complete = (slice.endsWith('\n') ? lines.filter(Boolean) : lines.slice(0, -1).filter(Boolean))
    if (!complete.length) return { consumed: 0 }

    const batch = complete.slice(0, Math.max(1, cfg.maxNotesPerConsolidate))
    const consumedBytes = batch.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0)
    const items = batch.map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

    if (items.length) {
      const byDay = new Map()
      for (const item of items) {
        const d = day(item.at)
        if (!byDay.has(d)) byDay.set(d, [])
        byDay.get(d).push(`- (${item.scope},${item.weight ?? 0.5}) ${item.text}`)
      }
      const chunk = [...byDay.entries()].map(([d, list]) => `### ${d}\n${list.join('\n')}`).join('\n\n')
      const prev = readText(summaryPath, '# 记忆摘要\n')
      writeFileSync(summaryPath, `${prev.trimEnd()}\n\n${chunk}\n`, 'utf8')
    }

    state.offset = start + consumedBytes
    state.runs = (state.runs || 0) + 1
    state.lastRunAt = now()
    writeJson(statePath, state)
    if (items.length) log(`consolidate ${items.length}`)
    return { consumed: items.length }
  }

  function pinMemory(text) {
    const prev = readText(pinnedPath, '# 钉住的事实\n')
    writeFileSync(pinnedPath, `${prev.trimEnd()}\n- ${String(text).trim().slice(0, 500)}\n`, 'utf8')
    return { ok: true }
  }

  function searchMemory(query, scope) {
    const q = tokenize(query)
    const hits = []
    const hitsMap = readJson(hitsPath, {})
    const consider = (src, text, meta = {}) => {
      const sim = scoreText(q, text)
      if (sim <= 0) return
      const ageDays = meta.at ? (now() - meta.at) / 86400000 : 365
      const importance = meta.weight ?? 0.5
      const halfLife = 7 + importance * 60
      const decay = Math.pow(0.5, ageDays / halfLife)
      const reinforce = 1 + Math.min(1, (meta.hits || 0) / 5) * 0.5
      const s = sim * (0.5 + 0.5 * importance) * decay * reinforce
      hits.push({ src, score: Number(s.toFixed(3)), importance, ...meta, text: text.slice(0, 700) })
    }
    if (existsSync(pinnedPath)) consider('pinned', readText(pinnedPath, ''))
    if (existsSync(summaryPath)) for (const b of readText(summaryPath, '').split('\n\n')) consider('summary', b)
    if (existsSync(rawPath)) {
      for (const l of readText(rawPath, '').split('\n').filter(Boolean).slice(-3000)) {
        try {
          const o = JSON.parse(l)
          if (!scope || o.scope === scope) {
            consider('raw', o.text, {
              h: o.h, scope: o.scope, at: o.at, weight: o.weight, why: o.why,
              hits: (hitsMap[o.h] || 0) || (o.hits || 0),
            })
          }
        } catch { /* ignore */ }
      }
    }
    const top = hits.sort((a, b) => b.score - a.score).slice(0, cfg.maxRecall)
    // 强化：被检索到的 raw 记忆计数 +1（单独文件，保持 raw 只追加）
    let dirty = false
    const updated = top.map((hit) => {
      if (hit.src === 'raw' && hit.h) {
        hitsMap[hit.h] = (hitsMap[hit.h] || 0) + 1
        dirty = true
        const { h, ...rest } = hit
        return { ...rest, hits: hitsMap[hit.h] }
      }
      return hit
    })
    if (dirty) writeJson(hitsPath, hitsMap)
    return updated
  }

  // ---------- 知识库（每个陌生人 QQ 会话一份；主人可在 shared 会话按 chat 查询） ----------
  const kbImportAt = new Map()

  function chatlogDir() {
    return (cfg.aurabotChatlogDir && String(cfg.aurabotChatlogDir).trim())
      ? String(cfg.aurabotChatlogDir).trim()
      : join(dshHome, 'plugins-data', 'aurabot', 'chatlog')
  }

  function importDialogue(chatId) {
    if (!cfg.kbEnabled || !chatId) return { imported: 0 }
    const dir = chatlogDir()
    let files = []
    try { files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort() } catch { return { imported: 0 } }
    const state = readJson(kbState, { lastT: 0 })
    let added = 0
    let maxT = Number(state.lastT) || 0
    for (const f of files) {
      const text = readText(join(dir, f), '')
      if (!text) continue
      for (const line of text.split('\n')) {
        if (!line) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (String(o.chatId) !== String(chatId)) continue
        const t = Number(o.t) || 0
        if (t <= (Number(state.lastT) || 0)) continue
        appendFileSync(kbDialogue, JSON.stringify({ at: t, who: String(o.who || ''), uid: String(o.uid || ''), text: String(o.text || '').slice(0, 4000) }) + '\n')
        added += 1
        if (t > maxT) maxT = t
      }
    }
    if (added) writeJson(kbState, { lastT: maxT, updatedAt: now() })
    return { imported: added }
  }

  function maybeImportDialogue(chatId) {
    const last = kbImportAt.get(chatId) || 0
    if (now() - last < (Number(cfg.kbImportThrottleMs) || 0)) return
    kbImportAt.set(chatId, now())
    try { importDialogue(chatId) } catch { /* ignore */ }
  }

  function kbInfo() { return readJson(join(dataDir, 'kb', 'chat.json'), {}) }
  function currentChatId() { return String(kbInfo().chatId || '') }

  function kbChats() {
    const mapPath = (cfg.aurabotSessionsPath && String(cfg.aurabotSessionsPath).trim())
      ? String(cfg.aurabotSessionsPath).trim()
      : join(dshHome, 'plugins-data', 'aurabot', 'sessions.json')
    const parsed = readJson(mapPath, {})
    return Object.entries(parsed.chats || {}).map(([chatId, e]) => ({
      chatId: String(chatId),
      title: String((e && e.title) || ''),
      level: String((e && e.level) || 'social'),
      sessionId: String((e && e.sessionId) || ''),
    }))
  }

  function kbSearchLocal(query, k) {
    const q = tokenize(query)
    if (!q.size) return []
    const out = []
    for (const line of readText(kbDialogue, '').split('\n').filter(Boolean).slice(-4000)) {
      try {
        const o = JSON.parse(line)
        const s = scoreText(q, o.text)
        if (s > 0) out.push({ kind: 'dialogue', at: o.at, who: o.who, score: Number(s.toFixed(3)), text: String(o.text).slice(0, 400) })
      } catch { /* ignore */ }
    }
    for (const line of readText(kbIndex, '').split('\n').filter(Boolean)) {
      try {
        const o = JSON.parse(line)
        const s = scoreText(q, `${o.name || ''} ${o.note || ''} ${o.text || ''}`)
        if (s > 0) out.push({ kind: 'file', at: o.at, name: o.name, score: Number(s.toFixed(3)), size: o.size, note: o.note || '', excerpt: String(o.text || '').slice(0, 300), stored: o.stored })
      } catch { /* ignore */ }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(Number(k) || 10, 50)))
  }

  function ensureChatInfo(chatId) {
    if (!chatId) return
    try {
      if (currentChatId()) return
      const meta = kbChats().find(c => c.chatId === String(chatId))
      writeJson(join(dataDir, 'kb', 'chat.json'), { chatId: String(chatId), title: (meta && meta.title) || '' })
    } catch { /* ignore */ }
  }

  /** 好友消息里的 [文件 xxx] / [闪传文件：xxx] 记成待入库，并提醒取地址。 */
  function captureFileMentions(chatId, message, sessionKey) {
    if (!cfg.kbEnabled || !chatId || !message) return
    const blocks = Array.isArray(message.content) ? message.content : []
    const texts = []
    for (const b of blocks) {
      if (!b) continue
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
      else if (b.type === 'file' && (b.name || b.filename)) texts.push('[文件 ' + (b.name || b.filename) + ']')
    }
    if (!texts.length) return
    const names = new Set()
    for (const text of texts) {
      for (const m of text.matchAll(/\[文件\s+([^\]\n]+?)\]/g)) names.add(m[1].trim())
      for (const m of text.matchAll(/\[闪传文件[：:]\s*([^\]\n]+?)\]/g)) names.add(m[1].trim())
    }
    for (const name of names) {
      if (!name) continue
      try {
        appendFileSync(kbPending, JSON.stringify({ at: now(), chatId: String(chatId), name: String(name).slice(0, 200), status: 'pending' }) + '\n')
        setNudge(sessionKey, '好友发了文件「' + name + '」：用 qq_api_call（get_private_file_url / get_group_file_url）取下载地址后，kb_add_file 存进他的知识库。')
        log('pending file ' + chatId + ': ' + name)
      } catch { /* ignore */ }
    }
  }

  function pendingEntries() {
    const files = readText(kbIndex, '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const addedNames = new Set(files.map(f => String(f.name || '')))
    return readText(kbPending, '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      .filter(p => !addedNames.has(String(p.name || '')))
  }

  function kbSummary() {
    const info = kbInfo()
    const lines = readText(kbDialogue, '').split('\n').filter(Boolean).length
    const files = readText(kbIndex, '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const pending = pendingEntries()
    return {
      chat: info.chatId || 'shared',
      title: info.title || (info.chatId ? '' : '主库'),
      dialogueLines: lines,
      files: files.length,
      pendingFiles: pending.length,
      recentPending: pending.slice(-5).map(p => ({ at: p.at, name: p.name })),
      recentFiles: files.slice(-10).map(f => ({ at: f.at, name: f.name, size: f.size, note: f.note || '' })),
    }
  }

  async function fetchToBuffer(url) {
    const maxBytes = Math.max(1, Number(cfg.kbMaxFileMB) || 20) * 1024 * 1024
    const visit = (u, hops) => new Promise((resolve, reject) => {
      if (hops > 3) return reject(new Error('too many redirects'))
      let mod
      try { mod = new URL(u).protocol === 'http:' ? httpGet : httpsGet } catch { return reject(new Error('bad url')) }
      const req = mod(u, res => {
        const code = res.statusCode || 0
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume()
          return resolve(visit(new URL(res.headers.location, u).toString(), hops + 1))
        }
        if (code !== 200) { res.resume(); return reject(new Error(`HTTP ${code}`)) }
        const chunks = []
        let size = 0
        res.on('data', c => {
          size += c.length
          if (size > maxBytes) { req.destroy(new Error('too large')) } else chunks.push(c)
        })
        res.on('end', () => resolve(Buffer.concat(chunks)))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.setTimeout(30000, () => req.destroy(new Error('timeout')))
    })
    return visit(url, 0)
  }

  async function kbAddFile(src, note, root, chatId) {
    if (!cfg.kbEnabled) throw new Error('knowledge base disabled')
    const raw = String(src || '').trim()
    if (!raw) throw new Error('path is required')
    let buf
    let name
    if (/^https?:\/\//i.test(raw)) {
      buf = await fetchToBuffer(raw)
      try { name = decodeURIComponent(new URL(raw).pathname.split('/').filter(Boolean).pop() || 'download') } catch { name = 'download' }
    } else {
      if (!existsSync(raw)) throw new Error(`file not found: ${raw}`)
      buf = readFileSync(raw)
      name = basename(raw)
    }
    const maxBytes = Math.max(1, Number(cfg.kbMaxFileMB) || 20) * 1024 * 1024
    if (buf.length > maxBytes) throw new Error('file too large')
    const h = createHash('sha1').update(buf).digest('hex')
    const safe = String(name).replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 80) || 'file'
    if (chatId && !existsSync(join(root, 'kb', 'chat.json'))) {
      const meta = kbChats().find(c => c.chatId === String(chatId))
      writeJson(join(root, 'kb', 'chat.json'), { chatId: String(chatId), title: (meta && meta.title) || '' })
    }
    const filesDir = join(root, 'kb', 'files')
    ensureDir(filesDir)
    const stored = join(filesDir, `${h.slice(0, 12)}-${safe}`)
    writeFileSync(stored, buf)
    let text = ''
    if (/\.(txt|md|markdown|json|csv|tsv|log|yml|yaml)$/i.test(name) && buf.length <= (Number(cfg.kbTextExtractKB) || 512) * 1024) {
      text = buf.toString('utf8').slice(0, 20000)
    }
    appendFileSync(join(root, 'kb', 'files.jsonl'), JSON.stringify({ at: now(), name: String(name), size: buf.length, sha1: h, stored, note: String(note || '').slice(0, 300), text }) + '\n')
    return { name: String(name), size: buf.length, sha1: h, stored, note: String(note || ''), textChars: text.length }
  }

  // ---------- 全源对话档案：把本机所有 agent 的对话统一读进来，建一个可检索的体系 ----------
  const archiveRoot = join(sharedRoot, 'archive')
  ensureDir(archiveRoot)
  const archiveStatePath = join(archiveRoot, 'state.json')
  const archiveSources = {
    dsh: join(archiveRoot, 'dsh.jsonl'),
    'claude-code': join(archiveRoot, 'claude-code.jsonl'),
    codex: join(archiveRoot, 'codex.jsonl'),
  }
  const ARCHIVE_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  let archiveBusy = false

  function archiveState() { return readJson(archiveStatePath, { files: {}, totals: {}, lastSyncAt: 0 }) }
  function saveArchiveState(st) { writeJson(archiveStatePath, st) }

  function archiveAppend(st, src, entries) {
    if (!entries.length) return 0
    try { appendFileSync(archiveSources[src], entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8') } catch { return 0 }
    st.totals = st.totals || {}
    st.totals[src] = (Number(st.totals[src]) || 0) + entries.length
    return entries.length
  }

  function listFilesRecursive(dir, suffix, out = []) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) listFilesRecursive(p, suffix, out)
        else if (e.name.endsWith(suffix)) out.push(p)
      }
    } catch { /* ignore */ }
    return out
  }

  function archiveReadDelta(file, size, offset, prevMeta) {
    const fd = openSync(file, 'r')
    const buf = Buffer.alloc(size - offset)
    try { readSync(fd, buf, 0, buf.length, offset) } finally { closeSync(fd) }
    const text = buf.toString('utf8')
    const lastNl = text.lastIndexOf('\n')
    if (lastNl < 0) return { lines: [], consumed: 0, meta: prevMeta }
    const complete = text.slice(0, lastNl + 1)
    return { lines: complete.split('\n').filter(Boolean), consumed: Buffer.byteLength(complete, 'utf8'), meta: prevMeta }
  }

  const tick = () => new Promise(r => setImmediate(r))

  // ① DSH 自己的会话（session.v4.jsonl.zstd，多帧 zstd）—— 协作式 async：每处理一小批就让出事件循环
  async function syncDshArchive(st, deadline, full) {
    const root = (cfg.archiveDshDir && String(cfg.archiveDshDir).trim()) || join(dshHome, 'sessions')
    let added = 0
    let files = 0
    let incomplete = false
    let workspaces = []
    try { workspaces = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return { added, files, incomplete } }
    outerDsh:
    for (const w of workspaces) {
      let sessions = []
      try { sessions = readdirSync(join(root, w), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { continue }
      for (const s of sessions) {
        if (!full && Date.now() > deadline) { incomplete = true; break }
        const file = join(root, w, s, 'session.v4.jsonl.zstd')
        if (!existsSync(file)) continue
        files += 1
        const size = statSync(file).size
        const prev = st.files[file] || { offset: 0, lastSeq: -1, meta: {} }
        let offset = Number(prev.offset) || 0
        let lastSeq = typeof prev.lastSeq === 'number' ? prev.lastSeq : -1
        if (size < offset) { offset = 0; lastSeq = -1 }
        if (size <= offset) continue
        const fd = openSync(file, 'r')
        const buf = Buffer.alloc(size - offset)
        try { readSync(fd, buf, 0, buf.length, offset) } finally { closeSync(fd) }
        let meta = prev.meta || {}
        let frameOffset = offset
        let idx = 0
        let frames = 0
        const entries = []
        while (idx < buf.length - 4) {
          if (!full && Date.now() > deadline) { incomplete = true; break }
          if ((frames++ & 63) === 0) await tick()
          const hit = buf.indexOf(ARCHIVE_MAGIC, idx)
          if (hit < 0) break
          frameOffset = offset + hit
          idx = hit + 4
          let text = ''
          try { text = zstdDecompressSync(buf.subarray(hit)).toString('utf8') } catch { continue }
          for (const line of text.split('\n')) {
            if (!line) continue
            let e
            try { e = JSON.parse(line) } catch { continue }
            if (e.type === 'session') { meta = { session: e.id || s, cwd: e.cwd || '' }; continue }
            const seq = typeof e.seq === 'number' ? e.seq : -1
            if (seq >= 0 && seq <= lastSeq) continue
            let role = ''
            let textOut = ''
            if (e.type === 'user/message') {
              role = 'user'
              const c = e.data && e.data.content
              if (Array.isArray(c)) textOut = c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
              else if (typeof c === 'string') textOut = c
            } else if (e.type === 'assistant/message') {
              role = 'assistant'
              const c = e.data && e.data.message && e.data.message.content
              if (Array.isArray(c)) textOut = c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
            }
            if (role && textOut && textOut.trim()) {
              const trimmed = textOut.trim()
              if (role === 'user' && /^<system-reminder>/.test(trimmed)) { /* 跳过注入块 */ }
              else entries.push({ at: Number(e.time) || 0, src: 'dsh', session: meta.session || s, project: meta.cwd || w, role, text: trimmed.slice(0, 4000) })
            }
            if (seq > lastSeq) lastSeq = seq
          }
        }
        st.files[file] = { offset: frameOffset, lastSeq, meta, size }
        added += archiveAppend(st, 'dsh', entries)
        if (incomplete) break outerDsh
      }
    }
    return { added, files, incomplete }
  }

  // ② Claude Code（~/.claude/projects/<project>/<session>.jsonl）
  async function syncClaudeArchive(st, deadline, full) {
    const root = (cfg.archiveClaudeDir && String(cfg.archiveClaudeDir).trim()) || join(process.env.USERPROFILE || homedir(), '.claude', 'projects')
    let added = 0
    let files = 0
    let incomplete = false
    let projects = []
    try { projects = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return { added, files, incomplete } }
    outerClaude:
    for (const proj of projects) {
      let names = []
      try { names = readdirSync(join(root, proj)).filter(f => f.endsWith('.jsonl')) } catch { continue }
      for (const name of names) {
        if (!full && Date.now() > deadline) { incomplete = true; break }
        const file = join(root, proj, name)
        let size = 0
        try { size = statSync(file).size } catch { continue }
        files += 1
        const prev = st.files[file] || { offset: 0, meta: {} }
        let offset = Number(prev.offset) || 0
        if (size < offset) offset = 0
        if (size <= offset) continue
        const { lines, consumed } = archiveReadDelta(file, size, offset, prev.meta)
        if (!lines.length) continue
        let meta = prev.meta || {}
        const entries = []
        let processedBytes = 0
        let i = 0
        let stopNow = false
        for (; i < lines.length; i += 1) {
          if (!full && Date.now() > deadline) { incomplete = true; stopNow = true; break }
          if ((i & 63) === 0) await tick()
          const line = lines[i]
          processedBytes += Buffer.byteLength(line, 'utf8') + 1
          let o
          try { o = JSON.parse(line) } catch { continue }
          if (o.sessionId) meta = { ...meta, session: String(o.sessionId) }
          if (o.cwd) meta = { ...meta, cwd: String(o.cwd) }
          if (o.type !== 'user' && o.type !== 'assistant') continue
          if (o.isSidechain) continue
          const m = o.message
          let textOut = ''
          if (m && typeof m.content === 'string') textOut = m.content
          else if (m && Array.isArray(m.content)) textOut = m.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
          if (!textOut.trim()) continue
          entries.push({ at: Date.parse(o.timestamp) || Number(o.sentAtMs) || 0, src: 'claude-code', session: meta.session || name, project: meta.cwd || proj, role: o.type, text: textOut.trim().slice(0, 4000) })
        }
        const advance = stopNow ? processedBytes : consumed
        st.files[file] = { offset: offset + advance, meta, size }
        added += archiveAppend(st, 'claude-code', entries)
        if (stopNow) break outerClaude
      }
    }
    return { added, files, incomplete }
  }

  // ③ Codex（~/.codex/sessions/**/rollout-*.jsonl + archived_sessions）
  async function syncCodexArchive(st, deadline, full) {
    const userHome = process.env.USERPROFILE || homedir()
    const roots = []
    const customDir = cfg.archiveCodexDir && String(cfg.archiveCodexDir).trim()
    if (customDir) roots.push(customDir)
    else { roots.push(join(userHome, '.codex', 'sessions')); roots.push(join(userHome, '.codex', 'archived_sessions')) }
    const filesList = []
    for (const r of roots) listFilesRecursive(r, '.jsonl', filesList)
    let added = 0
    let files = 0
    let incomplete = false
    outerCodex:
    for (const file of filesList) {
      if (!full && Date.now() > deadline) { incomplete = true; break }
      let size = 0
      try { size = statSync(file).size } catch { continue }
      files += 1
      const prev = st.files[file] || { offset: 0, meta: {} }
      let offset = Number(prev.offset) || 0
      if (size < offset) offset = 0
      if (size <= offset) continue
      const { lines, consumed } = archiveReadDelta(file, size, offset, prev.meta)
      if (!lines.length) continue
      let meta = prev.meta || {}
      const entries = []
      let processedBytes = 0
      let stopNow = false
      for (let i = 0; i < lines.length; i += 1) {
        if (!full && Date.now() > deadline) { incomplete = true; stopNow = true; break }
        if ((i & 63) === 0) await tick()
        const line = lines[i]
        processedBytes += Buffer.byteLength(line, 'utf8') + 1
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (o.type === 'session_meta' && o.payload) {
          meta = { session: String(o.payload.id || o.payload.session_id || meta.session || ''), cwd: String(o.payload.cwd || meta.cwd || '') }
          continue
        }
        if (o.type !== 'response_item' || !o.payload || o.payload.type !== 'message') continue
        const role = o.payload.role
        if (role !== 'user' && role !== 'assistant') continue
        const content = o.payload.content
        let textOut = ''
        if (Array.isArray(content)) textOut = content.filter(b => b && typeof b.text === 'string' && ['input_text', 'output_text', 'text'].includes(b.type)).map(b => b.text).join('\n')
        else if (typeof content === 'string') textOut = content
        if (!textOut.trim()) continue
        if (role === 'user' && /^\s*<(environment_context|app-context|user_instructions)/.test(textOut)) continue
        entries.push({ at: Date.parse(o.timestamp) || 0, src: 'codex', session: meta.session || basename(file), project: meta.cwd || '', role, text: textOut.trim().slice(0, 4000) })
      }
      const advance = stopNow ? processedBytes : consumed
      st.files[file] = { offset: offset + advance, meta, size }
      added += archiveAppend(st, 'codex', entries)
      if (stopNow) break outerCodex
    }
    return { added, files, incomplete }
  }

  async function syncArchive(opts = {}) {
    if (!cfg.archiveEnabled) return { ok: false, reason: 'archive disabled' }
    if (archiveBusy) return { ok: false, reason: 'busy' }
    archiveBusy = true
    try {
      const full = Boolean(opts.full)
      const maxMs = Math.max(200, Math.min(Number(opts.maxMs) || 3000, 60000))
      const deadline = Date.now() + maxMs
      const st = archiveState()
      const result = {}
      let incomplete = false
      for (const [name, fn] of [['claude-code', syncClaudeArchive], ['codex', syncCodexArchive], ['dsh', syncDshArchive]]) {
        if (!full && Date.now() > deadline) { incomplete = true; break }
        await tick()
        const res = await fn(st, deadline, full)
        result[name] = { added: res.added, files: res.files }
        if (res.incomplete) incomplete = true
        saveArchiveState(st)
      }
      st.lastSyncAt = now()
      saveArchiveState(st)
      return { ok: true, incomplete, sources: result, lastSyncAt: st.lastSyncAt }
    } finally { archiveBusy = false }
  }

  function archiveSearch(query, opts = {}) {
    const q = tokenize(query)
    if (!q.size) return []
    const k = Math.max(1, Math.min(Number(opts.k) || 10, 50))
    const since = opts.sinceDays ? now() - Number(opts.sinceDays) * 86400000 : 0
    const wanted = opts.source ? [String(opts.source)] : Object.keys(archiveSources)
    const window = Math.max(1000, Number(cfg.archiveSearchWindow) || 30000)
    const out = []
    for (const src of wanted) {
      const file = archiveSources[src]
      if (!file || !existsSync(file)) continue
      let lines = []
      try { lines = readText(file, '').split('\n') } catch { continue }
      const start = Math.max(0, lines.length - 1 - window)
      for (let i = start; i < lines.length; i += 1) {
        const l = lines[i]
        if (!l) continue
        let o
        try { o = JSON.parse(l) } catch { continue }
        if (since && (o.at || 0) < since) continue
        const s = scoreText(q, String(o.text || ''))
        if (s <= 0) continue
        out.push({ kind: 'archive', src: o.src || src, score: Number(s.toFixed(3)), at: o.at || 0, session: o.session || '', project: o.project || '', role: o.role || '', text: String(o.text || '').slice(0, 400) })
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, k)
  }

  function archiveSummary() {
    const st = archiveState()
    const sources = {}
    for (const src of Object.keys(archiveSources)) {
      const file = archiveSources[src]
      sources[src] = { messages: (st.totals && Number(st.totals[src])) || 0, bytes: existsSync(file) ? statSync(file).size : 0 }
    }
    return { enabled: Boolean(cfg.archiveEnabled), lastSyncAt: st.lastSyncAt || 0, sources }
  }

  // ---------- 人脑层：日志 / 复核队列 ----------
  function journal(entry, mood = '') {
    const body = String(entry || '').trim()
    if (!body) throw new Error('entry is required')
    const prev = readText(journalPath, '# 工作日志（第一人称，写给以后的自己）\n')
    const line = `\n## ${iso()}\n${mood ? `> 状态：${mood}\n\n` : ''}${body}\n`
    writeFileSync(journalPath, `${prev.trimEnd()}\n${line}`, 'utf8')
    return { ok: true, chars: body.length }
  }

  /** 入队去重：同 kind+name 只保留一条（避免每次 tick 重复塞队列）。 */
  function queueReview(kind, payload, reason, quiet = false) {
    const q = readJson(reviewPath, [])
    const key = `${kind}:${(payload && (payload.name || payload.slug)) || ''}`
    const exists = q.some(item => `${item.kind}:${(item.payload && (item.payload.name || item.payload.slug)) || ''}` === key)
    if (exists) return { ok: true, pending: q.length, deduped: true }
    q.push({ at: now(), kind, payload, reason: String(reason || '') })
    const stored = q.slice(-200)
    writeJson(reviewPath, stored)
    if (!quiet) log(`review queued ${kind} ${payload && (payload.name || payload.slug) || ''}`)
    return { ok: true, pending: stored.length }
  }

  function listReview() { return readJson(reviewPath, []) }

  function resolveReview(index, decision) {
    const q = readJson(reviewPath, [])
    const item = q[index]
    if (!item) throw new Error('no such review item')
    if (decision !== 'approve' && decision !== 'reject') throw new Error('decision must be approve|reject')
    q.splice(index, 1)
    writeJson(reviewPath, q)
    if (decision === 'approve') {
      if (item.kind === 'pin-skill') writeSkill({ op: 'patch', name: item.payload.name, status: STATUS.pinned })
      if (item.kind === 'archive-skill') {
        try { renameSync(skillDir(item.payload.name), `${skillDir(item.payload.name)}.archived`) } catch { /* ignore */ }
      }
    }
    return { ok: true, decision, remaining: q.length }
  }

  // ---------- L3 事件层（真实 DSH 事件，状态按会话隔离） ----------
  function readNudges() {
    const all = readJson(nudgePath, {})
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {}
  }

  function setNudge(key, text) {
    try {
      const all = readNudges()
      all[key || 'host'] = { at: now(), text: String(text).slice(0, 500) }
      writeJson(nudgePath, all)
    } catch { /* ignore */ }
  }

  function clearNudge(key) {
    try {
      const all = readNudges()
      const k = key || 'host'
      if (all[k]) { delete all[k]; writeJson(nudgePath, all) }
    } catch { /* ignore */ }
  }

  function handleToolCall(data, key) {
    const r = runtimeFor(key)
    r.turnToolCalls += 1
    r.lastToolCallAt = now()
    const name = String(data && data.name || '')
    const args = String(data && data.arguments || '')
    const sig = `${name}:${hash(args)}`
    r.recentCalls.push(sig)
    if (r.recentCalls.length > 30) r.recentCalls.shift()
    r.inflight.set(String(data && data.callId || ''), { name, at: now() })
    const repeats = r.recentCalls.filter(k => k === sig).length
    if (repeats >= cfg.loopRepeatThreshold) {
      log(`loop suspected on ${name} x${repeats} [${key || 'host'}]`)
      setNudge(key, `检测到同一调用（${name}）连续重复 ${repeats} 次：先停下，换策略或向人确认，不要继续原样重试。`)
    }
  }

  function handleToolResult(data, key) {
    const r = runtimeFor(key)
    const msg = (data && data.message) || {}
    const callId = String(msg.toolCallId || '')
    const start = r.inflight.get(callId)
    r.inflight.delete(callId)
    const name = start ? start.name : ''
    const elapsed = start ? now() - start.at : 0
    const ok = msg.isError !== true
    if (elapsed > cfg.longCallMs) {
      log(`slow tool ${name} ${Math.round(elapsed / 1000)}s [${key || 'host'}]`)
      setNudge(key, `刚才的 ${name} 调用耗时 ${Math.round(elapsed / 1000)} 秒：这类操作适合写成脚本/后台任务，下次先拆开。`)
    }
    return { name, ok, elapsed }
  }

  function recentSkillNames(limit = 2) {
    try {
      return listSkills(false)
        .filter(s => s.status !== STATUS.archived)
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)
        .map(s => s.slug)
    } catch { return [] }
  }

  function nudgeFresh(key) {
    const n = readNudges()[key || 'host']
    return Boolean(n && n.at && now() - n.at < (Number(cfg.nudgeCooldownMinutes) || 0) * 60000)
  }

  function handleTurnEnd(data, key) {
    const r = runtimeFor(key)
    const reason = data && data.reason
    const kind = typeof reason === 'string' ? reason : (reason && reason.kind)
    const success = !reason || kind === undefined || kind === 'completed'
    const calls = r.turnToolCalls
    const usedSkill = r.lastSkillRecallAt > 0
    if (success && calls >= cfg.nudgeAfterToolCalls && !usedSkill) {
      if (nudgeFresh(key)) {
        log(`nudge suppressed (cooldown) calls=${calls} [${key || 'host'}]`)
      } else {
        const names = recentSkillNames(2)
        const hint = names.length ? `现有技能：${names.join('、')}——先 skill_recall 看是否相关；` : ''
        setNudge(key, hint + '这轮步骤不少且没用到既有技能：如果有可复用流程，用 skill_manage create 记下来（description 写清"什么时候该用它"）；如果是新坑，patch 进已有技能。')
        log(`nudge turn calls=${calls} [${key || 'host'}]`)
      }
    }
    if (success && calls > 0 && !usedSkill && calls < cfg.nudgeAfterToolCalls) {
      log(`turn end calls=${calls} (below nudge threshold) [${key || 'host'}]`)
    }
    r.turnToolCalls = 0
    r.recentCalls = []
    r.lastSkillRecallAt = 0
    r.inflight.clear()
    runtimes.delete(key || 'host')
  }

  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || typeof event.type !== 'string') return
        const key = String((session && session.id) || 'host')
        if (event.type === 'tool/call') handleToolCall(event.data, key)
        else if (event.type === 'tool/result') handleToolResult(event.data, key)
        else if (event.type === 'user/message') {
          const sc = socialScope(key)
          if (sc.chatId) {
            withScope('chat-' + safeNs(sc.chatId), () => {
              ensureChatInfo(sc.chatId)
              captureFileMentions(sc.chatId, event.data, key)
            })
          }
        }
        else if (event.type === 'turn/end') {
          handleTurnEnd(event.data, key)
          const sc = socialScope(key)
          if (sc.chatId) {
            withScope('chat-' + safeNs(sc.chatId), () => {
              ensureChatInfo(sc.chatId)
              maybeImportDialogue(sc.chatId)
              try {
                const pending = pendingEntries()
                if (pending.length) {
                  const names = pending.slice(0, 3).map(p => p.name).join('、')
                  const reminder = '还有待入库文件：' + names + '；用 qq_api_call 取下载地址后 kb_add_file 存进他的知识库。'
                  const existing = readNudges()[key]
                  if (!existing || existing.text !== reminder || now() - (existing.at || 0) > 3600000) setNudge(key, reminder)
                }
              } catch { /* ignore */ }
            })
          }
        }
      } catch (error) { log(`event ${event && event.type}: ${error instanceof Error ? error.message : String(error)}`) }
    })
  } catch (error) {
    log(`session/event subscribe failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ---------- Router：把 nudge / 使用指引注入模型上下文 ----------
  function nudgeText() {
    const all = readNudges()
    const fresh = Object.values(all)
      .filter(n => n && typeof n === 'object' && n.text && now() - (n.at || 0) <= cfg.nudgeTtlMinutes * 60000)
      .sort((a, b) => (b.at || 0) - (a.at || 0))[0]
    return fresh ? `\n\n[SelfEvo 提示] ${fresh.text}` : ''
  }

  try {
    const sp = ctx.get('systemPrompt')
    if (sp && typeof sp.section === 'function') {
      ctx.effect(() => sp.section({ name: 'selfevo', order: 860, text: GUIDANCE }))
    }
    if (sp && typeof sp.context === 'function') {
      ctx.effect(() => sp.context({
        name: 'selfevo.dynamic',
        order: 861,
        text: () => {
          const nudge = nudgeText()
          let count = 0
          try { count = readdirSync(skillsDir).filter(n => !n.endsWith('.archived')).length } catch { /* ignore */ }
          const head = count > 0 ? `[SelfEvo] 技能库现有 ${count} 个技能。` : ''
          return `${head}${nudge}`.trim()
        },
      }))
    }
  } catch (error) {
    log(`systemPrompt register failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // ---------- L4 Watchdog ----------
  function migrateLifecycle() {
    const moved = []
    const usage = ledgerStats()
    for (const s of listSkills(false)) {
      if (s.status === STATUS.pinned || s.status === STATUS.archived) continue
      const lastUsed = (usage.get(s.slug) || {}).lastUsed || 0
      const age = (now() - Math.max(s.mtime, lastUsed)) / 86400000
      if (age >= cfg.archiveAfterDays) {
        const r = queueReview('archive-skill', { name: s.slug }, `${cfg.archiveAfterDays} 天未更新，建议归档`)
        if (!r.deduped) moved.push(`${s.slug}→queued-for-archive`)
      } else if (age >= cfg.staleAfterDays && s.status !== STATUS.stale) {
        const full = readSkill(s.slug)
        if (!full) continue
        writeFileSync(skillFile(s.slug), renderSkill({ ...full.meta, status: STATUS.stale }, full.content), 'utf8')
        moved.push(`${s.slug}→stale`)
      }
    }
    return moved
  }

  function healthReport() {
    const skills = listSkills(true)
    const stats = ledgerStats()
    const byStatus = {}
    for (const s of skills) byStatus[s.status] = (byStatus[s.status] || 0) + 1
    return {
      generatedAt: iso(),
      dataDir,
      skills: skills.length,
      byStatus,
      topUsed: [...stats.entries()].sort((a, b) => b[1].uses - a[1].uses).slice(0, 5).map(([k, v]) => ({ skill: k, ...v })),
      memory: {
        rawLines: existsSync(rawPath) ? readText(rawPath, '').split('\n').filter(Boolean).length : 0,
        summaryLines: existsSync(summaryPath) ? readText(summaryPath, '').split('\n').length : 0,
        pinned: existsSync(pinnedPath) ? readText(pinnedPath, '').split('\n').filter(l => l.startsWith('- ')).length : 0,
      },
      pendingReviews: listReview().length,
      lastNudgeAt: Math.max(0, ...Object.values(readNudges()).map(n => (n && typeof n === 'object' && n.at) || 0)),
    }
  }

  function writeDailyReport(report) {
    if (!cfg.dailyReport) return ''
    try {
      const file = join(reportsDir, `${day()}.md`)
      const md = [
        `# SelfEvo 体检 ${day()}`,
        '',
        `- 技能总数：${report.skills}（${Object.entries(report.byStatus).map(([k, v]) => `${k} ${v}`).join(' / ') || '无'}）`,
        `- 记忆：raw ${report.memory.rawLines} 行 / summary ${report.memory.summaryLines} 行 / pinned ${report.memory.pinned} 条`,
        `- 待复核：${report.pendingReviews}`,
        `- 最近 nudge：${report.lastNudgeAt ? iso(report.lastNudgeAt) : '无'}`,
        '',
        '## 使用最多的技能',
        ...(report.topUsed.length ? report.topUsed.map(t => `- ${t.skill}：uses ${t.uses} / success ${t.success} / fail ${t.fail}`) : ['- 暂无']),
      ].join('\n')
      writeFileSync(file, `${md}\n`, 'utf8')
      // 清理过期报告
      try {
        const keep = Math.max(1, cfg.reportKeepDays)
        const files = readdirSync(reportsDir).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
        for (const old of files.slice(0, Math.max(0, files.length - keep))) {
          try { unlinkSync(join(reportsDir, old)) } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      return file
    } catch { return '' }
  }

  function tickOne(force = false) {
    const state = readJson(statePath, {})
    const idleMs = now() - (state.lastRunAt || 0)
    if (!force && idleMs < cfg.idleMinutes * 60000) return { skipped: true, idleMinutes: Math.round(idleMs / 60000) }
    try { const info = kbInfo(); if (info.chatId) importDialogue(info.chatId) } catch { /* ignore */ }
    const mem = consolidate()
    const moved = migrateLifecycle()
    const report = healthReport()
    const reportFile = writeDailyReport(report)
    return { ...mem, moved, report, reportFile }
  }

  function allRoots() {
    const roots = [sharedRoot]
    try {
      for (const d of readdirSync(scopesRoot, { withFileTypes: true })) if (d.isDirectory()) roots.push(join(scopesRoot, d.name))
    } catch { /* 还没有独立库 */ }
    return roots
  }

  function curatorTick(force = false) {
    const roots = allRoots()
    const results = roots.map(root => withScope(root, () => tickOne(force)))
    if (roots.length === 1) return results[0]
    return { ...results[0], scopes: roots.map((root, i) => ({ root, ...results[i] })) }
  }

  let timer
  try {
    timer = setInterval(() => { try { curatorTick() } catch (e) { log(`curator error: ${e instanceof Error ? e.message : String(e)}`) } }, 30 * 60000)
    if (typeof timer.unref === 'function') timer.unref()
    ctx.effect(() => () => { try { clearInterval(timer) } catch { /* ignore */ } })
  } catch { /* timer unavailable */ }

  try {
    if (cfg.archiveEnabled && cfg.archiveAutoSync) {
      let archiveTimer = null
      const kick = setTimeout(() => { syncArchive({ maxMs: Number(cfg.archiveSyncBudgetMs) || 800 }).catch(() => {}) }, 4000)
      if (typeof kick.unref === 'function') kick.unref()
      archiveTimer = setInterval(() => { syncArchive({ maxMs: Number(cfg.archiveSyncBudgetMs) || 800 }).catch(() => {}) }, Math.max(2000, Number(cfg.archiveSyncIntervalMs) || 20000))
      if (typeof archiveTimer.unref === 'function') archiveTimer.unref()
      ctx.effect(() => () => { try { clearTimeout(kick); clearInterval(archiveTimer) } catch { /* ignore */ } })
    }
  } catch { /* ignore */ }

  // ---------- 工具注册 ----------
  const objectSchema = { type: 'object', properties: {}, additionalProperties: true }
  const out = v => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }]
  const disposers = []
  const tools = ctx.get('tools')

  if (tools && typeof tools.register === 'function') {
    const register = def => { try { disposers.push(tools.register(def)) } catch (e) { log(`register ${def.name}: ${e instanceof Error ? e.message : String(e)}`) } }

    register({
      name: 'skill_manage',
      description: '自进化技能库：create 新建、patch 追加经验、list 列出、pin 提请钉住（需人 approve）、feedback 记录使用结果（success 会推进状态）。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['create', 'patch', 'list', 'pin', 'feedback'] },
          name: { type: 'string' },
          description: { type: 'string', description: '什么时候该用（检索键）' },
          content: { type: 'string', description: '步骤 / 坑 / 示例' },
          tags: { type: 'string', description: '逗号分隔标签' },
          outcome: { type: 'string', enum: ['success', 'fail', 'used'] },
          note: { type: 'string' },
        },
        required: ['op'],
        additionalProperties: false,
      },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        clearNudge(exec && exec.agent && exec.agent.id)
        return runScoped(exec, () => {
          if (a.op === 'list') return { skills: listSkills(true).map(s => ({ slug: s.slug, status: s.status, description: s.meta?.description || '', updated: s.meta?.updated || '' })) }
          if (a.op === 'create' || a.op === 'patch') return writeSkill(a)
          if (a.op === 'pin') return queueReview('pin-skill', { name: slugify(a.name) }, a.note || '模型建议钉住，等人确认')
          if (a.op === 'feedback') return recordUsage(a.name, a.outcome || 'used', a.note || '')
          throw new Error(`unknown op ${a.op}`)
        })
      },
    })

    register({
      name: 'skill_recall',
      description: '按任务检索技能（关键词 0.6 + 使用频率 0.2 + 新近度 0.2 打分），返回 top-k。复杂任务开始前先调。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'number' } }, required: ['query'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        const key = exec && exec.agent && exec.agent.id
        return runScoped(exec, () => {
          const matches = recallSkills(String(a.query || ''), a.k || cfg.maxRecall)
          if (matches.length) {
            runtimeFor(key).lastSkillRecallAt = now()
            clearNudge(key)
            for (const m of matches.slice(0, 3)) autoRecordUsed(m.slug, key)
          }
          return { matches }
        })
      },
    })

    register({
      name: 'memory_note',
      description: '追加一条长期事实（原始层，去重，带 scope/weight），后台会压成摘要。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          scope: { type: 'string', enum: ['project', 'global', 'user'] },
          weight: { type: 'number', description: '0~1，越重要越接近 1' },
          why: { type: 'string', description: '为什么值得记（给未来的自己看）' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) { return runScoped(exec, () => noteMemory(a.text, a.scope || 'project', a.weight ?? 0.5, a.why || '')) },
    })

    register({
      name: 'memory_search',
      description: '在钉住事实 / 摘要 / 原始记忆里检索（可限定 scope）。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, scope: { type: 'string' } }, required: ['query'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) { return runScoped(exec, () => ({ hits: searchMemory(String(a.query || ''), a.scope) })) },
    })

    register({
      name: 'journal',
      description: '写第一人称工作日志：为什么这么做、哪里别扭、下次怎么省事（和技能互补，技能记"怎么做"，日志记"当时怎么想"）。',
      parameters: { type: 'object', properties: { entry: { type: 'string' }, mood: { type: 'string' } }, required: ['entry'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) { return runScoped(exec, () => journal(a.entry, a.mood || '')) },
    })

    register({
      name: 'review_queue',
      description: '人工复核队列：list 查看待办，approve/reject 处理（钉住、归档只有 approve 才生效）。',
      parameters: { type: 'object', properties: { op: { type: 'string', enum: ['list', 'approve', 'reject'] }, index: { type: 'number' } }, required: ['op'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          if (a.op === 'list') return { items: listReview() }
          return resolveReview(Number(a.index), a.op === 'approve' ? 'approve' : 'reject')
        })
      },
    })

    register({
      name: 'selfevo_maintain',
      description: '手动跑一次维护：压缩记忆、生命周期迁移、生成体检报告（默认强制，不等空闲）。',
      parameters: { type: 'object', properties: { force: { type: 'boolean' } }, additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a) { const tick = curatorTick(a.force !== false); const report = withScope('shared', () => healthReport()); return { tick, report } },
    })

    register({
      name: 'kb_search',
      description: '检索知识库：对话存档 + 文件（文件名/备注/文本内容）。陌生人会话只能查自己的库；主库会话可用 chat 指定某个 QQ 好友。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, chat: { type: 'string', description: 'chatId，如 private:4797781；仅主库会话有效' }, k: { type: 'number' }, archive: { type: 'boolean', description: 'true=在主库会话里搜全源对话档案（DSH/Claude Code/Codex），仅主人可用' }, source: { type: 'string', enum: ['dsh', 'claude-code', 'codex'], description: '配合 archive 使用，限定来源' }, sinceDays: { type: 'number', description: '配合 archive：只看最近 N 天' } }, required: ['query'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          const own = currentChatId()
          const wanted = own ? '' : String(a.chat || '').trim()
          if (a.archive && !own && !wanted) {
            return { hits: archiveSearch(String(a.query || ''), { k: a.k, source: a.source, sinceDays: a.sinceDays }), archive: true }
          }
          const run = () => {
            if (!own && wanted) { ensureChatInfo(wanted); importDialogue(wanted) }
            return { hits: kbSearchLocal(String(a.query || ''), a.k) }
          }
          return wanted ? withScope('chat-' + safeNs(wanted), run) : run()
        })
      },
    })

    register({
      name: 'kb_list',
      description: '查看知识库概况（对话条数、文件数、最近文件、全源档案统计）。主库会话可列出所有 QQ 好友/群；用 chat 只看某一个。',
      parameters: { type: 'object', properties: { chat: { type: 'string' } }, additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          const own = currentChatId()
          if (own) return { scope: kbSummary() }
          const wanted = String(a.chat || '').trim()
          if (wanted) return { scope: withScope('chat-' + safeNs(wanted), () => { ensureChatInfo(wanted); importDialogue(wanted); return kbSummary() }) }
          return { scope: kbSummary(), chats: kbChats(), archive: archiveSummary() }
        })
      },
    })

    register({
      name: 'kb_add_file',
      description: '把好友发来的文件存进他的知识库（本机路径或 http/https 地址）。陌生人会话自动存进自己的库；主库会话可用 chat 指定。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '本机绝对路径或下载地址' }, note: { type: 'string' }, chat: { type: 'string' } }, required: ['path'], additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          const own = currentChatId()
          const wanted = own ? '' : String(a.chat || '').trim()
          const root = wanted ? scopeRootFor('chat-' + safeNs(wanted)) : dataDir
          return kbAddFile(a.path, a.note || '', root, wanted)
        })
      },
    })

    register({
      name: 'kb_ingest',
      description: '把 aurabot 聊天记录里该好友的对话增量导入知识库（通常自动发生，这里可手动强制）。',
      parameters: { type: 'object', properties: { chat: { type: 'string' } }, additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          const own = currentChatId()
          if (own) return importDialogue(own)
          const wanted = String(a.chat || '').trim()
          if (!wanted) return { imported: 0, reason: 'not a QQ chat scope; specify chat' }
          return withScope('chat-' + safeNs(wanted), () => { ensureChatInfo(wanted); return importDialogue(wanted) })
        })
      },
    })

    register({
      name: 'kb_sync',
      description: '增量扫描本机各 agent 的对话（DSH 会话、Claude Code、Codex）写进全源对话档案，供 kb_search(archive=true) 检索。仅主人可用。',
      parameters: { type: 'object', properties: { full: { type: 'boolean', description: 'true=一直跑到追平（可能较慢）' }, maxMs: { type: 'number', description: '本次最多用时（毫秒），默认 5000' } }, additionalProperties: false },
      output: { schema: objectSchema, render: (_a, v) => out(v) },
      async execute(a, exec) {
        return runScoped(exec, () => {
          if (currentChatId()) throw new Error('kb_sync is owner-only (shared scope)')
          return syncArchive({ full: a.full === true, maxMs: Number(a.maxMs) || 5000 })
        })
      },
    })

    ctx.effect(() => () => { for (const d of disposers) { try { d() } catch { /* gone */ } } })
  } else {
    log('tools service unavailable')
  }

  return {
    name, dataDir, skillsDir,
    handleToolCall, handleToolResult, handleTurnEnd,
    curatorTick, healthReport, recallSkills, noteMemory,
  }
}
