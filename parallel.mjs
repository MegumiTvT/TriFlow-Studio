import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {inside} from './attachments.mjs'

const ignored=new Set(['.git','node_modules','dist','build','.webview2-sdk','runtime','target','.cache','.venv','__pycache__','bin','obj'])
const key=p=>process.platform==='win32'?p.toLowerCase():p

// Bounded metadata only. Never descend into links, read contents, or change project files.
function snapshot(roots, excludeRoots = []) {
  const files=new Map()
  let remaining=3000
  const excluded=excludeRoots.filter(Boolean).map(p=>key(path.resolve(p)))
  const isExcluded=p=>{
    const k=key(path.resolve(p))
    return excluded.some(e=>k===e || inside(e,k))
  }
  function walk(dir,depth) {
    if(depth>16 || remaining<=0 || isExcluded(dir))return
    let handle
    try {
      handle=fs.opendirSync(dir)
      while(remaining>0){
        const entry=handle.readSync()
        if(!entry)break
        remaining--
        if(entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase()))continue
        const file=path.join(dir,entry.name)
        if(isExcluded(file))continue
        if(entry.isDirectory())walk(file,depth+1)
        else if(entry.isFile()){
          try {
            const st=fs.lstatSync(file,{bigint:true})
            if(st.isFile())files.set(key(file),{file,stamp:[st.size,st.mtimeNs,st.ino].join('/')})
          } catch {}
        }
      }
    } catch {} finally {handle?.closeSync()}
  }
  for(const dir of roots)walk(dir,0)
  return files
}

export function monitor(batch, excludeRoots = []) {
  const dirs=batch.map(a=>({id:a.id,dir:fs.realpathSync(a.dir)}))
  const shared=dirs.filter(a=>dirs.some(b=>a!==b && (inside(a.dir,b.dir)||inside(b.dir,a.dir))))
  if(!shared.length)return
  const roots=[...new Set(shared.map(a=>a.dir))].filter(p=>!shared.some(a=>key(a.dir)!==key(p)&&inside(a.dir,p)))
  const marks=new Map(), conflicts=new Set()
  let before=snapshot(roots, excludeRoots)
  function record(a,file,kind) {
    if(!inside(a.dir,file)||!shared.some(b=>b!==a && inside(b.dir,file)))return
    const k=key(file)
    const mark=marks.get(k)||{}
    if(mark[kind] && mark[kind]!==a.id) {
      const parent=roots.find(root=>inside(root,file))
      if(parent)conflicts.add(path.relative(parent,file))
    }
    mark[kind]=a.id
    marks.set(k,mark)
  }
  return {
    conflicts,
    includes:id=>shared.some(a=>a.id===id),
    finish(id,text=''){
      const a=shared.find(a=>a.id===id)
      if(!a)return
      const after=snapshot(roots, excludeRoots)
      for(const k of new Set([...before.keys(),...after.keys()])) {
        const old=before.get(k),now=after.get(k)
        if(old?.stamp!==now?.stamp)record(a,(now||old).file,'change')
      }
      for(const [,name] of text.matchAll(/\[\[FILE:\s*([^\]\r\n]+)\]\]/gi)) {
        const file=path.resolve(a.dir,name.trim())
        if(after.has(key(file)))record(a,file,'report')
      }
      before=after
    }
  }
}

// Cancel even a provider that never settles. Late results cannot enter the Hub.
export function cancellable(signal, run) {
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted()
    const cancel=()=>reject(signal.reason)
    signal.addEventListener('abort',cancel,{once:true})
    try { Promise.resolve(run()).then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel)) }
    catch(err){signal.removeEventListener('abort',cancel);reject(err)}
  })
}
export function stopProcess(child) {
  if(!child.pid || child.exitCode!==null || child.signalCode!==null)return
  if(process.platform==='win32'){
    const result=spawnSync(path.join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:2500,stdio:'ignore'})
    if(result.status===0)return
  }
  child.kill()
}
