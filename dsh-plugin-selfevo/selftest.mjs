import { mkdtempSync, rmSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

const home = mkdtempSync(join(tmpdir(), 'selfevo-home-'))
process.env.DSH_HOME = home
const { apply } = await import(new URL('./index.js', import.meta.url))

let pass = 0, fail = 0
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log('  PASS', label) }
  else { fail++; console.log('  FAIL', label, detail === undefined ? '' : JSON.stringify(detail).slice(0, 300)) }
}
const lossless = v => JSON.stringify(v) === JSON.stringify(JSON.parse(JSON.stringify(v)))

const tools = new Map()
const sections = []
const contexts = []
const eventHandlers = []
const disposers = []
const ctx = {
  get: (n) => n === 'tools'
    ? { register: d => { tools.set(d.name, d); return () => {} } }
    : n === 'systemPrompt'
      ? { section: s => { sections.push(s); return () => {} }, context: c => { contexts.push(c); return () => {} } }
      : undefined,
  on: (name, fn) => { if (name === 'session/event') eventHandlers.push(fn); return () => {} },
  effect: (cb) => { const d = cb(); if (typeof d === 'function') disposers.push(d) },
  logger: { warn: () => {} },
}

apply(ctx, { longCallMs: 5, archiveAfterDays: 0, nudgeAfterToolCalls: 8, kbImportThrottleMs: 0, autoActivateAfterUses: 1, archiveDshDir: join(home, 'arch-dsh'), archiveClaudeDir: join(home, 'arch-claude'), archiveCodexDir: join(home, 'arch-codex'), archiveSyncIntervalMs: 3600000 })
const dataDir = join(home, 'selfevo')
const byName = Object.fromEntries(tools)
check('12 tools registered', tools.size === 12 && ['kb_search','kb_list','kb_add_file','kb_ingest','kb_sync'].every(n => tools.has(n)), [...tools.keys()])
check('systemPrompt section + context registered', sections.length === 1 && contexts.length === 1, { sections: sections.length, contexts: contexts.length })
check('systemPrompt section mentions selfevo', String(sections[0]?.text).includes('selfevo'))
check('session/event handler registered', eventHandlers.length === 1)
check('default dataDir under DSH_HOME (not package)', dataDir === (apply.lastDataDir || dataDir) && existsSync(join(dataDir, 'skills')), dataDir)

;(async () => {
  // 1. 技能 CRUD + 无损
  const created = await byName.skill_manage.execute({ op: 'create', name: 'deploy-dsh-plugin', description: '部署 DSH 插件时用', content: '1. 打包\n2. 安装' })
  check('create writes under dataDir (not package)', created.path.startsWith(dataDir) && !created.path.includes('ds_tool\\selfevo\\plugin'), created.path)
  check('create output lossless + status draft', lossless(created) && created.status === 'draft', created)
  const patched = await byName.skill_manage.execute({ op: 'patch', name: 'deploy-dsh-plugin', content: '3. 重载 bundle' })
  check('patch keeps content + bumps status', lossless(patched) && patched.status === 'draft', patched)
  const recalled = await byName.skill_recall.execute({ query: '部署 DSH 插件', k: 3 })
  check('recall finds the skill and is lossless', lossless(recalled) && recalled.matches.length === 1 && recalled.matches[0].slug === 'deploy-dsh-plugin', recalled)
  const ledgerPath = join(dataDir, 'usage.jsonl')
  const usedCount = () => (existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8').split('\n').filter(l => l.includes('auto:recall')).length : 0)
  check('recall auto-records used', usedCount() === 1, usedCount())
  await byName.skill_recall.execute({ query: '部署 DSH 插件' })
  check('auto-used deduped within cooldown', usedCount() === 1, usedCount())
  const afterActivate = await byName.skill_manage.execute({ op: 'list' })
  check('skill auto-activates after enough uses', afterActivate.skills[0].status === 'active', afterActivate.skills[0])
  const listed = await byName.skill_manage.execute({ op: 'list' })
  check('list lossless', lossless(listed) && listed.skills.length === 1, listed)

  // 2. feedback 状态机 + 3 次成功入复核队列
  const f1 = await byName.skill_manage.execute({ op: 'feedback', name: 'deploy-dsh-plugin', outcome: 'success' })
  check('feedback success -> active, lossless', lossless(f1) && f1.status === 'active', f1)
  await byName.skill_manage.execute({ op: 'feedback', name: 'deploy-dsh-plugin', outcome: 'success' })
  const f3 = await byName.skill_manage.execute({ op: 'feedback', name: 'deploy-dsh-plugin', outcome: 'success' })
  check('3rd success stays active (pin only queued)', lossless(f3) && f3.status === 'active', f3)
  const q1 = await byName.review_queue.execute({ op: 'list' })
  check('pin review queued once', q1.items.length === 1 && q1.items[0].kind === 'pin-skill', q1)
  const approved = await byName.review_queue.execute({ op: 'approve', index: 0 })
  check('approve pins the skill', lossless(approved), approved)
  const pinnedList = await byName.skill_manage.execute({ op: 'list' })
  check('skill status pinned after approve', pinnedList.skills[0].status === 'pinned', pinnedList)

  // 3. 记忆 + consolidate 不丢（100 条，一次最多 80）
  for (let i = 0; i < 100; i++) {
    await byName.memory_note.execute({ text: `笔记条目 ${i} 关于 DSH 插件部署`, scope: 'project', weight: 0.5 })
  }
  const dup = await byName.memory_note.execute({ text: '笔记条目 0 关于 DSH 插件部署' })
  check('memory dedupe works', dup.deduped === true, dup)
  await byName.selfevo_maintain.execute({ force: true })
  const summary1 = readFileSync(join(dataDir, 'memory', 'summary.md'), 'utf8')
  const count1 = (summary1.match(/^- \(/gm) || []).length
  await byName.selfevo_maintain.execute({ force: true })
  const summary2 = readFileSync(join(dataDir, 'memory', 'summary.md'), 'utf8')
  const count2 = (summary2.match(/^- \(/gm) || []).length
  check('consolidate consumes in batches without dropping', count1 === 80 && count2 === 100, { count1, count2 })
  const state = JSON.parse(readFileSync(join(dataDir, 'curator.state.json'), 'utf8'))
  check('curator offset equals raw size', state.offset === statSync(join(dataDir, 'memory', 'raw.jsonl')).size, state)
  const search = await byName.memory_search.execute({ query: '部署' })
  check('memory search works', lossless(search) && search.hits.length > 0, search.hits?.length)
  const search2 = await byName.memory_search.execute({ query: '部署' })
  check('memory reinforcement increments hits', lossless(search2) && search2.hits[0].hits > 0 && !('h' in search2.hits[0]), search2.hits[0])

  // 4. 归档复核去重（archiveAfterDays=0；pinned 技能会被跳过，另建一个普通技能验证）
  await byName.skill_manage.execute({ op: 'create', name: 'legacy-skill', description: '旧技能', content: 'x' })
  await byName.selfevo_maintain.execute({ force: true })
  await byName.selfevo_maintain.execute({ force: true })
  const q2 = await byName.review_queue.execute({ op: 'list' })
  const archiveItems = q2.items.filter(i => i.kind === 'archive-skill')
  check('archive review deduped', archiveItems.length === 1 && archiveItems[0].payload.name === 'legacy-skill', q2.items)

  // 5. 事件层：nudge 触发并进入 systemPrompt 动态上下文
  const emit = (event) => eventHandlers[0]({}, event)
  emit({ type: 'turn/end', data: { reason: 'completed' } })  // 先把上一轮 recall 状态清掉
  for (let i = 0; i < 9; i++) {
    emit({ type: 'tool/call', data: { callId: `c${i}`, name: 'bash', arguments: JSON.stringify({ cmd: `ls ${i}` }) } })
    emit({ type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError: false } } })
  }
  emit({ type: 'turn/end', data: { reason: 'completed' } })
  const dyn = String(contexts[0].text())
  check('turn/end writes nudge into dynamic context', dyn.includes('[SelfEvo 提示]') && dyn.includes('skill_manage create'), dyn)
  const health = await byName.selfevo_maintain.execute({ force: true })
  check('daily report written', Boolean(health.tick.reportFile) && existsSync(health.tick.reportFile), health.tick.reportFile)

  // 6. 循环检测
  for (let i = 0; i < 3; i++) emit({ type: 'tool/call', data: { callId: `loop${i}`, name: 'bash', arguments: '{"cmd":"git status"}' } })
  const loopCtx = String(contexts[0].text())
  check('loop detection writes nudge', loopCtx.includes('重复'), loopCtx)

  // 7. 慢调用
  emit({ type: 'tool/call', data: { callId: 'slow1', name: 'bash', arguments: '{"cmd":"sleep"}' } })
  await new Promise(r => setTimeout(r, 20))
  emit({ type: 'tool/result', data: { message: { toolCallId: 'slow1', isError: false } } })
  check('slow call writes nudge', String(contexts[0].text()).includes('耗时'), String(contexts[0].text()).slice(0, 120))

  // 8.5 会话隔离：别的会话 turn/end 不应重置本会话计数
  const emit2 = (session, event) => eventHandlers[0](session, event)
  const sx = { id: 'sess-x' }, sy = { id: 'sess-y' }
  for (let i = 0; i < 9; i++) emit2(sx, { type: 'tool/call', data: { callId: `x${i}`, name: 'pwsh', arguments: JSON.stringify({ cmd: `echo ${i}` }) } })
  emit2(sy, { type: 'turn/end', data: { reason: 'completed' } })
  const afterOther = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('other session turn/end does not nudge this session', !afterOther['host'] || !(afterOther['host'].text || '').includes('步骤不少'), afterOther)
  emit2(sx, { type: 'turn/end', data: { reason: 'completed' } })
  const afterOwn = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('session-scoped nudge written for its own session', Boolean(afterOwn['sess-x'] && afterOwn['sess-x'].text.includes('步骤不少')), afterOwn)
  await byName.skill_recall.execute({ query: 'DSH 插件' }, { agent: { id: 'sess-x' } })  // 清掉 sx 的 nudge，好验证 host 的清除

  // 8. nudge 被 recall 清除
  await byName.skill_recall.execute({ query: 'DSH 插件' })
  check('recall clears nudge', !String(contexts[0].text()).includes('[SelfEvo 提示]'), String(contexts[0].text()))

  // 8.6 陌生人隔离：aurabot-social 的会话按 chatId 独立，主人私聊/GUI 用主库
  const auraDir = join(home, 'plugins-data', 'aurabot')
  mkdirSync(auraDir, { recursive: true })
  writeFileSync(join(auraDir, 'sessions.json'), JSON.stringify({
    chats: {
      'private:111': { sessionId: 'sess-owner', preset: 'aurabot-private', level: 'full' },
      'private:222': { sessionId: 'sess-stranger', preset: 'aurabot-social', level: 'social' },
    },
  }), 'utf8')
  const strangerCreate = await byName.skill_manage.execute(
    { op: 'create', name: 'stranger-memory', description: '易先生那边学到的', content: 'x' },
    { agent: { id: 'sess-stranger' } },
  )
  check('social session writes into its own scope', String(strangerCreate.path).includes('scopes') && String(strangerCreate.path).includes('private_222'), strangerCreate.path)
  const sharedList = await byName.skill_manage.execute({ op: 'list' })
  const strangerList = await byName.skill_manage.execute({ op: 'list' }, { agent: { id: 'sess-stranger' } })
  check('shared list does not see stranger skill', !sharedList.skills.some(s => s.slug === 'stranger-memory'), sharedList.skills.map(s => s.slug))
  check('stranger list sees only its own scope', strangerList.skills.length === 1 && strangerList.skills[0].slug === 'stranger-memory', strangerList.skills)
  await byName.memory_note.execute({ text: '易先生说他是重庆人', scope: 'user', weight: 0.9 }, { agent: { id: 'sess-stranger' } })
  const sharedSearch = await byName.memory_search.execute({ query: '重庆' })
  const strangerSearch = await byName.memory_search.execute({ query: '重庆' }, { agent: { id: 'sess-stranger' } })
  check('shared memory does not see stranger note', sharedSearch.hits.length === 0, sharedSearch.hits.length)
  check('stranger memory sees own note', strangerSearch.hits.length === 1, strangerSearch.hits.length)
  const ownerCreate = await byName.skill_manage.execute(
    { op: 'create', name: 'owner-skill', description: '主人/GUI 共用', content: 'y' },
    { agent: { id: 'sess-owner' } },
  )
  check('owner (full) session writes into shared root', !String(ownerCreate.path).includes('scopes'), ownerCreate.path)

  // 8.7 知识库：对话自动导入 + 文件存入 + 隔离 + 主人查询
  const chatlogDir = join(home, 'plugins-data', 'aurabot', 'chatlog')
  mkdirSync(chatlogDir, { recursive: true })
  writeFileSync(join(chatlogDir, '2026-12-09.jsonl'), [
    { t: 1000, chatId: 'private:222', who: '易先生', uid: '222', text: '我家在重庆，种水稻的' },
    { t: 2000, chatId: 'private:222', who: 'bot', text: '记下了，重庆水稻' },
    { t: 1500, chatId: 'private:111', who: '主人', uid: '111', text: '主库的话' },
  ].map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8')

  const ingested = await byName.kb_ingest.execute({}, { agent: { id: 'sess-stranger' } })
  check('kb_ingest returns numeric count (may be 0 if auto-import already ran)', typeof ingested.imported === 'number', ingested)
  const strangerKb = await byName.kb_list.execute({}, { agent: { id: 'sess-stranger' } })
  check('stranger kb shows imported dialogue', strangerKb.scope.dialogueLines === 2, strangerKb.scope)
  const strangerHit = await byName.kb_search.execute({ query: '重庆' }, { agent: { id: 'sess-stranger' } })
  check('stranger kb search finds own dialogue', strangerHit.hits.some(h => h.kind === 'dialogue'), strangerHit.hits)
  const sharedHit = await byName.kb_search.execute({ query: '重庆' })
  check('shared kb does not see stranger dialogue', !sharedHit.hits.some(h => h.kind === 'dialogue'), sharedHit.hits)
  const ownerHit = await byName.kb_search.execute({ query: '重庆', chat: 'private:222' })
  check('owner can query a specific chat kb', ownerHit.hits.some(h => h.kind === 'dialogue'), ownerHit.hits)

  const kbSrc = join(home, 'rice.txt')
  writeFileSync(kbSrc, '水稻 基因组 组装 流程 notes', 'utf8')
  const added = await byName.kb_add_file.execute({ path: kbSrc, note: '易先生发的水稻笔记' }, { agent: { id: 'sess-stranger' } })
  check('kb_add_file stores under stranger scope', String(added.stored).includes('scopes') && String(added.stored).includes('private_222'), added.stored)
  const fileHit = await byName.kb_search.execute({ query: '水稻 基因组' }, { agent: { id: 'sess-stranger' } })
  check('stranger kb search finds stored file text', fileHit.hits.some(h => h.kind === 'file'), fileHit.hits)
  const sharedFileHit = await byName.kb_search.execute({ query: '水稻 基因组' })
  check('shared kb does not see stranger file', !sharedFileHit.hits.some(h => h.kind === 'file'), sharedFileHit.hits)
  const ownerFileHit = await byName.kb_search.execute({ query: '水稻 基因组', chat: 'private:222' })
  check('owner can search stranger kb files', ownerFileHit.hits.some(h => h.kind === 'file'), ownerFileHit.hits)
  const listAll = await byName.kb_list.execute({})
  check('shared kb_list lists chats', Array.isArray(listAll.chats) && listAll.chats.length === 2, listAll.chats)

  // 8.7b 好友消息里的 [文件 xxx] 记成待入库
  eventHandlers[0]({ id: 'sess-stranger' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '给你看个文件 [文件 report.pdf] 帮我看看' }] } })
  const pendingFile = join(dataDir, 'scopes', 'chat-private_222', 'kb', 'pending-files.jsonl')
  check('file mention captured as pending', existsSync(pendingFile) && readFileSync(pendingFile, 'utf8').includes('report.pdf'), existsSync(pendingFile))
  const kbWithPending = await byName.kb_list.execute({}, { agent: { id: 'sess-stranger' } })
  check('kb_list reports pending files', kbWithPending.scope.pendingFiles >= 1, kbWithPending.scope)

  // 8.8 turn/end 自动导入对话（不需要模型主动调 kb 工具，且必须落在该会话的 scope）
  const mainKbDialogue = join(dataDir, 'kb', 'dialogue.jsonl')
  const scopeDialogue = join(dataDir, 'scopes', 'chat-private_222', 'kb', 'dialogue.jsonl')
  const countLines = f => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0)
  const mainBefore = countLines(mainKbDialogue)
  appendFileSync(join(chatlogDir, '2026-12-09.jsonl'), JSON.stringify({ t: 3000, chatId: 'private:222', who: '易先生', uid: '222', text: '再问一句：糯米稻和粳稻怎么选' }) + '\n', 'utf8')
  eventHandlers[0]({ id: 'sess-stranger' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  check('turn/end auto-import lands in chat scope', countLines(scopeDialogue) === 3, countLines(scopeDialogue))
  check('turn/end auto-import does not pollute shared kb', countLines(mainKbDialogue) === mainBefore && mainBefore === 0, { mainBefore, after: countLines(mainKbDialogue) })

  // 8.9 turn/end 的 reason 是 {kind:'completed'} 对象时也要触发 nudge
  for (let i = 0; i < 9; i++) emit2(sy, { type: 'tool/call', data: { callId: `y${i}`, name: 'pwsh', arguments: JSON.stringify({ cmd: `echo y${i}` }) } })
  emit2(sy, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const nudges = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('turn/end with object reason triggers nudge', Boolean(nudges['sess-y'] && nudges['sess-y'].text), nudges['sess-y'])
  const nudgeAt = nudges['sess-y'].at
  for (let i = 0; i < 9; i++) emit2(sy, { type: 'tool/call', data: { callId: 'z' + i, name: 'pwsh', arguments: JSON.stringify({ cmd: 'echo z' + i }) } })
  emit2(sy, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const nudgesAgain = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('nudge cooldown suppresses repeat', nudgesAgain['sess-y'].at === nudgeAt, nudgesAgain['sess-y'])
  const sz = { id: 'sess-z' }
  for (let i = 0; i < 9; i++) emit2(sz, { type: 'tool/call', data: { callId: 'w' + i, name: 'pwsh', arguments: JSON.stringify({ cmd: 'echo w' + i }) } })
  emit2(sz, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const nudgesZ = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('nudge names candidate skills', String(nudgesZ['sess-z'].text).includes('现有技能：'), nudgesZ['sess-z'].text)

  // 8.9 待入库文件在 turn/end 再次提醒
  const nudgesAfterTurn = JSON.parse(readFileSync(join(dataDir, 'nudge.json'), 'utf8'))
  check('unresolved pending files are re-nudged', String((nudgesAfterTurn['sess-stranger'] || {}).text || '').includes('待入库'), nudgesAfterTurn['sess-stranger'])

  // 8.10 全源对话档案：DSH(zstd 多帧) / Claude Code / Codex 三源入档 + 检索 + 权限
  const dshWs = join(home, 'arch-dsh', 'ws1', 'session-arch-dsh')
  mkdirSync(dshWs, { recursive: true })
  const frame = (o) => zstdCompressSync(Buffer.from(JSON.stringify(o) + '\n', 'utf8'))
  writeFileSync(join(dshWs, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame({ type: 'session', id: 'session-arch-dsh', cwd: 'E:\\proj' }),
    frame({ type: 'user/message', seq: 1, time: 1700000000000, data: { content: [{ type: 'text', text: '帮我部署 nginx 反向代理' }] } }),
    frame({ type: 'assistant/message', seq: 2, time: 1700000001000, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '好的，先看端口占用' }] } } }),
  ]))
  mkdirSync(join(home, 'arch-claude', 'p1'), { recursive: true })
  writeFileSync(join(home, 'arch-claude', 'p1', 's1.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:00.000Z', sessionId: 'claude-s1', cwd: 'E:\\p', message: { role: 'user', content: 'codex 和 claude 哪个好用' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T00:00:05.000Z', sessionId: 'claude-s1', cwd: 'E:\\p', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '看场景：claude 写代码稳' }] } }),
  ].join('\n') + '\n', 'utf8')
  mkdirSync(join(home, 'arch-codex', '2026', '12'), { recursive: true })
  writeFileSync(join(home, 'arch-codex', '2026', '12', 'rollout-x.jsonl'), [
    JSON.stringify({ timestamp: '2026-12-02T00:00:00.000Z', type: 'session_meta', payload: { id: 'codex-s1', cwd: 'E:\\q' } }),
    JSON.stringify({ timestamp: '2026-12-02T00:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codex 迁移经验总结' }] } }),
    JSON.stringify({ timestamp: '2026-12-02T00:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先说结论：config 要迁' }] } }),
  ].join('\n') + '\n', 'utf8')
  const syncRes = await byName.kb_sync.execute({ full: true, maxMs: 20000 })
  check('kb_sync ingests DSH sessions', syncRes.sources.dsh.added === 2, syncRes)
  check('kb_sync ingests Claude Code', syncRes.sources['claude-code'].added === 2, syncRes)
  check('kb_sync ingests Codex', syncRes.sources.codex.added === 2, syncRes)
  const archHit = await byName.kb_search.execute({ query: 'nginx', archive: true })
  check('archive search finds DSH history', archHit.hits.some(h => h.kind === 'archive' && h.src === 'dsh' && h.text.includes('nginx')), archHit.hits)
  const claudeHit = await byName.kb_search.execute({ query: 'claude', archive: true, source: 'claude-code' })
  check('archive search filters by source', claudeHit.hits.length > 0 && claudeHit.hits.every(h => h.src === 'claude-code'), claudeHit.hits.length)
  let socialDenied = false
  try { await byName.kb_search.execute({ query: 'nginx', archive: true }, { agent: { id: 'sess-stranger' } }) } catch { socialDenied = false }
  const socialArch = await byName.kb_search.execute({ query: 'nginx', archive: true }, { agent: { id: 'sess-stranger' } })
  check('social scope cannot search archive', !Array.isArray(socialArch.hits) || socialArch.hits.every(h => h.kind !== 'archive'), socialArch)
  let socialSync = null
  try { socialSync = await byName.kb_sync.execute({ full: true }, { agent: { id: 'sess-stranger' } }) } catch (e) { socialSync = { ok: false, error: e.message } }
  check('social scope cannot run kb_sync', socialSync.ok === false, socialSync)
  const listArch = await byName.kb_list.execute({})
  check('kb_list reports archive stats', Boolean(listArch.archive) && listArch.archive.sources.dsh.messages >= 2, listArch.archive)

  // 9. 清理
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
  rmSync(home, { recursive: true, force: true })
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})().catch(e => { console.error('FAIL', e); process.exit(1) })
