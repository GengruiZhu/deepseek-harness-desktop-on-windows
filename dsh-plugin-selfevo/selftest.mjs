import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

apply(ctx, { longCallMs: 5, archiveAfterDays: 0, nudgeAfterToolCalls: 8 })
const dataDir = join(home, 'selfevo')
const byName = Object.fromEntries(tools)
check('7 tools registered', tools.size === 7, [...tools.keys()])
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

  // 9. 清理
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
  rmSync(home, { recursive: true, force: true })
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})().catch(e => { console.error('FAIL', e); process.exit(1) })
