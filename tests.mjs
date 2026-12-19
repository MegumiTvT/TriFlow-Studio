import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import {targets} from './hub.mjs'
import WebSocket from 'ws'
import {start} from './hub.mjs'
import {members,probe,parseAgy,agyRequest,modelCards,defaultModel} from './adapters.mjs'

const cards=modelCards('gemini-4-neon-medium\n'+'gemini-4-neon-high\n')
const health=async a=>({...a,...(a.id==='agy'?{models:cards}:{}),status:'idle',statusText:'待命',latency:1})
const root=path.join(import.meta.dirname,'data','tests')
fs.mkdirSync(root,{recursive:true})
async function fixture(t,invoke=async()=>{throw Error('unexpected')},dir=fs.mkdtempSync(path.join(root,'run-')),appServer){
 const hub=await start({dir,health,invoke,appServer})
 t.after(()=>hub.close())
 const headers={'X-Triflow':hub.key}
 const state=async()=> (await fetch(hub.origin+'/api/state',{headers})).json()
 const post=async(type,data={},expected=200)=>{
   const r=await fetch(hub.origin+'/api/event',{headers,method:'POST',body:JSON.stringify({type,data:{channelId:'triflow',...data}})})
   assert.equal(r.status,expected)
   await r.text()
 }
 const channel=async()=> (await state()).channels[0]
 return {hub,dir,state,post,channel}
}
test('HTTP loopback, unauthorized, bad inputs',async t=>{
 const {hub,post}=await fixture(t)
 assert.match(hub.origin,/^http:\/\/127\.0\.0\.1:/)
 assert.equal((await fetch(hub.origin+'/api/state')).status,403)
 await post('task:create',{title:' ',owner:'dsh'},400)
 await post('channel:switch',{channelId:'missing'},400)
 await post('message:send',{targets:['bad'],text:'x'},400)
 await post('artifact:add',{path:'../secret'},400)
 const denied=new WebSocket(hub.origin.replace('http','ws')+'/ws',hub.key,{origin:'http://invalid.test'})
 await new Promise(resolve=>denied.once('error',resolve))
})
test('WebSocket sends and broadcasts all contract events',async t=>{
 const {hub,post}=await fixture(t,async()=>({kind:'answer',nativeSessionId:'mock',text:'ok'}))
 const ws=new WebSocket(hub.origin.replace('http','ws')+'/ws',hub.key,{origin:hub.origin})
 const seen=[]
 ws.on('message',raw=>seen.push(JSON.parse(raw).type))
 await once(ws,'open')
 ws.send(JSON.stringify({type:'message:send',data:{channelId:'triflow',mode:'manual',text:'@Codex ping'}}))
 await post('task:create',{title:'sample'})
 await post('artifact:add',{name:'test',previewText:'sample'})
 await post('probe')
 await new Promise(r=>setTimeout(r,100))
 for(const type of ['state','agent:status','message:new','task:sync','artifact:sync'])assert.ok(seen.includes(type),type)
 ws.close()
})
test('channel isolation, history tasks artifacts theme survive restart',async t=>{
 const {post,hub,dir}=await fixture(t)
 await post('channel:create',{name:'频道二'})
 await post('theme',{theme:'dark'})
 await post('message:send',{text:'保留',mode:'discuss_only'})
 await post('task:create',{title:'保存任务'})
 await post('artifact:add',{name:'demo',previewText:'hello'})
 await hub.close()
 const {state}=await fixture(t,undefined,dir)
 const s=await state()
 assert.equal(s.channels[0].unread,1)
 assert.equal(s.channels[0].messages[0].text,'保留')
 assert.equal(s.channels[0].tasks[0].title,'保存任务')
 assert.equal(s.channels[0].artifacts[0].previewText,'hello')
 assert.equal(s.channels[1].id,s.currentChannel)
 assert.equal(s.channels[1].tasks.length,0)
 assert.equal(s.theme,'dark')
})
test('task CRUD, progress validation and toggle',async t=>{
 const {post,channel}=await fixture(t)
 await post('task:create',{title:'first'})
 const id=(await channel()).tasks[0].id
 await post('task:update',{id,owner:'dsh',progress:34,title:'next'})
 await post('task:update',{id,progress:101},400)
 assert.deepEqual((await channel()).tasks[0],{title:'next',id,owner:'dsh',done:false,progress:34})
 await post('task:update',{id,done:true})
 assert.equal((await channel()).tasks[0].progress,100)
 await post('task:delete',{id})
 assert.equal((await channel()).tasks.length,0)
})
test('manual targets, @all, local discussion, code artifact',async t=>{
 const calls=[]
 const {post,hub,channel}=await fixture(t,async a=>{calls.push(a.id);return {kind:'answer',nativeSessionId:'mock',text:'@Codex \x60\x60\x60js\n42\n\x60\x60\x60'}})
 for(const text of ['@所有人','@反重力 @DeepSeek Harness','@Codex'])await post('message:send',{mode:'manual',text,targets:['all']})
 await post('message:send',{mode:'discuss_only',text:'@所有人'})
 await hub.idle()
 assert.deepEqual(calls,['agy','codex','dsh','agy','dsh','codex'])
 assert.equal((await channel()).artifacts[0].previewText,'42\n')
})
test('4-hop pause, approval resume, reject, duplicate protection',async t=>{
 let calls=0
 const {post,hub,channel}=await fixture(t,async a=>{calls++;return {kind:'answer',nativeSessionId:'mock',text:a.id==='codex'?'@反重力 go':'@Codex go'}})
 await post('message:send',{text:'@Codex hi'})
 await hub.idle()
 assert.equal(calls,4)
 const m=(await channel()).messages.at(-1)
 assert.equal(m.card.type,'approval')
 await post('approval:action',{messageId:m.id,approved:true})
 await hub.idle()
 assert.equal(calls,8)
 await post('approval:action',{messageId:m.id,approved:true},400)
 await post('approval:action',{messageId:(await channel()).messages.at(-1).id,approved:false})
 await hub.idle()
 assert.equal(calls,8)
})
test('real adapter probes report timings without fabricated replies',async()=>{
 for(const a of members){
   const r=await probe(a,new AbortController().signal)
   console.log(a.id,r.status,r.latency+'ms')
   assert.ok(['offline','idle'].includes(r.status)&&Number.isInteger(r.latency))
   assert.ok(r.activity&&r.dir&&r.protocol)
   if(a.id==='codex')assert.equal(r.status,'idle')
   if(a.id==='agy')assert.ok(r.models?.some(m=>m.id===defaultModel)&&r.status==='idle')
 }
})
import groups from './groups.cjs'
test('model discovery only exposes approved metadata, never profile fields',async t=>{
 const marker='NEVER_FORWARD_FIXTURE'
 const p={baseURL:'https://api.example.test/v1',models:['DeepSeek-V4.1-Flash'],displayName:marker,apiKeyEnv:marker}
 const list=profile=>groups.routes([{id:'llm-pi-ai',config:{providers:{kato:profile}}}],()=>{})
 const discovered=[...list(p).values()].map(r=>({id:r.id,name:r.name,providerHost:r.providerHost,model:r.modelId,source:'dsh'}))
 const safe=groups.publicGroups(discovered)
 assert.equal(safe.length,1)
 assert.equal(list({...p,baseURL:p.baseURL+'?token='+marker}).size,0)
 assert.equal(list({...p,baseURL:'http://remote.insecure.test/v1'}).size,0)
 assert.deepEqual(Object.keys(safe[0]),['id','name','providerHost','model','source','isDefault'])
 assert.ok(!JSON.stringify(safe).includes(marker))
 const dir=fs.mkdtempSync(path.join(root,'metadata-'))
 const h=await start({dir,health,listGroups:async()=>[...discovered,{apiKey:marker,token:marker},marker]})
 t.after(()=>h.close())
 const body=await (await fetch(h.origin+'/api/state',{headers:{'X-Triflow':h.key}})).text()
 assert.deepEqual(JSON.parse(body).modelGroups.dsh,{activeId:'kato',items:safe})
 assert.ok(!body.includes(marker))
 const saved=fs.readFileSync(path.join(dir,'studio.json'),'utf8')
 assert.ok(!saved.includes(marker)&&!JSON.parse(saved).modelGroups)
})
test('switch selection persists, clears denial, retests and routes next message',async t=>{
 const calls=[]
 const invoke=async(a,text,signal,group)=>{calls.push(group.id);return {kind:'answer',nativeSessionId:'mock',text:'TRIFLOW_OK'}}
 const {post,dir,hub,state}=await fixture(t,invoke)
 const flag=path.join(dir,'dsh-denied')
 fs.writeFileSync(flag,'403')
 await post('modelGroup:select',{agentId:'dsh',groupId:'fake'},400)
 assert.ok(fs.existsSync(flag))
 await post('modelGroup:select',{agentId:'dsh',groupId:'alt'})
 assert.ok(!fs.existsSync(flag))
 assert.equal((await state()).modelGroups.dsh.activeId,'alt')
 await post('message:send',{text:'@DeepSeek Harness hi',mode:'manual'})
 await hub.idle()
 assert.deepEqual(calls,['alt','alt'])
 await hub.close()
 const restored=await fixture(t,invoke,dir)
 assert.equal((await restored.state()).modelGroups.dsh.activeId,'alt')
 await restored.hub.close()
})
test('Kato switch over WebSocket pushes state, status and verified result',async t=>{
 const {post,hub,dir}=await fixture(t,async()=>({kind:'answer',nativeSessionId:'mock',text:'TRIFLOW_OK'}))
 await post('modelGroup:select',{agentId:'dsh',groupId:'alt'})
 const ws=new WebSocket(hub.origin.replace('http','ws')+'/ws',hub.key,{origin:hub.origin})
 t.after(()=>ws.terminate())
 const seen=[]
 const finished=new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('no result')),3000)
   ws.on('message',raw=>{
     const packet=JSON.parse(raw)
     seen.push(packet)
     if(packet.type==='modelGroup:result'){clearTimeout(timer);resolve(packet.data)}
   })
 })
 await once(ws,'open')
 ws.send(JSON.stringify({type:'modelGroup:select',data:{agentId:'dsh',groupId:'kato'}}))
 assert.deepEqual(await finished,{groupId:'kato',ok:true})
 assert.ok(seen.some(e=>e.type==='state'&&e.data.modelGroups.dsh.activeId==='kato'))
 assert.ok(seen.some(e=>e.type==='agent:status'&&e.data.protocol.includes('Kato')&&e.data.activity.includes('TRIFLOW_OK')))
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'studio.json'))).groupId,'kato')
})
test('failed selection retest signals denial, never silently falls back',async t=>{
 const {post,state,dir}=await fixture(t,async()=>{throw Object.assign(Error('denied'),{code:'DSH_AUTH'})})
 await post('modelGroup:select',{agentId:'dsh',groupId:'alt'})
 const s=await state()
 assert.equal(s.modelGroups.dsh.activeId,'alt')
 assert.equal(s.agents.find(a=>a.id==='dsh').status,'offline')
 assert.equal(s.agents.find(a=>a.id==='dsh').statusText,'失败')
 assert.ok(fs.existsSync(path.join(dir,'dsh-denied')))
})
test('custom OpenAI/Gemini API, Codex relay & effort persist privately and workspace update persists',async t=>{
 const secret=crypto.randomUUID()
 const cdxSecret=crypto.randomUUID()
 const {post,state,dir}=await fixture(t,async()=>({kind:'answer',nativeSessionId:'mock',text:'TRIFLOW_OK'}))
 await post('customProvider:add',{agentId:'dsh',name:'MyRelay',baseURL:'https://relay.example.test/v1',model:'deepseek-chat',apiKey:secret})
 await post('customProvider:add',{agentId:'codex',name:'CodexRelay',baseURL:'https://codex-relay.example.test/v1',model:'gpt-5.3-codex',apiKey:cdxSecret})
 await post('modelGroup:select',{agentId:'codex',groupId:'codex-gpt-5.4',effort:'invalid'},400)
 await post('modelGroup:select',{agentId:'codex',groupId:'codex-gpt-5.4',effort:'high'})
 const s1=await state()
 const custom=s1.modelGroups.dsh.items.find(i=>i.source==='custom')
 const cdxCustom=s1.modelGroups.codex.items.find(i=>i.source==='custom')
 assert.ok(custom&&custom.name==='MyRelay'&&custom.providerHost==='relay.example.test')
 assert.ok(cdxCustom&&cdxCustom.name==='CodexRelay'&&cdxCustom.model==='gpt-5.3-codex'&&cdxCustom.providerHost==='codex-relay.example.test')
 assert.equal(s1.modelGroups.codex.activeId,'codex-gpt-5.4')
 assert.equal(s1.modelGroups.codex.effort,'high')
 assert.ok(!JSON.stringify(s1).includes(secret)&&!JSON.stringify(s1).includes(cdxSecret))
 assert.ok(!fs.readFileSync(path.join(dir,'studio.json'),'utf8').includes(secret))
 const customWs=path.join(dir,'custom-ws-agy')
 await post('workspace:update',{agentId:'agy',dir:customWs})
 assert.equal((await state()).agents.find(a=>a.id==='agy').dir,customWs)
 await post('customProvider:delete',{id:custom.id})
 await post('customProvider:delete',{id:cdxCustom.id})
 assert.ok(!(await state()).modelGroups.dsh.items.some(i=>i.id===custom.id))
 assert.ok(!(await state()).modelGroups.codex.items.some(i=>i.id===cdxCustom.id))
})

test('agy final JSON + stream frames, errors, approval and precise resume',()=>{
 const final={status:'SUCCESS',response:'你好',conversation_id:'a-1'}
 const frame=JSON.stringify({event:'result',result:final})
 const expect={kind:'answer',text:'你好',nativeSessionId:'a-1'}
 assert.deepEqual(parseAgy(JSON.stringify(final)),expect)
 assert.deepEqual(parseAgy('{"event":"step_update"}\n'+frame,'a-1'),expect)
 for(const bad of [frame+'\n'+frame,'invalid','{"event":"init"}',JSON.stringify({...final,response:' '})])assert.equal(parseAgy(bad).kind,'error')
 assert.equal(parseAgy(frame,'a-2').kind,'error')
 assert.equal(parseAgy('{"status":"NEEDS_APPROVAL"}').kind,'needsApproval')
 assert.equal(parseAgy('{"status":"ERROR","error":"User location is not supported"}').code,'AGY_LOCATION')
})
test('markdown, self broadcast, alias and explicit members',()=>{
 const tick='\x60'
 const code=tick.repeat(3)
 assert.deepEqual(targets([code+'js','@反重力',code,'~~~','@Codex','~~~','> @Codex','    @Codex',tick+'@DeepSeek Harness'+tick,'@所有人','test@Codex.com'].join('\n'),[],true),[])
 assert.deepEqual(targets(tick+tick+'x '+tick+' @Codex '+tick+tick),[])
 assert.deepEqual(targets('@所有人 @反重力 @Codex @Codex',[],true),['agy','codex'])
 assert.deepEqual(targets('@所有人'),['agy','codex','dsh'])
})
test('full answer before relay, no automated broadcast, failed terminals stop',async t=>{
 const big='文'.repeat(50000)+' @所有人 @Codex'
 const calls=[]
 const {post,hub,channel,dir}=await fixture(t,async(a,p)=>{
   calls.push(a.id)
   if(a.id==='codex'){
     assert.ok(p.includes('@Codex'))
     assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'studio.json'))).channels[0].messages.at(-1).text,big)
     return {kind:'needsApproval',text:'@反重力'}
   }
   return {kind:'answer',nativeSessionId:'abc',text:big}
 })
 await post('message:send',{targets:['agy'],text:'start'})
 await hub.idle()
 assert.deepEqual(calls,['agy','codex'])
 assert.equal((await channel()).messages.at(-1).kind,'needsApproval')
})
test('Gemini selection, restart, exact scoped sessions, incremental history and local privacy',async t=>{
 const calls=[]
 const invoke=async(a,p,s,g,prior)=>{
   const session=prior||'s'+calls.length
   calls.push({id:a.id,group:g.id,p,prior,session})
   return {kind:'answer',nativeSessionId:session,text:'TRIFLOW_OK'}
 }
 const {hub,post,dir,state}=await fixture(t,invoke)
 const send=(target,text)=>post('message:send',{text,targets:[target],mode:'manual'})
 await send('agy','one');await hub.idle()
 await post('message:send',{mode:'discuss_only',text:'local-secret'})
 await send('codex','peer-text');await hub.idle()
 await send('agy','two');await hub.idle()
 assert.equal(calls[2].prior,calls[0].session)
 assert.ok(calls[2].p.includes('peer-text')&&calls[2].p.includes('Codex'))
 assert.ok(!calls[2].p.includes('local-secret')&&!calls[2].p.includes('one'))
 await send('agy','three');await hub.idle()
 assert.ok(!calls[3].p.includes('peer-text'))
 await post('modelGroup:select',{agentId:'agy',groupId:'not-real'},400)
 await post('modelGroup:select',{agentId:'agy',groupId:cards[1].id})
 await send('agy','four');await hub.idle()
 assert.equal(calls.at(-1).prior,undefined)
 assert.ok(!calls.at(-1).p.includes('local-secret')&&calls.at(-1).p.includes('peer-text'))
 const other=calls.at(-1).session
 assert.equal((await state()).sessions,undefined)
 await hub.close()
 const r=await fixture(t,invoke,dir)
 assert.equal((await r.state()).modelGroups.agy.activeId,cards[1].id)
 await r.post('message:send',{targets:['agy'],text:'five'});await r.hub.idle()
 assert.equal(calls.at(-1).prior,other)
 await r.post('modelGroup:select',{agentId:'agy',groupId:defaultModel})
 await r.post('message:send',{targets:['agy'],text:'six'});await r.hub.idle()
 assert.equal(calls.at(-1).prior,calls[0].session)
 await r.post('channel:create',{name:'separate'})
 await r.post('message:send',{channelId:(await r.state()).currentChannel,targets:['agy'],text:'seven'});await r.hub.idle()
 assert.equal(calls.at(-1).prior,undefined)
 assert.ok(!calls.at(-1).p.includes('one'))
})
test('three agents in sequence, DSH group switch and failed reply cannot trigger mentions',async t=>{
 const calls=[]
 const {post,hub}=await fixture(t,async(a,p,s,g,prior)=>{
  calls.push([a.id,g.id,prior])
  if(p.includes('bad-result'))return {kind:'error',text:'@Codex',nativeSessionId:'x'}
  return {kind:'answer',nativeSessionId:prior||g.id,text:p.startsWith('Reply exactly')?'TRIFLOW_OK':a.id==='agy'?'@Codex next':a.id==='codex'?'@DeepSeek Harness next':'done'}
 })
 await post('message:send',{targets:['agy'],text:'start'});await hub.idle()
 assert.deepEqual(calls.map(c=>c[0]),['agy','codex','dsh'])
 await post('modelGroup:select',{agentId:'dsh',groupId:'alt'})
 await post('message:send',{targets:['dsh'],text:'new scope'});await hub.idle()
 assert.deepEqual(calls.at(-1),['dsh','alt',undefined])
 const n=calls.length
 await post('message:send',{targets:['agy'],text:'bad-result'});await hub.idle()
 assert.equal(calls.length,n+1)
})

test('random marker only in first channel, resume argv after hub restart, clean second channel (simulated CLI)',async t=>{
 const marker=crypto.randomUUID()
 const memory=new Map()
 const calls=[]
 async function invoke(a,prompt,signal,group,previous){
   const {args,input}=agyRequest(prompt,group.id,previous)
   const msg=JSON.parse(input).message.content[0].text
   const id=args.includes('--conversation')?args.at(-1):crypto.randomUUID()
   assert.ok(!args.includes('--continue')&&!args.includes(marker))
   assert.equal(args[args.indexOf('--model')+1],defaultModel)
   calls.push({id,marked:msg.includes(marker)})
   if(msg.includes(marker))memory.set(id,marker)
   return parseAgy(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:memory.get(id)||'UNKNOWN'}}),previous)
 }
 const first=await fixture(t,invoke)
 await first.post('message:send',{targets:['agy'],text:marker})
 await first.hub.idle()
 await first.hub.close()
 const reopened=await fixture(t,invoke,first.dir)
 await reopened.post('message:send',{targets:['agy'],text:'recall'})
 await reopened.hub.idle()
 assert.equal((await reopened.channel()).messages.at(-1).text,marker)
 await reopened.post('channel:create',{name:'B'})
 await reopened.post('message:send',{targets:['agy'],channelId:(await reopened.state()).currentChannel,text:'recall'})
 await reopened.hub.idle()
 assert.equal((await reopened.state()).channels[1].messages.at(-1).text,'UNKNOWN')
 assert.deepEqual(calls.map(x=>x.marked),[true,false,false])
 assert.equal(calls[0].id,calls[1].id)
 assert.notEqual(calls[0].id,calls[2].id)
})


import {ask,askCustomApi} from './adapters.mjs'
import {connection,desktop} from './codex-app-server.mjs'
import {apply as imagePlugin} from './harness-images.mjs'

function local(hub,url,body,extra={}) {
 return fetch(hub.origin+url,{method:body===undefined?'GET':'POST',headers:{Origin:hub.origin,'X-Triflow':hub.key,...extra},body})
}
function upload(hub,name,body,extra={}) {
 return local(hub,'/api/upload',body,{'X-Channel':'triflow','X-Name':encodeURIComponent(name),...extra})
}
test('attachment authorization, traversal, MIME, 10 MiB and channel ownership',async t=>{
 const {hub,post,state}=await fixture(t)
 for(const h of [{'X-Triflow':'bad'},{Origin:'https://bad.test'},{Origin:''}])
   assert.equal((await upload(hub,'test.txt','x',h)).status,403)
 for(const name of ['../escape.md','..\\evil.js','test.exe','a.txt:b.js','fake.png','custom-providers.json'])
   assert.equal((await upload(hub,name,'x')).status,400)
 assert.equal((await upload(hub,'big.log',Buffer.alloc(10485761,65))).status,400)
 assert.equal((await upload(hub,'full.log',Buffer.alloc(10485760,65))).status,200)
 const meta=await (await upload(hub,'中文.html','<script>')).json()
 assert.deepEqual(Object.keys(meta),['id','name','mime','size','isImage','url'])
 const r=await local(hub,meta.url)
 assert.equal(r.headers.get('content-type'),'text/html')
 assert.match(r.headers.get('content-security-policy'),/sandbox/)
 assert.equal(await r.text(),'<script>')
 assert.equal((await local(hub,meta.url,undefined,{Origin:'null'})).status,403)
 assert.equal((await local(hub,meta.url+'%2f..')).status,404)
 await post('channel:create',{name:'second'})
 const channelId=(await state()).currentChannel
 assert.equal((await local(hub,meta.url.replace('triflow',channelId))).status,400)
 await post('message:send',{channelId,mode:'discuss_only',attachmentIds:[meta.id]},400)
})
test('isolated workspaces, permission persistence, snapshot limit, immutable copy and unread relay',async t=>{
 const seen=[]
 const invoke=async(a,text,signal,group,previous,opts)=>{
   seen.push({text,opts})
   const file=path.join(a.dir,'result.md')
   if(opts.write && a.id==='codex')fs.writeFileSync(file,'first revision')
   return {kind:'answer',nativeSessionId:a.id,text:a.id==='codex'?
     '[[FILE: ../outside.md]] [[FILE: custom-providers.json]] [[FILE: config.toml]] [[FILE: alias.txt]] [[FILE: result.md]]'.repeat(6)+' @反重力':'ok'}
 }
 const {dir,hub,state,post,channel}=await fixture(t,invoke)
 const cwd=(await state()).agents.find(a=>a.id==='codex').dir
 fs.writeFileSync(path.join(cwd,'../outside.md'),'denied')
 fs.linkSync(path.join(cwd,'../outside.md'),path.join(cwd,'alias.txt'))
 fs.writeFileSync(path.join(cwd,'custom-providers.json'),'{}')
 await post('workspace:update',{agentId:'agy',dir:cwd},400)
 assert.equal((await channel()).permission,'read')
 const f=await (await upload(hub,'spec.md','shared example')).json()
 await post('message:send',{text:'@DeepSeek read',mode:'manual',attachmentIds:[f.id]})
 await hub.idle()
 assert.equal(seen[0].opts.write,false)
 await post('permission',{permission:'invalid'},400)
 await post('permission',{permission:'write'})
 await post('message:send',{text:'@Codex implement'})
 await hub.idle()
 assert.match(seen[1].text,/shared example/)
 assert.match(seen[2].text,/first revision/)
 assert.equal(seen[1].opts.write,true)
 const c=await channel(),files=c.messages.find(m=>m.sender==='codex').attachments
 assert.equal(files.length,5)
 assert.ok(files.every(f=>f.name==='result.md'))
 assert.ok(c.artifacts.some(a=>a.attachment?.id===files[0].id))
 fs.writeFileSync(path.join(cwd,'result.md'),'new')
 assert.equal(await (await local(hub,files[0].url)).text(),'first revision')
 await hub.close()
 assert.equal((await (await fixture(t,invoke,dir)).channel()).permission,'write')
})
test('OpenAI and Gemini images fall back exactly once on HTTP 400',async t=>{
 const image={path:path.join(import.meta.dirname,'design','app-icon.png'),mime:'image/png'}
 const calls=[]
 t.mock.method(globalThis,'fetch',async(url,{body})=>{
   calls.push(JSON.parse(body))
   return calls.length%2?new Response('image unsupported',{status:400}):Response.json({choices:[{message:{content:'OK'}}],candidates:[{content:{parts:[{text:'OK'}]}}]})
 })
 for(const baseURL of ['https://example.test','https://generativelanguage.googleapis.com']){
   const answer=await askCustomApi({baseURL,model:'test'},'sample',undefined,undefined,'role',[image])
   assert.equal(answer.text,'OK')
 }
 assert.equal(calls.length,4)
 assert.match(calls[0].messages[1].content[1].image_url.url,/^data:image\/png;base64,/)
 assert.equal(calls[1].messages[1].content,'sample')
 assert.equal(calls[2].contents[0].parts[1].inline_data.mime_type,'image/png')
 assert.deepEqual(calls[3].contents[0].parts,[{text:'sample'}])
})
test('Harness per-request image stream and agy scoped permissions',async()=>{
 const img=path.join(import.meta.dirname,'design','app-icon.png')
 let hook
 const original=process.env.TRIFLOW_IMAGES
 try{
   process.env.TRIFLOW_IMAGES=JSON.stringify([{path:img,mime:'image/png'}])
   imagePlugin({on:(name,fn)=>{assert.equal(name,'llm/stream');hook=fn},get:()=>({saveImage:async i=>({mediaType:i.mediaType})})})
   const msg={role:'user',content:[]}
   for await(const block of hook({messages:[msg]},function*(){yield msg.content[0]}))assert.equal(block.attachment.mediaType,'image/png')
   assert.equal(msg.content.length,0)
 }finally{if(original===undefined)delete process.env.TRIFLOW_IMAGES;else process.env.TRIFLOW_IMAGES=original}
 for(const write of [true,false]){
   const {args}=agyRequest('prompt',defaultModel,'prior',{write,attachmentDir:root})
   assert.equal(args[args.indexOf('--mode')+1],write?'accept-edits':'plan')
   assert.equal(args[args.indexOf('--add-dir')+1],root)
 }
})
function fakeServer(accountType,provider='openai',fail=false) {
 const calls=[],listeners=new Set()
 const rpc={listeners,async call(method,p){
   calls.push({method,p})
   const thread={id:p.threadId||'created',modelProvider:provider}
   if(method==='thread/list')return {data:[{id:'existing',source:'vscode',name:'mock'},{id:'hidden',source:'cli'}]}
   if(method==='thread/start'||method==='thread/resume')return {thread}
   if(method==='account/read')return {account:{type:accountType}}
   if(method==='turn/start'||method==='thread/compact/start'){
     const compact=method==='thread/compact/start'
     const turn={id:'turn-'+calls.length,status:compact&&fail?'failed':'completed'}
     for(const fn of listeners){
       fn('turn/started',{threadId:thread.id,turn})
       fn('item/completed',{threadId:thread.id,turnId:turn.id,item:compact?{type:'contextCompaction'}:{type:'agentMessage',text:'ok'}})
       fn('turn/completed',{threadId:thread.id,turn})
     }
     return compact?{}:{turn}
   }
   return {}
 }}
 return {engine:desktop(rpc),calls}
}
test('app-server desktop creation, localImage, binding validation and channel isolation',async t=>{
 const {engine,calls}=fakeServer('chatgpt')
 const {hub,post,channel,state}=await fixture(t,ask,undefined,engine)
 await post('codex:new')
 assert.equal((await channel()).binding,'created')
 assert.equal(calls[0].p.ephemeral,false)
 assert.equal(calls[0].p.sandbox,'read-only')
 assert.equal(calls[1].p.name,'TriFlow · '+(await channel()).name)
 const image=await (await upload(hub,'icon.png',fs.readFileSync(path.join(import.meta.dirname,'design/app-icon.png')))).json()
 await post('permission',{permission:'write'})
 await post('message:send',{text:'@Codex test',attachmentIds:[image.id]})
 await hub.idle()
 const params=calls.find(c=>c.method==='turn/start').p
 assert.equal(params.input[1].type,'localImage')
 assert.equal(params.sandboxPolicy.type,'workspaceWrite')
 await post('codex:bind',{id:'hidden'},400)
 await post('codex:bind',{id:'existing'})
 assert.equal((await channel()).binding,'existing')
 await post('channel:create',{name:'other'})
 const channelId=(await state()).currentChannel
 await post('codex:bind',{channelId,id:'existing'},400)
 assert.equal((await state()).channels[1].binding,undefined)
})
for(const [policy,account,provider,expected,fail] of [
 ['off','apiKey','openai',0],['always','chatgpt','openai',1],['api_key_only','chatgpt','openai',0],
 ['api_key_only','apiKey','openai',1],['api_key_only','chatgpt','custom',1],['always','chatgpt','openai',1,true]
])test(['native compaction',policy,account,provider,fail?'failed':'ok'].join(' '),async t=>{
 const {engine,calls}=fakeServer(account,provider,fail)
 const {hub,dir,state,post,channel}=await fixture(t,ask,undefined,engine)
 const tail=crypto.randomUUID()
 await post('prefs',{policy,threshold:2,desktop:true,tail})
 for(let i=0;i<2;i++){
   await post('message:send',{text:'@Codex test'})
   await hub.idle()
   assert.equal(calls.filter(c=>c.method==='thread/compact/start').length,i*expected)
 }
 const saved=fs.readFileSync(path.join(dir,'studio.json'),'utf8')
 assert.ok(!saved.includes(tail)&&!JSON.stringify(await state()).includes(tail))
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'local-prefs.json'))).tail,tail)
 assert.equal(Object.values(JSON.parse(saved).sessions)[0].turnCount,expected&&!fail?0:2)
 if(expected)assert.match((await channel()).messages.at(-1).text,fail?/保留计数/:/已自动完成/)
})


test('agy only sees referenced read-only copies, released after turn',async t=>{
 let view,contents,mode
 const {hub,post}=await fixture(t,async(a,p,s,g,prev,options)=>{
   view=options.attachmentDir
   contents=fs.readdirSync(view)
   mode=fs.statSync(path.join(view,contents[0])).mode
   return {kind:'answer',text:'ok',nativeSessionId:'agy'}
 })
 await upload(hub,'draft.txt','hidden')
 const f=await (await upload(hub,'visible.md','shared')).json()
 await post('message:send',{text:'@反重力 hello',attachmentIds:[f.id]})
 await hub.idle()
 assert.deepEqual(contents,[f.id+'-visible.md'])
 assert.equal(mode&0o222,0)
 assert.equal(fs.existsSync(view),false)
 assert.equal(await (await local(hub,f.url)).text(),'shared')
})
test('stdio handshake, source filter and busy error',async t=>{
 const mock=`
 const lines=require('node:readline').createInterface({input:process.stdin})
 let initialized=false
 lines.on('line',line=>{
   const {id,method,params}=JSON.parse(line)
   if(method==='initialized'){initialized=true;return}
   if(method==='initialize')console.log(JSON.stringify({id,result:{}}))
   else if(initialized&&method==='thread/list'&&params.sourceKinds[0]==='vscode')
     console.log(JSON.stringify({id,result:{data:[{source:'vscode',id:'one',name:'sample',preview:'hidden'}]}}))
   else console.log(JSON.stringify({id,error:{message:'writer locked'}}))
 })`
 const rpc=connection({exe:process.execPath,prefix:['-e',mock,'--']},root)
 t.after(()=>rpc.close())
 const client=desktop(rpc)
 assert.deepEqual(await client.list(),[{id:'one',name:'sample'}])
 await assert.rejects(client.resume({cwd:root},'one'),{code:'CODEX_LOCK'})
})

import {storageStats,pruneAttachments} from './attachments.mjs'
test('attachment auto-retention, size-cap LRU pruning, /api/storage and manual prune keep chat safe',async t=>{
 const {hub,post,dir,channel}=await fixture(t,async()=>({kind:'answer',text:'ok',nativeSessionId:'s1'}))
 const f1=await (await upload(hub,'old.txt','A'.repeat(200))).json()
 const f2=await (await upload(hub,'mid.txt','B'.repeat(200))).json()
 const f3=await (await upload(hub,'new.txt','C'.repeat(200))).json()
 await post('message:send',{mode:'manual',text:'@Codex check',attachmentIds:[f1.id,f2.id,f3.id]})
 await hub.idle()
 const s1=await (await local(hub,'/api/storage','')).json()
 assert.equal(s1.fileCount,3)
 assert.equal(s1.totalBytes,600)
 assert.equal(s1.retentionDays,14)
 assert.equal(s1.maxStorageMB,500)
 const ch=await channel()
 ch.files=[{...f1,createdAt:Date.now()-20*86400000},{...f2,createdAt:Date.now()-2*86400000},{...f3,createdAt:Date.now()}]
 const p1=pruneAttachments(dir,[ch],{maxAgeDays:14,maxTotalBytes:300})
 assert.equal(p1.removedCount,2)
 assert.equal(p1.fileCount,1)
 assert.equal(p1.totalBytes,200)
 assert.equal(ch.messages[0].attachments[0].cleaned,true)
 assert.equal(ch.messages[0].attachments[1].cleaned,true)
 assert.ok(!ch.messages[0].attachments[2].cleaned)
 await post('attachments:prune',{mode:'all'})
 const s2=await (await local(hub,'/api/storage','')).json()
 assert.equal(s2.fileCount,0)
 assert.equal(s2.totalBytes,0)
 assert.equal((await channel()).messages[0].attachments.every(a=>a.cleaned),true)
 await post('message:send',{mode:'manual',text:'@Codex follow-up after clean'})
 await hub.idle()
})
