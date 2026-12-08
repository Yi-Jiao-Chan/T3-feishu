import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/store.js';
import { CotDelivery } from '../src/cot-delivery.js';
import { CotRejectedError, UncertainWriteError, type CotDocument, type CotEvent, type FeishuPort } from '../src/types.js';

function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'t3-native-cot-'));
  let store=new Store(dir);
  const calls:{phase:string;events?:CotEvent[]}[]=[];
  let fail:{phase:string;error:Error}|undefined;
  const step=(phase:string,events?:CotEvent[])=>{calls.push({phase,events});if(fail?.phase===phase)throw fail.error;};
  const gateway={
    async createCot(){step('create');return{messageId:'om_'+calls.length,cotId:'cot_'+calls.length};},
    async appendCot(_message:unknown,events:CotEvent[]){step('append',events);},
    async completeCot(){step('complete');},
  } as unknown as FeishuPort;
  let delivery=new CotDelivery(store,gateway,()=>{});
  const doc:CotDocument={threadId:'thread',runId:'run',createdAt:new Date().toISOString(),status:'inProgress',items:[{id:'thought',kind:'reasoning',text:'visible',complete:false,timestamp:Date.now()}]};
  const target={chatId:'oc_test'};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return{doc,target,calls,get store(){return store},get delivery(){return delivery},fail(phase:string,error:Error){fail={phase,error}},reopen(){store.close();store=new Store(dir);delivery=new CotDelivery(store,gateway,()=>{});}};
}

test('native CoT streams deltas, closes once, and never reopens on a later snapshot',async t=>{
  const f=fixture(t),key=f.delivery.stage(f.doc,f.target)!;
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
  const key=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  const row=f.store.db.prepare('SELECT state,phase,pending FROM cot_streams WHERE key=?').get(key)!;
  assert.equal(row.state,'unknown');assert.equal(row.phase,phase);assert(row.pending);
  const count=f.calls.length;f.reopen();f.delivery.stage({...f.doc,items:[]},f.target);await f.delivery.flush();assert.equal(f.calls.length,count);
  f.store.stage('final',f.target,{type:'text',content:'final'},key);assert.equal(f.store.deliveries().length,1);
});

test('only a confirmed initial create rejection permits card fallback',async t=>{
  const f=fixture(t);f.fail('create',new CotRejectedError('not available'));
  const key=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'fallback');
  assert.equal(f.store.deliveries().length,1);
  f.doc.items[0]!.text='new text';f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.equal(f.calls.length,1);
  assert(f.store.deliveries()[0]?.payload.includes('new text'));
});

test('rejected append does not create a second message or a fallback card',async t=>{
  const f=fixture(t);f.fail('append',new CotRejectedError('bad event'));
  const key=f.delivery.stage(f.doc,f.target)!;await f.delivery.flush();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams WHERE key=?').get(key)?.state,'rejected');assert.equal(f.store.deliveries().length,0);
  f.reopen();f.delivery.stage(f.doc,f.target);await f.delivery.flush();assert.deepEqual(f.calls.map(c=>c.phase),['create','append']);
});

test('native output gates its final reply, and an in-flight crash preserves its frozen intent',async t=>{
  const f=fixture(t),key=f.delivery.stage(f.doc,f.target)!;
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
