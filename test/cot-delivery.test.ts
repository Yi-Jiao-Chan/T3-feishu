import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/store.js';
import { CotDelivery } from '../src/cot-delivery.js';
import type { CotState } from '../src/cot.js';
import { CotRejectedError, UncertainWriteError, type CotDocument, type CotEvent, type CotMessage, type FeishuPort } from '../src/types.js';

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
  const row=f.store.db.prepare('SELECT document FROM cot_streams WHERE key=?').get(key)!;
  assert.deepEqual((JSON.parse(String(row.document)) as CotDocument).items.map(item=>item.id),['thought','follow']);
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
  const row=f.store.db.prepare('SELECT chat_id,document FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.chat_id,'oc_test','the delivered stream stays at its original target');
  assert(!(row.document as string).includes('new delta after the move'),'the frozen stream absorbs no new deltas');
  await f.delivery.flush();
  assert.equal(f.calls.length,count,'no further native calls for the frozen stream');
});

test('an undelivered stream redirects to the rebound target',t=>{
  const f=fixture(t),{key}=f.delivery.stage(f.doc,f.target)!;  // staged but not flushed
  const moved={chatId:'oc_moved'};
  f.doc.items[0]!.text='redirected delta';
  const staged=f.delivery.stage(f.doc,moved);
  assert(staged,'staging must not throw after a rebinding');
  const row=f.store.db.prepare('SELECT chat_id,root_id,document FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.chat_id,'oc_moved','the pending stream follows the thread');
  assert((row.document as string).includes('redirected delta'),'the redirected stream keeps absorbing deltas');
});
