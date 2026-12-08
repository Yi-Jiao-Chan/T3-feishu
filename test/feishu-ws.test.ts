import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk';
import { enableCardFrames } from '../src/feishu-ws.js';
import { decodeCardClick } from '../src/feishu.js';

const quiet={loggerLevel:LoggerLevel.error,logger:{error(){},warn(){},info(){},debug(){},trace(){}}};
const payload={schema:'2.0',header:{app_id:'cli_test',event_id:'click_1',event_type:'card.action.trigger'},event:{
  operator:{open_id:'ou_owner'},context:{open_chat_id:'oc_group',open_message_id:'om_question'},
  action:{tag:'button',name:'submit',value:{token:'bridge_token'},form_value:{q0:'option_0',q1:['option_0','option_1']}},
}};
function frame(type='card',bytes=Buffer.from(JSON.stringify(payload)),seq=0,sum=1){
  return {method:1,service:123,SeqID:42,LogID:67,headers:[
    {key:'type',value:type},{key:'message_id',value:`frame_${type}`},
    {key:'trace_id',value:'trace_1'},{key:'seq',value:String(seq)},{key:'sum',value:String(sum)},
  ],payload:bytes};
}
function fixture(t:TestContext,handler:(data:unknown)=>Promise<unknown>){
  const socket=new WSClient({...quiet,appId:'cli_test',appSecret:'unused'});
  // Exercise the real SDK frame handler and fragment cache, not just invoke().
  const internal=socket as any;
  const acknowledgements:any[]=[];
  internal.eventDispatcher=new EventDispatcher(quiet).register({'card.action.trigger':handler});
  internal.sendMessage=(value:unknown)=>acknowledgements.push(value);
  t.after(()=>socket.close({force:true}));
  return {socket,internal,acknowledgements};
}

test('card frames reach the real SDK dispatcher and ACK only after persistence, preserving frame headers',async t=>{
  let persist!:()=>void;
  const pending=new Promise<void>(resolve=>{persist=resolve});
  const clicks:unknown[]=[];
  const app=fixture(t,async data=>{clicks.push(decodeCardClick(data,'cli_test'));await pending;return {toast:{type:'info',content:'received'}}});
  const input=frame();
  await app.internal.handleEventData(input);
  assert.equal(clicks.length,0,'pinned upstream SDK drops card frames before dispatch');
  enableCardFrames(app.socket);
  const done=app.internal.handleEventData(input);
  await setImmediate();
  assert.equal(clicks.length,1);
  assert.deepEqual((clicks[0] as any).form,{q0:'option_0',q1:['option_0','option_1']});
  assert.equal(app.acknowledgements.length,0);
  persist();await done;
  const ack=app.acknowledgements[0];
  assert.equal(ack.SeqID,42);assert.equal(ack.LogID,67);assert.equal(ack.service,123);
  assert.deepEqual(ack.headers.slice(0,-1),input.headers,'do not rewrite card to event in the ACK');
  assert(Number(ack.headers.at(-1).value)>=0);
  const result=JSON.parse(Buffer.from(ack.payload).toString());
  assert.equal(result.code,200);
  assert.deepEqual(JSON.parse(Buffer.from(result.data,'base64').toString()),{toast:{type:'info',content:'received'}});
});

test('card fragments reassemble out of order and event frames retain the original SDK path',async t=>{
  let calls=0;
  const app=fixture(t,async()=>{calls++});enableCardFrames(app.socket);
  const bytes=Buffer.from(JSON.stringify(payload));const midpoint=Math.floor(bytes.length/2);
  await app.internal.handleEventData(frame('card',bytes.subarray(midpoint),1,2));
  assert.equal(calls,0);assert.equal(app.acknowledgements.length,0);
  await app.internal.handleEventData(frame('card',bytes.subarray(0,midpoint),0,2));
  assert.equal(calls,1);assert.equal(app.acknowledgements.length,1);
  await app.internal.handleEventData(frame('event'));
  assert.equal(calls,2);assert.equal(app.acknowledgements.length,2);
  assert.equal(app.acknowledgements[1].headers[0].value,'event');
});

test('failed card intake and malformed fragments receive failure ACKs without leaking content',async t=>{
  const secret='sensitive_test_content';
  const diagnostics:unknown[]=[];
  const app=fixture(t,async()=>{throw new Error(secret)});
  enableCardFrames(app.socket,(...entry)=>diagnostics.push(entry));
  await app.internal.handleEventData(frame());
  await app.internal.handleEventData(frame('card',Buffer.from(secret),0,0));
  await app.internal.handleEventData(frame('card',Buffer.from(secret)));
  assert.equal(app.acknowledgements.length,3);
  for(const ack of app.acknowledgements)assert.deepEqual(JSON.parse(Buffer.from(ack.payload).toString()),{code:500});
  assert(!JSON.stringify(diagnostics).includes(secret));
  assert(diagnostics.some((value:any)=>value[0]==='feishu.card_frame_failed'));
  assert.throws(()=>enableCardFrames({} as WSClient),/Unsupported Feishu WebSocket SDK/);
});
