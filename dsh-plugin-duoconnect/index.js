/**
 * dsh-plugin-duoconnect — DSH 与其它 agent 的双向桥。
 *
 * 入站：在 127.0.0.1 上开一个带令牌的 MCP 服务端（HTTP Streamable + /rpc JSON），
 * 外部 agent 通过它把任务派给 DSH：新建/复用会话 → 发 prompt → 等回合结束 → 返回文本。
 *
 * 出站：给 DSH 注册工具（duoconnect_agents / duoconnect_call / duoconnect_endpoint），
 * 让模型把任务交给配置好的外部 CLI（claude / codex / gemini / 自定义命令）并拿回输出。
 *
 * 只依赖 Node 内置模块；DSH 服务全部用 ctx.get(...) 软取，拿不到时降级而不是让插件加载失败。
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-plugin-duoconnect'
export const inject = ['tools']

const VERSION = '0.1.2'
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const MAX_BODY_BYTES = 4 * 1024 * 1024

const DEFAULTS = {
  inbound: {
    host: '127.0.0.1',
    port: 47821,
    waitTimeoutMs: 600_000,
    maxOutputChars: 60_000,
    defaultCwd: '',
    // 复用旧会话前把权限预设对齐到哪个值：'default' = DSH 当前默认预设（通常是 danger-full-access）；
    // 也可写具体预设名；'keep' = 不改（旧会话的 workspace-write+ask 可能卡审批）。
    reusePermissionPreset: 'default',
  },
  outbound: {
    agents: [],
    defaultTimeoutMs: 600_000,
    maxOutputChars: 200_000,
  },
}

/** DSH home (`DSH_HOME` or `~/.dsh`). */
function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), '.dsh')
}

/** This plugin's state directory. */
function stateDir() {
  return join(dshHome(), 'duoconnect')
}

/** Path of the connection state file external agents read. */
function stateFile() {
  return join(stateDir(), 'state.json')
}

/** Copy of the stdio bridge, published next to the state file. */
function bridgePath() {
  return join(stateDir(), 'duoconnect-mcp.mjs')
}

/** Deep-merge plain objects, later values win. */
function merge(base, patch) {
  const out = { ...base }
  for (const [key, value] of Object.entries(patch || {})) {
    const current = out[key]
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      && current && typeof current === 'object' && !Array.isArray(current)
      ? merge(current, value)
      : value
  }
  return out
}

/** Truncate a string with an explicit marker. */
function truncate(text, max) {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]`
}

/** Resolve one command through PATH + PATHEXT on Windows (npm CLIs are .cmd shims). */
function resolveExecutable(command) {
  if (process.platform !== 'win32') return command
  if (!command || /[\\/]/.test(command)) return command
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const dirs = (process.env.PATH || '').split(';').filter(Boolean)
  const lower = command.toLowerCase()
  const hasExt = exts.some(ext => lower.endsWith(ext.toLowerCase()))
  for (const dir of dirs) {
    if (hasExt) {
      const direct = join(dir, command)
      if (existsSync(direct)) return direct
      continue
    }
    for (const ext of exts) {
      const candidate = join(dir, command + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return command
}

/** Quote one static Windows command-line argument for cmd.exe. */
function quoteWinArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

/** Expand the placeholders npm/cmd shims use inside their quoted paths. */
function expandShimPath(value, shimDir) {
  return value
    .split('%~dp0').join(`${shimDir}\\`)
    .split('%dp0%').join(`${shimDir}\\`)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => process.env[name] || '')
    .trim()
}

/**
 * Parse a Windows .cmd/.bat shim into its real executable + script, so an npm CLI
 * can be spawned directly (no shell, no quoting of model-provided text).
 * @returns {{ command: string, args: string[] } | undefined}
 */
function parseWindowsShim(shimPath) {
  if (!existsSync(shimPath)) return undefined
  try {
    const text = readFileSync(shimPath, 'utf8')
    const shimDir = dirname(shimPath)
    const quoted = []
    for (const match of text.matchAll(/"([^"\r\n]+)"/g)) {
      const candidate = expandShimPath(match[1], shimDir)
      if (candidate && !candidate.includes('%')) quoted.push(candidate)
    }
    const script = quoted.find(p => /\.(mjs|cjs|js)$/i.test(p) && existsSync(p))
      || quoted.find(p => /\.(mjs|cjs|js)$/i.test(p))
    const exe = quoted.find(p => /\.exe$/i.test(p))
    if (script) {
      const runner = exe && existsSync(exe) ? exe : 'node'
      return { command: runner, args: [script] }
    }
    if (exe && existsSync(exe)) return { command: exe, args: [] }
  } catch {
    // unparseable shim — caller falls back to cmd.exe
  }
  return undefined
}

/** One normalized outbound agent entry. */
function normalizeAgent(raw, index) {
  if (!raw || typeof raw !== 'object') return undefined
  const agentName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `agent-${index + 1}`
  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  if (!command) return undefined
  return {
    name: agentName,
    command,
    args: Array.isArray(raw.args) ? raw.args.map(item => String(item)) : [],
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    env: raw.env && typeof raw.env === 'object' ? { ...raw.env } : {},
    timeoutMs: Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? raw.timeoutMs : undefined,
  }
}

/**
 * Extract the final committed assistant text at or after minSeq from wait output.
 * DSH's SessionController.wait returns output.records newest-first (seq descending);
 * do NOT rely on array order — pick the text-bearing assistant/message with max seq.
 */
function extractAssistantText(records, minSeq) {
  let bestSeq = -1
  let text = ''
  for (const record of Array.isArray(records) ? records : []) {
    const event = record && record.type === 'event' ? record.event : undefined
    if (!event || event.type !== 'assistant/message') continue
    const seq = typeof event.seq === 'number' ? event.seq : -1
    if (typeof minSeq === 'number' && seq <= minSeq) continue
    if (seq <= bestSeq) continue
    const blocks = event.data && event.data.message && event.data.message.content
    if (!Array.isArray(blocks)) continue
    const parts = []
    for (const block of blocks) {
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
    }
    if (parts.length === 0) continue
    bestSeq = seq
    text = parts.join('\n')
  }
  return text
}

/** JSON-RPC success envelope. */
function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

/** JSON-RPC error envelope. */
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/** The MCP tools this plugin exposes inbound. */
function mcpTools() {
  return [
    {
      name: 'dsh_prompt',
      description: '把一条任务交给 DSH 执行并等它跑完，返回最终的助手文本。默认新建会话；传 sessionId 可复用已有会话（v0.1.1：复用前会自动把该会话的权限预设对齐到 DSH 当前默认预设，通常是 danger-full-access，避免旧会话 workspace-write+ask 卡审批）。',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '要交给 DSH 的任务文本。' },
          sessionId: { type: 'string', description: '复用已有会话（来自 dsh_sessions）。' },
          cwd: { type: 'string', description: '新会话的工作目录，默认取插件配置。' },
          timeoutMs: { type: 'number', description: '等待回合结束的超时毫秒数。' },
          mode: { type: 'string', enum: ['queue', 'steer'], description: '投递方式，默认 queue。' },
          permissionPreset: { type: 'string', description: '复用旧会话时使用的权限预设：省略=跟随 DSH 默认预设（通常是 danger-full-access）；也可显式传预设名；"keep"=保持原样。对新会话无效。' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'dsh_sessions',
      description: '列出当前 DSH 的会话（可用于 dsh_prompt 的 sessionId 复用）。',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多返回条数，默认 20。' } },
        additionalProperties: false,
      },
    },
    {
      name: 'dsh_cancel',
      description: '取消某个 DSH 会话正在执行的回合。',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string', description: '目标会话。' } },
        required: ['sessionId'],
        additionalProperties: false,
      },
    },
    {
      name: 'dsh_health',
      description: 'DuoConnect 入站服务健康检查。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ]
}

/**
 * Plugin body.
 * @param ctx - cordis host context.
 * @param rawConfig - the row's config object.
 */
export function apply(ctx, rawConfig = {}) {
  const config = merge(DEFAULTS, rawConfig)
  const inbound = config.inbound
  const outboundConfig = config.outbound
  const agents = (Array.isArray(outboundConfig.agents) ? outboundConfig.agents : [])
    .map((item, index) => normalizeAgent(item, index))
    .filter(Boolean)

  const listenHost = typeof inbound.host === 'string' && inbound.host ? inbound.host : '127.0.0.1'
  const listenPort = Number.isFinite(inbound.port) && inbound.port >= 0 ? inbound.port : 47821
  const waitTimeoutMs = Number.isFinite(inbound.waitTimeoutMs) && inbound.waitTimeoutMs > 0 ? inbound.waitTimeoutMs : 600_000
  const maxOutputChars = Number.isFinite(inbound.maxOutputChars) && inbound.maxOutputChars > 0 ? inbound.maxOutputChars : 60_000
  const defaultCwd = typeof inbound.defaultCwd === 'string' && inbound.defaultCwd ? inbound.defaultCwd : ''
  const outboundTimeout = Number.isFinite(outboundConfig.defaultTimeoutMs) && outboundConfig.defaultTimeoutMs > 0
    ? outboundConfig.defaultTimeoutMs
    : 600_000
  const outboundMaxChars = Number.isFinite(outboundConfig.maxOutputChars) && outboundConfig.maxOutputChars > 0
    ? outboundConfig.maxOutputChars
    : 200_000

  const runtime = {
    port: listenPort,
    token: '',
    startedAt: Date.now(),
    server: undefined,
    lastError: '',
  }

  // ---- 令牌与状态文件 -------------------------------------------------------
  try {
    mkdirSync(stateDir(), { recursive: true })
    const previous = existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), 'utf8')) : undefined
    runtime.token = (previous && typeof previous.token === 'string' && previous.token.length >= 24)
      ? previous.token
      : randomBytes(24).toString('hex')
    copyFileSync(join(PLUGIN_DIR, 'bin', 'duoconnect-mcp.mjs'), bridgePath())
    writeFileSync(stateFile(), JSON.stringify({
      name: 'dsh-plugin-duoconnect',
      version: VERSION,
      host: listenHost,
      port: runtime.port,
      token: runtime.token,
      pid: process.pid,
      startedAt: runtime.startedAt,
      bridge: bridgePath(),
    }, null, 2), { mode: 0o600 })
  } catch (error) {
    runtime.lastError = `state file: ${error instanceof Error ? error.message : String(error)}`
  }

  /** Connection facts external agents need. */
  function endpointInfo() {
    const origin = `http://${listenHost}:${runtime.port}`
    const info = {
      ok: !runtime.lastError,
      origin,
      mcpHttpUrl: `${origin}/mcp`,
      rpcUrl: `${origin}/rpc`,
      healthUrl: `${origin}/health`,
      stateFile: stateFile(),
      bridge: bridgePath(),
      stdio: {
        command: 'node',
        args: [bridgePath()],
        env: { DUOCONNECT_STATE: stateFile() },
      },
    }
    // Tool outputs must be lossless JSON: never leave an `undefined` property behind.
    if (runtime.lastError) info.error = runtime.lastError
    return info
  }

  // ---- DSH 会话：发任务、等结果 ---------------------------------------------
  function sessionController() {
    const service = ctx.get('sessionController')
    if (!service) throw new Error('DuoConnect: sessionController service is unavailable')
    return service
  }

  /** Create or reuse one DSH session for an inbound task. */
  async function ensureSession(options = {}) {
    if (typeof options.sessionId === 'string' && options.sessionId) return options.sessionId
    const service = sessionController()
    const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : (defaultCwd || process.cwd())
    const created = await service.create({ cwd })
    if (!created || typeof created.sessionId !== 'string') throw new Error('DuoConnect: session create returned no sessionId')
    return created.sessionId
  }

  /** Read the current permission preset of a live session (best effort). */
  function currentPermissionPreset(sessionId, agent) {
    try {
      const presets = ctx.get('permissionPresets')
      if (!presets || typeof presets.current !== 'function') return undefined
      const sessions = ctx.get('sessions')
      const session = agent && agent.session ? agent.session : (sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined)
      if (!session) return undefined
      return presets.current(session)
    } catch { return undefined }
  }

  /**
   * v0.1.1: 入站复用旧会话前，把它的权限预设对齐到 DSH 当前默认预设（通常 danger-full-access）。
   *
   * 背景：老会话（GUI 里建的）常是 workspace-write + approval ask。DuoConnect 从外部派活时，
   * 模型一旦调用带 sandbox_permissions=danger-full-access 的工具，DSH 就会挂起 approval/asked；
   * 这张卡只在那个会话的 GUI 视图里出现，外部 agent 点不到，dsh_prompt 只能等到 input-required。
   * 新建的 DuoConnect 会话本来就是默认预设，所以这里把复用会话也对齐，默认行为一致。
   * 可用调用参数 permissionPreset 覆盖；传 'keep' 保持原样。
   */
  async function alignReusedSessionPermission(sessionId, requestedPreset) {
    const presets = ctx.get('permissionPresets')
    if (!presets || typeof presets.setPreset !== 'function' || typeof presets.catalog !== 'function') {
      return { applied: false, reason: 'permissionPresets service unavailable' }
    }
    const requested = typeof requestedPreset === 'string' ? requestedPreset.trim() : ''
    const configured = typeof inbound.reusePermissionPreset === 'string' && inbound.reusePermissionPreset.trim() ? inbound.reusePermissionPreset.trim() : 'default'
    const mode = requested || configured
    if (mode === 'keep') return { applied: false, reason: 'keep' }
    let catalog
    try { catalog = presets.catalog() } catch (error) { return { applied: false, reason: 'catalog failed: ' + (error instanceof Error ? error.message : String(error)) } }
    const names = Array.isArray(catalog && catalog.options) ? catalog.options.map(item => item && item.value).filter(Boolean) : []
    const target = mode === 'default' ? String((catalog && catalog.defaultPreset) || '') : mode
    if (!target) return { applied: false, reason: 'no defaultPreset returned by DSH' }
    if (!names.includes(target)) return { applied: false, reason: 'unknown preset "' + target + '" (available: ' + (names.join(', ') || 'none') + ')' }
    const service = sessionController()
    let agent
    try {
      const resolved = await service.resolveAgent(sessionId)
      if (resolved && resolved.agent) agent = resolved.agent
    } catch { /* let setPreset report the authoritative failure */ }
    const before = currentPermissionPreset(sessionId, agent)
    if (before === target) return { applied: false, reason: 'already-aligned', preset: target }
    try {
      const selection = presets.setPreset({ sessionId, preset: target })
      const after = selection && typeof selection.currentValue === 'string' ? selection.currentValue : currentPermissionPreset(sessionId, agent)
      return { applied: after !== before, before: before ?? null, preset: after ?? target }
    } catch (error) {
      return { applied: false, reason: 'setPreset failed: ' + (error instanceof Error ? error.message : String(error)), before: before ?? null, requested: target }
    }
  }

  /** Poll until the session has moved past afterSeq (turn started, or a fast turn already finished). */
  async function waitForTurnStart(service, sessionId, afterSeq, budgetMs = 5_000) {
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline) {
      try {
        // state(request, signal) REQUIRES the AbortSignal: readState() starts with signal.throwIfAborted().
        const state = await service.state({ sessionId }, AbortSignal.timeout(2_000))
        const cursor = state && typeof state.cursor === 'number' ? state.cursor : -1
        if (typeof afterSeq === 'number' && cursor > afterSeq) return true
        if (state && state.running === true) return true
      } catch {
        // transient state read failure — keep polling until the budget ends
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return false
  }

  /** Send one prompt into DSH and return the settled assistant text. */
  async function promptInbound(options = {}) {
    const prompt = typeof options.prompt === 'string' ? options.prompt : ''
    if (!prompt.trim()) throw new Error('DuoConnect: prompt must be non-empty text')
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 1_800_000)
      : waitTimeoutMs
    const startedAt = Date.now()
    const deadline = startedAt + timeoutMs
    const remainingMs = () => Math.max(1_000, deadline - Date.now())
    const service = sessionController()
    const sessionId = await ensureSession(options)

    // v0.1.1: 复用旧会话 → 先把权限预设对齐（默认跟随 DSH 默认预设，通常是 danger-full-access）
    let permission
    if (options.sessionId) {
      try { permission = await alignReusedSessionPermission(sessionId, options.permissionPreset) } catch (error) {
        permission = { applied: false, reason: 'permission align failed: ' + (error instanceof Error ? error.message : String(error)) }
      }
    }

    /** DSH's state(request, signal) REQUIRES the AbortSignal (readState starts with signal.throwIfAborted()). */
    const readState = async () => service.state({ sessionId }, AbortSignal.timeout(15_000))

    const inputRequired = (state) => ({
      ok: false,
      sessionId,
      reason: 'input-required',
      hasOutput: false,
      text: '',
      elapsedMs: Date.now() - startedAt,
      interrupted: false,
      pendingInput: state && Array.isArray(state.pendingInput) ? state.pendingInput : ['other'],
      ...(permission ? { permission } : {}),
      hint: '该会话正在等待 DSH 界面上的用户输入/审批（例如 approval 卡片），DuoConnect 无法代点；请在 DSH 打开该会话处理，或调用 dsh_cancel 取消这个回合后重试。',
    })

    let preState = null
    try { preState = await readState() } catch { /* state read best effort; afterSeq may stay undefined */ }
    if (preState && Array.isArray(preState.pendingInput) && preState.pendingInput.length > 0) return inputRequired(preState)

    // If an earlier turn is still running, wait for it to reach idle BEFORE snapshotting
    // afterSeq and prompting. Otherwise a queued prompt would stop at the previous turn's
    // idle edge and return that turn's text to this caller.
    if (preState && preState.running === true) {
      let drained = null
      try {
        const drainMs = remainingMs()
        drained = await service.wait({ sessionId, timeoutMs: drainMs, maxMessages: 1 }, AbortSignal.timeout(drainMs + 60_000))
      } catch { drained = null }
      if (drained && drained.reason === 'input-required') return inputRequired(drained.state)
      if (!drained || drained.reason === 'timeout') {
        return {
          ok: false, sessionId, reason: 'busy', hasOutput: false, text: '', elapsedMs: Date.now() - startedAt, interrupted: true,
          ...(permission ? { permission } : {}),
          hint: '该会话还有前一个回合在跑，等它到 idle 超时了；请稍后重试，或先 dsh_cancel 取消旧回合。',
        }
      }
      preState = drained && drained.state ? drained.state : null
      if (preState && Array.isArray(preState.pendingInput) && preState.pendingInput.length > 0) return inputRequired(preState)
      if (!preState) { try { preState = await readState() } catch { /* ignore */ } }
    }

    const afterSeq = preState && typeof preState.cursor === 'number' ? preState.cursor : undefined

    await service.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: options.mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text: prompt }],
    }, AbortSignal.timeout(remainingMs() + 60_000))

    // The prompt is only admitted, not executed: wait until the session moves past afterSeq
    // (new turn started or a very fast turn already finished) before calling wait().
    const turnStarted = await waitForTurnStart(service, sessionId, afterSeq)

    const waited = await service.wait({
      sessionId,
      timeoutMs: remainingMs(),
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      maxMessages: 50,
    }, AbortSignal.timeout(remainingMs() + 60_000))

    const text = extractAssistantText(waited && waited.output && waited.output.records, afterSeq)
    const reason = (waited && waited.reason) || 'unknown'
    return {
      ok: reason === 'idle' && text.length > 0,
      sessionId,
      reason: reason === 'idle' && text.length === 0 && !turnStarted ? 'no-turn' : reason,
      hasOutput: text.length > 0,
      text: truncate(text, maxOutputChars),
      elapsedMs: Date.now() - startedAt,
      interrupted: reason === 'timeout',
      ...(permission ? { permission } : {}),
      ...(waited && waited.state && Array.isArray(waited.state.pendingInput) && waited.state.pendingInput.length > 0
        ? { pendingInput: waited.state.pendingInput }
        : {}),
      ...(reason === 'input-required'
        ? { hint: '该会话在等 DSH 界面上的用户输入/审批（例如 approval 卡片），DuoConnect 无法代点；请在 DSH 打开该会话处理，或 dsh_cancel 后重试。' }
        : {}),
    }
  }

  /** List visible sessions (newest first, bounded). */
  async function listInboundSessions(limit = 20) {
    const service = sessionController()
    const value = await service.list({})
    const items = Array.isArray(value && value.items) ? value.items.slice(0, Math.max(1, Math.min(limit, 100))) : []
    return items.map((item) => ({
      sessionId: item.sessionId,
      running: Boolean(item.running),
      blank: Boolean(item.blank),
      cwd: item.cwd || '',
      updatedAt: item.updatedAt || 0,
    }))
  }

  /** Cancel one session's active turn. */
  async function cancelInbound(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('DuoConnect: sessionId is required')
    const service = sessionController()
    await service.cancel({ sessionId })
    return { cancelled: true, sessionId }
  }

  // ---- HTTP：/health、/rpc、/mcp --------------------------------------------
  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  function authorized(req) {
    const header = req.headers.authorization
    const token = typeof header === 'string' && header.toLowerCase().startsWith('bearer ')
      ? header.slice(7).trim()
      : String(req.headers['x-duoconnect-token'] || '').trim()
    return token.length > 0 && token === runtime.token
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          reject(new Error('request body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  async function handleRpc(body) {
    const op = body && typeof body.op === 'string' ? body.op : ''
    if (op === 'prompt') {
      return promptInbound({
        prompt: body.text || body.prompt,
        sessionId: body.sessionId,
        cwd: body.cwd,
        timeoutMs: body.timeoutMs,
        mode: body.mode,
        permissionPreset: body.permissionPreset,
      })
    }
    if (op === 'sessions') return { sessions: await listInboundSessions(Number(body.limit) || 20) }
    if (op === 'cancel') return cancelInbound(body.sessionId)
    if (op === 'health') return { ok: true, name: 'duoconnect', version: VERSION, port: runtime.port, pid: process.pid }
    throw new Error(`DuoConnect: unknown op "${op}"`)
  }

  async function handleMcpMessage(message) {
    const id = message && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined
    const method = message && typeof message.method === 'string' ? message.method : ''
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'initialized') return undefined
    try {
      if (method === 'initialize') {
        const requested = message.params && typeof message.params.protocolVersion === 'string'
          ? message.params.protocolVersion
          : '2025-06-18'
        return rpcResult(id, {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'duoconnect', version: VERSION },
        })
      }
      if (method === 'ping') return rpcResult(id, {})
      if (method === 'tools/list') return rpcResult(id, { tools: mcpTools() })
      if (method === 'tools/call') {
        const params = (message.params && typeof message.params === 'object') ? message.params : {}
        const toolName = typeof params.name === 'string' ? params.name : ''
        const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {}
        let payload
        if (toolName === 'dsh_prompt') {
          payload = await promptInbound({ prompt: args.prompt, sessionId: args.sessionId, cwd: args.cwd, timeoutMs: args.timeoutMs, mode: args.mode, permissionPreset: args.permissionPreset })
        } else if (toolName === 'dsh_sessions') {
          payload = { sessions: await listInboundSessions(Number(args.limit) || 20) }
        } else if (toolName === 'dsh_cancel') {
          payload = await cancelInbound(args.sessionId)
        } else if (toolName === 'dsh_health') {
          payload = { ok: true, name: 'duoconnect', version: VERSION, port: runtime.port, pid: process.pid }
        } else {
          return rpcError(id, -32602, `unknown tool: ${toolName}`)
        }
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          ...(payload && payload.ok === false && toolName === 'dsh_prompt' ? { isError: true } : {}),
        })
      }
      return rpcError(id, -32601, `method not found: ${method}`)
    } catch (error) {
      return rpcError(id, -32000, error instanceof Error ? error.message : String(error))
    }
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url || '/', `http://${listenHost}`)
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, name: 'duoconnect', version: VERSION, port: runtime.port, pid: process.pid })
      return
    }
    if (req.method === 'GET' && url.pathname === '/') {
      sendJson(res, 200, { ok: true, name: 'duoconnect', version: VERSION, endpoints: endpointInfo() })
      return
    }
    if (url.pathname !== '/rpc' && url.pathname !== '/mcp') {
      sendJson(res, 404, { ok: false, error: 'not found' })
      return
    }
    if (!authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let text
    try {
      text = await readBody(req)
    } catch (error) {
      sendJson(res, 413, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    let message
    try {
      message = JSON.parse(text || '{}')
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid json' })
      return
    }
    if (url.pathname === '/rpc') {
      try {
        sendJson(res, 200, { ok: true, data: await handleRpc(message) })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    // /mcp: JSON-RPC (single or batch). Notifications get 202 with no body.
    if (Array.isArray(message)) {
      const results = []
      for (const item of message) {
        const result = await handleMcpMessage(item)
        if (result !== undefined) results.push(result)
      }
      if (results.length === 0) {
        res.writeHead(202, { 'content-length': 0 })
        res.end()
        return
      }
      sendJson(res, 200, results)
      return
    }
    const result = await handleMcpMessage(message)
    if (result === undefined) {
      res.writeHead(202, { 'content-length': 0 })
      res.end()
      return
    }
    sendJson(res, 200, result)
  }

  // ---- 出站：调用外部 agent --------------------------------------------------
  function runOutboundAgent(agent, prompt, options = {}) {
    const hasPromptPlaceholder = (agent.args || []).some((arg) => arg.includes('{prompt}'))
    const args = (agent.args || []).map((arg) => arg.split('{prompt}').join(prompt))
    const cwd = options.cwd || agent.cwd || defaultCwd || process.cwd()
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : (agent.timeoutMs || outboundTimeout)
    const startedAt = Date.now()

    let spawnCommand = resolveExecutable(agent.command)
    let spawnArgs = args
    const isWindowsShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(spawnCommand)
    if (isWindowsShim) {
      const parsed = parseWindowsShim(spawnCommand)
      if (parsed) {
        spawnCommand = parsed.command
        spawnArgs = [...parsed.args, ...args]
      } else if (hasPromptPlaceholder) {
        return Promise.resolve({
          ok: false,
          error: `${agent.name}: could not resolve this Windows .cmd shim; drop {prompt} from args and let the bridge write the prompt to stdin`,
          exitCode: null,
          stdout: '',
          stderr: '',
          elapsedMs: 0,
          timedOut: false,
        })
      } else {
        const line = [spawnCommand, ...spawnArgs].map(quoteWinArg).join(' ')
        spawnCommand = process.env.ComSpec || 'cmd.exe'
        spawnArgs = ['/d', '/s', '/c', line]
      }
    }

    return new Promise((resolve) => {
      let timedOut = false
      let settled = false
      let stdout = ''
      let stderr = ''
      const finish = (payload) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ...payload, elapsedMs: Date.now() - startedAt, timedOut })
      }
      let child
      try {
        child = spawn(spawnCommand, spawnArgs, {
          cwd,
          env: { ...process.env, ...(agent.env || {}) },
          windowsHide: true,
        })
      } catch (error) {
        resolve({ ok: false, error: error instanceof Error ? error.message : String(error), exitCode: null, stdout: '', stderr: '', elapsedMs: Date.now() - startedAt, timedOut: false })
        return
      }
      const timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch { /* already gone */ }
      }, timeoutMs)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString()
        if (stdout.length > outboundMaxChars) stdout = stdout.slice(0, outboundMaxChars)
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
        if (stderr.length > outboundMaxChars) stderr = stderr.slice(0, outboundMaxChars)
      })
      child.on('error', (error) => finish({ ok: false, error: error.message, exitCode: null, stdout, stderr }))
      child.on('close', (code) => finish({ ok: !timedOut && code === 0, exitCode: code, stdout, stderr }))
      if (hasPromptPlaceholder) {
        try { child.stdin.end() } catch { /* nothing to write */ }
      } else {
        try { child.stdin.end(prompt) } catch { /* child may not read stdin */ }
      }
    })
  }

  // ---- 注册 DSH 工具 ---------------------------------------------------------
  function toolOutput(value) {
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
  }

  const objectSchema = { type: 'object', properties: {}, additionalProperties: true }
  const disposeTools = []
  const tools = ctx.get('tools')
  if (tools && typeof tools.register === 'function') {
    const register = (definition) => {
      try {
        disposeTools.push(tools.register(definition))
      } catch (error) {
        runtime.lastError = `tool ${definition.name}: ${error instanceof Error ? error.message : String(error)}`
      }
    }

    register({
      name: 'duoconnect_agents',
      description: '列出 DuoConnect 配置的外部 agent（可用 duoconnect_call 调用），以及入站 MCP 连接信息。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: objectSchema, render: (_args, value) => toolOutput(value) },
      async execute() {
        return {
          agents: agents.map(agent => ({ name: agent.name, command: agent.command, args: agent.args })),
          inbound: endpointInfo(),
        }
      },
    })

    register({
      name: 'duoconnect_call',
      description: '把任务交给一个外部 agent（Claude Code / Codex / Gemini / 自定义 CLI），等它结束并返回 stdout/stderr。',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '外部 agent 名称（见 duoconnect_agents）。' },
          prompt: { type: 'string', description: '交给它的任务文本。' },
          cwd: { type: 'string', description: '子进程工作目录，默认用 agent 配置。' },
          timeoutMs: { type: 'number', description: '超时毫秒数。' },
        },
        required: ['agent', 'prompt'],
        additionalProperties: false,
      },
      output: { schema: objectSchema, render: (_args, value) => toolOutput(value) },
      async execute(args, exec) {
        const target = agents.find(agent => agent.name === args.agent)
        if (!target) throw new Error(`DuoConnect: unknown agent "${args.agent}"; known: ${agents.map(a => a.name).join(', ') || '(none configured)'}`)
        if (exec && exec.signal && exec.signal.aborted) throw new Error('DuoConnect: call cancelled')
        const result = await runOutboundAgent(target, String(args.prompt || ''), {
          cwd: args.cwd,
          timeoutMs: args.timeoutMs,
        })
        return { agent: target.name, ...result, stdout: truncate(result.stdout, outboundMaxChars), stderr: truncate(result.stderr, outboundMaxChars) }
      },
    })

    register({
      name: 'duoconnect_endpoint',
      description: '返回入站 MCP 服务的连接信息（URL、令牌文件、stdio 桥命令），用于把 DSH 接入其它 agent。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: objectSchema, render: (_args, value) => toolOutput(value) },
      async execute() {
        return endpointInfo()
      },
    })

    ctx.effect(() => () => {
      for (const dispose of disposeTools) {
        try { dispose() } catch { /* already gone */ }
      }
    })
  } else {
    runtime.lastError = 'tools service unavailable; outbound tools not registered'
  }

  // ---- 启动 HTTP 服务 --------------------------------------------------------
  const server = createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      try { sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }) } catch { /* response gone */ }
    })
  })
  // A dsh_prompt can wait far longer than Node's default 300s requestTimeout. Disable the
  // request/header timers and keep idle keep-alive sockets a little longer than clients.
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 65_000
  runtime.server = server
  server.on('error', (error) => {
    runtime.lastError = `listen ${listenHost}:${listenPort}: ${error instanceof Error ? error.message : String(error)}`
    try { ctx.logger?.warn?.(`[duoconnect] ${runtime.lastError}`) } catch { /* logging is optional */ }
  })
  server.listen(listenPort, listenHost, () => {
    try {
      const address = server.address()
      if (address && typeof address === 'object') runtime.port = address.port
      const current = existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), 'utf8')) : {}
      writeFileSync(stateFile(), JSON.stringify({
        ...current,
        name: 'dsh-plugin-duoconnect',
        version: VERSION,
        host: listenHost,
        port: runtime.port,
        token: runtime.token,
        pid: process.pid,
        startedAt: runtime.startedAt,
        bridge: bridgePath(),
      }, null, 2), { mode: 0o600 })
    } catch { /* state file is best-effort */ }
  })

  ctx.effect(() => () => {
    try { server.close() } catch { /* already closed */ }
    try { server.closeAllConnections?.() } catch { /* older Node */ }
    try {
      const current = existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), 'utf8')) : {}
      // Only mark stopped if this instance still owns state.json (a reload may already have a newer instance).
      if (current.startedAt === undefined || current.startedAt === runtime.startedAt) {
        writeFileSync(stateFile(), JSON.stringify({ ...current, stoppedAt: Date.now(), pid: process.pid }, null, 2), { mode: 0o600 })
      }
    } catch { /* state file is best-effort */ }
  })
}
