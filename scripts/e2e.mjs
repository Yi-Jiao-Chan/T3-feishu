#!/usr/bin/env node
// Live acceptance driver. All inbound test messages use the separately configured
// lark-cli bot. SQLite is read-only: no fake inbound events or forged card clicks.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { loadConfig, readSecret } from '../dist/config.js';
import { T3Client } from '../dist/t3.js';
import { FeishuGateway } from '../dist/feishu.js';
import { stableId } from '../dist/store.js';

const exec = promisify(execFile);
const arg = name => { const n=process.argv.indexOf(name); return n<0?undefined:process.argv[n+1]; };
const phase=process.argv[2];
if(!process.argv.includes('--live')||!arg('--config')||!arg('--run-dir'))throw new Error('Requires <phase> --live --config <path> --run-dir <private path>');
const configPath=resolve(arg('--config')),directory=resolve(arg('--run-dir'));
mkdirSync(directory,{recursive:true,mode:0o700});
const stateFile=join(directory,'run.json');
let state=existsSync(stateFile)?JSON.parse(readFileSync(stateFile,'utf8')):{id:randomUUID().slice(0,8),startedAt:new Date().toISOString(),results:[]};
const c=loadConfig(configPath),t3=new T3Client({origin:c.t3.origin,tokenFile:c.t3.tokenFile});
const f=new FeishuGateway({appId:c.feishu.appId,appSecret:readSecret(c.feishu.secretFile),domain:c.feishu.domain});
const db=new DatabaseSync(join(c.stateDirectory,'bridge.sqlite'),{readOnly:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const save=()=>writeFileSync(stateFile,JSON.stringify(state,null,2)+'\n',{mode:0o600});
function record(name,status,evidence={}) { const row={name,status,time:new Date().toISOString(),...evidence};state.results.push(row);save();console.log(JSON.stringify(row)); }
async function until(label,fn,ms=45000) {
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){const value=await fn();if(value)return value;await sleep(200);}
  throw new Error('Timed out: '+label);
}
async function cli(args) {
  const r=await exec('lark-cli',args,{cwd:directory,maxBuffer:4*1024*1024,timeout:30000});
  const body=JSON.parse(r.stdout);if(body.ok===false)throw new Error('Lark CLI rejected request: '+body.error?.code);
  return body.data??body;
}
async function systemctl(...args){await exec('systemctl',['--user',...args],{timeout:45000});}
function patchConfig(change){const raw=JSON.parse(readFileSync(configPath,'utf8'));change(raw);writeFileSync(configPath+'.e2e-next',JSON.stringify(raw,null,2)+'\n',{mode:0o600});renameSync(configPath+'.e2e-next',configPath);}
async function raw(path,options={}){
  const r=await fetch(c.t3.origin+path,{...options,headers:{Authorization:'Bearer '+readSecret(c.t3.tokenFile),'x-t3-orchestration-protocol':'2'},signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw new Error('T3 HTTP '+r.status);return r.json();
}
async function projection(){return (await raw('/api/orchestration/threads/'+state.threadId+'/bounded')).projection;}
const selection=()=>state.selection??{instanceId:'antigravity',model:'gemini-4-hydrogen',options:[{id:'thought_level',value:'low'}]};
async function modelGuard(){const p=await projection();assert.deepEqual(p.thread.modelSelection,selection());return p;}
async function rpc(tag,payload){
  const {ticket}=await raw('/api/auth/websocket-ticket/rpc',{method:'POST'});
  const url=new URL('/ws',c.t3.origin);url.protocol=url.protocol==='https:'?'wss:':'ws:';url.searchParams.set('orchestrationProtocol','2');url.searchParams.set('wsTicket',ticket);
  return new Promise((ok,no)=>{
    const ws=new WebSocket(url),timer=setTimeout(()=>{ws.terminate();no(new Error('T3 RPC timeout'))},15000);
    const finish=(error,value)=>{clearTimeout(timer);ws.close();error?no(error):ok(value)};
    ws.on('error',()=>finish(new Error('T3 RPC connection failed')));
    ws.once('open',()=>ws.send(JSON.stringify({_tag:'Request',id:'1',tag,payload,headers:[]})));
    ws.on('message',data=>{const frame=JSON.parse(String(data));if(frame._tag==='Ping')ws.send(JSON.stringify({_tag:'Pong'}));
      if(frame._tag==='Chunk')ws.send(JSON.stringify({_tag:'Ack',requestId:frame.requestId}));
      if(frame._tag==='Exit'&&String(frame.requestId)==='1')finish(frame.exit?._tag==='Success'?undefined:new Error('T3 RPC command rejected'),frame.exit?.value);
    });
  });
}
const inputRow=id=>db.prepare('SELECT * FROM inbox WHERE id=?').get(stableId('in',c.feishu.appId,id));
const snapshot=()=>t3.snapshot(state.threadId);
const mention=()=>`<at user_id="${state.bridgeBot}">T3</at> `;
async function send(text,extra=[],key=randomUUID(),chat=state.chatId){await modelGuard();return cli(['im','+messages-send','--as','bot','--chat-id',chat,'--text',mention()+text,'--idempotency-key',key,...extra]);}
async function waitReply(id,marker){
  const input=await until('input durable receipt',()=>inputRow(id)?.state==='done'&&inputRow(id));
  const submitted=JSON.parse(input.submission);assert.equal(input.thread_id,state.threadId);
  const matches=(s)=>{const n=s.messages.findIndex(m=>m.id===submitted.messageId);if(n<0)return;const original=s.messages[n];return s.messages.slice(n+1).find(m=>m.role==='assistant'&&m.complete&&m.text.includes(marker)&&(!original.runId||m.runId===original.runId));};
  const s=await until('assistant result for this input',async()=>{const s=await snapshot();return !s.activeRunId&&matches(s)&&s;},60000);
  const original=s.messages.find(m=>m.id===submitted.messageId);assert(original);
  const answer=matches(s);
  const delivery=await until('Feishu output receipt',()=>db.prepare('SELECT * FROM outbox WHERE key=? AND state=?').get(`message:${state.threadId}:${answer.id}:0`,'sent'));
  assert.equal(delivery.chat_id,state.chatId);
  const read=await f.api.request({method:'GET',url:'/open-apis/im/v1/messages/'+delivery.message_id});assert.equal(read.code,0);
  const label={antigravity:'Agy',claudeAgent:'Claude Code'}[selection().instanceId];if(label)assert(delivery.payload.includes(label+' · T3'));
  assert(!db.prepare('SELECT 1 FROM outbox WHERE key LIKE ?').get(`message:${state.threadId}:${original.id}:%`),'incoming message was echoed');
  const p=await modelGuard();const run=p.runs?.find(r=>r.id===answer.runId);assert(run?.modelSelection);assert.deepEqual(run.modelSelection,selection());
  return {inputId:id,t3MessageId:original.id,answerId:answer.id,outputId:delivery.message_id,attachments:original.attachments,runId:answer.runId};
}
async function setup(){
  assert(!state.threadId,'Use a fresh run directory for setup');
  const who=await cli(['whoami','--as','bot']);assert.equal(who.identity,'bot');
  state.senderApp=arg('--sender-app');state.senderId=arg('--sender-id');state.projectId=arg('--project');
  state.selection={instanceId:arg('--provider')??'antigravity',model:arg('--model')??'gemini-4-hydrogen',options:[{id:arg('--effort-key')??'thought_level',value:'low'}]};
  assert(state.senderApp&&state.senderId&&state.projectId,'setup requires --sender-app --sender-id (in receiving app) --project');assert.equal(who.appId,state.senderApp);
  state.threadId=randomUUID();state.bridgeBot=await f.botId();state.title='T3-feishu '+selection().instanceId+' E2E '+state.id;save();
  await t3.create(state.projectId,state.threadId,state.title,selection().instanceId,randomUUID());
  await rpc('orchestration.dispatchCommand',{type:'thread.model-selection.set',commandId:randomUUID(),threadId:state.threadId,modelSelection:selection()});
  await modelGuard();record('model-selection','PASS',{...selection(),threadId:state.threadId});
  const marker='SEED'+state.id;
  const seed=process.argv.includes('--probe-reasoning')?`不调用工具，求最小正整数 n：除以 5、7、9 的余数依次为 4、6、8，且能被 11 整除。只输出 ${marker} 和 n。`:`端到端验收，只回复 ${marker}。不调用工具、不读取或修改文件。`;
  await t3.send(state.threadId,{commandId:randomUUID(),messageId:randomUUID(),text:seed,attachments:[]});
  const binding=await until('automatic group discovery',()=>db.prepare('SELECT * FROM bindings WHERE thread_id=?').get(state.threadId));state.chatId=binding.chat_id;save();
  await until('seed complete',async()=>{const s=await snapshot();return !s.activeRunId&&s.messages.some(m=>m.role==='assistant'&&m.text.includes(marker));},60000);
  await enableBot();
  record('server-created-chat-auto-group','PASS',{threadId:state.threadId,chatId:state.chatId,macGui:false});
}
async function enableBot(){
  assert(!state.botAdded&&!state.allowlistAdded);
  const add=await f.api.request({method:'POST',url:`/open-apis/im/v1/chats/${state.chatId}/members`,params:{member_id_type:'app_id',succeed_type:2},data:{id_list:[state.senderApp]}});assert.equal(add.code,0);assert(!add.data?.invalid_id_list?.length);state.botAdded=true;save();
  patchConfig(raw=>{raw.feishu.allowedBots??=[];assert(!raw.feishu.allowedBots.some(b=>b.openId===state.senderId&&b.chatId===state.chatId));raw.feishu.allowedBots.push({openId:state.senderId,chatId:state.chatId,expiresAt:new Date(Date.now()+2*3600000).toISOString()});});state.allowlistAdded=true;save();await systemctl('restart','t3-feishu.service');await sleep(2000);
}
async function resumeSetup(){
  assert(state.threadId&&state.chatId&&arg('--model'));
  state.selection.model=arg('--model');
  await rpc('orchestration.dispatchCommand',{type:'thread.model-selection.set',commandId:randomUUID(),threadId:state.threadId,modelSelection:selection()});
  save();await modelGuard();record('corrected-model-selection','PASS',{...selection(),threadId:state.threadId});
  const marker='RESUME'+state.id,id=randomUUID();
  await t3.send(state.threadId,{commandId:randomUUID(),messageId:id,text:`只回复 ${marker}。不调用工具。`,attachments:[]});
  await until('corrected model seed',async()=>{const s=await snapshot();if(!s.activeRunId&&s.messages.some(m=>m.role==='assistant'&&m.text.includes(marker)))return true;const p=await projection();if(p.runs?.some(r=>r.status==='failed'&&p.messages?.some(m=>m.id===id&&m.runId===r.id)))throw new Error('Provider rejected corrected model; inspect T3');},60000);
  await enableBot();record('server-created-chat-auto-group','PASS',{threadId:state.threadId,chatId:state.chatId,macGui:false});
}
async function messages(){
  const marker='TEXT'+state.id,key='e2e-'+state.id+'-duplicate';
  const a=await send(`只回复 ${marker}，不调用工具。`,[],key);record('bot-text-roundtrip','PASS',await waitReply(a.message_id,marker));
  const again=await send(`只回复 ${marker}，不调用工具。`,[],key);assert.equal(a.message_id,again.message_id);
  assert.equal((await snapshot()).messages.filter(m=>m.role==='user'&&m.text.includes(marker)).length,1);record('platform-uuid-deduplication','PASS',{messageId:a.message_id});
  const same=await send(`只回复 ${marker}，不调用工具。`);assert.notEqual(same.message_id,a.message_id);await waitReply(same.message_id,marker);
  assert.equal((await snapshot()).messages.filter(m=>m.role==='user'&&m.text.includes(marker)).length,2);record('same-text-new-id','PASS',{messageIds:[a.message_id,same.message_id]});
  const md='MD'+state.id;await modelGuard();const b=await cli(['im','+messages-send','--as','bot','--chat-id',state.chatId,'--markdown',mention()+`**格式验收**：只回复 ${md}。不调用工具。`]);record('markdown-post-roundtrip','PASS',await waitReply(b.message_id,md));
  const reply='REPLY'+state.id;await modelGuard();const r=await cli(['im','+messages-reply','--as','bot','--message-id',a.message_id,'--reply-in-thread','--text',mention()+`只回复 ${reply}，不调用工具。`]);record('unmapped-topic-falls-back-to-main','PASS',await waitReply(r.message_id,reply));
}
async function smoke(){
  const marker='SMOKE'+state.id,m=await send(`只回复 ${marker}，不调用工具。`);
  record('bot-text-roundtrip','PASS',{...await waitReply(m.message_id,marker),selection:selection()});
}
async function reasoning(){
  const marker='THINK'+state.id;
  const m=await send(`不调用工具，求最小正整数 n：除以 5、7、9 的余数依次为 4、6、8，且能被 11 整除。回答只输出 ${marker} 和 n。`);
  await verifyReasoning(await waitReply(m.message_id,marker));
}
async function native(){
  const marker='NATIVE'+state.id+Date.now().toString().slice(-5);
  const task=process.argv.includes('--with-tool')?'先只执行一次 pwd，不读取或修改任何文件，然后':'不调用工具，';
  const m=await send(`${task}求最小正整数 n：除以 5、7、9 的余数依次为 4、6、8，且能被 11 整除。只输出 ${marker} 和 n。`);
  const evidence=await waitReply(m.message_id,marker);
  await nativeReadback(evidence.runId,evidence);
}
async function nativeReadback(runId,evidence={}){
  if(typeof runId!=='string'){
    const p=await projection();runId=p.runs.filter(r=>r.status==='completed').at(-1)?.id;assert(runId);
  }
  const row=await until('native CoT lifecycle closed',()=>db.prepare("SELECT * FROM cot_streams WHERE thread_id=? AND run_id=? AND state='closed'").get(state.threadId,runId));
  const doc=JSON.parse(row.document),confirmed=JSON.parse(row.confirmed);
  assert(confirmed.finished);assert(row.cot_id&&row.message_id);assert(doc.items.some(i=>i.kind==='reasoning'));
  const published=await f.api.request({method:'GET',url:'/open-apis/im/v1/messages/'+row.message_id});assert.equal(published.code,0);
  const item=published.data.items[0];assert.equal(item.chat_id,state.chatId);
  // Feishu exposes native CoT's compatibility summary as post. Its native
  // identity/lifecycle is confirmed by the message_cot API and durable cursor.
  assert.equal(item.msg_type,'post');assert.equal(row.phase,'complete');
  for(const thought of doc.items.filter(i=>i.kind==='reasoning'))assert(!db.prepare('SELECT 1 FROM outbox WHERE key LIKE ?').get(`reasoning:${state.threadId}:${thought.id}:%`));
  if(process.argv.includes('--with-tool'))assert(doc.items.some(i=>i.kind==='tool'&&i.status==='completed'));
  record('native-cot-lifecycle','PASS',{...evidence,runId,messageId:row.message_id,cotId:row.cot_id,readbackType:item.msg_type,api:'message_cot',reasoningItems:doc.items.filter(i=>i.kind==='reasoning').length,tools:doc.items.filter(i=>i.kind==='tool').map(i=>({title:i.title,status:i.status}))});
}
async function verifyReasoning(evidence){
  if(db.prepare('SELECT 1 FROM cot_streams WHERE thread_id=? AND run_id=?').get(state.threadId,evidence.runId))return nativeReadback(evidence.runId,evidence);
  const s=await snapshot();
  const thoughts=(s.reasoning??[]).filter(r=>r.runId===evidence.runId);
  if(!thoughts.length){record('visible-reasoning-roundtrip','NOT_PRODUCED',{...evidence,reason:'This provider run did not expose a reasoning item'});return;}
  const outputs=[];
  for(const thought of thoughts){assert(thought.complete);const row=await until('reasoning card receipt',()=>db.prepare('SELECT * FROM outbox WHERE key=? AND state=?').get(`reasoning:${state.threadId}:${thought.id}:0`,'sent'));outputs.push(row.message_id);const card=JSON.parse(JSON.parse(row.payload).content);assert.equal(card.body.elements[0].tag,'collapsible_panel');assert.equal(card.body.elements[0].expanded,false);}
  record('visible-reasoning-roundtrip','PASS',{...evidence,reasoningCards:outputs,characters:thoughts.reduce((n,t)=>n+t.text.length,0)});
}
async function attachments(){
  const bytes=Buffer.from('附件 E2E '+state.id+'\n'),png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2WQAAAAASUVORK5CYII=','base64');
  writeFileSync(join(directory,'sample.txt'),bytes);writeFileSync(join(directory,'sample.png'),png);
  const img=await cli(['im','images','create','--as','bot','--data','{"image_type":"message"}','--file','image=./sample.png']);
  const file=await cli(['im','files','create','--as','bot','--data','{"file_type":"stream","file_name":"sample.txt"}','--file','file=./sample.txt']);
  const marker='FILES'+state.id,prompt=process.argv.includes('--probe-reasoning')?`不调用工具，无需分析附件。求最小正整数 n：除以 5、7、9 的余数依次为 4、6、8，且能被 11 整除。只输出 ${marker} 和 n。`:`只回复 ${marker}。不调用工具，无需分析附件。`;
  const body={zh_cn:{title:'附件验收',content:[[{tag:'at',user_id:state.bridgeBot},{tag:'text',text:prompt}],[{tag:'img',image_key:img.image_key}]]},files:[{key:file.file_key}]};
  await modelGuard();const m=await cli(['im','+messages-send','--as','bot','--chat-id',state.chatId,'--msg-type','post','--content',JSON.stringify(body)]);
  const result=await waitReply(m.message_id,marker);assert.equal(result.attachments.length,2);
  for(const attachment of result.attachments){const actual=Buffer.from(await t3.download(state.threadId,attachment,c.maxAttachmentBytes));assert(actual.equals(attachment.mimeType.startsWith('image/')?png:bytes));}
  const {attachments,...evidence}=result;record('image-and-file-original-bytes','PASS',{...evidence,count:2});
  if(process.argv.includes('--probe-reasoning'))await verifyReasoning(evidence);
  const marker2='OUTFILES'+state.id,uploads=await Promise.all([t3.upload(state.threadId,bytes,'outbound.txt','text/plain'),t3.upload(state.threadId,png,'outbound.png','image/png')]);
  await modelGuard();const id=randomUUID();await t3.send(state.threadId,{commandId:randomUUID(),messageId:id,text:`只回复 ${marker2}，不调用工具，无需分析附件。`,attachments:uploads});
  await until('T3 outbound complete',async()=>{const s=await snapshot();return !s.activeRunId&&s.messages.some(m=>m.role==='assistant'&&m.text.includes(marker2));},60000);
  await verifyOutbound();
}
async function verifyOutbound(){
  const message=(await snapshot()).messages.filter(m=>m.role==='user'&&m.text.includes('OUTFILES'+state.id)).at(-1);assert(message);
  const id=message.id,uploads=message.attachments;assert.equal(uploads.length,2);
  const bytes=readFileSync(join(directory,'sample.txt')),png=readFileSync(join(directory,'sample.png'));
  // T3 assigns committed attachment IDs when the upload is attached to a message.
  const keys=uploads.map(a=>'attachment:'+stableId('out-file',state.threadId,id,a.id));
  for(let n=0;n<keys.length;n++){const row=await until('outbound attachment delivered',()=>db.prepare('SELECT * FROM outbox WHERE key=? AND state=?').get(keys[n],'sent'));const message=JSON.parse(row.payload);
    const published=await f.api.request({method:'GET',url:'/open-apis/im/v1/messages/'+row.message_id});assert.equal(published.code,0);
    const data=JSON.parse(published.data.items[0].body.content);
    const actual=Buffer.from(await f.download(row.message_id,{kind:message.type,key:data.image_key??data.file_key,name:uploads[n].name},c.maxAttachmentBytes));assert(actual.equals(n===0?bytes:png));}
  record('T3-to-Feishu-original-bytes','PASS',{t3MessageId:id,count:2,macGui:false});
}
async function guards(){
  const before=(await snapshot()).messages.length;
  const m=await cli(['im','+messages-send','--as','bot','--chat-id',state.chatId,'--text','不应执行 NEGATIVE'+state.id]);
  await sleep(5000);assert.equal(inputRow(m.message_id),undefined);assert.equal((await snapshot()).messages.length,before);record('bot-without-mention-rejected','PASS',{messageId:m.message_id});
  for(const command of ['/help','/sessions','/status','/bind no-such-thread','/new no-such-project','/goal 不应执行','/btw 不应执行','/stop','/answer no-such-request A','/pair invalid']){
    const m=await send(command);await until('command rejected',()=>inputRow(m.message_id)?.state==='ignored');
    record('bot-command-rejected:'+command.split(' ')[0],'PASS',{messageId:m.message_id});
  }
  assert.equal((await snapshot()).messages.length,before);
  patchConfig(raw=>{for(const b of raw.feishu.allowedBots??[])if(b.openId===state.senderId&&b.chatId===state.chatId)b.expiresAt='2000-01-01T00:00:00Z';});
  await systemctl('restart','t3-feishu.service');await sleep(1500);const expired=await send('不应执行 EXPIRED'+state.id);await sleep(4000);assert.equal(inputRow(expired.message_id),undefined);record('expired-bot-authorization-rejected','PASS',{messageId:expired.message_id});
  patchConfig(raw=>{for(const b of raw.feishu.allowedBots??[])if(b.openId===state.senderId&&b.chatId===state.chatId)b.expiresAt=new Date(Date.now()+2*3600000).toISOString();});await systemctl('restart','t3-feishu.service');await sleep(1500);
}
async function restart(){
  const before=db.prepare('SELECT key,message_id FROM outbox WHERE chat_id=? AND message_id IS NOT NULL ORDER BY key').all(state.chatId);
  await systemctl('restart','t3-feishu.service');await sleep(4000);
  const after=db.prepare('SELECT key,message_id FROM outbox WHERE chat_id=? AND message_id IS NOT NULL ORDER BY key').all(state.chatId);assert.deepEqual(after,before);record('restart-preserves-delivery-identities','PASS',{deliveries:before.length});
  const marker='RESTART'+state.id;const m=await send(`只回复 ${marker}，不调用工具。`);record('post-restart-roundtrip','PASS',await waitReply(m.message_id,marker));
}
async function catchup(){
  await modelGuard();
  const marker='OFFLINE'+state.id,id=randomUUID();
  await systemctl('stop','t3-feishu.service');
  try{
    await t3.send(state.threadId,{commandId:randomUUID(),messageId:id,text:`只回复 ${marker}，不调用工具。`,attachments:[]});
    await until('T3 completes while bridge is offline',async()=>{const s=await snapshot();return !s.activeRunId&&s.messages.some(m=>m.role==='assistant'&&m.complete&&m.text.includes(marker));},60000);
    assert.equal(db.prepare('SELECT count(*) AS n FROM outbox WHERE key LIKE ?').get(`message:${state.threadId}:${id}:%`).n,0);
  }finally{await systemctl('start','t3-feishu.service');}
  const s=await snapshot(),answer=s.messages.find(m=>m.role==='assistant'&&m.text.includes(marker));assert(answer);
  const deliveries=[];
  for(const messageId of [id,answer.id]){
    const row=await until('offline message caught up',()=>db.prepare('SELECT * FROM outbox WHERE key=? AND state=?').get(`message:${state.threadId}:${messageId}:0`,'sent'));
    deliveries.push(row.message_id);
  }
  record('offline-T3-messages-caught-up','PASS',{t3MessageId:id,outputIds:deliveries,macGui:false});
}
async function rename(){
  const title=state.title+' · 人工验收';
  await rpc('orchestration.dispatchCommand',{type:'thread.metadata.update',commandId:randomUUID(),threadId:state.threadId,title});
  const current=await snapshot();
  const groupName=`${current.thread.settled?'':'📌 '}🤖 ${title}`;
  await until('group title follows thread title',async()=>{
    const r=await f.api.request({method:'GET',url:`/open-apis/im/v1/chats/${state.chatId}`});
    assert.equal(r.code,0);return r.data?.name===groupName;
  });
  state.title=title;record('thread-rename-updates-group','PASS',{title,macGui:false});
}
async function question(){
  const m=await send('请只调用内置 ask_question，让我在 Alpha 和 Beta 中单选；收到回答后原样回显并结束。不要用普通文字提问，不用其他工具。');
  const input=await until('question input receipt',()=>inputRow(m.message_id)?.state==='done'&&inputRow(m.message_id));
  const inputId=JSON.parse(input.submission).messageId;
  const s=await until('question request or terminal run',async()=>{const s=await snapshot(),n=s.messages.findIndex(m=>m.id===inputId);return s.requests.length?s:!s.activeRunId&&n>=0&&s.messages.slice(n+1).some(m=>m.role==='assistant'&&m.complete)?s:undefined;},60000);
  if(!s.requests.some(r=>r.kind==='question')){record('real-question-card-prepared','BLOCKED',{reason:'Provider returned without a native user_input_request',inputId:m.message_id});return;}
  const req=s.requests.find(r=>r.kind==='question');const out=await until('question card receipt',()=>db.prepare('SELECT * FROM outbox WHERE key=? AND state=?').get(`request:${state.threadId}:${req.id}`,'sent'));
  state.question={requestId:req.id,messageId:out.message_id,runId:s.activeRunId};save();record('real-question-card-prepared','PASS',{...state.question,inputId:m.message_id,requiresHumanClick:true});
}
async function cleanup(){
  if(state.allowlistAdded){patchConfig(raw=>{raw.feishu.allowedBots=(raw.feishu.allowedBots??[]).filter(b=>!(b.openId===state.senderId&&b.chatId===state.chatId));if(!raw.feishu.allowedBots.length)delete raw.feishu.allowedBots;});state.allowlistAdded=false;save();await systemctl('restart','t3-feishu.service');}
  if(state.botAdded){const r=await f.api.request({method:'DELETE',url:`/open-apis/im/v1/chats/${state.chatId}/members`,params:{member_id_type:'app_id'},data:{id_list:[state.senderApp]}});assert.equal(r.code,0);state.botAdded=false;save();}
  const owner=db.prepare("SELECT value FROM meta WHERE key='ownerId'").get()?.value;assert(await f.isOwnerOnlyGroup(state.chatId,owner));record('temporary-access-removed','PASS');
}
try{
  const phases={setup,resumeSetup,enableBot,messages,smoke,reasoning,native,nativeReadback,attachments,verifyOutbound,guards,restart,catchup,rename,question,cleanup};assert(phases[phase],'Unknown phase');await phases[phase]();
}catch(e){record(phase,'FAIL',{reason:e instanceof Error?e.message:'Unknown failure'});process.exitCode=1;
  if(state.threadId&&phase!=='cleanup')try{const s=await snapshot();if(s.activeRunId){await t3.stop(state.threadId,s.activeRunId,randomUUID());record('failed-phase-run-stopped','PASS',{runId:s.activeRunId});}}catch{record('failed-phase-run-stop','FAIL',{reason:'Could not stop the test run; inspect it before continuing'});}
}
finally{save();db.close();await t3.close();await f.close();}
