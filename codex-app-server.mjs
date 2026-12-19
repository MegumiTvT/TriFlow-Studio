import {cancellable,stopProcess} from './parallel.mjs'
import {inside} from './attachments.mjs'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

const failure = (code='CODEX_FAILED') => Object.assign(Error(code), {code})
export function shouldCompact(prefs, count, api) {
  return count >= prefs.threshold && (prefs.policy === 'always' || (prefs.policy === 'api_key_only' && api === true))
}

function normalizeUsage(used, max) {
  const usedTokens = Number(used)
  const maxTokens = Number(max)
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return null
  const out = { usedTokens: Math.round(usedTokens) }
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    out.maxTokens = Math.round(maxTokens)
    out.percent = Math.min(100, Math.round((out.usedTokens / out.maxTokens) * 100))
  }
  return out
}

export function readRolloutUsage(rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return null
  try {
    const stat = fs.statSync(rolloutPath)
    const size = Math.min(stat.size, 65536)
    const buf = Buffer.alloc(size)
    const fd = fs.openSync(rolloutPath, 'r')
    try { fs.readSync(fd, buf, 0, size, stat.size - size) } finally { fs.closeSync(fd) }
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"token_count"')) continue
      try {
        const obj = JSON.parse(lines[i])
        const info = obj?.payload?.info
        const last = info?.last_token_usage
        const u = normalizeUsage(last?.total_tokens ?? last?.input_tokens, info?.model_context_window)
        if (u) return u
      } catch {}
    }
  } catch {}
  return null
}

function matchProjectId(projects, cwd) {
  if (!Array.isArray(projects) || !cwd) return undefined
  const target = path.resolve(cwd)
  let best = null
  for (const proj of projects) {
    const roots = Array.isArray(proj?.roots) ? proj.roots : []
    for (const r of roots) {
      const rootPath = typeof r === 'string' ? r : r?.path
      if (!rootPath) continue
      const resolvedRoot = path.resolve(rootPath)
      const same = process.platform === 'win32'
        ? target.toLowerCase() === resolvedRoot.toLowerCase()
        : target === resolvedRoot
      const nested = process.platform === 'win32'
        ? inside(resolvedRoot.toLowerCase(), target.toLowerCase())
        : inside(resolvedRoot, target)
      if ((same || nested) && (!best || resolvedRoot.length > best.len)) {
        best = { id: proj.id, len: resolvedRoot.length }
      }
    }
  }
  return best?.id
}

export function connection(runner, cwd, signal) {
  const child = spawn(runner.exe, [...runner.prefix,'app-server','--listen','stdio://'],
    { cwd, windowsHide:true, stdio:['pipe','pipe','ignore'] })
  const exited=new Promise(resolve=>child.once('close',resolve))
  const pending = new Map(), listeners = new Set()
  let serial = 0, closed = false
  function close() {
    if (closed) return
    closed = true
    child.stdin.end()
    for (const job of pending.values()) job.reject(failure())
    for (const fn of listeners) fn('closed')
    signal?.removeEventListener('abort',close)
    stopProcess(child)
  }
  signal?.addEventListener('abort',close,{once:true})
  child.on('error',close).on('exit',close)
  child.stdin.on('error',close)
  const write = frame => child.stdin.write(JSON.stringify(frame)+'\n')
  createInterface({input:child.stdout}).on('line',line=>{
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method && msg.id != null) {
      write({id:msg.id,error:{code:-32601,message:'Interactive approvals unavailable'}})
    } else if (msg.method) {
      for (const fn of listeners) fn(msg.method,msg.params)
    } else {
      const job = pending.get(msg.id)
      if (!job) return
      const reason = msg.error?.message || ''
      if (msg.error) job.reject(failure(/locked|in use|already active|busy|writer|in progress/i.test(reason)?'CODEX_LOCK':'CODEX_FAILED'))
      else job.resolve(msg.result)
    }
  })
  function call(method,params) {
    if (closed) return Promise.reject(failure())
    const id = ++serial
    const timer = setTimeout(close,45000)
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject})
      write({id,method,params})
    }).finally(()=>{clearTimeout(timer);pending.delete(id)})
  }
  let initialized=false
  const ready = call('initialize',{clientInfo:{name:'triflow',title:'TriFlow Studio',version:'2.1.0'},capabilities:{experimentalApi:true}})
    .then(()=>{write({method:'initialized'});initialized=true})
  let retiring=false
  function retire(interrupt) {
    retiring=true
    const timer=setTimeout(close,750)
    interrupt.catch(()=>{}).finally(()=>{clearTimeout(timer);close()})
  }
  return {close,retire,exited,listeners,get closed(){return closed||retiring},async call(method,params){if(!initialized)await ready;return call(method,params)}}
}

export function desktop(rpc) {
  const fresh = new Map()
  const paths = new Map()
  const options = ({cwd,write,model,fullAccess}) => ({cwd,model,approvalPolicy:'never',sandbox:write?(fullAccess?'danger-full-access':'workspace-write'):'read-only'})
  async function findProjectId(cwd) {
    try {
      const res = await rpc.call('project/list', {})
      return matchProjectId(res?.data, cwd)
    } catch { return undefined }
  }
  async function list() {
    const {data} = await rpc.call('thread/list',{sourceKinds:['vscode'],modelProviders:[],limit:40,sortKey:'updated_at',archived:false})
    return data.filter(t=>t.source==='vscode').map(({id,name})=>({id,name:name||'未命名 · '+id.slice(0,8)}))
  }
  async function create(o) {
    const projectId = await findProjectId(o.cwd)
    const startParams = { ...options(o), ephemeral: false, ...(projectId ? { projectId } : {}) }
    const result = await rpc.call('thread/start', startParams)
    const threadId = result.thread.id
    if (result.thread.path) paths.set(threadId, result.thread.path)
    await rpc.call('thread/name/set',{threadId,name:'TriFlow · '+o.name})
    fresh.set(threadId,result.modelProvider||result.thread.modelProvider)
    return result
  }
  async function resume(o,threadId) {
    const result = await rpc.call('thread/resume',{...options(o),threadId,excludeTurns:true})
    if (result.thread.id !== threadId) throw failure()
    if (result.thread.status?.type === 'active') throw failure('CODEX_LOCK')
    if (result.thread.path) paths.set(threadId, result.thread.path)
    return result
  }
  async function release(threadId) {
    if (!threadId || rpc.closed) return
    try {
      await Promise.race([
        rpc.call('thread/unsubscribe', { threadId }),
        new Promise(resolve => setTimeout(resolve, 1500))
      ])
    } catch {}
  }
  async function completed(method,params,{signal,timeoutMs=1200000}={}) {
    const events = []
    let wake, turnId, usage = null
    const listener = (name,p) => {
      if (name==='closed' || (p?.threadId===params.threadId && ['turn/started','turn/completed','item/completed','thread/tokenUsage/updated'].includes(name))) {
        events.push([name,p])
        wake?.()
      }
    }
    rpc.listeners.add(listener)
    const timeout=new AbortController()
    const abortSignal=signal?AbortSignal.any([signal,timeout.signal]):timeout.signal
    const cancel=()=>{
      listener('closed')
      if(turnId) {
        const interrupt=rpc.call('turn/interrupt',{threadId:params.threadId,turnId})
        if(rpc.retire)rpc.retire(interrupt)
        else interrupt.catch(()=>{})
      } else rpc.close?.()
    }
    abortSignal.addEventListener('abort',cancel,{once:true})
    const timer=setTimeout(()=>timeout.abort(failure('TIMEOUT')),timeoutMs)
    try {
      const result = await cancellable(abortSignal,()=>rpc.call(method,params))
      turnId = result.turn?.id
      let text = '', compacted = false
      for (;;) {
        abortSignal.throwIfAborted()
        if (!events.length) await new Promise(resolve=>{wake=resolve})
        const [name,p] = events.shift()
        if (name==='closed') throw failure('TIMEOUT')
        if (name==='thread/tokenUsage/updated') {
          const tu = p?.tokenUsage || p
          const last = tu?.last || tu?.lastTokenUsage || tu?.last_token_usage
          const u = normalizeUsage(last?.totalTokens ?? last?.total_tokens ?? last?.inputTokens ?? last?.input_tokens, tu?.modelContextWindow ?? tu?.model_context_window)
          if (u) usage = u
          continue
        }
        if (name==='turn/started') turnId ??= p.turn.id
        if (!turnId || (p.turnId ?? p.turn?.id)!==turnId) continue
        if (name==='item/completed') {
          if (['agentMessage','agent_message'].includes(p.item.type) && p.item.phase!=='commentary') text=p.item.text
          if (p.item.type==='contextCompaction') compacted=true
        }
        if (name==='turn/completed') {
          if (p.turn.status!=='completed' || (method==='thread/compact/start' && !compacted)) throw failure()
          return { text, usage }
        }
      }
    } finally { clearTimeout(timer);rpc.listeners.delete(listener);abortSignal.removeEventListener('abort',cancel) }
  }
  async function turn(o,previous,prompt,images) {
    if(!o.signal)return execute(o,previous,prompt,images)
    const cancel=()=>rpc.close?.()
    o.signal.addEventListener('abort',cancel,{once:true})
    try {return await cancellable(o.signal,()=>execute(o,previous,prompt,images,cancel))}
    finally {o.signal.removeEventListener('abort',cancel)}
  }
  async function execute(o,previous,prompt,images,cancel) {
    const result = !previous ? await create(o) : fresh.has(previous) ? {thread:{id:previous,path:paths.get(previous)},modelProvider:fresh.get(previous)} : await resume(o,previous)
    const threadId = result.thread.id
    fresh.delete(threadId)
    o.signal?.throwIfAborted()
    if(cancel)o.signal.removeEventListener('abort',cancel)
    const sandboxPolicy = o.write
      ? (o.fullAccess ? {type:'dangerFullAccess'} : {type:'workspaceWrite',writableRoots:[o.cwd],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true})
      : {type:'readOnly',networkAccess:false}
    const done = await completed('turn/start',{threadId,cwd:o.cwd,model:o.model,effort:o.effort||undefined,
      sandboxPolicy,approvalPolicy:'never',input:[{type:'text',text:prompt,text_elements:[]},...images.map(({path})=>({type:'localImage',path}))]},o)
    const usage = done.usage || readRolloutUsage(result.thread?.path || paths.get(threadId))
    return {kind:'answer',nativeSessionId:threadId,text:done.text,provider:result.modelProvider||result.thread.modelProvider,...(usage?{usage}:{})}
  }
  async function apiMode(provider) {
    if (provider && provider!=='openai') return true
    const {account} = await rpc.call('account/read',{refreshToken:false})
    return account?.type==='apiKey'
  }
  return {list,create,resume,release,turn,apiMode,compact:(threadId,o)=>completed('thread/compact/start',{threadId},o).then(r=>r.text)}
}
