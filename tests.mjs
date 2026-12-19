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
async function fixture(t,invoke=async()=>{throw Error('unexpected')},dir=fs.mkdtempSync(path.join(root,'run-'))){
 const hub=await start({dir,health,invoke})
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
 const secret='sk-NEVER_EXPOSE_TO_CLIENT_123456'
 const cdxSecret='sk-NEVER_EXPOSE_CODEX_RELAY_456'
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
 assert.ok(!calls.at(-1).p.includes('peer-text')&&!calls.at(-1).p.includes('one'))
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
