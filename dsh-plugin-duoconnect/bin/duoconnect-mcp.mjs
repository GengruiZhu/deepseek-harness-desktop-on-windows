#!/usr/bin/env node
/**
 * DuoConnect stdio MCP bridge (v0.1.2).
 *
 * Speaks MCP over stdio (newline-delimited JSON-RPC) and forwards every message
 * to the DuoConnect HTTP MCP endpoint that the running DSH host exposes.
 * Connection facts come from the plugin's state file:
 *   ~/.dsh/duoconnect/state.json  (or DUOCONNECT_STATE)
 * Environment overrides: DUOCONNECT_URL / DUOCONNECT_TOKEN.
 *
 * Only Node builtins are used (http/https, not global fetch) so it can run under
 * any Node 18+ and never hits undici's implicit 300s headersTimeout.
 *
 * v0.1.2 fixes:
 *  - requests are no longer serialized: dsh_cancel / dsh_health / ping work while
 *    a long dsh_prompt is in flight;
 *  - non-2xx HTTP responses become proper JSON-RPC errors carrying the original id;
 *  - state.json (port/token) is re-read for each forward and a failed/401 request
 *    is retried once, so a DSH restart no longer leaves a stale bridge stuck.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import http from 'node:http'
import https from 'node:https'

function readState() {
  const explicit = process.env.DUOCONNECT_STATE
  const fallback = join(process.env.USERPROFILE || homedir(), '.dsh', 'duoconnect', 'state.json')
  const path = explicit || fallback
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.port !== 'number') throw new Error('state file has no port')
    return {
      url: process.env.DUOCONNECT_URL || `http://${parsed.host || '127.0.0.1'}:${parsed.port}/mcp`,
      token: process.env.DUOCONNECT_TOKEN || parsed.token || '',
      path,
    }
  } catch (error) {
    return {
      url: process.env.DUOCONNECT_URL || '',
      token: process.env.DUOCONNECT_TOKEN || '',
      path,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function errorFor(message, errorText, code = -32000) {
  const id = message && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined
  if (id === undefined) return undefined
  return { jsonrpc: '2.0', id, error: { code, message: `DuoConnect bridge: ${errorText}` } }
}

function errorsFor(message, errorText, code = -32000) {
  return Array.isArray(message)
    ? message.map(item => errorFor(item, errorText, code)).filter(Boolean)
    : errorFor(message, errorText, code)
}

function brief(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240)
}

/** POST JSON via node:http(s). No implicit timeout: a dsh_prompt may legitimately run for many minutes. */
function postJson(url, token, payload) {
  return new Promise((resolve, reject) => {
    let target
    try { target = new URL(url) } catch (error) { reject(error); return }
    const transport = target.protocol === 'https:' ? https : http
    const body = JSON.stringify(payload)
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(body),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode || 0, text }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function forward(message) {
  let lastError = null
  // Re-read state.json on every forward (cheap); retry once so a DSH restart /
  // token-or-port change heals without restarting the parent MCP client.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const state = readState()
    if (!state.url) {
      return errorsFor(message, `no DSH endpoint (state file: ${state.path}${state.error ? ` — ${state.error}` : ''})`)
    }
    let response
    try {
      response = await postJson(state.url, state.token, message)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt === 0) { await sleep(150); continue }
      break
    }
    if (response.status === 202 || response.status === 204) return undefined
    if (response.status === 401) {
      lastError = new Error(`HTTP 401 from DSH (stale token?): ${brief(response.text)}`)
      if (attempt === 0) { await sleep(50); continue }
      return errorsFor(message, lastError.message, -32001)
    }
    if (response.status < 200 || response.status >= 300) {
      return errorsFor(message, `HTTP ${response.status} from DSH: ${brief(response.text)}`)
    }
    if (!response.text) return undefined
    try { return JSON.parse(response.text) } catch {
      return errorsFor(message, `bad response from DSH: ${brief(response.text)}`)
    }
  }
  return errorsFor(message, lastError ? lastError.message : 'forward failed')
}

function write(payload) {
  if (payload === undefined) return
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
const pending = new Set()

async function handleLine(line) {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'DuoConnect bridge: parse error' } })
    return
  }
  try {
    write(await forward(message))
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    write(errorsFor(message, text))
  }
}

input.on('line', (line) => {
  // No global queue: dsh_cancel / dsh_health / ping / dsh_sessions must be able
  // to overtake a long-running dsh_prompt. Each JSON-RPC line is written whole.
  const run = handleLine(line)
  pending.add(run)
  run.finally(() => pending.delete(run))
})

input.on('close', () => {
  if (pending.size === 0) process.exit(0)
  Promise.allSettled([...pending]).finally(() => process.exit(0))
})

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
