'use strict'
const $=id=>document.getElementById(id)
const all=selector=>[...document.querySelectorAll(selector)]
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')
const modes={'自动接力':'auto_relay','人工点名':'manual','仅讨论':'discuss_only'}
const input=$('composerInput')
const key=location.hash.slice(1)
let state,ws,tab='tasks',target='all',current,previous={},online=false
const drafts=new Map()
const host=cmd=>window.chrome?.webview?.postMessage(cmd)
const send=(type,data={})=>{
 if(!online||ws.readyState!==1){showToast('Hub 正在重连');return false}
 ws.send(JSON.stringify({type,data:{channelId:current?.id,...data}}))
 return true
}
function connect(){
 if(!key)return
 ws=new WebSocket('ws://'+location.host+'/ws',key)
 ws.onclose=()=>{
   online=false
   document.querySelector('.tray-pill span:last-child').textContent='Hub 断开'
   document.querySelector('.dot-live').classList.add('offline')
   setTimeout(connect,1200)
 }
 ws.onmessage=({data:raw})=>{
   const {type,data}=JSON.parse(raw)
   if(type==='modelGroup:result'){
     if($('groupList')&&$('modalBackdrop').classList.contains('open'))settings()
     return showToast(data.ok?'已保存 · TRIFLOW_OK':'已保存，重测未通过，请查看连接状态')
   }
   if(type==='local:notice'&&current?.id===data.channelId){
     api('/api/prefs').then(r=>r.json()).then(p=>{if(p.tail)showToast(p.tail)}).catch(()=>{})
     return
   }
   if(type==='error')return showToast(data)
   if(type==='agent:status'){
     const targetAgent=state?.agents?.find(a=>a.id===data.id)
     if(targetAgent){
       const prevUsage=targetAgent.contextUsage
       Object.assign(targetAgent,data)
       if(data.contextUsage===undefined&&prevUsage!==undefined)targetAgent.contextUsage=prevUsage
     }
     if(['agy','codex','dsh'].includes(data.id)&&$('groupList')&&$('modalBackdrop').classList.contains('open'))settings()
     renderAgents()
     if(tab==='bridges')renderRightPanel()
   }
   if(type!=='state')return
   online=true
   state=data
   const sig=settingsSig()
   if($('groupList')&&$('modalBackdrop').classList.contains('open')&&sig!==$('groupList').dataset.active)settings()
   if(current&&current.id!==state.currentChannel){
     drafts.set(current.id,input.value)
     input.value=drafts.get(state.currentChannel)||''
     closeModal()
     selectTarget(document.querySelector('.chip.all'),false)
   }
   current=state.channels.find(c=>c.id===state.currentChannel)
   $('stopRound').hidden=!state.busy
   $('stopRound').title=state.busyChannels.includes(current.id)?'停止本频道并清空排队任务':'停止其他频道中的全部任务'
   $('permission').value=current.permission
   renderPending()
   applyTheme(state.theme,true)
   renderChannels()
   renderAgents()
   const msg=JSON.stringify([current.id,current.mode,current.messages])
   if(msg!==previous.msg)renderMessages()
   previous.msg=msg
   const panel=JSON.stringify([current.id,current.tasks,current.artifacts])
   if(panel!==previous.panel||tab==='bridges')renderRightPanel()
   previous.panel=panel
   document.body.dataset.ready='yes'
 }
}
function setThemeMode(theme){applyTheme(theme);send('theme',{theme})}
function renderChannels(){
 $('channelList').innerHTML=state.channels.map(c=>`<div class="channel-item ${c===current?'active':''}" onclick="switchChannel('${c.id}')">
 <div class="channel-left"><span class="channel-hash">#</span><span class="channel-name">${esc(c.name)}</span></div>
 ${c.unread?`<span class="unread-badge">${c.unread}</span>`:''}</div>`).join('')
}
const pill=a=>`<span class="status-pill ${a.status}"><span class="status-dot ${a.status}"></span>${esc(a.statusText)}</span>`
const visibleAgents=()=>state.agents.filter(a=>a.enabled!==false)
function fmtTokens(n){
 if(!Number.isFinite(n)||n<=0)return '0'
 if(n>=100000)return Math.round(n/1000)+'k'
 if(n>=1000)return (n/1000).toFixed(1).replace(/\.0$/,'')+'k'
 return String(Math.round(n))
}
function usageBar(u){
 if(!u)return ''
 const parts=[]
 if(u.usedTokens&&u.maxTokens)parts.push(`上下文 ${fmtTokens(u.usedTokens)} / ${fmtTokens(u.maxTokens)} (${u.percent}%)`)
 else if(u.usedTokens)parts.push(`上下文 ${fmtTokens(u.usedTokens)} tokens`)
 if(u.turns)parts.push(`${u.turns}/${u.maxTurns||85} 轮`)
 if(!parts.length)return ''
 const pct=Number.isFinite(u.percent)?u.percent:(u.turns&&u.maxTurns?Math.min(100,Math.round(u.turns/u.maxTurns*100)):null)
 const tone=pct>=90?'danger':pct>=75?'warn':''
 return `<div class="agent-context"><div class="agent-context-label">${esc(parts.join(' · '))}</div>${pct!==null?`<div class="ctx-track"><div class="ctx-fill ${tone}" style="width:${pct}%"></div></div>`:''}</div>`
}
function syncVisibleControls(){
 const enabledIds=new Set(visibleAgents().map(a=>a.id))
 for(const chip of all('.composer-chips .chip')){
   const t=chip.dataset.target
   if(!t||t==='all')continue
   chip.hidden=!enabledIds.has(t)
 }
 const mentionMap={agy:'@反重力',codex:'@Codex',dsh:'@DeepSeek'}
 for(const opt of all('#mentionPopover .mention-option')){
   const txt=opt.textContent||''
   const matched=Object.entries(mentionMap).find(([,label])=>txt.includes(label))
   if(matched)opt.hidden=!enabledIds.has(matched[0])
 }
 if(target!=='all'&&!enabledIds.has(target)){
   const allBtn=document.querySelector('.chip.all')
   if(allBtn)selectTarget(allBtn,false)
 }
}
function renderAgents(){
 const vis=visibleAgents()
 const n=vis.filter(a=>a.status!=='offline').length
 document.querySelector('.tray-pill span:last-child').textContent=vis.length?`${n}/${vis.length} 在线`:'全部已关闭'
 document.querySelector('.dot-live').classList.toggle('offline',!n)
 $('agentList').innerHTML=vis.length?vis.map(a=>`<div class="glass-card agent-card" onclick="inspectAgent('${a.id}')">
 <div class="agent-card-top"><div class="agent-id"><div class="agent-avatar ${a.id}">${a.short}</div>
 <div><div class="agent-title">${a.name}</div><div class="agent-role">${a.role}</div></div></div>${pill(a)}</div>
 <div class="agent-activity">${esc(a.activity)}</div>${usageBar(a.contextUsage)}</div>`).join('')
 :`<div class="glass-card agent-card empty-agents" onclick="settings()"><div class="agent-title">当前已关闭全部成员</div><div class="agent-activity">点此打开设置，重新开启需要使用的模型</div></div>`
 syncVisibleControls()
}
function rich(m){
 const c=m.card
 if(!c)return ''
 if(c.type==='receipt')return `<div class="glass-card rich-card"><div class="rich-card-header">反重力 · 已投递<span class="status-pill idle">${esc(c.badge)}</span></div>
 <div class="rich-card-body">在 Antigravity 中查找「${esc(c.title)}」查看助手正文。
 <div class="bridge-path" id="receipt-${m.id}">${esc(c.conversationId)}</div>
 <div class="approval-actions"><button class="btn-primary" onclick="host('agy')">唤起反重力</button>
 <button class="btn-outline" onclick="copyReceipt('${m.id}')">复制会话编号</button></div></div></div>`
 if(c.type==='conflict')return `<aside class="conflict-warning" role="alert"><strong>⚠ ${esc(c.title)}</strong><ul>${c.items.map(it=>'<li>'+esc(it.text)+'</li>').join('')}</ul></aside>`
 const body=c.type==='code'?`<div class="code-snippet">${esc(c.code)}</div>`:
 `<div class="step-list">${c.items.map(it=>`<div class="step-item"><span class="step-check">✓</span>${esc(it.text)}</div>`).join('')}</div>`
 return `<div class="glass-card rich-card"><div class="rich-card-header"><span>${esc(c.title)}</span><span class="msg-tag agy">${esc(c.badge)}</span></div>
 <div class="rich-card-body">${body}${c.round?`<div class="approval-actions">
 <button class="btn-primary" onclick="approve('${m.id}',true)">继续接力</button>
 <button class="btn-outline" onclick="approve('${m.id}',false)">结束本轮</button></div>`:''}</div></div>`
}
function renderMessages(){
 const mode=Object.keys(modes).find(k=>modes[k]===current.mode)
 all('.mode-btn').forEach(b=>b.classList.toggle('active',b.textContent===mode))
 $('currentChannelTitle').textContent='# '+current.name
 $('currentChannelDesc').textContent=current.desc
 const stream=$('messageStream')
 stream.innerHTML=`<div class="day-divider">协同模式 · ${mode}</div>`+current.messages.map(m=>{
   const a=state.agents.find(a=>a.id===m.sender)
   const sender=a?.id||(m.sender==='hub'?'hub':'owner')
   const body=esc(m.text).replace(/@(反重力|Codex|DeepSeek Harness|DeepSeek|所有人)/gi,(s,n)=>`<span class="mention ${({'反重力':'agy',codex:'codex','deepseek harness':'dsh',deepseek:'dsh'})[n.toLowerCase()]||'all'}">${s}</span>`)
   return `<div class="msg-row" id="m${m.id}"><div class="msg-avatar agent-avatar ${sender}">${a?.short||(m.sender==='hub'?'TF':'你')}</div>
   <div class="msg-body msg-bubble bubble-${sender}"><div class="msg-meta"><span class="msg-sender">${esc(m.name)}</span><span class="msg-tag ${sender}">${esc(m.tag)}</span>
   <span class="msg-time">${esc(m.time)}</span></div><div class="msg-text">${body}</div>${rich(m)}${fileRow(m.attachments)}</div></div>`
 }).join('')
 hydrate(stream)
 if(!current.messages.length)stream.innerHTML+=`<div class="glass-card rich-card"><div class="rich-card-header">${esc(current.name)}<span class="msg-tag codex">TriFlow</span></div><div class="rich-card-body">${mode==='仅讨论'?'消息仅保留在本频道，不调用引擎。':'用 @ 点名或选择下方成员（反重力 / Codex / DeepSeek）。'}<br>${mode==='自动接力'?'回复中的点名会转交原问题和上轮回复，每 4 跳等待你拍板。':mode==='人工点名'?'成员只回复一轮。':''}</div></div>`
 stream.scrollTop=stream.scrollHeight
}
function bridge(a){
 const btnText=a.id==='agy'?'切换反重力模型':a.id==='codex'?'切换 Codex 模型 / 中转站':'切换模型组 / API'
 return `<div class="glass-card bridge-card"><div class="bridge-row"><strong>${a.name}</strong>${pill(a)}</div>
 ${esc(a.protocol)} · ${a.latency??0} ms<div class="bridge-path">${esc(a.dir)}</div><div style="margin-top:7px">${esc(a.activity)}</div>
 <button class="btn-outline group-link" data-engine="${a.id}" onclick="settings('groups','${a.id}')">${btnText}</button></div>`
}
function renderRightPanel(){
 const box=$('rightContent')
 if(tab==='bridges'){
   const vis=visibleAgents()
   const hiddenCount=state.agents.length-vis.length
   box.innerHTML=`<div class="task-group-title">本地入口延迟<button class="btn-glass" onclick="retest()">重新检测</button></div>`+(vis.length?vis.map(bridge).join(''):'<div class="glass-card bridge-card">当前所有成员均已关闭，请在左下角「设置」中重新开启。</div>')+(hiddenCount?`<small>已隐藏 ${hiddenCount} 个关闭的成员，可在左下角「设置」中重新打开。</small>`:'<small>支持反重力、Codex、DeepSeek 三方并行。未安装 CLI 也可在设置中添加自定义 API / 中转站。</small>')
 }else if(tab==='artifacts'){
   box.innerHTML=`<div class="task-group-title">共享产物 · ${current.artifacts.length}<button class="btn-glass" onclick="addArtifact()">添加文本</button></div>`+current.artifacts.map((a,i)=>`<div class="glass-card artifact-card" onclick="preview(${i})"><div class="artifact-info"><div class="artifact-name">${esc(a.name)}</div><div class="artifact-sub">${a.owner} · ${new Date(a.updatedAt).toLocaleString()}</div></div><span>预览 ›</span></div>`).join('')
 }else{
   box.innerHTML=`<div class="add-task-row"><input id="newTaskInput" class="add-task-input" maxlength="240" placeholder="新增协作任务…" onkeydown="if(!event.isComposing&&event.key==='Enter')addTask()"><button class="btn-primary" onclick="addTask()">添加</button></div>`+
   [false,true].map(done=>{
     const group=current.tasks.filter(t=>t.done===done)
     return `<div class="task-group-title">${done?'已完成':'进行中 / 待拍板'}<span>${group.length}</span></div>`+group.map(t=>`<div class="glass-card task-card">
     <div class="task-top"><input type="checkbox" class="task-checkbox" ${done?'checked':''} onchange="send('task:update',{id:'${t.id}',done:this.checked})">
     <div class="task-title ${done?'done':''}" onclick="editTask('${t.id}')">${esc(t.title)}</div>
     <button class="icon-btn-glass" title="编辑" onclick="editTask('${t.id}')">✎</button></div>
     <div class="progress-bar"><div class="progress-fill" style="width:${t.progress}%;background:var(--${t.owner})"></div></div>
     <div class="task-meta"><span class="msg-tag ${t.owner}">${state.agents.find(a=>a.id===t.owner)?.name||t.owner}</span>${t.progress}%</div></div>`).join('')
   }).join('')
 }
}
async function retest(){
 showToast('正在检测本地入口…')
 try{
 const r=await fetch('/api/event',{method:'POST',headers:{'X-Triflow':key},body:JSON.stringify({type:'probe'})})
 showToast(r.ok?'检测完成':'检测失败')
 }catch{showToast('连接中断')}
}
function preview(i){
 const a=current.artifacts[i]
 if(a.attachment)return showFile(a.attachment)
 openModal(a.name,`<div class="bridge-path">${esc(a.path)}</div><pre class="code-snippet">${esc(a.previewText)}</pre>`)
}
function edit(title,html,submit){
 openModal(title,`<form id="editor">${html}<button class="btn-primary">保存</button></form>`)
 $('editor').onsubmit=e=>{e.preventDefault();if(submit(Object.fromEntries(new FormData(e.target))))closeModal()}
 $('editor').querySelector('input').focus()
}
function addArtifact(){
 edit('添加共享文本','<input name="name" required maxlength="120" placeholder="文件名" class="add-task-input"><textarea name="previewText" required maxlength="48000" class="add-task-input" placeholder="纯文本或代码"></textarea>',d=>send('artifact:add',d))
}
function editTask(id){
 const t=current.tasks.find(t=>t.id===id)
 edit('编辑任务',`标题<input class="add-task-input" required name="title" maxlength="240" value="${esc(t.title)}">
 负责人<select class="add-task-input" name="owner">${state.agents.map(a=>`<option value="${a.id}" ${a.id===t.owner?'selected':''}>${a.name}</option>`).join('')}</select>
 进度 %<input class="add-task-input" name="progress" required type="number" min="0" max="100" value="${t.progress}">
 <button class="btn-outline" type="button" onclick="send('task:delete',{id:'${id}'});closeModal()">删除任务</button> `,d=>send('task:update',{...d,id,progress:Number(d.progress)}))
}
function addTask(){const title=$('newTaskInput').value.trim();if(title)send('task:create',{title})}
function addChannel(){edit('新建协作频道','<input class="add-task-input" required maxlength="50" name="name" placeholder="频道名称">',d=>send('channel:create',d))}
function switchChannel(channelId){send('channel:switch',{channelId})}
function switchRightTab(btn,name){tab=name;all('.seg-btn').forEach(b=>b.classList.toggle('active',b===btn));renderRightPanel()}
function toggleRightPanel(){$('rightPanel').classList.toggle('collapsed')}
function setMode(btn,name){if(send('mode',{mode:modes[name]}))current.mode=modes[name]}
const chipMentions={all:'@所有人 ',agy:'@反重力 ',codex:'@Codex ',dsh:'@DeepSeek '}
function selectTarget(btn,insert=true){
 target=btn.dataset.target
 all('.chip').forEach(b=>b.classList.toggle('active',b===btn))
 if(!insert)return
 const tag=chipMentions[target]
 if(!tag)return
 const start=input.selectionStart??input.value.length,end=input.selectionEnd??input.value.length
 const before=input.value.slice(0,start),after=input.value.slice(end)
 if(before.endsWith(tag)){input.focus();return}
 const prefix=before&&!/\s$/.test(before)?' ':''
 input.value=before+prefix+tag+after
 const pos=before.length+prefix.length+tag.length
 input.setSelectionRange(pos,pos)
 input.focus()
}
function insertMention(text){input.value=input.value.replace(/@$/,'')+text;$('mentionPopover').classList.remove('open');input.focus()}
function stopRound(){
 if(state.busyChannels.includes(current.id))send('round:stop')
 else if(confirm('停止其他频道的全部任务并清空队列？'))send('round:stop',{global:true})
}
function sendMessage(){
 if(!current)return showToast('正在连接 Hub')
 const text=input.value.trim()
 if(text&&text.length>12000)return showToast('消息超过 12000 字')
 if(uploading.has(current.id))return showToast('正在上传附件')
 const attachmentIds=(pending.get(current.id)||[]).map(f=>f.id)
 if((text||attachmentIds.length)&&send('message:send',{text,attachmentIds,targets:[target],mode:current.mode})){pending.delete(current.id);renderPending();input.value='';$('mentionPopover').classList.remove('open')}
}
function approve(messageId,approved){send('approval:action',{messageId,approved})}
function inspectAgent(id){openModal('成员详情',bridge(state.agents.find(a=>a.id===id)))}
function openModal(title,html){$('modalTitle').textContent=title;$('modalBody').innerHTML=html;$('modalBackdrop').classList.add('open')}
function closeModal(){$('modalBackdrop').classList.remove('open')}
function showToast(msg){
 $('toast').textContent=msg;$('toast').classList.add('show')
 clearTimeout(window.toastTimer);window.toastTimer=setTimeout(()=>$('toast').classList.remove('show'),2400)
}
function search(){
 openModal('查找频道、消息、任务或产物','<input class="add-task-input" id="query" placeholder="输入关键词"><div id="hits"></div>')
 $('query').oninput=()=>{
   const q=$('query').value.toLowerCase()
   $('hits').replaceChildren()
   for(const c of state.channels){
     for(const s of [c.name,...c.messages.map(m=>m.text),...c.tasks.map(t=>t.title),...c.artifacts.map(a=>a.name)]){
       if(!s.toLowerCase().includes(q))continue
       const hit=document.createElement('div');hit.className='channel-item';hit.textContent='# '+c.name+' · '+s.slice(0,80)
       hit.onclick=()=>{switchChannel(c.id);closeModal()}
       $('hits').append(hit)
       if($('hits').childElementCount>=40)return
     }
   }
 }
 $('query').oninput();$('query').focus()
}
document.querySelector('.titlebar-center').onclick=search
async function copyReceipt(id){
 try{await navigator.clipboard.writeText($('receipt-'+id).textContent);showToast('会话编号已复制')}catch{showToast('请手动复制卡片中的会话编号')}
}
function fillPreset(url,model,name){
 const f=$('customApiForm')
 if(!f)return
 f.elements.baseURL.value=url??''
 if(model)f.elements.model.value=model
 if(name)f.elements.name.value=name
}
const EFFORT_META={minimal:{label:'极低',order:0},low:{label:'低',order:1},medium:{label:'中',order:2},high:{label:'高',order:3},xhigh:{label:'极高',order:4},extra:{label:'极高',order:4},max:{label:'最大',order:5}}
const CODEX_EFFORTS=[{id:'',label:'默认'},{id:'low',label:'低'},{id:'medium',label:'中'},{id:'high',label:'高'},{id:'xhigh',label:'极高'}]
function settingsSig(){
 return [state.agents.map(a=>a.enabled!==false?1:0).join(''),state.modelGroups.agy.activeId,state.modelGroups.agy.items.length,state.modelGroups.codex.activeId,state.modelGroups.codex.effort||'',state.modelGroups.codex.items.length,state.modelGroups.dsh.activeId,state.modelGroups.dsh.items.map(i=>i.id+':'+i.model).join(',')].join('|')
}
function parseEffortVariant(item){
 const nm=String(item.name||'').match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i)
 if(nm){
   const k=nm[2].toLowerCase()
   return {base:nm[1].trim(),effort:k,label:EFFORT_META[k].label,order:EFFORT_META[k].order}
 }
 const im=String(item.id||'').match(/^(.*?)-(minimal|low|medium|high|xhigh|extra|max)$/i)
 if(im){
   const k=im[2].toLowerCase()
   return {base:String(item.name||im[1]).replace(/\s*\([^)]*\)\s*$/,'').trim()||im[1],effort:k,label:EFFORT_META[k].label,order:EFFORT_META[k].order}
 }
 return null
}
function groupModelItems(items){
 const families=new Map(), order=[]
 for(const item of items){
   const p=parseEffortVariant(item)
   if(p&&p.base){
     if(!families.has(p.base)){families.set(p.base,{base:p.base,variants:[]});order.push({type:'family',key:p.base})}
     families.get(p.base).variants.push({...item,effortKey:p.effort,effortLabel:p.label,effortOrder:p.order})
   }else{
     order.push({type:'single',item})
   }
 }
 const out=[]
 for(const entry of order){
   if(entry.type==='single'){out.push({kind:'single',item:entry.item});continue}
   const fam=families.get(entry.key)
   if(fam.variants.length<2){
     for(const v of fam.variants)out.push({kind:'single',item:v})
   }else{
     fam.variants.sort((a,b)=>a.effortOrder-b.effortOrder)
     out.push({kind:'family',name:fam.base,variants:fam.variants})
   }
 }
 return out
}
function openCustomApiForm(agentId='dsh'){
 const isCdx=agentId==='codex'
 const presets=isCdx
   ? `<div class="preset-row">
       <button type="button" class="chip codex" onclick="fillPreset('https://api.openai.com/v1','gpt-5.4','OpenAI 官方 GPT-5.4')">OpenAI 官方 /v1</button>
       <button type="button" class="chip codex" onclick="fillPreset('https://api.openai.com/v1/responses','gpt-5.3-codex','Codex 中转 Responses')">Responses 端点</button>
       <button type="button" class="chip codex" onclick="fillPreset('','gpt-5.4-mini','Codex CLI 自定义模型')">仅走本机 CLI 模型</button>
     </div>`
   : `<div class="preset-row">
       <button type="button" class="chip dsh" onclick="fillPreset('https://api.deepseek.com/v1','deepseek-chat','DeepSeek 官方 Chat')">DeepSeek Chat</button>
       <button type="button" class="chip dsh" onclick="fillPreset('https://api.deepseek.com/v1','deepseek-reasoner','DeepSeek R1')">DeepSeek R1</button>
       <button type="button" class="chip agy" onclick="fillPreset('https://generativelanguage.googleapis.com/v1beta','gemini-2.5-pro','Google Gemini 2.5 Pro')">Google Gemini API</button>
     </div>`
 const title=isCdx?'添加 Codex 中转站 / 自定义模型':'添加自定义 API（OpenAI / Gemini 兼容）'
 openModal(title,`<form id="customApiForm">
 <input type="hidden" name="agentId" value="${agentId}">
 ${presets}
 <label>显示名称<input class="add-task-input" name="name" required maxlength="60" placeholder="${isCdx?'例如：我的 Codex 中转站 / GPT-5.4':'例如：DeepSeek 官方 / Google Gemini / 我的中转站'}"></label>
 <label>Base URL${isCdx?'（留空则走本机 Codex CLI 登录态；填写则走中转站 API）':'（自动识别 OpenAI 兼容或 Google Gemini 原生协议）'}<input class="add-task-input" name="baseURL" ${isCdx?'':'required'} maxlength="300" placeholder="${isCdx?'https://你的中转站/v1（留空走本机 CLI）':'https://api.deepseek.com/v1'}"></label>
 <label>模型 ID<input class="add-task-input" name="model" required maxlength="120" placeholder="${isCdx?'gpt-5.3-codex':'deepseek-chat'}"></label>
 <label>API Key（仅存本机，永不回传界面${isCdx?'；走本机 CLI 可留空':''}）<input class="add-task-input" type="password" name="apiKey" maxlength="300" placeholder="sk-... 或 AIza..."></label>
 <div class="approval-actions"><button class="btn-primary" type="submit">添加并选中</button>
 <button class="btn-outline" type="button" onclick="settings()">返回设置</button></div></form>`)
 $('customApiForm').onsubmit=e=>{
   e.preventDefault()
   const d=Object.fromEntries(new FormData(e.target))
   if(send('customProvider:add',d)){showToast('已添加模型配置');setTimeout(()=>settings(),250)}
 }
 $('customApiForm').querySelector('input[name=name]').focus()
}
function deleteCustomProvider(e,id){
 e.stopPropagation()
 if(send('customProvider:delete',{id})){showToast('已删除自定义配置');setTimeout(()=>settings(),250)}
}
async function toggleAgent(agentId,enabled,el){
 try{
   await api('/api/event',JSON.stringify({type:'agent:toggle',data:{agentId,enabled}}))
   showToast(enabled?'已重新开启该成员':'已关闭该成员（界面已隐藏，随时可在设置中重开）')
 }catch{
   if(el)el.checked=!enabled
   showToast('当前有任务正在运行，请先点停止后再开关成员')
 }
}
function fillShared(){
 const dir=$('sharedDir').value.trim()
 if(!dir)return showToast('请填写项目目录')
 for(const a of state.agents)$('ws-'+a.id).value=dir
}
async function saveWorkspace(agentId){
 const dirs=Object.fromEntries(state.agents.map(a=>[a.id,$('ws-'+a.id).value.trim()]))
 const event=agentId?{type:'workspace:update',data:{agentId,dir:dirs[agentId]}}:{type:'workspace:all',data:{dirs}}
 try{await api('/api/event',JSON.stringify(event));showToast('工作目录已保存并重测')}
 catch{showToast('请等待任务完成，并检查是否使用了有效的外部项目目录')}
}
function settings(page='groups',focus){
 const tabs=`<div class="segmented settings-tabs">
   <button class="seg-btn ${page==='groups'?'active':''}" onclick="settings()">模型组与中转站</button>
   <button class="seg-btn ${page==='general'?'active':''}" onclick="settings('general')">常规与工作目录</button></div>`
 if(page==='general'){
   openModal('设置',tabs+`<div class="glass-card preferences">
   <strong>外观与窗口</strong><p>右上角选择浅色、深色或跟随系统。关闭窗口后驻留托盘，双击托盘图标恢复。</p>
   <strong>接力规则</strong><p>自动接力每 4 跳等待审批。人工点名仅发送一轮，仅讨论只保存在本机。</p>
   <strong>Codex 桌面端对话</strong>
   <div class="local-controls"><label><input id="desktopMode" type="checkbox"> 桌面端可见模式</label>
   <button class="btn-outline" id="newThread" onclick="manageThread('new')">新建对话</button>
   <button class="btn-outline" onclick="listThreads()">加载近期对话</button></div>
   <div class="local-controls"><label title="仅在「协同实干」写模式生效，解决 Windows 下 Codex 沙盒初始化失败（setup refresh had errors）"><input id="codexFullAccess" type="checkbox"> Windows 实干免沙盒兼容（仅写模式生效）</label></div>
   <div class="local-controls"><select id="threadList" class="add-task-input" aria-label="近期对话"><option value="">${current.binding?'已绑定 · '+esc(current.binding.slice(0,8)):'未绑定'}</option></select>
   <button class="btn-outline" id="bindThread" onclick="manageThread('bind')">绑定当前频道</button></div>
   <strong>Codex 自动压缩（仅存本机）</strong>
   <div class="local-controls"><select class="add-task-input" id="policy" aria-label="压缩策略">
   <option value="api_key_only">仅 API Key / 中转站自动开启（推荐）</option><option value="always">始终开启</option><option value="off">关闭</option></select>
   <label>轮数 <input class="add-task-input" id="threshold" type="number" min="1" value="85"></label></div>
   <textarea class="add-task-input" id="tail" maxlength="4000" placeholder="本机附加尾注（可选，仅在本机显示）"></textarea>
   <div class="local-controls"><label>单次调用超时（秒）<input class="add-task-input" id="turnTimeoutSec" type="number" min="60" max="3600" value="1200"></label><small>60–3600 秒</small></div>
   <strong>团队共享工作习惯</strong>
   <p>保存在本机，执行任务时会发送给所选模型。请勿填写密钥。</p>
   <textarea class="add-task-input" rows="4" id="sharedHabits" maxlength="12000" placeholder="输入团队约定，留空则不附加"></textarea>
   <div class="local-controls"><button class="btn-outline" id="saveLocal" disabled onclick="saveLocal()">保存本机设置</button></div>
   <strong>附件存储与自动清理（仅本机）</strong>
   <p id="storageSummary">正在统计本地附件占用…</p>
   <div class="local-controls"><label>自动保留（天）<input class="add-task-input" id="retentionDays" type="number" min="0" max="3650" value="14"></label>
   <label>总量上限（MB）<input class="add-task-input" id="maxStorageMB" type="number" min="10" max="10240" value="500"></label></div>
   <div class="local-controls"><button class="btn-outline" type="button" onclick="pruneFiles('expired',7)">清理 7 天前附件</button>
   <button class="btn-outline" type="button" onclick="pruneFiles('all')">一键清空全部附件</button></div>
   <strong>工作目录设置</strong>
   <p>共享项目时请为每位成员指定负责的文件。冲突提醒仅供核对。</p>
   <div class="ws-edit"><input class="add-task-input" id="sharedDir" placeholder="外部项目目录" value="${state.agents.every(a=>a.dir===state.agents[0].dir)?esc(state.agents[0].dir):''}">
   <button class="btn-outline" type="button" onclick="fillShared()">三方共享同一项目目录</button></div>
   <div class="ws-list">${state.agents.map(a=>`<div class="ws-row">
     <span class="ws-label">${esc(a.name)}</span>
     <div class="ws-edit"><input class="add-task-input" id="ws-${a.id}" value="${esc(a.dir)}">
     <button class="btn-outline" type="button" onclick="saveWorkspace('${a.id}')">保存</button></div></div>`).join('')}</div><button class="btn-outline" id="saveDirs" onclick="saveWorkspace()">保存全部目录</button></div>`)
   loadLocal()
   return
 }
 const meta={
   agy:{badge:'AG',title:'反重力 · 模型与思考强度',empty:'未检测到 agy CLI，请先安装并登录。',addBtn:''},
   codex:{badge:'CX',title:'Codex · 模型 / 中转站',empty:'未检测到 Codex CLI，也可点击下方添加中转站 API。',addBtn:'<button class="btn-outline" type="button" onclick="openCustomApiForm(\'codex\')">+ 添加中转站 / 模型</button>'},
   dsh:{badge:'DS',title:'DeepSeek · Harness / 自定义 API',empty:'未检测到 DeepSeek Harness，点击下方添加自定义 API 即可启用。',addBtn:'<button class="btn-outline" type="button" onclick="openCustomApiForm(\'dsh\')">+ 添加自定义 API</button>'}
 }
 const section=id=>{
   const {items,activeId,effort=''}=state.modelGroups[id]
   const m=meta[id]
   const ag=state.agents.find(a=>a.id===id)
   const enabled=ag.enabled!==false
   const probing=enabled&&ag.status==='working'&&ag.statusText==='检测中'
   const busy=enabled&&['working','reviewing'].includes(ag.status)&&!probing
   const toggleHtml=`<label class="agent-switch" title="${enabled?'关闭后将在界面中完全隐藏':'重新开启该成员'}"><input type="checkbox" ${enabled?'checked':''} ${state.busy?'disabled':''} onchange="toggleAgent('${id}',this.checked,this)"><span class="switch-track"></span><span class="switch-text">${enabled?'已开启':'已关闭'}</span></label>`
   if(!enabled){
     return `<section data-section="${id}" class="engine-disabled"><div class="group-caption"><span class="agent-avatar ${id}">${m.badge}</span><span class="group-title-text">${m.title}</span>${toggleHtml}</div>
     <div class="disabled-note">已关闭：左侧栏、@ 点名与自动接力中均已隐藏，打开右侧开关后恢复显示。</div></section>`
   }
   const grouped=id==='agy'?groupModelItems(items):items.map(item=>({kind:'single',item}))
   const cardsHtml=grouped.map(entry=>{
     if(entry.kind==='family'){
       const activeVariant=entry.variants.find(v=>v.id===activeId)
       const chosen=activeVariant||entry.variants.find(v=>v.effortKey==='medium')||entry.variants.find(v=>v.effortKey==='high')||entry.variants[0]
       const isSelected=Boolean(activeVariant)
       return `<div class="glass-card group-option family-option" role="radio" tabindex="${busy?-1:0}" aria-checked="${isSelected}" data-group="${esc(chosen.id)}" ${busy?'aria-disabled="true"':''}>
       <div class="family-head"><i></i><span class="group-meta"><strong>${esc(entry.name)}</strong>${isSelected?'<span class="status-pill idle">当前使用</span>':''}
       <br><code class="variant-code">${esc(chosen.model||chosen.id)}</code></span></div>
       <div class="effort-row"><span class="effort-label">思考强度</span><div class="effort-pills">
       ${entry.variants.map(v=>`<button type="button" class="effort-pill ${v.id===chosen.id?'active':''}" data-variant="${esc(v.id)}" data-model="${esc(v.model||v.id)}" ${busy?'disabled':''}>${esc(v.effortLabel)}</button>`).join('')}
       </div></div></div>`
     }
     const g=entry.item
     return `<div class="glass-card group-option" role="radio" tabindex="${busy?-1:0}" aria-checked="${activeId===g.id}" data-group="${esc(g.id)}" data-host="${esc(g.providerHost||'')}" ${busy?'aria-disabled="true"':''}>
     <i></i><span class="group-meta"><strong>${esc(g.name)}</strong>${g.id===activeId?'<span class="status-pill idle">当前使用</span>':''}
     ${g.source==='custom'?`<span class="msg-tag ${id}" style="margin-left:6px">自定义</span>`:''}
     ${g.providerHost?`<small>${esc(g.providerHost)}</small>`:'<br>'}<code>${esc(g.model)}</code></span>
     ${g.source==='custom'?`<span class="del-provider" title="删除" onclick="deleteCustomProvider(event,'${g.id}')">✕</span>`:''}</div>`
   }).join('')||`<div class="empty-engine">${m.empty}</div>`
   const codexEffortBar=id==='codex'?`<div class="codex-effort-bar" data-effort-bar>
     <span class="effort-label">CLI 思考强度</span>
     <div class="effort-pills">${CODEX_EFFORTS.map(e=>`<button type="button" class="effort-pill ${effort===e.id?'active':''}" data-codex-effort="${e.id}" ${busy?'disabled':''}>${e.label}</button>`).join('')}</div>
   </div>`:''
   return `<section data-section="${id}"><div class="group-caption"><span class="agent-avatar ${id}">${m.badge}</span><span class="group-title-text">${m.title}</span>${toggleHtml}</div>
   <div class="engine-list" role="radiogroup" aria-label="${id}">${cardsHtml}</div>
   ${codexEffortBar}
   <div class="engine-actions"><button class="btn-primary save-engine" ${busy||!items.some(g=>g.id===activeId)?'disabled':''}>${busy?'引擎忙碌中…':probing?'重新测试':'保存并重测'}</button>${probing?`<button class="btn-outline" type="button" onclick="send('modelGroup:cancel',{agentId:'${id}'})">取消重测</button>`:''}${m.addBtn}</div></section>`
 }
 const sig=settingsSig()
 openModal('设置',tabs+`<div id="groupList" data-active="${sig}">${section('agy')}${section('codex')}${section('dsh')}</div>
 <div class="approval-actions"><p class="group-note">仅向所选模型发送 TRIFLOW_OK 测试短句（25 秒超时可随时取消）。三个成员各管各自独立会话，互不串台。</p>
 <div style="display:flex;gap:8px"><button class="btn-outline" type="button" onclick="retest()">↻ 刷新模型列表</button><button class="btn-outline" onclick="closeModal()">关闭</button></div></div>`)
 for(const panel of all('[data-section]')){
   const id=panel.dataset.section
   const save=panel.querySelector('.save-engine')
   if(!save)continue
   const cards=[...panel.querySelectorAll('.group-option')]
   let picked=state.modelGroups[id].activeId
   let pickedEffort=id==='codex'?(state.modelGroups.codex.effort||''):undefined
   const effortBar=panel.querySelector('[data-effort-bar]')
   const syncCodexBar=()=>{
     if(!effortBar)return
     const activeCard=cards.find(c=>c.getAttribute('aria-checked')==='true')
     const isCli=!activeCard||!activeCard.dataset.host||activeCard.dataset.host==='codex-cli'
     effortBar.classList.toggle('is-muted',!isCli)
   }
   const selectCard=card=>{
     if(card.getAttribute('aria-disabled')==='true')return
     picked=card.dataset.group
     cards.forEach(b=>b.setAttribute('aria-checked',String(b===card)))
     save.disabled=false
     syncCodexBar()
   }
   for(const card of cards){
     card.onclick=()=>selectCard(card)
     card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selectCard(card)}}
     for(const pillBtn of card.querySelectorAll('.effort-pill')){
       pillBtn.onclick=e=>{
         e.stopPropagation()
         card.dataset.group=pillBtn.dataset.variant
         const codeEl=card.querySelector('.variant-code')
         if(codeEl)codeEl.textContent=pillBtn.dataset.model
         card.querySelectorAll('.effort-pill').forEach(p=>p.classList.toggle('active',p===pillBtn))
         selectCard(card)
       }
     }
   }
   if(effortBar){
     syncCodexBar()
     for(const pillBtn of effortBar.querySelectorAll('[data-codex-effort]')){
       pillBtn.onclick=()=>{
         pickedEffort=pillBtn.dataset.codexEffort
         effortBar.querySelectorAll('[data-codex-effort]').forEach(p=>p.classList.toggle('active',p===pillBtn))
         save.disabled=false
       }
     }
   }
   save.onclick=()=>{
     const payload=id==='codex'?{agentId:id,groupId:picked,effort:pickedEffort}:{agentId:id,groupId:picked}
     if(send('modelGroup:select',payload)){
       save.disabled=true
       save.textContent='正在重测…'
     }
   }
   if(focus===id)panel.querySelector('[aria-checked=true]')?.focus({preventScroll:true})
 }
}
document.querySelector('[title="系统设置"]').onclick=()=>settings()
document.addEventListener('keydown',e=>{
 if(e.ctrlKey&&e.key.toLowerCase()==='k'){e.preventDefault();search()}
 if(e.key==='Escape')closeModal()
})
input.oninput=()=>$('mentionPopover').classList.toggle('open',input.value.endsWith('@'))
input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();sendMessage()}}
all('.win-btn').forEach((b,i)=>{b.title=['最小化','最大化 / 还原','关闭到托盘'][i];b.onclick=()=>host(['min','max','hide'][i])})
const bar=document.querySelector('.titlebar')
bar.onmousedown=e=>{if(!e.button&&!e.target.closest('.titlebar-center,.titlebar-right'))host(e.detail===2?'max':'drag')}
window.chrome?.webview?.addEventListener('message',e=>{
 if(e.data.agyMissing)showToast('请先打开 Antigravity 主窗口')
 if(e.data.resolved&&state?.theme==='system')document.documentElement.dataset.resolvedTheme=e.data.resolved
})
const pending=new Map(),uploading=new Set()
async function api(url,body,headers={}){
 const r=await fetch(url,{method:'POST',headers:{'X-Triflow':key,...headers},body})
 if(!r.ok)throw Error(r.status===409?'桌面端对话正被占用，请等待当前任务结束':'操作失败，请检查配置、文件或会话占用')
 return r
}
async function refreshStorage(){
 const el=$('storageSummary')
 if(!el)return
 try{
   const s=await (await api('/api/storage')).json()
   if(el!==$('storageSummary'))return
   const mb=s.totalBytes<1048576?(s.totalBytes/1024).toFixed(1)+' KB':(s.totalBytes/1048576).toFixed(2)+' MB'
   el.textContent=`当前附件占用：${mb}（${s.fileCount} 个文件）· 保留 ${s.retentionDays||0} 天 / 上限 ${s.maxStorageMB} MB`
 }catch{el.textContent='附件统计读取失败'}
}
async function pruneFiles(mode,days){
 try{
   await api('/api/event',JSON.stringify({type:'attachments:prune',data:{mode,days}}))
   showToast(mode==='all'?'已清空全部本地附件':'已清理过期本地附件')
   await refreshStorage()
 }catch(e){showToast(e.message)}
}
async function loadLocal(){
 const field=$('tail')
 try{
   const p=await (await api('/api/prefs')).json()
   if(field!==$('tail'))return
   $('desktopMode').checked=p.desktop
   if($('codexFullAccess'))$('codexFullAccess').checked=Boolean(p.codexFullAccess)
   $('threshold').value=p.threshold
   $('policy').value=p.policy
   field.value=p.tail
   $('turnTimeoutSec').value=p.turnTimeoutSec
   $('sharedHabits').value=p.sharedHabits
   if($('retentionDays'))$('retentionDays').value=p.retentionDays??14
   if($('maxStorageMB'))$('maxStorageMB').value=p.maxStorageMB??500
   $('saveLocal').disabled=false
   refreshStorage()
 }catch(e){showToast(e.message)}
}
async function saveLocal(){
 if(!$('turnTimeoutSec').value||!$('turnTimeoutSec').reportValidity())return
 const data={
   desktop:$('desktopMode').checked,
   codexFullAccess:Boolean($('codexFullAccess')?.checked),
   threshold:Number($('threshold').value),
   policy:$('policy').value,
   tail:$('tail').value,
   turnTimeoutSec:Number($('turnTimeoutSec').value),
   sharedHabits:$('sharedHabits').value,
   retentionDays:Number($('retentionDays')?.value??14),
   maxStorageMB:Number($('maxStorageMB')?.value??500)
 }
 try{await api('/api/event',JSON.stringify({type:'prefs',data}));showToast('本机设置已保存');refreshStorage()}catch(e){showToast(e.message)}
}
async function listThreads(){
 try{
   const rows=await (await api('/api/threads')).json()
   $('threadList').replaceChildren(new Option('选择近期对话',''),...rows.map(t=>new Option(t.name,t.id)))
 }catch{showToast('请启用桌面端模式并选择本地 Codex CLI')}
}
async function manageThread(action){
 const id=$('threadList').value
 if(action==='bind'&&!id)return showToast('请先选择一条对话')
 try{
   await api('/api/event',JSON.stringify({type:'codex:'+action,data:{id,channelId:current.id}}))
   closeModal();showToast('已绑定当前频道')
 }catch(e){showToast(e.message)}
}
function fileRow(files=[],draft=false){
 return '<div class="file-row">'+files.map(f=>{
   if(f.cleaned)return '<span class="file-tile cleaned"><b>已清理</b><span>'+esc(f.name)+'<small>附件已自动或手动清理</small></span></span>'
   const badge=f.isImage?'<img alt="" data-url="'+esc(f.url)+'">':'<b>'+esc(f.name.split('.').pop().toUpperCase())+'</b>'
   const size=f.size<1024?f.size+' B':(f.size/1024).toFixed(1)+' KB'
   return '<button class="file-tile" data-file="'+esc(f.id)+'">'+badge+'<span>'+esc(f.name)+'<small>'+size+'</small></span></button>'+(draft?'<button class="btn-glass" aria-label="移除附件" data-remove="'+esc(f.id)+'">✕</button>':'')
 }).join('')+'</div>'
}
async function fillImage(img,url){
 try{
   const link=URL.createObjectURL(await (await api(url)).blob())
   if(!img.isConnected)return URL.revokeObjectURL(link)
   img.onload=img.onerror=()=>URL.revokeObjectURL(link)
   img.src=link
 }catch{img.alt='预览失败'}
}
function hydrate(root){root.querySelectorAll('img[data-url]').forEach(img=>fillImage(img,img.dataset.url))}
async function showFile(f){
 if(f.isImage){openModal(f.name,'<img class="file-large" alt="">');return fillImage(document.querySelector('.file-large'),f.url)}
 const id=current.id
 try{
   const response=await api(f.url)
   if(f.mime==='application/pdf'){
     const link=URL.createObjectURL(await response.blob())
     openModal(f.name,'<a class="btn-glass" download="'+esc(f.name)+'" href="'+link+'">保存 PDF</a>')
     setTimeout(()=>URL.revokeObjectURL(link),60000)
   }else{
     const text=await response.text()
     if(current.id===id)openModal(f.name,'<pre class="file-text">'+esc(text)+'</pre>')
   }
 }catch(e){showToast(e.message)}
}
function renderPending(){
 const list=pending.get(current.id)||[]
 $('fileStrip').innerHTML=list.length?fileRow(list,true):''
 hydrate($('fileStrip'))
}
document.addEventListener('click',e=>{
 const button=e.target.closest('[data-file],[data-remove]')
 if(!button)return
 const list=pending.get(current.id)||[]
 if(button.dataset.remove){
   pending.set(current.id,list.filter(f=>f.id!==button.dataset.remove))
   return renderPending()
 }
 const f=[...list,...current.messages.flatMap(m=>m.attachments||[])].find(f=>f.id===button.dataset.file)
 if(f)showFile(f)
})
async function uploadFiles(files){
 const id=current.id
 if(uploading.has(id))return showToast('请等待上传完成')
 uploading.add(id)
 try{
   for(const file of files){
     const list=pending.get(id)||[]
     if(list.length>=20||file.size>10485760){showToast('最多 20 个附件，单个上限 10 MB');continue}
     const f=await (await api('/api/upload',file,{'X-Channel':id,'X-Name':encodeURIComponent(file.name)})).json()
     pending.set(id,[...(pending.get(id)||[]),f])
     if(current.id===id)renderPending()
   }
 }catch(e){showToast(e.message)}finally{uploading.delete(id)}
}
$('filePicker').onchange=e=>{uploadFiles([...e.target.files]);e.target.value=''}
const zone=$('dropZone')
zone.ondragover=e=>{e.preventDefault();zone.classList.add('dragging')}
zone.ondragleave=e=>{if(!zone.contains(e.relatedTarget))zone.classList.remove('dragging')}
zone.ondrop=e=>{e.preventDefault();zone.classList.remove('dragging');uploadFiles([...e.dataTransfer.files])}
input.onpaste=e=>{
 const files=[...e.clipboardData.files].filter(f=>f.type.startsWith('image/'))
 if(files.length){e.preventDefault();uploadFiles(files)}
}
connect()
