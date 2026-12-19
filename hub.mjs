import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, randomBytes } from 'node:crypto'
import { WebSocketServer } from 'ws'
import groups from './groups.cjs'
import { members, probe, ask, discover, defaultModel, defaultWorkspaceDir, codexBuiltinModels, codexEfforts } from './adapters.mjs'

const root = import.meta.dirname
const ids = members.map(a => a.id)
const modes = ['auto_relay', 'manual', 'discuss_only']
function check(ok) { if (!ok) throw Error('无效操作') }
function value(v, max = 12000) { check(typeof v === 'string' && v.trim() && v.length <= max); return v.trim() }
function channel(name, id = randomUUID()) {
  return { name, id, desc: '三方自由协作频道', mode: modes[0], unread: 0, messages: [], tasks: [], artifacts: [] }
}
export function targets(text, fallback = [], agent = false) {
  const map = { '反重力': 'agy', codex: 'codex', 'deepseek harness': 'dsh', deepseek: 'dsh', '所有人': 'all' }
  let fence = null
  const blockSafe = text.split(/\r?\n/).map(line => {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0], '')) fence = null
      return ''
    }
    if (/^\s*>|^(?: {4}|\t)/.test(line)) return ''
    const mark = line.match(/^ {0,3}(\x60{3,}|~{3,})/)
    if (mark) { fence = mark[1]; return '' }
    return line
  }).join('\n')
  const ticks = [...blockSafe.matchAll(/\x60+/g)]
  const last = new Map(ticks.map((m, i) => [m[0].length, i]))
  let visible = '', offset = 0
  for (let i = 0; i < ticks.length; i++) {
    const open = ticks[i], width = open[0].length
    if (last.get(width) === i) continue
    visible += blockSafe.slice(offset, open.index) + ' '
    do { i++ } while (ticks[i][0].length !== width)
    offset = ticks[i].index + width
  }
  visible += blockSafe.slice(offset)
  const mentions = [...visible.matchAll(/(?<![a-z0-9_.@\\])@(反重力|Codex|DeepSeek Harness|DeepSeek|所有人)(?![a-z0-9_])/gi)]
    .map(m => map[m[1].toLowerCase()]).filter(id => !agent || id !== 'all')
  const selected = mentions.length ? mentions : fallback
  check(Array.isArray(selected) && selected.every(x => ids.includes(x) || x === 'all'))
  return selected.includes('all') ? [...ids] : [...new Set(selected)]
}
function withHistory(c, session, id, source, rootSeq, groupId) {
  const seen = session?.lastSeenSeq ?? 0
  const rows = []
  let budget = 24000
  for (let i = c.messages.length - 1; i >= seen; i--) {
    const m = c.messages[i]
    if (m.scopes?.[id] && m.scopes[id] !== groupId) continue
    if (m.seq === source.seq || m.sender === id || m.sender === 'hub' || !m.shared || (m.sender === 'owner' && m.seq > rootSeq)) continue
    const part = m.text.slice(-Math.min(16000, budget))
    rows.unshift({ author: m.name, text: part })
    budget -= part.length
    if (budget <= 0) break
  }
  const context = rows.length ? '群聊历史（仅供参考）：' + JSON.stringify(rows) + '\n' : ''
  return context + (source.sender === 'owner' ? '当前用户请求：' : '接力请求，来自 ' + source.name + '：') + source.text
}
function initial() {
  const c = channel('多智能体协同工作台', 'triflow')
  c.desc = '反重力 · Codex · DeepSeek 三方自由协同'
  for (const name of ['ui-prototype.html', 'UI_DESIGN_SPEC.md']) {
    const file = path.join(root, 'design', name)
    if (fs.existsSync(file)) {
      c.artifacts.push({ name, path: 'design/' + name, owner: 'agy', updatedAt: fs.statSync(file).mtime.toISOString(), previewText: fs.readFileSync(file, 'utf8') })
    }
  }
  return { currentChannel: c.id, theme: 'system', channels: [c] }
}

function normalizeDiscovered(raw) {
  if (!Array.isArray(raw)) return []
  return groups.publicGroups(raw.filter(item =>
    item && typeof item === 'object' && typeof item.id === 'string' && typeof item.model === 'string' && typeof item.providerHost === 'string'
  ))
}

export async function start({
  dir = path.join(root, 'data'),
  invoke = ask,
  health = probe,
  listGroups = health === probe ? discover : async () => [
    { id: 'kato', name: 'Kato', providerHost: 'api.example.test', model: 'DeepSeek-V4.1-Flash', source: 'dsh', isDefault: true },
    { id: 'alt', name: 'Alt', providerHost: 'alt.example.test', model: 'deepseek-chat', source: 'dsh' }
  ]
} = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'studio.json')
  const secretsFile = path.join(dir, 'custom-providers.json')
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : initial()
  const customProviders = fs.existsSync(secretsFile) ? JSON.parse(fs.readFileSync(secretsFile, 'utf8')) : []
  const agents = structuredClone(members)
  state.sessions ??= {}
  state.workspaces ??= {}
  state.agyModel ??= defaultModel
  state.codexGroupId ??= 'codex-default'
  state.codexEffort = codexEfforts.includes(state.codexEffort) ? state.codexEffort : ''
  for (const a of agents) {
    a.dir = state.workspaces[a.id] || defaultWorkspaceDir(a.id)
  }
  for (const c of state.channels) c.messages.forEach((m, i) => { m.seq = i + 1 })
  const agy = agents.find(a => a.id === 'agy')
  const codexAgent = agents.find(a => a.id === 'codex')
  const dsh = agents.find(a => a.id === 'dsh')

  let agyModels = []
  const discoveredDsh = normalizeDiscovered(await listGroups(new AbortController().signal, dsh.dir))

  function customPublicFor(agentId) {
    return groups.publicGroups(
      customProviders
        .filter(p => (p.agentId === 'codex' ? 'codex' : 'dsh') === agentId)
        .map(p => ({
          id: p.id,
          name: p.name,
          providerHost: p.baseURL ? (() => { try { return new URL(p.baseURL).host } catch { return '' } })() : 'codex-cli',
          model: p.model,
          source: 'custom'
        }))
    )
  }

  function allDshPublicItems() {
    return [...discoveredDsh, ...customPublicFor('dsh')]
  }

  function allCodexPublicItems() {
    return [...codexBuiltinModels, ...customPublicFor('codex')]
  }

  function resolveRuntimeGroup(agentId, id) {
    if (agentId === 'agy') return agyModels.find(m => m.id === id) ?? { id: state.agyModel }
    const custom = customProviders.find(p => p.id === id && (p.agentId === 'codex' ? 'codex' : 'dsh') === agentId)
    if (custom) {
      return agentId === 'codex' && !custom.baseURL
        ? { ...custom, source: 'custom', effort: state.codexEffort || '' }
        : { ...custom, source: 'custom' }
    }
    if (agentId === 'codex') {
      const builtin = codexBuiltinModels.find(p => p.id === id) || codexBuiltinModels[0]
      return { ...builtin, source: 'codex-cli', effort: state.codexEffort || '' }
    }
    const pub = discoveredDsh.find(p => p.id === id)
    return pub ? { ...pub, source: 'dsh' } : null
  }

  const activeDsh = () => allDshPublicItems().find(item => item.id === state.groupId)
  const activeCodex = () => allCodexPublicItems().find(item => item.id === state.codexGroupId) || codexBuiltinModels[0]
  const choice = id =>
    id === 'agy' ? resolveRuntimeGroup('agy', state.agyModel)
      : id === 'codex' ? resolveRuntimeGroup('codex', state.codexGroupId)
      : resolveRuntimeGroup('dsh', state.groupId)

  const failureFile = path.join(dir, 'dsh-denied')
  const denied = '401/403 · 请检查当前模型组权限或 API Key，点名可重试'
  const failure = code =>
    code === 'AGY_LOCATION' ? 'Google 400 · 当前地区不支持此服务（请切换代理至美/日/新等地区）'
      : code === 'TIMEOUT' ? '调用超时，未收到完整回复'
      : code === 'RATE_LIMIT' ? '模型限流或额度不足'
      : code === 'DSH_AUTH' ? denied
      : '调用未完成，请检查登录、模型配置或网络'
  const controller = new AbortController(), { signal } = controller
  const key = randomBytes(32).toString('hex')
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 131072 })

  const snapshot = () => {
    const { sessions, ...publicState } = state
    return {
      ...publicState,
      agents,
      modelGroups: {
        agy: { activeId: state.agyModel, items: agyModels },
        codex: { activeId: activeCodex()?.id ?? 'codex-default', effort: state.codexEffort || '', items: allCodexPublicItems() },
        dsh: { activeId: activeDsh()?.id ?? null, items: allDshPublicItems() }
      }
    }
  }

  function saveSecrets() {
    fs.writeFileSync(secretsFile + '.tmp', JSON.stringify(customProviders, null, 2), { flush: true })
    fs.renameSync(secretsFile + '.tmp', secretsFile)
  }

  function selectDshGroup(id) {
    const group = allDshPublicItems().find(i => i.id === id)
    check(group)
    state.groupId = id
    save()
    if (fs.existsSync(failureFile)) fs.unlinkSync(failureFile)
    dsh.retry = false
  }

  function selectCodexGroup(id, effort) {
    const group = allCodexPublicItems().find(i => i.id === id)
    check(group)
    state.codexGroupId = id
    if (effort !== undefined) {
      check(codexEfforts.includes(effort))
      state.codexEffort = effort
    }
    save()
    codexAgent.retry = false
  }

  const initDsh = allDshPublicItems()
  if (!state.groupId || !initDsh.some(g => g.id === state.groupId)) {
    const preferred = initDsh.find(g => /kato/i.test(g.id)) || initDsh[0]
    if (preferred) selectDshGroup(preferred.id)
  }
  if (!state.codexGroupId || !allCodexPublicItems().some(g => g.id === state.codexGroupId)) {
    state.codexGroupId = 'codex-default'
  }

  function dshProtocol() {
    const cur = activeDsh()
    if (!cur) return 'DeepSeek Harness / 自定义 API（未配置）'
    return (cur.source === 'custom' ? '自定义 API · ' : 'dsh · ') + cur.name + ' · ' + cur.model
  }

  function codexProtocol() {
    const cur = activeCodex()
    const rt = resolveRuntimeGroup('codex', cur.id)
    if (rt?.source === 'custom' && rt.baseURL) return 'Codex 中转站 · ' + cur.name + ' · ' + cur.model
    const effortText = state.codexEffort ? ' · 思考:' + ({ low: '低', medium: '中', high: '高', xhigh: '极高' }[state.codexEffort] || state.codexEffort) : ''
    return (cur.id === 'codex-default' ? 'Codex CLI · 默认配置' : 'Codex CLI · ' + cur.model) + effortText
  }

  const switching = new Set()
  function emit(type, data) {
    const packet = JSON.stringify({ type, data })
    for (const ws of sockets.clients) if (ws.readyState === 1) ws.send(packet)
  }
  function save() {
    fs.writeFileSync(file + '.tmp', JSON.stringify(state), { flush: true })
    fs.renameSync(file + '.tmp', file)
  }
  function sync() { save(); emit('state', snapshot()) }
  function status(a, patch) { Object.assign(a, patch); emit('agent:status', a) }

  let checking
  function detect() {
    return checking ??= Promise.all(agents.map(async a => {
      if (['working', 'reviewing'].includes(a.status)) return
      if (switching.has(a.id)) return
      const group = choice(a.id)
      const result = (a.id === 'dsh' && !group)
        ? { ...a, status: 'offline', statusText: '未配置', activity: '未检测到 DeepSeek Harness，可在设置中「+ 添加自定义 API」', latency: 0 }
        : await health({ ...a }, signal, group)
      if (switching.has(a.id) || choice(a.id)?.id !== group?.id) return
      if (a.id === 'agy' && result.models) {
        agyModels = result.models
        if (agyModels.length && !agyModels.some(m => m.id === state.agyModel)) {
          state.agyModel = agyModels[0].id
        }
        delete result.models
      }
      if (a.id === 'dsh') result.protocol = dshProtocol()
      if (a.id === 'codex') result.protocol = codexProtocol()
      if (a.id === 'dsh' && result.status === 'idle' && fs.existsSync(failureFile)) {
        Object.assign(result, { status: 'offline', statusText: '受限', activity: denied, retry: true })
      } else result.retry = false
      if (!signal.aborted && !['working', 'reviewing'].includes(a.status)) status(a, result)
    })).then(() => emit('state', snapshot())).finally(() => { checking = null })
  }

  function message(c, sender, text, card, metadata = {}) {
    const agent = agents.find(a => a.id === sender)
    const m = {
      seq: c.messages.length + 1,
      ...metadata,
      channelId: c.id,
      id: randomUUID(),
      sender,
      name: agent?.name || (sender === 'owner' ? '你（产品负责人）' : 'TriFlow'),
      tag: agent?.role || (sender === 'owner' ? '总控' : 'Hub'),
      time: new Date().toLocaleString('zh-CN', { hour12: false }),
      text,
      card
    }
    c.messages.push(m)
    if (c.id !== state.currentChannel) c.unread++
    save(); emit('message:new', m); emit('state', snapshot())
    return m
  }

  function artifact(c, name, previewText, owner) {
    const item = { name, owner, previewText, path: 'studio.json#' + randomUUID(), updatedAt: new Date().toISOString() }
    c.artifacts.unshift(item)
    sync(); emit('artifact:sync', { channelId: c.id, artifacts: c.artifacts })
  }

  let queue = Promise.resolve()
  function schedule(c, round) {
    queue = queue.then(() => route(c, round)).catch(() => { if (!signal.aborted) emit('error', '接力中断，请检查本地数据目录') })
  }

  async function route(c, { pending, mode, question, rootSeq }) {
    let hops = 0
    while (pending.length && !signal.aborted) {
      if (hops === 4) {
        message(c, 'hub', '本轮已达 4 跳，自动接力暂停。', {
          type: 'approval',
          title: '是否继续下一轮？',
          badge: '待拍板',
          items: pending.map(p => ({ text: agents.find(a => a.id === p.id).name + ' · ' + (c.messages[p.seq - 1]?.text ?? p.input ?? '').slice(-90) })),
          round: { pending, mode, question, rootSeq }
        })
        return
      }
      const { id, seq, input } = pending.shift()
      const source = c.messages[seq - 1] ?? { sender: 'owner', text: input || question }
      const group = choice(id)
      const scopes = c.messages[rootSeq - 1]?.scopes
      if (scopes?.[id] && scopes[id] !== group?.id) {
        message(c, 'hub', '所选模型已改变，请重新点名。', undefined, { kind: 'needsApproval' })
        continue
      }
      const sessionKey = JSON.stringify([c.id, id, group?.id])
      const session = state.sessions[sessionKey]
      const a = agents.find(a => a.id === id)
      if (switching.has(id)) { message(c, 'hub', a.name + ' 正在切换模型，请稍后重新点名'); continue }
      if (a.status === 'offline' && !a.retry) {
        message(c, 'hub', a.name + ' 未连接 · ' + a.activity); continue
      }
      hops++
      const previous = { ...a }
      status(a, { status: id === 'dsh' ? 'reviewing' : 'working', statusText: id === 'dsh' ? '审查中' : '思考中', activity: '# ' + c.name + ' · ' + source.text.slice(0, 50) })
      let result
      try {
        const prompt = withHistory(c, session, id, source, rootSeq, group?.id)
        result = await invoke({ ...a }, prompt, signal, group, session?.nativeSessionId)
        if (result?.kind === 'needsApproval') {
          status(a, { ...previous, activity: '等待引擎权限确认' })
          message(c, 'hub', a.name + ' 请求权限，请在引擎中确认。', undefined, { kind: 'needsApproval' })
          continue
        }
        if (result?.kind !== 'answer' || !result.text?.trim() || !result.nativeSessionId ||
          (session && result.nativeSessionId !== session.nativeSessionId)) throw Object.assign(Error(), { code: result?.code })
      } catch (err) {
        if (signal.aborted) return
        if (id === 'dsh' && err.code === 'DSH_AUTH') fs.writeFileSync(failureFile, '403')
        const activity = failure(err.code)
        status(a, { status: 'offline', statusText: '失败', activity, retry: err.code === 'DSH_AUTH' })
        message(c, 'hub', a.name + ' · ' + activity, undefined, { kind: 'error' }); continue
      }
      if (signal.aborted) return
      if (id === 'dsh' && fs.existsSync(failureFile)) fs.unlinkSync(failureFile)
      status(a, { ...previous, status: 'idle', statusText: '待命', retry: false, activity: '已收到真实回复' })
      const text = result.text
      const code = text.match(/\x60{3}[^\n]*\n([\s\S]+?)\x60{3}/)
      const steps = text.split('\n').filter(s => /^\s*(?:\d+[.、]|[-*])\s+/.test(s))
      let card
      if (code) {
        const name = a.short + '-' + (c.artifacts.length + 1) + '.txt'
        artifact(c, name, code[1], id)
        card = { type: 'code', title: name, badge: '共享产物', code: code[1] }
      } else if (steps.length > 1) card = { type: 'steps', title: '步骤', badge: a.short, items: steps.map(text => ({ text })) }
      state.sessions[sessionKey] = { nativeSessionId: result.nativeSessionId, lastSeenSeq: c.messages.length + 1 }
      const answer = message(c, id, text, card, { kind: 'answer', shared: true, rootSeq, scopes })
      if (mode === 'auto_relay') {
        for (const next of targets(text, [], true)) {
          if (next !== id && !pending.some(p => p.id === next)) pending.push({ id: next, seq: answer.seq })
        }
      }
    }
  }

  async function action({ type, data: d = {} }) {
    if (type === 'customProvider:add') {
      const agentId = d.agentId === 'codex' ? 'codex' : 'dsh'
      const name = value(d.name, 60)
      const rawUrl = typeof d.baseURL === 'string' ? d.baseURL.trim() : ''
      let baseURL = ''
      if (rawUrl || agentId !== 'codex') {
        baseURL = value(rawUrl, 300)
        const parsed = new URL(baseURL)
        check(['https:', 'http:'].includes(parsed.protocol))
        if (parsed.protocol === 'http:') check(['127.0.0.1', 'localhost'].includes(parsed.hostname))
      }
      const model = value(d.model, 120)
      const apiKey = typeof d.apiKey === 'string' ? d.apiKey.trim().slice(0, 300) : ''
      const prefix = agentId === 'codex' ? 'cdx-' : 'custom-'
      const id = prefix + randomUUID().slice(0, 8)
      customProviders.push({ id, agentId, name, baseURL, model, apiKey })
      saveSecrets()
      if (agentId === 'codex') selectCodexGroup(id)
      else selectDshGroup(id)
      sync()
      await detect()
      return
    }
    if (type === 'customProvider:delete') {
      const idx = customProviders.findIndex(p => p.id === d.id)
      check(idx >= 0)
      const removed = customProviders[idx]
      customProviders.splice(idx, 1)
      saveSecrets()
      const ownerAgent = removed.agentId === 'codex' ? 'codex' : 'dsh'
      if (ownerAgent === 'codex' && state.codexGroupId === d.id) {
        state.codexGroupId = 'codex-default'
      } else if (state.groupId === d.id) {
        const next = allDshPublicItems()[0]
        state.groupId = next ? next.id : null
      }
      sync()
      await detect()
      return
    }
    if (type === 'workspace:update') {
      const a = agents.find(x => x.id === d.agentId)
      check(a)
      const nextDir = value(d.dir, 300)
      check(path.isAbsolute(nextDir))
      fs.mkdirSync(nextDir, { recursive: true })
      state.workspaces[a.id] = nextDir
      a.dir = nextDir
      sync()
      await detect()
      return
    }
    if (type === 'modelGroup:select') {
      const a = [agy, codexAgent, dsh].find(a => a.id === d.agentId)
      check(a && !switching.has(a.id) && !['working', 'reviewing'].includes(a.status))
      if (a === agy) {
        check(agyModels.some(m => m.id === d.groupId))
        state.agyModel = d.groupId
        save()
      } else if (a === codexAgent) {
        selectCodexGroup(d.groupId, d.effort)
      } else {
        selectDshGroup(d.groupId)
      }
      const selected = choice(a.id)
      switching.add(a.id)
      const start = performance.now()
      const nextProto = a === agy ? 'agy CLI · ' + selected.id
        : a === codexAgent ? codexProtocol()
        : dshProtocol()
      status(a, { status: 'working', statusText: '检测中', activity: '正在验证短句回包', protocol: nextProto })
      emit('state', snapshot())
      try {
        const result = await health({ ...a }, signal, selected)
        check(result.status === 'idle')
        const reply = await invoke({ ...a }, 'Reply exactly TRIFLOW_OK. No tools.', signal, selected)
        if (reply.kind !== 'answer' || reply.text?.trim() !== 'TRIFLOW_OK') throw Object.assign(Error(), { code: reply.code })
        status(a, { status: 'idle', statusText: '待命', retry: false, activity: 'TRIFLOW_OK · ' + Math.round(performance.now() - start) + ' ms', latency: result.latency })
      } catch (err) {
        if (a === dsh && err.code === 'DSH_AUTH') fs.writeFileSync(failureFile, '403')
        status(a, { status: 'offline', statusText: '失败', retry: true, activity: failure(err.code) })
      } finally {
        switching.delete(a.id)
        emit('state', snapshot())
        emit('modelGroup:result', { ...(a === dsh ? {} : { agentId: a.id }), groupId: selected.id, ok: a.status === 'idle' })
      }
      return
    }
    if (type === 'probe') { await detect(); return }
    if (type === 'theme') { check(['light', 'dark', 'system'].includes(d.theme)); state.theme = d.theme; sync(); return }
    if (type === 'channel:create') {
      const item = channel(value(d.name, 50))
      state.channels.push(item); state.currentChannel = item.id; sync(); return
    }
    const c = state.channels.find(x => x.id === d.channelId); check(c)
    if (type === 'channel:switch') { state.currentChannel = c.id; c.unread = 0 }
    else if (type === 'mode') { check(modes.includes(d.mode)); c.mode = d.mode }
    else if (type === 'message:send') {
      const text = value(d.text), mode = d.mode ?? c.mode
      check(modes.includes(mode))
      const selected = targets(text, d.targets ?? [])
      check(selected.length || mode === 'discuss_only')
      const scopes = Object.fromEntries(ids.map(id => [id, choice(id)?.id]))
      const post = message(c, 'owner', text, undefined, { shared: mode !== 'discuss_only', scopes })
      if (mode !== 'discuss_only') schedule(c, { mode, rootSeq: post.seq, pending: selected.map(id => ({ id, seq: post.seq })) })
      return
    } else if (type === 'approval:action') {
      const card = c.messages.find(m => m.id === d.messageId)?.card
      check(card?.type === 'approval' && card.round && typeof d.approved === 'boolean')
      const note = d.note ? value(d.note, 500) : ''
      const round = card.round
      delete card.round
      card.badge = d.approved ? '已通过' : '已终止'
      message(c, 'hub', card.badge + (note ? ' · ' + note : ''))
      if (d.approved) schedule(c, round)
      return
    } else if (type === 'artifact:add') {
      artifact(c, value(d.name, 120), value(d.previewText, 48000), 'owner'); return
    } else if (['task:create', 'task:update', 'task:delete'].includes(type)) {
      const fresh = type === 'task:create'
      const t = fresh ? { id: randomUUID(), owner: 'codex', progress: 0, done: false } : c.tasks.find(x => x.id === d.id)
      check(t)
      if (type === 'task:delete') c.tasks = c.tasks.filter(x => x !== t)
      else {
        const title = value(d.title ?? t.title, 240), owner = d.owner ?? t.owner
        let progress = d.progress ?? t.progress
        check(ids.includes(owner) && Number.isInteger(progress) && progress >= 0 && progress <= 100)
        check(d.done === undefined || typeof d.done === 'boolean')
        if (d.done === true) progress = 100
        if (d.done === false && progress === 100) progress = 0
        Object.assign(t, { title, owner, progress, done: progress === 100 })
        if (fresh) c.tasks.unshift(t)
      }
      save(); emit('task:sync', { channelId: c.id, tasks: c.tasks })
    } else throw Error()
    sync()
  }

  if (process.argv.includes('--smoke')) state.currentChannel = 'triflow'
  const iconFile = path.join(root, 'design/app-icon.png')
  const iconBytes = fs.existsSync(iconFile) ? fs.readFileSync(iconFile) : null
  const html = fs.readFileSync(path.join(root, 'design/ui-prototype.html'), 'utf8').split('// Interactive App State')[0]
    .replace('</style>', fs.readFileSync(path.join(root, 'extra.css'), 'utf8') + '</style>')
    .replace('<div class="app-logo">TF</div>', iconBytes ? '<img class="app-logo-img" src="/app-icon.png" alt="TriFlow">' : '<div class="app-logo">TF</div>')
    .replace('3/3 在线', '检测中') + '</script><script src="/client.js"></script></body></html>'
  const client = fs.readFileSync(path.join(root, 'client.js'))
  let origin
  const server = http.createServer(async (req, res) => {
    function reply(code, body = '', mime = 'application/json') {
      res.writeHead(code, {
        'Content-Type': mime + (mime.startsWith('image/') ? '' : '; charset=utf-8'),
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' " + origin.replace('http', 'ws') + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      })
      res.end(body)
    }
    if ('http://' + req.headers.host !== origin) return reply(403)
    if (req.url === '/') return reply(200, html, 'text/html')
    if (req.url === '/client.js') return reply(200, client, 'text/javascript')
    if (req.url === '/app-icon.png' && iconBytes) return reply(200, iconBytes, 'image/png')
    if (req.url === '/favicon.ico') return reply(204)
    if (req.headers['x-triflow'] !== key) return reply(403)
    if (req.url === '/api/state') return reply(200, JSON.stringify(snapshot()))
    if (req.url !== '/api/event' || req.method !== 'POST') return reply(404)
    try {
      const parts = []; let size = 0
      for await (const b of req) { check((size += b.length) <= 131072); parts.push(b) }
      await action(JSON.parse(Buffer.concat(parts)))
      reply(200, '{"ok":true}')
    } catch { reply(400, '{"ok":false}') }
  })
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws' || req.headers.origin !== origin || 'http://' + req.headers.host !== origin || req.headers['sec-websocket-protocol'] !== key) return socket.destroy()
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate())
      ws.send(JSON.stringify({ type: 'state', data: snapshot() }))
      ws.on('message', async raw => {
        try { await action(JSON.parse(raw)) } catch { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', data: '操作无效，请检查输入或刷新状态' })) }
      })
    })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + server.address().port
  await detect()
  save()
  return {
    origin,
    key,
    async idle() { await queue },
    async close() {
      controller.abort()
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

if (import.meta.main) {
  const hub = await start(process.argv.includes('--smoke') ? { dir: path.join(root, 'data', 'smoke') } : undefined)
  process.stdout.write(hub.origin + '/#' + hub.key + '\n')
  process.stdin.resume()
  process.stdin.once('end', async () => { await hub.close(); process.exit() })
}
