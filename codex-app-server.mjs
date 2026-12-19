import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const failure = (code='CODEX_FAILED') => Object.assign(Error(code), {code})
export function shouldCompact(prefs, count, api) {
  return count >= prefs.threshold && (prefs.policy === 'always' || (prefs.policy === 'api_key_only' && api === true))
}

export function connection(runner, cwd, signal) {
  const child = spawn(runner.exe, [...runner.prefix,'app-server','--listen','stdio://'],
    { cwd, windowsHide:true, stdio:['pipe','pipe','ignore'], signal })
  const pending = new Map(), listeners = new Set()
  let serial = 0, closed = false
  function close() {
    if (closed) return
    closed = true
    child.stdin.end()
    for (const job of pending.values()) job.reject(failure())
    for (const fn of listeners) fn('closed')
    if (child.exitCode === null) child.kill()
  }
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
  const ready = call('initialize',{clientInfo:{name:'triflow',title:'TriFlow Studio',version:'2.0.0'},capabilities:{experimentalApi:true}})
    .then(()=>write({method:'initialized'}))
  return {close,listeners,get closed(){return closed},async call(method,params){await ready;return call(method,params)}}
}

export function desktop(rpc) {
  const fresh = new Map()
  const options = ({cwd,write,model}) => ({cwd,model,approvalPolicy:'never',sandbox:write?'workspace-write':'read-only'})
  async function list() {
    const {data} = await rpc.call('thread/list',{sourceKinds:['vscode'],modelProviders:[],limit:40,sortKey:'updated_at',archived:false})
    return data.filter(t=>t.source==='vscode').map(({id,name})=>({id,name:name||'未命名 · '+id.slice(0,8)}))
  }
  async function create(o) {
    const result = await rpc.call('thread/start',{...options(o),ephemeral:false})
    const threadId = result.thread.id
    await rpc.call('thread/name/set',{threadId,name:'TriFlow · '+o.name})
    fresh.set(threadId,result.modelProvider||result.thread.modelProvider)
    return result
  }
  async function resume(o,threadId) {
    const result = await rpc.call('thread/resume',{...options(o),threadId,excludeTurns:true})
    if (result.thread.id !== threadId) throw failure()
    if (result.thread.status?.type === 'active') throw failure('CODEX_LOCK')
    return result
  }
  async function completed(method,params) {
    const events = []
    let wake
    const listener = (name,p) => {
      if (name==='closed' || (p?.threadId===params.threadId && ['turn/started','turn/completed','item/completed'].includes(name))) {
        events.push([name,p])
        wake?.()
      }
    }
    rpc.listeners.add(listener)
    const timer = setTimeout(()=>listener('closed'),195000)
    try {
      const result = await rpc.call(method,params)
      let turnId = result.turn?.id, text = '', compacted = false
      for (;;) {
        if (!events.length) await new Promise(resolve=>{wake=resolve})
        const [name,p] = events.shift()
        if (name==='closed') throw failure('TIMEOUT')
        if (name==='turn/started') turnId ??= p.turn.id
        if (!turnId || (p.turnId ?? p.turn?.id)!==turnId) continue
        if (name==='item/completed') {
          if (['agentMessage','agent_message'].includes(p.item.type) && p.item.phase!=='commentary') text=p.item.text
          if (p.item.type==='contextCompaction') compacted=true
        }
        if (name==='turn/completed') {
          if (p.turn.status!=='completed' || (method==='thread/compact/start' && !compacted)) throw failure()
          return text
        }
      }
    } finally { clearTimeout(timer);rpc.listeners.delete(listener) }
  }
  async function turn(o,previous,prompt,images) {
    const result = !previous ? await create(o) : fresh.has(previous) ? {thread:{id:previous},modelProvider:fresh.get(previous)} : await resume(o,previous)
    const threadId = result.thread.id
    fresh.delete(threadId)
    const sandboxPolicy = o.write ? {type:'workspaceWrite',writableRoots:[o.cwd],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true} : {type:'readOnly',networkAccess:false}
    const text = await completed('turn/start',{threadId,cwd:o.cwd,model:o.model,effort:o.effort||undefined,
      sandboxPolicy,approvalPolicy:'never',input:[{type:'text',text:prompt,text_elements:[]},...images.map(({path})=>({type:'localImage',path}))]})
    return {kind:'answer',nativeSessionId:threadId,text,provider:result.modelProvider||result.thread.modelProvider}
  }
  async function apiMode(provider) {
    if (provider && provider!=='openai') return true
    const {account} = await rpc.call('account/read',{refreshToken:false})
    return account?.type==='apiKey'
  }
  return {list,create,resume,turn,apiMode,compact:threadId=>completed('thread/compact/start',{threadId})}
}
