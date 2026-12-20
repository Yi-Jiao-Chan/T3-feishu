import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store, stableId } from '../src/store.js';
import { CotDelivery } from '../src/cot-delivery.js';
import type { CotState } from '../src/cot.js';
import { CotRejectedError, UncertainWriteError, type CotDocument, type CotEvent, type CotItem, type CotMessage, type FeishuPort } from '../src/types.js';

function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'t3-native-cot-'));
  let store=new Store(dir);
  const calls:{phase:string;events?:CotEvent[]}[]=[];
  const origins:(string|undefined)[]=[];
  const messages = new Map<string, {events: CotEvent[]; complete: boolean}>();
  let fail:{phase:string;error:Error}|undefined;
  const step=(phase:string,events?:CotEvent[])=>{calls.push({phase,events});if(fail?.phase===phase)throw fail.error;};
  const gateway={
    async createCot(_target:unknown, origin:string|undefined){
      step('create');origins.push(origin);
      const message = {messageId:'om_'+calls.length,cotId:'cot_'+calls.length};
      messages.set(message.messageId, {events: [], complete: false});
      return message;
    },
    async appendCot(message:CotMessage,events:CotEvent[]){
      step('append',events);
      const target = messages.get(message.messageId)!;
      assert.equal(target.complete,false);
      // Emulate successful ACKs even when Feishu ignores events beyond 1,000.
      target.events.push(...events.slice(0, Math.max(0,1000-target.events.length)));
    },
    async completeCot(message:CotMessage){step('complete');messages.get(message.messageId)!.complete=true;},
  } as unknown as FeishuPort;
  let delivery=new CotDelivery(store,gateway,()=>{});
  const doc:CotDocument={threadId:'thread',runId:'run',createdAt:new Date().toISOString(),status:'inProgress',items:[{id:'thought',kind:'reasoning',text:'visible',complete:false,timestamp:Date.now()}]};
  const target={chatId:'oc_test'};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return{doc,target,calls,origins,messages,get store(){return store},get delivery(){return delivery},fail(phase:string,error:Error){fail={phase,error}},reopen(){store.close();store=new Store(dir);delivery=new CotDelivery(store,gateway,()=>{});}};
}

test('native CoT streams deltas, closes once, and never reopens on a later snapshot',async t=>{
  const f=fixture(t),{key}=f.delivery.stage(f.doc,f.target)!;
  await f.delivery.flush();assert.deepEqual(f.calls.map(c=>c.phase),['create','append']);
  const count=f.calls.length;f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.equal(f.calls.length,count);
  f.doc.items[0]!.text+=' finished';f.doc.items[0]!.complete=true;f.doc.status='completed';
  f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.deepEqual(f.calls.map(c=>c.phase),['create','append','append','complete']);
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'closed');
  f.reopen();f.doc.items[0]!.text+=' later';f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.equal(f.calls.length,4);
});

for(const phase of ['create','append','complete'])test(`uncertain ${phase} is quarantined across restart and does not block final replies`,async t=>{
  const f=fixture(t);f.doc.status='completed';f.doc.items[0]!.complete=true;
  f.fail(phase,new UncertainWriteError('lost receipt'));
  const {key}=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  const row=f.store.db.prepare('SELECT state,phase,pending FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.state,'unknown');assert.equal(row.phase,phase);assert(row.pending);
  const count=f.calls.length;f.reopen();f.delivery.stage({...f.doc,items:[]},f.target);await f.delivery.flush();assert.equal(f.calls.length,count);
  f.store.stage('final',f.target,{type:'text',content:'final'},key);assert.equal(f.store.deliveries().length,1);
});

test('only a confirmed initial create rejection permits card fallback',async t=>{
  const f=fixture(t);f.fail('create',new CotRejectedError('not available'));
  const {key}=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'fallback');
  assert.equal(f.store.deliveries().length,1);
  f.doc.items[0]!.text='new text';f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.equal(f.calls.length,1);
  assert(f.store.deliveries()[0]?.payload.includes('new text'));
});

test('rejected append does not create a second message or a fallback card',async t=>{
  const f=fixture(t);f.fail('append',new CotRejectedError('bad event'));
  const {key}=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'rejected');assert.equal(f.store.deliveries().length,0);
  f.reopen();f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.deepEqual(f.calls.map(c=>c.phase),['create','append']);
});

test('native output gates its final reply, and an in-flight crash preserves its frozen intent',async t=>{
  const f=fixture(t),{key}=f.delivery.stage(f.doc,f.target)!;
  f.store.stage('final',f.target,{type:'text',content:'final'},key);assert.equal(f.store.deliveries().length,0);
  f.store.db.prepare("UPDATE cot_streams SET state='dispatching',phase='create',pending='{}' WHERE key=?").run(key);
  f.reopen();await f.delivery.flush();assert.equal(f.calls.length,0);
  assert.equal(f.store.db.prepare('SELECT state,pending FROM cot_streams WHERE key=?').get(key)?.state,'unknown');
  assert.equal(f.store.deliveries().length,1);
});

test('migration does not replay completed historical runs; active runs can use native CoT',t=>{
  const f=fixture(t);f.doc.createdAt='2000-01-01T00:00:00Z';f.doc.status='completed';
  assert.equal(f.delivery.stage(f.doc,f.target),undefined);
  f.doc.status='inProgress';assert(f.delivery.stage(f.doc,f.target));
});

test('rollover keeps all events across distinct messages even when Feishu silently caps appends',async t=>{
  const f=fixture(t), timestamp=Date.now();
  // A long block straddles rollover and exercises split UTF-8 and JSON escapes.
  const thought='\"\\\n思考🧪'.repeat(26000);
  f.doc.items = [
    ...Array.from({length:218},(_,i)=>({id:`tool-${i}`,kind:'tool' as const,status:'completed' as const,
      title:'Example tool',input:'probe',output:`result-${i}`,timestamp})),
    {id:'thought',kind:'reasoning',text:thought,complete:true,timestamp},
  ];
  f.doc.status='completed';
  const {key}=f.delivery.stage(f.doc,f.target)!;
  f.store.stage('final',f.target,{type:'text',content:'final'},key);
  assert.equal(f.store.deliveries().length,0);
  const state=()=>f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state;
  await f.delivery.flush();
  assert.equal(f.store.deliveries()[0]?.key,'final');
  assert.notEqual(state(),'closed');
  for(let pass=0;pass<24&&state()!=='closed';pass++){
    // Exhausted flush budgets are safe checkpoints for real process restarts.
    f.reopen();
    await f.delivery.flush();
  }
  assert.equal(state(),'closed');
  assert(f.messages.size>=2);
  const delivered=[...f.messages.values()].flatMap(message=>{
    assert(message.complete);
    assert(message.events.length<=1000);
    assert.equal(message.events[0]?.event_type,'RUN_STARTED');
    assert.equal(message.events.at(-1)?.event_type,'RUN_FINISHED');
    return message.events;
  });
  const submitted=f.calls.flatMap(call=>{
    assert((call.events?.length??0)<=50);
    return call.events??[];
  });
  assert.deepEqual(delivered,submitted);
  assert(submitted.length>1000);
  assert(submitted.every(event=>Buffer.byteLength(JSON.stringify(event))<=4096));
  const deltas=delivered.filter(event=>event.event_type==='REASONING_MESSAGE_CONTENT').map(event=>JSON.parse(event.content).delta);
  assert.equal(deltas.filter(delta=>delta!=='本段进度已结束，后续进展见下一条。').join(''),thought);
  const results=delivered.filter(event=>event.event_type==='TOOL_CALL_RESULT').map(event=>JSON.parse(event.content).content);
  assert.equal(results.length,218);
  for(let i=0;i<218;i++)assert(results[i].includes(`\nresult-${i}\n`));
});

test('an omitted body recovered after closure gets one new native segment across restart',async t=>{
  const f=fixture(t);
  const missing=[{...f.doc.items[0]!,text:'wire preview…',complete:true,detailOmitted:true as const},
    {id:'tool',kind:'tool' as const,title:'Tool',status:'completed' as const,output:'preview',detailOmitted:true as const,timestamp:Date.now()}];
  const terminal={...f.doc,status:'completed' as const,items:missing};
  const {key}=f.delivery.stage(terminal,f.target)!;
  await f.delivery.flush();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'closed');
  f.reopen();
  const recovered=[{...missing[0]!,text:'complete reasoning',detailOmitted:undefined},
    {...missing[1]!,output:'complete tool output',detailOmitted:undefined}];
  f.delivery.stage({...terminal,items:recovered},f.target);
  await f.delivery.flush();
  f.reopen();
  f.delivery.stage(terminal,f.target);
  f.delivery.stage({...terminal,items:recovered},f.target);
  await f.delivery.flush();
  assert.equal(f.messages.size,2);
  const [initial,continuation]=[...f.messages.values()];
  assert(initial?.complete&&continuation?.complete);
  assert(continuation.events.some(event=>event.event_type==='REASONING_MESSAGE_CONTENT'&&JSON.parse(event.content).delta==='complete reasoning'));
  assert(continuation.events.some(event=>event.event_type==='TOOL_CALL_RESULT'&&JSON.parse(event.content).content.includes('complete tool output')));
});

test('new items or a resumed run reopen a closed stream as a fresh segment',async t=>{
  const f=fixture(t);
  f.doc.status='completed';f.doc.items[0]!.complete=true;
  const {key}=f.delivery.stage(f.doc,f.target)!;
  await f.delivery.flush();
  assert.deepEqual(f.calls.map(c=>c.phase),['create','append','complete']);
  assert.equal(f.messages.size,1);
  f.reopen();
  f.doc.status='inProgress';f.doc.items[0]!.complete=false;
  // The resumed item is newer by ordinal but older by timestamp: the merged
  // snapshot must keep its ordinal order instead of a timestamp sort.
  f.doc.items.push({id:'follow',kind:'reasoning' as const,text:'resumed work',complete:false,timestamp:Date.now()-1000});
  f.delivery.stage(f.doc,f.target);
  await f.delivery.flush();
  assert.deepEqual(f.calls.map(c=>c.phase),['create','append','complete','create','append']);
  assert.equal(f.messages.size,2);
  const [initial,continuation]=[...f.messages.values()];
  assert(initial?.complete&&!continuation?.complete);
  assert.equal(continuation!.events[0]?.event_type,'RUN_STARTED');
  const deltas=continuation!.events.filter(event=>event.event_type==='REASONING_MESSAGE_CONTENT')
    .map(event=>JSON.parse(event.content).delta);
  assert.equal(deltas.join(''),'resumed work');
  const itemRows=f.store.db.prepare('SELECT item_id FROM cot_items WHERE stream_key=? ORDER BY position').all(key)!;
  assert.deepEqual(itemRows.map(row=>String(row.item_id)),['thought','follow']);
  const count=f.calls.length;
  f.delivery.stage(f.doc,f.target);await f.delivery.flush();
  assert.equal(f.calls.length,count,'an idempotent restage emits nothing new');
});

test('a steer input closes the live segment and binds the next one to the steer message',async t=>{
  const f=fixture(t);
  f.store.db.prepare('INSERT INTO inbox(id,kind,payload,state,created_at) VALUES(?,?,?,?,?)')
    .run('inbox-steer','message',JSON.stringify({id:'om_steer',chatId:'oc_test'}),'sent',new Date().toISOString());
  f.store.db.prepare('INSERT INTO origins(message_id,inbox_id) VALUES(?,?)').run('om_steer','inbox-steer');
  const {key}=f.delivery.stage(f.doc,f.target)!;
  await f.delivery.flush();
  assert.deepEqual(f.calls.map(c=>c.phase),['create','append']);
  assert.deepEqual(f.origins,[undefined]);
  const firstMessageId=[...f.messages.keys()][0]!;
  f.doc.steerMessageId='om_steer';
  f.doc.items=[{...f.doc.items[0]!,complete:true},
    {id:'after',kind:'reasoning' as const,text:'after steer',complete:false,timestamp:Date.now()+5}];
  f.delivery.stage(f.doc,f.target);
  await f.delivery.flush();
  assert.deepEqual(f.calls.map(c=>c.phase),['create','append','append','complete','create','append']);
  assert.deepEqual(f.origins,[undefined,'om_steer'],'the next segment re-resolves the origin from the steer input');
  assert.equal(f.messages.size,2);
  const [initial,continuation]=[...f.messages.values()];
  assert(initial?.complete&&!continuation?.complete);
  assert.deepEqual([...f.messages.keys()][0],firstMessageId);
  assert.equal(continuation!.events[0]?.event_type,'RUN_STARTED');
  const deltas=continuation!.events.filter(event=>event.event_type==='REASONING_MESSAGE_CONTENT')
    .map(event=>JSON.parse(event.content).delta);
  assert.equal(deltas.join(''),'after steer');
  assert.notEqual(continuation!.events.at(-1)?.event_type,'RUN_FINISHED');
  const row=f.store.db.prepare('SELECT origin_id,confirmed FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.origin_id,'om_steer');
  assert.equal((JSON.parse(String(row.confirmed)) as CotState).lastSteerMessageId,'om_steer');
  const count=f.calls.length;
  f.delivery.stage(f.doc,f.target);await f.delivery.flush();
  assert.equal(f.calls.length,count,'the consumed steer does not split again');
});

test('a rebinding after delivery freezes the old stream instead of failing sync',async t=>{
  const f=fixture(t),{key}=f.delivery.stage(f.doc,f.target)!;
  await f.delivery.flush();  // create + append delivered at the original target
  const count=f.calls.length;
  const moved={chatId:'oc_moved'};
  f.doc.items[0]!.text='new delta after the move';
  const staged=f.delivery.stage(f.doc,moved);
  assert(staged,'staging must not throw after a rebinding');
  const row=f.store.db.prepare('SELECT chat_id FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.chat_id,'oc_test','the delivered stream stays at its original target');
  assert(!f.store.db.prepare('SELECT 1 FROM cot_items WHERE stream_key=? AND instr(payload,?)>0').get(key,'new delta after the move'),
    'the frozen stream absorbs no new deltas');
  await f.delivery.flush();
  assert.equal(f.calls.length,count,'no further native calls for the frozen stream');
});

test('an undelivered stream redirects to the rebound target',t=>{
  const f=fixture(t),{key}=f.delivery.stage(f.doc,f.target)!;  // staged but not flushed
  const moved={chatId:'oc_moved'};
  f.doc.items[0]!.text='redirected delta';
  const staged=f.delivery.stage(f.doc,moved);
  assert(staged,'staging must not throw after a rebinding');
  const row=f.store.db.prepare('SELECT chat_id,root_id FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.chat_id,'oc_moved','the pending stream follows the thread');
  assert(f.store.db.prepare('SELECT 1 FROM cot_items WHERE stream_key=? AND instr(payload,?)>0').get(key,'redirected delta'),
    'the redirected stream keeps absorbing deltas');
});

test('legacy inline documents migrate into cot_items and slim their stream document',t=>{
  const f=fixture(t);
  const key=stableId('cot','thread','run');
  const legacy:CotDocument={...f.doc,status:'completed',items:[
    {id:'thought',kind:'reasoning',text:'legacy inline',complete:true,timestamp:Date.now()},
    {id:'tool',kind:'tool',title:'Tool',status:'completed',output:'legacy output',timestamp:Date.now()}]};
  // Simulate a row written by the pre-split storage format.
  f.store.db.prepare('INSERT INTO cot_streams(key,thread_id,run_id,chat_id,root_id,document,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(key,'thread','run','oc_test','',JSON.stringify(legacy),new Date().toISOString());
  f.reopen();
  // A plain read already performs the migration.
  assert.deepEqual([...f.delivery.progressMessageIds('thread','run')],[]);
  const metaDoc=()=>String(f.store.db.prepare('SELECT document FROM cot_streams WHERE key=?').get(key)!.document);
  assert.deepEqual((JSON.parse(metaDoc()) as CotDocument).items,[],'cot_streams.document is slimmed to items:[]');
  const rows=f.store.db.prepare('SELECT item_id,position,payload FROM cot_items WHERE stream_key=? ORDER BY position').all(key);
  assert.deepEqual(rows.map(row=>String(row.item_id)),['thought','tool']);
  assert.equal((JSON.parse(String(rows[0]!.payload)) as CotItem).text,'legacy inline');
  assert.equal((JSON.parse(String(rows[1]!.payload)) as CotItem).output,'legacy output');
  // Staging the same snapshot afterwards stays merged and idempotent.
  f.delivery.stage(legacy,f.target);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM cot_items WHERE stream_key=?').get(key)!.n,2);
  assert.deepEqual((JSON.parse(metaDoc()) as CotDocument).items,[]);
});

test('staging keeps cot_streams.document lightweight and unchanged items stable',t=>{
  const f=fixture(t);
  const key=stableId('cot','thread','run');
  const metaDoc=()=>String(f.store.db.prepare('SELECT document FROM cot_streams WHERE key=?').get(key)!.document);
  const itemRows=()=>f.store.db.prepare('SELECT item_id,position,payload,hash FROM cot_items WHERE stream_key=? ORDER BY position').all(key);
  f.delivery.stage(f.doc,f.target);
  assert(!(metaDoc().includes('visible')),'the metadata never carries item bodies');
  assert.deepEqual((JSON.parse(metaDoc()) as CotDocument).items,[]);
  const before=itemRows();
  f.doc.items.push({id:'follow',kind:'reasoning',text:'more work',complete:false,timestamp:Date.now()+5});
  f.delivery.stage(f.doc,f.target);
  const after=itemRows();
  assert.deepEqual(after.map(row=>String(row.item_id)),['thought','follow']);
  assert.deepEqual(after[0],before[0],'the unchanged item keeps its payload, hash and position');
  assert((JSON.parse(String(after[1]!.payload)) as CotItem).text==='more work');
  assert(!(metaDoc().includes('more work')),'appending an item still leaves the metadata lightweight');
});

test('mergeItems preserves relative order for sent items and prunes unsent removed message items', async t => {
  const f = fixture(t);
  const key = stableId('cot', 'thread', 'run');
  const now = Date.now();
  const ids = () => f.store.db.prepare('SELECT item_id FROM cot_items WHERE stream_key=? ORDER BY position')
    .all(key).map(row => String(row.item_id));

  // 先把 tool-1 和 msg-sent 真正发送到飞书，确认写入 confirmed。
  f.doc.items = [
    { id: 'tool-1', kind: 'tool', title: 'Tool 1', status: 'completed', timestamp: now },
    { id: 'msg-sent', kind: 'reasoning', messageId: 'm-sent', text: '已发进度', complete: true, timestamp: now + 1 },
  ];
  f.delivery.stage(f.doc, f.target);
  await f.delivery.flush();

  // 再暂存一条 msg-unsent（尚未 flush 发给飞书）。
  f.doc.items.push({ id: 'msg-unsent', kind: 'reasoning', messageId: 'm-unsent', text: '未发进度', complete: false, timestamp: now + 2 });
  f.delivery.stage(f.doc, f.target);
  assert.deepEqual(ids(), ['tool-1', 'msg-sent', 'msg-unsent']);

  // 下次同步时两条消息均从 doc.items 移出（例如晋升为卡片），同时新增 tool-2。
  f.doc.items = [
    { id: 'tool-1', kind: 'tool', title: 'Tool 1', status: 'completed', timestamp: now },
    { id: 'tool-2', kind: 'tool', title: 'Tool 2', status: 'completed', timestamp: now + 3 },
  ];
  f.delivery.stage(f.doc, f.target);
  assert.deepEqual(
    ids(),
    ['tool-1', 'msg-sent', 'tool-2'],
    '已发送的 msg-sent 应保留在 tool-1 之后而非倒置到 pos=0；未发送的 msg-unsent 应被剔除避免重复',
  );
});

test('topic CoT waits for a pending mirrored desktop user card before creating while keeping rootId as origin', async t => {
  const f = fixture(t);
  const topicTarget = { chatId: 'oc_test', rootId: 'om_side_root' };
  const userMessageId = 'desktop-followup';
  const mirrorKey = `message:thread:${userMessageId}:0`;
  const payload = { type: 'interactive', content: JSON.stringify({ text: '桌面侧聊续问' }) };
  f.store.stage(mirrorKey, topicTarget, payload);
  f.doc.userMessageId = userMessageId;
  f.delivery.stage(f.doc, topicTarget);

  // 用户消息镜像仍在 outbox 待发时，话题 CoT 与主聊一致先等待镜像落地，避免 CoT 跑在用户消息前面。
  await f.delivery.flush();
  assert.deepEqual(f.calls, [], '待发的用户消息镜像卡落地前，话题 CoT 不应抢跑创建');

  // 用户消息镜像送达后，CoT 立刻创建并保持以 rootId 为飞书 reply_in_thread 锚点。
  const hash = String(f.store.db.prepare('SELECT hash FROM outbox WHERE key=?').get(mirrorKey)!.hash);
  f.store.delivered(mirrorKey, 'om_user_mirror', hash);
  await f.delivery.flush();
  assert.deepEqual(f.calls.map(c => c.phase), ['create', 'append'], '用户消息镜像送达后应立即创建并推送 CoT');
  assert.deepEqual(f.origins, ['om_side_root'], '话题 CoT 的 origin_message_id 仍须绑定话题根消息 rootId');
});
