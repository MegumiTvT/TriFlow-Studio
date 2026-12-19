import {monitor,cancellable} from './parallel.mjs'
import {box,inside,storageStats,pruneAttachments} from './attachments.mjs'
import {desktop,connection,shouldCompact} from './codex-app-server.mjs'
import {resolveCodexRunner} from './adapters.mjs'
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
  return { name, id, desc: '三方自由协作频道', permission:'read', mode: modes[0], unread: 0, messages: [], tasks: [], artifacts: [] }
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
function withHistory(c, session, id, source, rootSeq, groupId, refs) {
  const seen = session?.lastSeenSeq ?? 0
  const rows = []
  let budget = 24000
  for (let i = c.messages.length - 1; i >= seen; i--) {
    const m = c.messages[i]
    if (m.seq === source.seq || m.sender === id || m.sender === 'hub' || !m.shared || (m.sender === 'owner' && m.seq > rootSeq)) continue
    refs.push(...(m.attachments||[]))
    if (!budget) continue
    const part = m.text.slice(-Math.min(16000, budget))
    rows.unshift({ author: m.name, text: part })
    budget -= part.length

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
  invoke = ask, appServer,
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
  const prefFile=path.join(dir,'local-prefs.json')
  const defaultPrefs={sharedHabits:'',turnTimeoutSec:1200,desktop:true,codexFullAccess:false,policy:'api_key_only',threshold:85,tail:'',retentionDays:14,maxStorageMB:500}
  let prefs=fs.existsSync(prefFile)?{...defaultPrefs,...JSON.parse(fs.readFileSync(prefFile,'utf8'))}:defaultPrefs
  const validTimeout=n=>Number.isInteger(n)&&n>=60&&n<=3600
  if(!validTimeout(prefs.turnTimeoutSec))prefs.turnTimeoutSec=1200
  if(typeof prefs.sharedHabits!=='string')prefs.sharedHabits=''
  prefs.codexFullAccess = Boolean(prefs.codexFullAccess)
  function applyRetention() {
    const maxAgeDays=Number.isFinite(prefs.retentionDays)?prefs.retentionDays:14
    const maxTotalBytes=(Number.isFinite(prefs.maxStorageMB)&&prefs.maxStorageMB>0?prefs.maxStorageMB:500)*1024*1024
    return pruneAttachments(dir,state.channels,{maxAgeDays,maxTotalBytes})
  }
  const agents = structuredClone(members)
  state.sessions ??= {}
  state.workspaces ??= {}
  state.disabledAgents = Array.isArray(state.disabledAgents) ? [...new Set(state.disabledAgents.filter(id => ids.includes(id)))] : []
  const isEnabled = id => !state.disabledAgents.includes(id)
  state.agyModel ??= defaultModel
  state.codexGroupId ??= 'codex-default'
  state.codexEffort = codexEfforts.includes(state.codexEffort) ? state.codexEffort : ''
  for (const a of agents) {
    a.enabled = isEnabled(a.id)
    if (!a.enabled) Object.assign(a, { status: 'offline', statusText: '已关闭', activity: '已在设置中关闭' })
    a.dir = state.workspaces[a.id] || path.join(dir,'workspaces',a.id)
    isolated(a,a.dir)
    fs.mkdirSync(a.dir,{recursive:true})
  }
  function isolated(a,candidate) {
    check(path.isAbsolute(candidate) && !/^\\\\/.test(candidate))
    const p=path.resolve(candidate), data=fs.realpathSync(dir)
    const managed=path.join(data,'workspaces',a.id)
    let parent=p
    while(!fs.existsSync(parent)){
      check(path.dirname(parent)!==parent)
      parent=path.dirname(parent)
    }
    const resolved=path.resolve(fs.realpathSync(parent),path.relative(parent,p))
    check(resolved!==path.parse(resolved).root && resolved!==path.dirname(data))
    if(inside(data,resolved) || inside(path.resolve(dir),p)){
      check(p===path.resolve(dir,'workspaces',a.id) && resolved===managed)
    }
    return p
  }
  for (const c of state.channels) c.permission ??= 'read'
  for (const c of state.channels) c.messages.forEach((m, i) => { m.seq = i + 1 })
  const agy = agents.find(a => a.id === 'agy')
  const codexAgent = agents.find(a => a.id === 'codex')
  const dsh = agents.find(a => a.id === 'dsh')

  let agyModels = []
  let discoveredDsh = normalizeDiscovered(await listGroups(new AbortController().signal, dsh.dir))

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
    code === 'CODEX_LOCK' ? '桌面端对话正被占用，请等待前台完成或新建对话'
      : code === 'AGY_LOCATION' ? 'Google 400 · 当前地区不支持此服务（请切换代理至美/日/新等地区）'
      : code === 'AGY_DENIED' ? '反重力工具调用被拒绝或中断（请确认已切到「协同实干」模式）'
      : code === 'TIMEOUT' ? '调用超时，未收到完整回复'
      : code === 'RATE_LIMIT' ? '模型限流或额度不足'
      : code === 'DSH_AUTH' ? denied
      : '调用未完成，请检查登录、模型配置或网络'
  const controller = new AbortController(), { signal } = controller
  const jobs=new Set()
  let rpc, desktopClient, busy=0
  function codexServer() {
    if (appServer) return appServer
    if (!rpc || rpc.closed) {
      rpc=connection(resolveCodexRunner(),codexAgent.dir,signal)
      desktopClient=desktop(rpc)
    }
    return desktopClient
  }
  async function releaseCodex(threadId) {
    const activeCodex = [...jobs].some(job => job.active.has(codexAgent))
    if (activeCodex) return
    const client = appServer || desktopClient
    if (threadId && client?.release) {
      try { await client.release(threadId) } catch {}
    }
    if (!appServer && rpc && !rpc.closed) {
      rpc.close()
      rpc = null
      desktopClient = null
    }
  }
  function contextUsageFor(c, id) {
    if (!c) return null
    const group = choice(id)
    const s = state.sessions[sessionId(c, id, group)]
    if (!s) return null
    const hasUsage = s.usage && Number.isFinite(s.usage.usedTokens) && s.usage.usedTokens > 0
    const hasTurns = id === 'codex' && !group?.baseURL && Number.isFinite(s.turnCount) && s.turnCount > 0
    if (!hasUsage && !hasTurns) return null
    return {
      ...(hasUsage ? s.usage : {}),
      ...(hasTurns ? { turns: s.turnCount, maxTurns: prefs.threshold } : {})
    }
  }
  function options(c,group) {
    return {cwd:codexAgent.dir,name:c.name,write:c.permission==='write',fullAccess:Boolean(prefs.codexFullAccess),model:group?.id==='codex-default'?undefined:group?.model,effort:group?.effort}
  }
  function sessionId(c,id,group) {
    return JSON.stringify([c.id,id,group?.id,...(id==='codex' && !group?.baseURL && !prefs.desktop ? ['exec'] : [])])
  }
  function binding(c) {
    const group=choice('codex')
    return prefs.desktop && !group.baseURL ? state.sessions[sessionId(c,'codex',group)]?.nativeSessionId : undefined
  }
  const key = randomBytes(32).toString('hex')
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 131072 })

  const snapshot = () => {
    const { sessions, ...publicState } = state
    const curChannel = state.channels.find(c => c.id === state.currentChannel) || state.channels[0]
    return {
      ...publicState,
      busy:jobs.size>0,
      busyChannels:[...new Set([...jobs].map(job=>job.c.id))],
      channels:state.channels.map(({files,...c})=>({...c,binding:binding(c)})),
      agents:agents.map(a => ({ ...a, enabled: isEnabled(a.id), contextUsage: contextUsageFor(curChannel, a.id) })),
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
  const switchControllers = new Map()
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
    return checking ??= Promise.resolve().then(async () => {
      if (!isEnabled('dsh')) return
      try {
        const fresh = normalizeDiscovered(await listGroups(signal, dsh.dir))
        if (fresh.length || !customPublicFor('dsh').length) {
          discoveredDsh = fresh
          const allDsh = allDshPublicItems()
          if (state.groupId && !allDsh.some(g => g.id === state.groupId)) {
            const prefix = state.groupId.split('-')[0]
            const next = allDsh.find(g => g.id === prefix || g.name.toLowerCase() === prefix) || allDsh[0]
            state.groupId = next ? next.id : null
          }
        }
      } catch {}
    }).then(() => Promise.all(agents.map(async a => {
      if (!isEnabled(a.id)) {
        Object.assign(a, { enabled: false, status: 'offline', statusText: '已关闭', activity: '已在设置中关闭', retry: false })
        return
      }
      if (['working', 'reviewing'].includes(a.status)) return
      if (switching.has(a.id)) return
      const group = choice(a.id)
      const result = (a.id === 'dsh' && !group)
        ? { ...a, status: 'offline', statusText: '未配置', activity: '未检测到 DeepSeek Harness，可在设置中「+ 添加自定义 API」', latency: 0 }
        : await health({ ...a }, signal, group)
      if (!isEnabled(a.id) || switching.has(a.id) || choice(a.id)?.id !== group?.id) return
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
      result.enabled = true
      if (!signal.aborted && !['working', 'reviewing'].includes(a.status)) status(a, result)
    }))).then(() => emit('state', snapshot())).finally(() => { checking = null })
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
  function notify(){ emit('state',snapshot()) }
  function schedule(c, round) {
    const ctrl=new AbortController()
    const job={c,ctrl,rootSeq:round.rootSeq,signal:AbortSignal.any([signal,ctrl.signal]),active:new Set()}
    jobs.add(job)
    busy++
    round.write ??= c.permission==='write'
    notify()
    queue=queue.then(async()=>{
      if(job.signal.aborted)return
      try { await route(c,round,job) }
      catch { if(!job.signal.aborted)emit('error','接力中断，请检查本地数据目录') }
      finally { if(jobs.delete(job)){busy--;notify()} }
    })
  }

  function stop(channelId) {
    check(channelId==null || state.channels.some(c=>c.id===channelId))
    const affected=new Set()
    for(const job of jobs){
      if(channelId && job.c.id!==channelId)continue
      affected.add(job.c)
      const post=job.c.messages[job.rootSeq-1]
      if(post?.sender==='owner')post.shared=false
      jobs.delete(job)
      busy--
      job.ctrl.abort()
      for(const a of job.active)status(a,{status:'idle',statusText:'待命',activity:'已手动停止',retry:false})
    }
    for(const c of state.channels){
      if(channelId && c.id!==channelId)continue
      for(const m of c.messages) {
        if(m.card?.round){
          delete m.card.round
          m.card.badge='已终止'
          affected.add(c)
        }
      }
    }
    for(const c of affected)message(c,'hub','已手动停止当前执行，排队任务已清空',undefined,{kind:'stopped'})
  }

  async function route(c,{pending,mode,question,rootSeq,write},round) {
    let hops=0
    while(pending.length && !round.signal.aborted){
      if(hops===4){
        message(c,'hub','本轮已达 4 跳，自动接力暂停。',{
          type:'approval',title:'是否继续下一轮？',badge:'待拍板',
          items:pending.map(p=>({text:agents.find(a=>a.id===p.id).name+' · '+(c.messages[p.seq-1]?.text??p.input??'').slice(-90)})),
          round:{pending,mode,question,rootSeq,write}
        })
        return
      }
      const batch=pending.splice(0,4-hops).filter(p=>isEnabled(p.id))
      if(!batch.length)continue
      const workers=batch.map(p=>agents.find(a=>a.id===p.id)).filter(a=>isEnabled(a.id) && !switching.has(a.id) && (a.status!=='offline'||a.retry))
      for(const a of workers)isolated(a,a.dir)
      const audit=write && c.permission==='write' && workers.length>1 ? monitor(workers,[fs.realpathSync(dir)]) : null
      const mentionTags = { agy: '@反重力', codex: '@Codex', dsh: '@DeepSeek' }
      const enabledNames = agents.filter(a => isEnabled(a.id)).map(a => `${a.name}（${mentionTags[a.id]}）`)
      const disabledNames = agents.filter(a => !isEnabled(a.id)).map(a => `${a.name}（${mentionTags[a.id]}）`)
      const rosterHint = disabledNames.length
        ? `当前已开启成员仅：${enabledNames.join('、') || '无'}。以下成员已关闭：${disabledNames.join('、')}。严禁 @ 已关闭成员或向其派活，原分配给已关闭成员的任务请由当前已开启成员直接承接。`
        : ''
      const results=await Promise.allSettled(batch.map(p=>{
        const instructions=[
          rosterHint,
          prefs.sharedHabits.trim() && '团队共享工作习惯（遵守当前权限）\n'+prefs.sharedHabits,
          audit?.includes(p.id) && '当前多位成员并行共享同一工作目录，请严格只修改明确指派给你的文件，禁止改动其他成员负责的文件'
        ].filter(Boolean).map(line=>'\n'+line+'\n').join('')
        return respond(c,p,round,{rootSeq,write,question,instructions,audit})
      }))
      if(round.signal.aborted)return
      hops+=batch.length
      if(audit?.conflicts.size)message(c,'hub','以下文件可能被多位成员改动，请核对差异。',{
        type:'conflict',title:'并行文件冲突提醒',badge:'待核对',
        items:[...audit.conflicts].slice(0,30).map(text=>({text}))
      })
      for(const result of results){
        if(result.status==='rejected'){emit('error','成员执行中断，请检查本地数据目录');continue}
        const answer=result.value
        if(!answer || mode!=='auto_relay')continue
        for(const id of targets(answer.text,[],true)){
          if(id!==answer.sender && isEnabled(id) && !pending.some(p=>p.id===id))pending.push({id,seq:answer.seq})
        }
      }
    }
  }

  async function respond(c,{id,seq,input},round,{rootSeq,write,question,instructions,audit}) {
    const source = c.messages[seq - 1] ?? { sender: 'owner', text: input || question }
    const group = choice(id)
    const scopes = c.messages[rootSeq - 1]?.scopes
    if (scopes?.[id] && scopes[id] !== group?.id) {
      message(c, 'hub', '所选模型已改变，请重新点名。', undefined, { kind: 'needsApproval' })
      return
    }
    const sessionKey = sessionId(c,id,group)
    const session = state.sessions[sessionKey]
    const a = agents.find(a => a.id === id)
    if (!isEnabled(id)) return
    if (switching.has(id)) { message(c, 'hub', a.name + ' 正在切换模型，请稍后重新点名'); return }
    if (a.status === 'offline' && !a.retry) {
      message(c, 'hub', a.name + ' 未连接 · ' + a.activity); return
    }
    const call=new AbortController()
    const signal=AbortSignal.any([round.signal,call.signal])
    const timeoutMs=prefs.turnTimeoutSec*1000
    const timer=setTimeout(()=>call.abort(Object.assign(Error('timeout'),{code:'TIMEOUT'})),timeoutMs)
    round.active.add(a)
    const lastSeenSeq=c.messages.find(m=>m.sender==='owner' && m.seq>rootSeq)?.seq-1 || c.messages.length
    let codexThreadToRelease = null
    try {
      const previous = { ...a }
      status(a, { status: 'working', statusText: '思考中', activity: '# ' + c.name + ' · ' + source.text.slice(0, 50) })
      let result, files, native
      try {
        isolated(a,a.dir)
        files=box(dir,c)
        const refs=[...(source.attachments||[])]
        const prompt=withHistory(c,session,id,source,rootSeq,group?.id,refs)
        const context=files.context(refs,id==='agy')
        native=id==='codex' && !group?.baseURL && prefs.desktop && (invoke===ask || appServer) ? codexServer() : undefined
        const opts={...options(c,group),timeoutMs,instructions,...context,write:write && c.permission==='write',server:native}
        try {
          result=await cancellable(signal,()=>invoke({...a},prompt+context.note,signal,group,session?.nativeSessionId,opts))
          signal.throwIfAborted()
        } finally { context.release() }
        if (result?.kind === 'needsApproval') {
          status(a, { ...previous, activity: '等待引擎权限确认' })
          message(c, 'hub', a.name + ' 请求权限，请在引擎中确认。', undefined, { kind: 'needsApproval' })
          return
        }
        if (result?.kind !== 'answer' || !result.text?.trim() || !result.nativeSessionId ||
          (session && result.nativeSessionId !== session.nativeSessionId)) throw Object.assign(Error(), { code: result?.code })
      } catch (err) {
        if (round.signal.aborted) return
        if (id === 'dsh' && err.code === 'DSH_AUTH') fs.writeFileSync(failureFile, '403')
        const activity = failure(call.signal.aborted?'TIMEOUT':err.code)
        status(a, { status: 'offline', statusText: '失败', activity, retry: err.code === 'DSH_AUTH' || err.code === 'CODEX_LOCK' })
        message(c, 'hub', a.name + ' · ' + activity, undefined, { kind: 'error' }); return
      }
      if (signal.aborted) return
      if (choice(id)?.id!==group?.id) {
        status(a,{status:'idle',statusText:'待命',activity:'模型已切换'})
        message(c,'hub','所选模型已改变，请重新点名。',undefined,{kind:'needsApproval'})
        return
      }
      if (id === 'dsh' && fs.existsSync(failureFile)) fs.unlinkSync(failureFile)
      status(a, { ...previous, status: 'idle', statusText: '待命', retry: false, activity: '已收到真实回复' })
      const text = result.text
      audit?.finish(id,text)
      const code = text.match(/\x60{3}[^\n]*\n([\s\S]+?)\x60{3}/)
      const steps = text.split('\n').filter(s => /^\s*(?:\d+[.、]|[-*])\s+/.test(s))
      let card
      if (code) {
        const name = a.short + '-' + (c.artifacts.length + 1) + '.txt'
        artifact(c, name, code[1], id)
        card = { type: 'code', title: name, badge: '共享产物', code: code[1] }
      } else if (steps.length > 1) card = { type: 'steps', title: '步骤', badge: a.short, items: steps.map(text => ({ text })) }
      const entry=state.sessions[sessionKey]={nativeSessionId:result.nativeSessionId,lastSeenSeq, ...(result.usage || session?.usage ? { usage: result.usage || session?.usage } : {})}
      if (id==='codex') {
        entry.turnCount=(session?.turnCount||0)+1
        if (native) codexThreadToRelease = entry.nativeSessionId
      }
      const attachments=write && c.permission==='write' ? files.snapshots(text,a.dir) : []
      if (attachments.length) applyRetention()
      for (const f of attachments) c.artifacts.unshift({name:f.name,owner:id,attachment:f,updatedAt:new Date().toISOString()})
      const answer=message(c,id,text,card,{kind:'answer',shared:true,rootSeq,scopes,attachments})
      if (id==='codex' && !group?.baseURL && (invoke===ask || appServer) && entry.turnCount>=prefs.threshold && prefs.policy!=='off') {
        try {
          let provider=result.provider
          if (!native) {
            native=codexServer()
            const resumed=await cancellable(signal,()=>native.resume(options(c,group),entry.nativeSessionId))
            provider=resumed.modelProvider||resumed.thread.modelProvider
            codexThreadToRelease = entry.nativeSessionId
          }
          const api=prefs.policy==='api_key_only' && await cancellable(signal,()=>native.apiMode(provider))
          if (shouldCompact(prefs,entry.turnCount,api)) {
            await cancellable(signal,()=>native.compact(entry.nativeSessionId,{signal,timeoutMs}))
            signal.throwIfAborted()
            entry.turnCount=0
            delete entry.usage
            message(c,'hub','Codex 已自动完成原生上下文压缩')
            if (prefs.tail) emit('local:notice',{channelId:c.id})
          }
        } catch { if(!round.signal.aborted)message(c,'hub','Codex 原生压缩未确认，保留计数。请检查桌面端占用。') }
      }
      return answer
    } finally {
      clearTimeout(timer)
      round.active.delete(a)
      if (id === 'codex' && codexThreadToRelease) await releaseCodex(codexThreadToRelease)
    }
  }

  async function action({ type, data: d = {} }) {
    if(type==='round:stop')return stop(d.global===true?null:d.channelId)
    if (type === 'agent:toggle') {
      check(!busy && !switching.size && ids.includes(d.agentId) && typeof d.enabled === 'boolean')
      const a = agents.find(x => x.id === d.agentId)
      if (d.enabled) {
        state.disabledAgents = state.disabledAgents.filter(x => x !== a.id)
        Object.assign(a, { enabled: true, status: 'offline', statusText: '检测中', activity: '正在重新连接', retry: false })
        sync()
        await detect()
      } else {
        if (!state.disabledAgents.includes(a.id)) state.disabledAgents.push(a.id)
        Object.assign(a, { enabled: false, status: 'offline', statusText: '已关闭', activity: '已在设置中关闭', retry: false })
        sync()
      }
      return
    }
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
    if (type==='workspace:update' || type==='workspace:all') {
      check(!busy && !switching.size)
      const changes=(type==='workspace:all'?agents:[agents.find(a=>a.id===d.agentId)]).map(a=>{
        check(a)
        const p=isolated(a,value(type==='workspace:all'?d.dirs?.[a.id]:d.dir,500))
        return {a,p}
      })
      for(const {a,p} of changes){
        fs.mkdirSync(p,{recursive:true})
        isolated(a,p)
        check(fs.statSync(p).isDirectory())
      }
      for(const {a,p} of changes){
        if(a.dir!==p)for(const k of Object.keys(state.sessions))if(JSON.parse(k)[1]===a.id)delete state.sessions[k]
        a.dir=state.workspaces[a.id]=p
      }
      sync()
      await detect()
      return
    }
    if (type === 'modelGroup:cancel') {
      const a = [agy, codexAgent, dsh].find(x => x.id === d.agentId)
      check(a)
      const ctrl = switchControllers.get(a.id)
      if (ctrl) ctrl.abort()
      switching.delete(a.id)
      switchControllers.delete(a.id)
      status(a, { status: 'offline', statusText: '已取消', retry: true, activity: '已取消重测，可选择其他模型组保存' })
      emit('state', snapshot())
      return
    }
    if (type === 'modelGroup:select') {
      const a = [agy, codexAgent, dsh].find(a => a.id === d.agentId)
      check(a && (!['working', 'reviewing'].includes(a.status) || switching.has(a.id)))
      if (switchControllers.has(a.id)) {
        switchControllers.get(a.id).abort()
        switchControllers.delete(a.id)
        switching.delete(a.id)
      }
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
      const probeCtrl = new AbortController()
      switchControllers.set(a.id, probeCtrl)
      const onHubAbort = () => probeCtrl.abort()
      signal.addEventListener('abort', onHubAbort, { once: true })
      const probeTimer = setTimeout(() => probeCtrl.abort(), 25000)
      const start = performance.now()
      const nextProto = a === agy ? 'agy CLI · ' + selected.id
        : a === codexAgent ? codexProtocol()
        : dshProtocol()
      status(a, { status: 'working', statusText: '检测中', activity: '正在验证短句回包（25秒超时，可随时取消）', protocol: nextProto })
      emit('state', snapshot())
      try {
        const result = await health({ ...a }, probeCtrl.signal, selected)
        check(result.status === 'idle')
        const reply = await invoke({ ...a }, 'Reply exactly TRIFLOW_OK. No tools.', probeCtrl.signal, selected, undefined, { timeoutMs: 25000 })
        if (probeCtrl.signal.aborted) throw Object.assign(Error(), { code: 'TIMEOUT' })
        if (reply.kind !== 'answer' || reply.text?.trim() !== 'TRIFLOW_OK') throw Object.assign(Error(), { code: reply.code })
        if (switchControllers.get(a.id) === probeCtrl) {
          status(a, { status: 'idle', statusText: '待命', retry: false, activity: 'TRIFLOW_OK · ' + Math.round(performance.now() - start) + ' ms', latency: result.latency })
        }
      } catch (err) {
        if (switchControllers.get(a.id) === probeCtrl) {
          if (a === dsh && err.code === 'DSH_AUTH') fs.writeFileSync(failureFile, '403')
          const code = probeCtrl.signal.aborted ? 'TIMEOUT' : err.code
          status(a, { status: 'offline', statusText: '失败', retry: true, activity: failure(code) })
        }
      } finally {
        clearTimeout(probeTimer)
        signal.removeEventListener('abort', onHubAbort)
        if (switchControllers.get(a.id) === probeCtrl) {
          switchControllers.delete(a.id)
          switching.delete(a.id)
          emit('state', snapshot())
          emit('modelGroup:result', { ...(a === dsh ? {} : { agentId: a.id }), groupId: selected.id, ok: a.status === 'idle' })
        }
      }
      return
    }
    if (type==='prefs') {
      check(!busy && typeof d.desktop==='boolean' && ['always','off','api_key_only'].includes(d.policy))
      check(Number.isSafeInteger(d.threshold) && d.threshold>0 && typeof d.tail==='string' && d.tail.length<=4000)
      const retentionDays=d.retentionDays===undefined?prefs.retentionDays:d.retentionDays
      const maxStorageMB=d.maxStorageMB===undefined?prefs.maxStorageMB:d.maxStorageMB
      check(Number.isSafeInteger(retentionDays) && retentionDays>=0 && retentionDays<=3650)
      check(Number.isSafeInteger(maxStorageMB) && maxStorageMB>=10 && maxStorageMB<=10240)
      const turnTimeoutSec=d.turnTimeoutSec===undefined?prefs.turnTimeoutSec:d.turnTimeoutSec
      const sharedHabits=d.sharedHabits===undefined?prefs.sharedHabits:d.sharedHabits
      const codexFullAccess=d.codexFullAccess===undefined?prefs.codexFullAccess:Boolean(d.codexFullAccess)
      check(validTimeout(turnTimeoutSec) && typeof sharedHabits==='string' && sharedHabits.length<=12000)
      const next={...prefs,sharedHabits,turnTimeoutSec,codexFullAccess,desktop:d.desktop,policy:d.policy,threshold:d.threshold,tail:d.tail,retentionDays,maxStorageMB}
      fs.writeFileSync(prefFile+'.tmp',JSON.stringify(next),{flush:true})
      fs.renameSync(prefFile+'.tmp',prefFile)
      prefs=next
      applyRetention()
      sync()
      return
    }
    if (type==='attachments:prune') {
      check(!busy)
      const mode=d.mode||'policy'
      check(['all','expired','policy'].includes(mode))
      if (mode==='all') pruneAttachments(dir,state.channels,{clearAll:true})
      else if (mode==='expired') {
        const days=d.days===undefined?7:d.days
        check(Number.isSafeInteger(days) && days>=0 && days<=3650)
        pruneAttachments(dir,state.channels,{olderThanDays:days})
      } else applyRetention()
      sync()
      return
    }
    if (type === 'probe') { await detect(); return }
    if (type === 'theme') { check(['light', 'dark', 'system'].includes(d.theme)); state.theme = d.theme; sync(); return }
    if (type === 'channel:create') {
      const item = channel(value(d.name, 50))
      state.channels.push(item); state.currentChannel = item.id; sync(); return
    }
    const c = state.channels.find(x => x.id === d.channelId); check(c)
    if (type==='permission') {
      check(['read','write'].includes(d.permission))
      c.permission=d.permission
    } else if (type==='codex:new' || type==='codex:bind') {
      const group=choice('codex')
      check(!busy && prefs.desktop && !group.baseURL)
      isolated(codexAgent,codexAgent.dir)
      busy++
      let createdOrBoundId = null
      try {
        const engine=codexServer(), opts=options(c,group), k=sessionId(c,'codex',group)
        if (type==='codex:bind') {
          check((await engine.list()).some(t=>t.id===d.id))
          check(!Object.entries(state.sessions).some(([key,v])=>key!==k && v.nativeSessionId===d.id))
        }
        const {thread}=type==='codex:new'?await engine.create(opts):await engine.resume(opts,d.id)
        check(thread?.id && (type==='codex:new'||thread.id===d.id))
        createdOrBoundId = thread.id
        if(state.sessions[k]?.nativeSessionId!==thread.id) state.sessions[k]={nativeSessionId:thread.id,lastSeenSeq:c.messages.length,turnCount:0}
      } finally {
        busy--
        if (createdOrBoundId) await releaseCodex(createdOrBoundId)
      }
    } else if (type === 'channel:switch') { state.currentChannel = c.id; c.unread = 0 }
    else if (type === 'mode') { check(modes.includes(d.mode)); c.mode = d.mode }
    else if (type === 'message:send') {
      const refs=d.attachmentIds??[]
      check(Array.isArray(refs) && refs.length<=20 && new Set(refs).size===refs.length)
      const attachments=refs.map(id=>box(dir,c).get(id).meta)
      const text=value(d.text || (attachments.length?'请审阅附件':'')), mode = d.mode ?? c.mode
      check(modes.includes(mode))
      const rawSelected = targets(text, d.targets ?? [])
      const selected = rawSelected.filter(id => isEnabled(id))
      check(selected.length || mode === 'discuss_only')
      const scopes = Object.fromEntries(ids.map(id => [id, choice(id)?.id]))
      const post = message(c, 'owner', text, undefined, { shared: mode !== 'discuss_only', scopes, attachments })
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
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' " + origin.replace('http', 'ws') + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      })
      res.end(body)
    }
    if ('http://' + req.headers.host !== origin) return reply(403)
    if (req.url === '/') return reply(200, html, 'text/html')
    if (req.url === '/client.js') return reply(200, client, 'text/javascript')
    if (req.url === '/app-icon.png' && iconBytes) return reply(200, iconBytes, 'image/png')
    if (req.url === '/favicon.ico') return reply(204)
    if (req.headers['x-triflow'] !== key) return reply(403)
    if (req.headers.origin && req.headers.origin!==origin) return reply(403)
    if (/^\/api\/(upload|attachment|prefs|threads|storage)/.test(req.url)) {
      if (req.headers.origin!==origin) return reply(403)
      try {
        if (req.url==='/api/prefs' && req.method==='POST') return reply(200,JSON.stringify(prefs))
        if (req.url==='/api/storage' && req.method==='POST') {
          return reply(200,JSON.stringify({...storageStats(dir,state.channels),retentionDays:prefs.retentionDays,maxStorageMB:prefs.maxStorageMB}))
        }
        if (req.url==='/api/threads' && req.method==='POST') {
          check(prefs.desktop && !choice('codex').baseURL)
          return reply(200,JSON.stringify(await codexServer().list()))
        }
        if (req.url==='/api/upload' && req.method==='POST') {
          const c=state.channels.find(x=>x.id===req.headers['x-channel'])
          check(c)
          const meta=await box(dir,c).upload(req,decodeURIComponent(req.headers['x-name']||''))
          applyRetention()
          save()
          return reply(200,JSON.stringify(meta))
        }
        const match=req.url.match(/^\/api\/attachment\/([\w-]+)\/([a-f0-9-]+)$/)
        if (match && ['GET','POST'].includes(req.method)) {
          const c=state.channels.find(x=>x.id===match[1])
          check(c)
          const {meta,bytes}=box(dir,c).get(match[2])
          res.writeHead(200,{'Content-Type':meta.mime,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':'attachment'})
          return res.end(bytes)
        }
        return reply(404)
      } catch { return reply(400) }
    }
    if (req.url === '/api/state') return reply(200, JSON.stringify(snapshot()))
    if (req.url !== '/api/event' || req.method !== 'POST') return reply(404)
    try {
      const parts = []; let size = 0
      for await (const b of req) { check((size += b.length) <= 131072); parts.push(b) }
      await action(JSON.parse(Buffer.concat(parts)))
      reply(200, '{"ok":true}')
    } catch (err) { reply(err.code==='CODEX_LOCK'?409:400, '{"ok":false}') }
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
  applyRetention()
  await detect()
  save()
  return {
    origin,
    key,
    async idle() { await queue },
    async close() {
      rpc?.close()
      controller.abort()
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

if (import.meta.main) {
  const hub = await start(process.argv.includes('--smoke') ? {
    dir: path.join(root,'data','smoke'),
    health:async a=>({...a,status:'idle',statusText:'待命',models:a.id==='agy'?
      ['neon','flash','pro','lite'].flatMap(f=>['medium','high'].map(level=>({id:'gemini-4-'+f+'-'+level,model:'gemini-4-'+f+'-'+level,name:'Gemini '+f+' ('+level+')'}))):undefined}),
    invoke:async(a,p,signal)=>{
      if(p.includes('smoke-stop'))await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
      return {kind:'answer',nativeSessionId:'smoke',text:'TRIFLOW_OK'}
    },
    appServer:{list:async()=>[{id:'smoke-existing',name:'示例对话'}],create:async()=>({thread:{id:randomUUID()}}),resume:async(_,id)=>({thread:{id}})}
  } : undefined)
  process.stdout.write(hub.origin + '/#' + hub.key + '\n')
  process.stdin.resume()
  process.stdin.once('end', async () => { await hub.close(); process.exit() })
}
