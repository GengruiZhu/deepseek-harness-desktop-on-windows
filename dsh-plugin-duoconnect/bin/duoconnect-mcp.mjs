#!/usr/bin/env node
/**
 * DuoConnect stdio MCP bridge.
 *
 * Speaks MCP over stdio (newline-delimited JSON-RPC) and forwards every message
 * to the DuoConnect HTTP MCP endpoint that the running DSH host exposes.
 * Connection facts come from the plugin's state file:
 *   ~/.dsh/duoconnect/state.json  (or DUOCONNECT_STATE)
 * Environment overrides: DUOCONNECT_URL / DUOCONNECT_TOKEN.
 *
 * Only Node builtins + global fetch are used so it can run under any Node 18+.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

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

const state = readState()

function errorFor(message, errorText) {
  const id = message && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined
  if (id === undefined) return undefined
  return { jsonrpc: '2.0', id, error: { code: -32000, message: `DuoConnect bridge: ${errorText}` } }
}

async function forward(message) {
  if (!state.url) {
    return Array.isArray(message)
      ? message.map(item => errorFor(item, `no DSH endpoint (state file: ${state.path}${state.error ? ` — ${state.error}` : ''})`)).filter(Boolean)
      : errorFor(message, `no DSH endpoint (state file: ${state.path}${state.error ? ` — ${state.error}` : ''})`)
  }
  const response = await fetch(state.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
    },
    body: JSON.stringify(message),
  })
  if (response.status === 202 || response.status === 204) return undefined
  const text = await response.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return Array.isArray(message)
      ? message.map(item => errorFor(item, `bad response from DSH: ${text.slice(0, 200)}`)).filter(Boolean)
      : errorFor(message, `bad response from DSH: ${text.slice(0, 200)}`)
  }
}

function write(payload) {
  if (payload === undefined) return
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()

input.on('line', (line) => {
  if (!line.trim()) return
  queue = queue.then(async () => {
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
      write(Array.isArray(message)
        ? message.map(item => errorFor(item, text)).filter(Boolean)
        : errorFor(message, text))
    }
  })
})

input.on('close', () => {
  queue.finally(() => process.exit(0))
})

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
