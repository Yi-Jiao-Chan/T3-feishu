import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Client, WSClient } from '@larksuiteoapi/node-sdk';
import { decodeCardClick, decodeMessage, decodeQuotedMessage, FeishuGateway } from '../src/feishu.js';
import { CotRejectedError, FeishuRateLimitError, RetryableCotError, UncertainWriteError, type CotEvent } from '../src/types.js';

const appId = 'cli_test';
const botId = 'ou_bot';
const config = { appId, appSecret: 'unused-test-secret' };
const image = { kind: 'image' as const, key: 'img_v3_original', name: 'example.png' };
const rootMessage = {
  message_id: 'om_incoming', chat_id: 'oc_group', root_id: 'om_root', chat_type: 'group',
  message_type: 'text', content: JSON.stringify({ text: 'Question' }),
};
const user = { sender_type: 'user', sender_id: { open_id: 'ou_actor' } };
const messageEnvelope = (message: Record<string, unknown> = rootMessage) => ({
  schema: '2.0',
  header: { app_id: appId, event_id: 'incoming_event', event_type: 'im.message.receive_v1' },
  event: { sender: user, message },
});
const cardEnvelope = {
  schema: '2.0',
  header: { app_id: appId, event_id: 'click_event', event_type: 'card.action.trigger' },
  event: {
    token: 'platform_callback_token', operator: { open_id: 'ou_actor' },
    context: { open_message_id: 'om_card', open_chat_id: 'oc_group' },
    action: { value: { token: 'opaque_bridge_token' }, form_value: { answer: ['yes', 'no'] } },
  },
};

test('retains opaque reaction IDs and reconciles only the current app reaction',async()=>{
  const calls:{url:string;method:string}[]=[];
  const id='base64+/id==';
  const gateway=new FeishuGateway(config,{api:{request:async request=>{
    calls.push({url:request.url,method:request.method});
    if(request.method==='POST')return {code:0,data:{reaction_id:id}};
    if(request.method==='GET')return {code:0,data:{items:[
      {reaction_id:'somebody_else',operator:{operator_type:'app',operator_id:'cli_other'}},
      {reaction_id:id,operator:{operator_type:'app',operator_id:appId}},
    ]}};
    return {code:0};
  }}});
  assert.equal(await gateway.addReaction('om_input','OneSecond'),id);
  assert.equal(await gateway.findReaction('om_input','OneSecond'),id);
  await gateway.deleteReaction('om_input',id);
  assert.equal(calls[2]?.url,'/open-apis/im/v1/messages/om_input/reactions/base64%2B%2Fid%3D%3D');
});

test('normalizes Feishu text, preserving unrelated mentions and unmatched placeholders', () => {
  const message = {
    ...rootMessage, content: JSON.stringify({ text: '@_user_1 ask @_user_10 @_user_2 and @_all' }),
    mentions: [
      { key: '@_user_1', id: { open_id: botId }, name: 'Task bot' },
      { key: '@_user_2', id: { open_id: 'ou_teammate' }, name: 'Teammate' },
      { key: '@_all', name: 'All' },
    ],
  };
  assert.deepEqual(decodeMessage(messageEnvelope(message), appId, botId), {
    id: 'om_incoming', appId, senderId: 'ou_actor', chatId: 'oc_group', rootId: 'om_root',
    isPrivate: false, mentioned: true, text: 'ask @_user_10 @Teammate and @All', resources: [],
  });
  const flattened = { app_id: appId, sender: user, message: { ...message, chat_type: 'p2p' } };
  assert.equal(decodeMessage(flattened, appId, botId)?.isPrivate, true);
  assert.equal(decodeMessage(messageEnvelope(message), 'cli_other', botId), undefined);
});

test('parses /allow only with real structured mentions of the bot and one member',()=>{
  const mentions=[
    {key:'@_user_1',id:{open_id:botId}},
    {key:'@_user_2',id:{open_id:'ou_member'}},
  ];
  const parse=(text:string)=>decodeMessage(messageEnvelope({...rootMessage,mentions,content:JSON.stringify({text})}),appId,botId);
  assert.equal(parse('@_user_1 /allow @_user_2')?.allowTarget,'ou_member');
  assert.equal(parse('@_user_1 /allow @_user_2')?.text,'/allow');
  for(const text of ['/allow @_user_2','@_user_1 /allow @fake','@_user_1 /allow @_user_2 @_all','@_user_1 /allow @_user_2 extra']){
    assert.equal(parse(text)?.allowTarget,undefined);
  }
});

test('normalizes localized posts with inline images and separate file attachments', () => {
  const content = {
    zh_cn: { title: 'Summary', content_v2: [
      [
        { tag: 'at', user_id: botId, user_name: 'Bot name' },
        { tag: 'text', text: 'Ask ' },
        { tag: 'at', user_id: 'ou_someone', user_name: 'Someone' },
        { tag: 'text', text: ' about the file.' },
      ],
      [
        { tag: 'img', image_key: image.key, file_name: image.name },
        { tag: 'file', file_key: 'file_v3_report' },
        { tag: 'img', image_key: '../invalid' },
        null,
      ],
    ] },
    files: [
      { file_key: 'file_v3_report', file_name: 'folder/report.pdf' },
      { file_key: 'file_v3_folder', file_name: 'folder', is_folder: true },
      { file_key: 'file_v3_extra', file_name: '../extra.txt' },
      { file_key: 123, file_name: 'bad-key' },
    ],
  };
  const decoded = decodeMessage(messageEnvelope({
    ...rootMessage, message_type: 'post', content: JSON.stringify(content),
  }), appId, botId);
  assert.equal(decoded?.text, 'Summary\nAsk @Someone about the file.');
  assert.equal(decoded?.mentioned, true);
  assert.deepEqual(decoded?.resources, [
    image, { kind: 'file', key: 'file_v3_report', name: 'report.pdf' },
    { kind: 'file', key: 'file_v3_extra', name: 'extra.txt' },
  ]);
});

test('accepts standalone images and files, and rejects malformed or nonuser events', () => {
  const standalone = (kind: string, content: unknown) =>
    messageEnvelope({ ...rootMessage, message_type: kind, content: JSON.stringify(content) });
  assert.deepEqual(decodeMessage(standalone('image', { image_key: image.key }), appId, botId)?.resources, [
    { ...image, name: 'image' },
  ]);
  assert.deepEqual(decodeMessage(standalone('file', { file_key: 'file_v3_file', file_name: 'text.txt' }), appId, botId)?.resources, [
    { kind: 'file', key: 'file_v3_file', name: 'text.txt' },
  ]);
  assert.equal(decodeMessage(standalone('file', { file_key: 'https://somewhere.example' }), appId, botId), undefined);
  assert.equal(decodeMessage(standalone('file', { file_key: 'file_v3_folder', is_folder: true }), appId, botId), undefined);
  assert.equal(decodeMessage(messageEnvelope({ ...rootMessage, content: '{' }), appId, botId), undefined);
  assert.equal(decodeMessage(messageEnvelope({ ...rootMessage, message_id: '' }), appId, botId), undefined);
  assert.equal(decodeMessage({ sender: { ...user, sender_type: 'app' }, message: rootMessage }, appId, botId), undefined);
});

test('shapes callback context, bridge token, form and stable event key', () => {
  assert.deepEqual(decodeCardClick(cardEnvelope, appId), {
    id: 'card:click_event', appId, senderId: 'ou_actor', chatId: 'oc_group', messageId: 'om_card',
    token: 'opaque_bridge_token', form: { answer: ['yes', 'no'] },
  });
  const fallback = decodeCardClick(cardEnvelope.event, appId);
  assert.match(fallback?.id ?? '', /^card:[a-f0-9]{64}$/);
  assert.equal(decodeCardClick(cardEnvelope.event, appId)?.id, fallback?.id);
  assert.notEqual(decodeCardClick({ ...cardEnvelope.event, operator: { open_id: 'ou_other' } }, appId)?.id, fallback?.id);
  assert.equal(decodeCardClick({ ...cardEnvelope.event, action: {} }, appId), undefined);
  assert.equal(decodeCardClick({ ...cardEnvelope.event, context: { open_chat_id: 'oc_group' } }, appId), undefined);
  assert.equal(decodeCardClick(cardEnvelope, 'cli_other'), undefined);
});

test('form submissions can carry the action token in the button name without action.value', () => {
  const action={tag:'button',name:'submit_opaque_bridge_token',form_value:{q0:'option_0'}};
  const event={...cardEnvelope.event,action};
  assert.deepEqual(decodeCardClick(event,appId),{
    ...decodeCardClick(cardEnvelope.event,appId),form:{q0:'option_0'},
  });
  assert.equal(decodeCardClick({...event,action:{...action,value:{token:'different'}}},appId),undefined);
  assert.equal(decodeCardClick({...event,action:{...action,name:'submit_'}},appId),undefined);
  assert.equal(decodeCardClick({...event,action:{...action,name:'submit_bad/token'}},appId),undefined);
  assert.equal(decodeCardClick({...event,action:{...action,tag:'select_static'}},appId),undefined);
  assert.equal(decodeCardClick({...event,action:{...action,form_value:undefined}},appId),undefined);
  assert.equal(decodeCardClick({...event,app_id:'cli_other'},appId),undefined);
});

test('bot events require opt-in and never accept the bridge bot itself', () => {
  const event={sender:{sender_type:'bot',sender_id:{open_id:'ou_cli_bot'}},message:rootMessage};
  assert.equal(decodeMessage(event,appId,botId),undefined);
  assert.equal(decodeMessage(event,appId,botId,true)?.senderType,'bot');
  assert.equal(decodeMessage({...event,sender:{sender_type:'bot',sender_id:{open_id:botId}}},appId,botId,true),undefined);
});

test('accepts CLI markdown posts and the native attachment zone key', () => {
  const event=messageEnvelope({...rootMessage,message_type:'post',content:JSON.stringify({
    zh_cn:{content:[[{tag:'md',text:'test **input**'}]]},files:[{key:'file_v3_cli',name:'example.txt'}],
  })});
  const result=decodeMessage(event,appId,botId);
  assert.equal(result?.text,'test **input**');
  assert.equal(result?.resources[0]?.key,'file_v3_cli');
});

test('registers the SDK long connection handlers and acknowledges only after persistence', async () => {
  let resolvePersistence!: () => void;
  const persistence = new Promise<void>(resolve => { resolvePersistence = resolve; });
  let startOptions: Parameters<WSClient['start']>[0] | undefined;
  let closed = 0;
  let received = 0;
  let clicks = 0;
  let apiCalls = 0;
  const diagnostics: { event: string; detail?: Record<string, unknown> }[] = [];
  const gateway = new FeishuGateway(config, {
    diagnostic: (event, detail) => diagnostics.push({ event, detail }),
    api: { request: async () => { apiCalls++; return { code: 0, bot: { open_id: botId } }; } },
    createSocket: callbacks => ({
      start: async options => { startOptions = options; callbacks.onReady(); },
      close: () => { closed++; },
    }),
  });
  await gateway.start(async () => { received++; }, async () => { clicks++; await persistence; });
  assert.ok(startOptions);
  const dispatch = (event: unknown) => startOptions!.eventDispatcher.invoke(event, { needCheck: false });
  await dispatch(messageEnvelope({ ...rootMessage, content: JSON.stringify({ text: 'private-user-message' }) }));
  assert.equal(received, 1);
  await dispatch(messageEnvelope({ ...rootMessage, message_id: 'om_rejected', content: 'private-invalid-content' }));
  assert.equal(received, 1);
  assert.deepEqual(diagnostics.filter(d => d.event === 'feishu.message_event').map(d => d.detail), [
    { decoded: true, appMatches: true, messageId: 'om_incoming', chatId: 'oc_group', messageType: 'text', chatType: 'group', senderType: 'user', mentioned: false },
    { decoded: false, appMatches: true, messageId: 'om_rejected', chatId: 'oc_group', messageType: 'text', chatType: 'group', senderType: 'user', mentioned: undefined },
  ]);
  assert(!JSON.stringify(diagnostics).includes('private-'));
  let acknowledged = false;
  const ack = dispatch(cardEnvelope).then(() => { acknowledged = true; });
  await setImmediate();
  assert.equal(clicks, 1);
  assert.equal(acknowledged, false);
  resolvePersistence();
  await ack;
  assert.equal(acknowledged, true);
  assert.equal(await gateway.botId(), botId);
  assert.equal(apiCalls, 1);
  await gateway.close();
  await dispatch(messageEnvelope());
  assert.equal(received, 1);
  assert.equal(closed, 1);
});

test('closes a socket that cannot connect before the startup deadline', async () => {
  let closed = 0;
  const gateway = new FeishuGateway(config, {
    startupTimeoutMs: 15,
    api: { request: async () => ({ code: 0, bot: { open_id: botId } }) },
    createSocket: () => ({
      start: async () => {},
      close: () => { closed++; },
    }),
  });
  await assert.rejects(gateway.start(async () => {}, async () => {}), /Feishu long connection failed/);
  assert.equal(closed, 1);
});

test('card callbacks show receipt or rejection instead of silently acknowledging dropped forms', async () => {
  let options:Parameters<WSClient['start']>[0]|undefined;
  let accepted=true,calls=0;
  const gateway=new FeishuGateway(config,{
    api:{request:async()=>({code:0,bot:{open_id:botId}})},
    createSocket:callbacks=>({start:async value=>{options=value;callbacks.onReady()},close(){}}),
  });
  await gateway.start(async()=>{},async()=>{calls++;return accepted});
  try{
    const dispatch=(action:unknown)=>options!.eventDispatcher.invoke({...cardEnvelope,event:{...cardEnvelope.event,action}},{needCheck:false});
    const action={tag:'button',name:'submit_opaque_bridge_token',form_value:{q0:'option_0'}};
    assert.deepEqual(await dispatch(action),{toast:{type:'info',content:'已收到提交，正在处理。'}});
    accepted=false;
    assert.deepEqual(await dispatch(action),{toast:{type:'error',content:'未能接收提交：你没有操作权限。'}});
    assert.deepEqual(await dispatch({...action,name:'submit'}),{toast:{type:'error',content:'未能接收提交，请等待卡片更新后重试。'}});
    assert.equal(calls,2,'malformed forms never reach the bridge');
    const selectClickA = decodeCardClick({
      event: {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_group', open_message_id: 'om_card' },
        action: { tag: 'select_static', option: 'option_0', value: { token: 'switch_tok' } },
      },
    }, appId);
    const selectClickB = decodeCardClick({
      event: {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_group', open_message_id: 'om_card' },
        action: { tag: 'select_static', option: 'option_1', value: { token: 'switch_tok' } },
      },
    }, appId);
    assert.equal(selectClickA?.option, 'option_0');
    assert.equal(selectClickB?.option, 'option_1');
    assert.notEqual(selectClickA?.id, selectClickB?.id, 'distinct select options must not collide on fallback dedupe key');
  }finally{await gateway.close()}
});

type ApiRequest = Parameters<Client['request']>[0];

function uploadForm(request: ApiRequest | undefined): FormData {
  const transform = Array.isArray(request?.transformRequest) ? request.transformRequest[0] : undefined;
  assert.ok(transform);
  const form: unknown = Reflect.apply(transform, undefined, []);
  assert.ok(form instanceof FormData);
  return form;
}

test('normalizes frozen Mac attachment cards on send, retry, reply and update without changing UUIDs', async () => {
  const requests: ApiRequest[]=[];
  const frozen=JSON.stringify({schema:'2.0',body:{elements:[{tag:'markdown',content:'![shot.png](t3-context://v1/image/image_old) [note.txt](t3-context://v1/file/file_old)'},{tag:'button',behaviors:[{type:'callback',value:{token:'keep-token'}}]}]}});
  let loseAck=true;
  const gateway=new FeishuGateway(config,{api:{request:async request=>{
    requests.push(request);
    const doc=JSON.parse(String(request.data?.content));
    assert.equal(doc.body.elements[0].content,'shot.png note.txt');
    assert.equal(doc.body.elements[1].behaviors[0].value.token,'keep-token');
    if(loseAck){loseAck=false;throw new Error('lost ACK');}
    return {code:0,data:{message_id:'om_recovered'}};
  }}});
  const message={type:'interactive' as const,content:frozen};
  await assert.rejects(gateway.send({chatId:'oc_group'},message,'original_uuid'),UncertainWriteError);
  assert.equal(await gateway.send({chatId:'oc_group'},message,'original_uuid'),'om_recovered');
  await gateway.send({chatId:'oc_group',rootId:'om_root'},message,'reply_uuid');
  await gateway.update('om_recovered',message);
  assert.equal(requests[0]?.data?.uuid,'original_uuid');
  assert.deepEqual(requests[0]?.data,requests[1]?.data);
  assert.equal(requests[2]?.data?.uuid,'reply_uuid');
  assert.equal(requests[3]?.method,'PATCH');
  assert.equal(message.content,frozen,'do not mutate the stored attempt');
});

test('passes idempotency UUIDs for sends and creation, and writes multipart files and images', async () => {
  const requests: ApiRequest[] = [];
  const gateway = new FeishuGateway(config, { api: { request: async request => {
    requests.push(request);
    return { code: 0, data: { chat_id: 'oc_new', message_id: 'om_new', file_key: 'file_new', image_key: 'img_new' } };
  } } });
  assert.equal(await gateway.createGroup('ou_actor', 'Group', 'group_uuid'), 'oc_new');
  assert.equal(await gateway.send({ chatId: 'oc_new' }, { type: 'text', content: '{"text":"hello"}' }, 'send_uuid'), 'om_new');
  assert.equal(await gateway.send({ chatId: 'oc_new', rootId: 'om_root' }, {
    type: 'text', content: '{"text":"reply"}',
  }, 'reply_uuid'), 'om_new');
  await gateway.renameGroup('oc_new', 'New title');
  await gateway.update('om_new', { type: 'interactive', content: '{}' });
  assert.equal(await gateway.upload('file', Buffer.from([0, 255]), 'notes.bin'), 'file_new');
  assert.equal(await gateway.upload('image', Uint8Array.from([1, 2]), 'picture.png'), 'img_new');

  const [group, send, reply, rename, update, uploadFile, uploadImage] = requests;
  assert.deepEqual(group?.params, { user_id_type: 'open_id', uuid: 'group_uuid', set_bot_manager: true });
  assert.deepEqual(group?.data, {
    name: 'Group', owner_id: 'ou_actor', user_id_list: ['ou_actor'], chat_mode: 'group', chat_type: 'private',
  });
  assert.deepEqual(send?.params, { receive_id_type: 'chat_id' });
  assert.equal(send?.data?.uuid, 'send_uuid');
  assert.equal(send?.data?.receive_id, 'oc_new');
  assert.equal(reply?.url, '/open-apis/im/v1/messages/om_root/reply');
  assert.equal(reply?.data?.uuid, 'reply_uuid');
  assert.equal(reply?.data?.reply_in_thread, true);
  assert.deepEqual([rename?.method, rename?.data], ['PUT', { name: 'New title' }]);
  assert.deepEqual([update?.method, update?.data], ['PATCH', { content: '{}' }]);

  assert.equal(uploadFile?.url, '/open-apis/im/v1/files');
  const fileForm = uploadForm(uploadFile);
  assert.equal(fileForm.get('file_type'), 'stream');
  assert.equal(fileForm.get('file_name'), 'notes.bin');
  const file = fileForm.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.name, 'notes.bin');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), Uint8Array.from([0, 255]));

  assert.equal(uploadImage?.url, '/open-apis/im/v1/images');
  const imageForm = uploadForm(uploadImage);
  assert.equal(imageForm.get('image_type'), 'message');
  const uploadedImage = imageForm.get('image');
  assert.ok(uploadedImage instanceof File);
  assert.equal(uploadedImage.name, 'picture.png');
});

test('rejects missing write identifiers and sanitizes platform and network errors', async () => {
  const gateway = new FeishuGateway(config, { api: { request: async () => ({ code: 0 }) } });
  await assert.rejects(gateway.createGroup('ou_actor', 'Group', 'uuid'), UncertainWriteError);
  await assert.rejects(gateway.send({ chatId: 'oc_group' }, { type: 'text', content: '{}' }, 'uuid'), UncertainWriteError);
  await assert.rejects(gateway.upload('file', Buffer.from('hello'), 'file.txt'), UncertainWriteError);
  const rejections = new FeishuGateway(config, { api: { request: async () => {
    throw { message: 'raw network error', config: { data: 'secret' }, response: {
      status: 403, data: { code: 230027, msg: 'private message text' },
    } };
  } } });
  await assert.rejects(rejections.renameGroup('oc_group', 'private title'), {
    message: 'Feishu rename group failed (HTTP 403, platform code 230027)',
  });
  const unsafeNetwork = new FeishuGateway(config, { api: { request: async () => {
    throw new Error('secret URL and payload');
  } } });
  await assert.rejects(unsafeNetwork.renameGroup('oc_group', 'private title'), {
    message: 'Feishu rename group: outcome unknown; reconciliation required',
  });
});

const cotPath = '/open-apis/im/v1/message_cot';
const cotMessage = { messageId: 'om_progress', cotId: 'cot_fixture' };
const cotEvent: CotEvent = { event_type: 'RUN_FINISHED', content: '{"status":"done"}', timestamp: 123 };

test('uses the native Feishu CoT lifecycle wire protocol in a group topic', async () => {
  const requests: ApiRequest[] = [];
  const gateway = new FeishuGateway(config, { api: { request: async request => {
    requests.push(request);
    if (request.method === 'GET') {
      return { code: 0, data: { items: [{ message_id: 'om_root', chat_id: 'oc_group', deleted: false }] } };
    }
    if (request.method === 'POST' && request.url === cotPath) {
      return { code: 0, data: { message_id: 'om_progress', cot_id: 'cot_fixture' } };
    }
    return { code: 0 };
  } } });
  const message = await gateway.createCot({ chatId: 'oc_group', rootId: 'om_root' }, 'om_ignored');
  assert.deepEqual(message, cotMessage);
  await gateway.appendCot(message, [cotEvent]);
  await gateway.completeCot(message, 'done');
  assert.deepEqual(requests.map(({ method, url, params, data }) => ({ method, url, params, data })), [
    { method: 'GET', url: '/open-apis/im/v1/messages/om_root', params: undefined, data: undefined },
    {
      method: 'POST', url: cotPath, params: { receive_id_type: 'chat_id' },
      data: { receive_id: 'oc_group', origin_message_id: 'om_root', reply_in_thread: true },
    },
    { method: 'PUT', url: cotPath, params: undefined, data: { message_id: 'om_progress', cot_id: 'cot_fixture', events: [cotEvent] } },
    {
      method: 'POST', url: cotPath + '/complete/cot_fixture',
      params: { message_id: 'om_progress', reason: 'done' }, data: undefined,
    },
  ]);
});

test('checks a supplied CoT origin and omits topic fields for a plain chat send', async () => {
  const requests: ApiRequest[] = [];
  const gateway = new FeishuGateway(config, { api: { request: async request => {
    requests.push(request);
    return request.method === 'GET'
      ? { code: 0, data: { items: [{ message_id: 'om_input', chat_id: 'oc_group' }] } }
      : { code: 0, data: { message_id: cotMessage.messageId, cot_id: cotMessage.cotId } };
  } } });
  assert.deepEqual(await gateway.createCot({ chatId: 'oc_group' }), cotMessage);
  assert.deepEqual(await gateway.createCot({ chatId: 'oc_group' }, 'om_input'), cotMessage);
  await gateway.completeCot(cotMessage, 'error');
  assert.deepEqual(requests[0]?.data, { receive_id: 'oc_group' });
  assert.equal(requests[1]?.url, '/open-apis/im/v1/messages/om_input');
  assert.deepEqual(requests[2]?.data, { receive_id: 'oc_group', origin_message_id: 'om_input' });
  assert.deepEqual(requests[3]?.params, { message_id: 'om_progress', reason: 'error' });
});

test('fences missing, deleted or cross-chat CoT origins before any write', async () => {
  const target = { chatId: 'oc_group', rootId: 'om_root' };
  for (const items of [
    [],
    [{ message_id: 'om_root', chat_id: 'oc_other', deleted: false }],
    [{ message_id: 'om_root', chat_id: 'oc_group', deleted: true }],
    [{ message_id: 'om_other', chat_id: 'oc_group', deleted: false }],
  ]) {
    const calls: string[] = [];
    const gateway = new FeishuGateway(config, { api: { request: async request => {
      calls.push(String(request.method));
      return { code: 0, data: { items } };
    } } });
    await assert.rejects(gateway.createCot(target), { message: 'Feishu native CoT origin is unavailable in the bound chat' });
    assert.deepEqual(calls, ['GET']);
  }
  const gateway = new FeishuGateway(config, { api: { request: async request => {
    assert.equal(request.method, 'GET');
    return { code: 230001 };
  } } });
  await assert.rejects(gateway.createCot(target), error =>
    error instanceof Error && !(error instanceof CotRejectedError) && /verify native CoT origin/.test(error.message));
});

test('enforces native CoT request validation and UTF-8 wire limits', async () => {
  const requests: ApiRequest[] = [];
  const gateway = new FeishuGateway(config, { api: { request: async request => {
    requests.push(request);
    return { code: 0 };
  } } });
  const sequential = Array.from({ length: 51 }, (_, index) => ({ ...cotEvent, timestamp: index + 1 }));
  const eventWithText = (text: string) => ({ ...cotEvent, content: JSON.stringify({ text }) });
  const multibyte = '你'.repeat(1200);
  const padding = 4096 - Buffer.byteLength(JSON.stringify(eventWithText(multibyte)));
  const largest = eventWithText(multibyte + 'x'.repeat(padding));
  assert.equal(Buffer.byteLength(JSON.stringify(largest)), 4096);

  for (const events of [
    [], sequential, [eventWithText(multibyte + 'x'.repeat(padding + 1))], [cotEvent, cotEvent],
    [cotEvent, { ...cotEvent, timestamp: cotEvent.timestamp - 1 }], [{ ...cotEvent, timestamp: 0 }],
    [{ ...cotEvent, timestamp: 2.5 }], [{ ...cotEvent, content: '[]' }],
    [{ ...cotEvent, content: 'null' }], [{ ...cotEvent, content: '{' }],
    [{ ...cotEvent, event_type: '../unsafe' }],
  ]) {
    await assert.rejects(gateway.appendCot(cotMessage, events), /Invalid Feishu native CoT/);
  }
  await assert.rejects(gateway.createCot({ chatId: '../unsafe' }), /identifier/);
  await assert.rejects(gateway.createCot({ chatId: 'oc_group' }, '../unsafe'), /identifier/);
  await assert.rejects(gateway.appendCot({ ...cotMessage, messageId: '' }, [cotEvent]), /identifier/);
  await assert.rejects(gateway.completeCot({ ...cotMessage, cotId: '../unsafe' }, 'done'), /identifier/);
  assert.equal(requests.length, 0);
  await gateway.appendCot(cotMessage, [largest]);
  await gateway.appendCot(cotMessage, sequential.slice(0, 50));
  assert.equal(requests.length, 2);
});

test('distinguishes deterministic native CoT rejections from unconfirmed writes', async () => {
  for (const metadata of [{ message_id: 'om_progress' }, { cot_id: 'cot_fixture' }, {}, { cot_id: '../invalid', message_id: 'om_progress' }]) {
    const gateway = new FeishuGateway(config, { api: { request: async () => ({ code: 0, data: metadata }) } });
    await assert.rejects(gateway.createCot({ chatId: 'oc_group' }), UncertainWriteError);
  }
  for (const [status, code, rejected] of [
    [400, 230001, true], [403, 99991672, true], [400, 230049, false], [400, 99991400, false],
    [408, 230001, false], [429, 230001, false], [500, 230001, false], [400, undefined, false],
    [403, undefined, false], [408, undefined, false], [429, undefined, false],
  ] as const) {
    let calls = 0;
    const gateway = new FeishuGateway(config, { api: { request: async () => {
      calls++;
      throw { response: { status, data: { code, msg: 'private platform text' } } };
    } } });
    await assert.rejects(gateway.appendCot(cotMessage, [cotEvent]), error =>
      error instanceof Error && (error instanceof CotRejectedError) === rejected && !error.message.includes('private platform text'));
    assert.equal(calls, 1);
  }
  const business = new FeishuGateway(config, { api: { request: async () => ({ code: 230001, msg: 'private platform text' }) } });
  await assert.rejects(business.createCot({ chatId: 'oc_group' }), CotRejectedError);
  await assert.rejects(business.completeCot(cotMessage, 'done'), CotRejectedError);
  const permissions = new FeishuGateway(config, { api: { request: async () => {
    throw { response: { status: 403, data: { code: 99991672 } } };
  } } });
  await assert.rejects(permissions.createCot({ chatId: 'oc_group' }), CotRejectedError);
  const unavailable = new FeishuGateway(config, { api: { request: async () => { throw new Error('private network error'); } } });
  await assert.rejects(unavailable.completeCot(cotMessage, 'done'), UncertainWriteError);
});

test('streams original bytes and rejects oversize, stalled and platform error downloads', async () => {
  const download = (chunks: Buffer[], headers: Record<string, string> = {}) => {
    const stream = Readable.from(chunks);
    const gateway = new FeishuGateway(config, { api: { request: async request => {
      assert.equal(request.url, '/open-apis/im/v1/messages/om_original/resources/img_v3_original');
      assert.deepEqual(request.params, { type: 'image' });
      assert.equal(request.responseType, 'stream');
      return { data: stream, headers, status: 200 };
    } } });
    return { stream, pending: gateway.download('om_original', image, 40) };
  };

  assert.deepEqual(await download([Buffer.from([0, 255]), Buffer.from([128])]).pending, Buffer.from([0, 255, 128]));
  const declaredOversize = download([], { 'content-length': '41' });
  await assert.rejects(declaredOversize.pending, /resource exceeds the size limit/);
  assert.equal(declaredOversize.stream.destroyed, true);
  const observedOversize = download([Buffer.alloc(20), Buffer.alloc(21)]);
  await assert.rejects(observedOversize.pending, /resource exceeds the size limit/);
  assert.equal(observedOversize.stream.destroyed, true);
  const jsonBody = Buffer.from('{"code":234043,"msg":"private"}');
  await assert.rejects(download([jsonBody], { 'content-type': 'application/json; charset=utf-8' }).pending, {
    message: 'Feishu download resource failed (HTTP 200, platform code 234043)',
  });
  assert.deepEqual(await download([jsonBody], {
    'content-type': 'application/json', 'content-disposition': 'attachment; filename=data.json',
  }).pending, jsonBody);

  const keepAlive = setTimeout(() => {}, 2_000);
  const stalled = new Readable({ read() {} });
  const gateway = new FeishuGateway(config, {
    timeoutMs: 15,
    api: { request: async () => ({ status: 200, data: stalled }) },
  });
  try {
    await assert.rejects(gateway.download('om_original', image, 40), /download resource failed/);
    assert.equal(stalled.destroyed, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('requires the actual owner, one human, and membership of this bot', async () => {
  const group = { owner_id: 'ou_actor', owner_id_type: 'open_id', user_count: '1', bot_count: '1' };
  const members = { items: [{ member_id: 'ou_actor', member_id_type: 'open_id' }], has_more: false };
  const verify = (chat: object = group, users: object = members, isInChat = true) => {
    const gateway = new FeishuGateway(config, { api: { request: async request => {
      if (request.url?.endsWith('/is_in_chat')) return { code: 0, data: { is_in_chat: isInChat } };
      if (request.url?.endsWith('/members')) return { code: 0, data: users };
      return { code: 0, data: chat };
    } } });
    return gateway.isOwnerOnlyGroup('oc_group', 'ou_actor');
  };
  assert.equal(await verify(), true);
  assert.equal(await verify({ ...group, owner_id: 'ou_someone_else' }), false);
  assert.equal(await verify({ ...group, bot_count: '2' }), false);
  assert.equal(await verify(group, members, false), false);
  assert.equal(await verify(group, { ...members, items: [...members.items, { member_id: 'ou_other' }] }), false);
  assert.equal(await verify(group, { ...members, has_more: true }), false);
  assert.equal(await verify(group, { ...members, trigger_security_conf_limit: true }), false);
});

test('distinguishes a definite message rate limit from an in-flight duplicate',async()=>{
  const inputs=[
    {code:230020,retry:true},{code:99991400,retry:true},{code:230049,retry:false},
  ];
  for(const {code,retry} of inputs){
    const gateway=new FeishuGateway(config,{api:{request:async()=>({code})}});
    const body={type:'interactive' as const,content:'{}'};
    await assert.rejects(gateway.send({chatId:'oc_group'},body,'same_uuid'),
      (error:unknown)=>(error instanceof FeishuRateLimitError)===retry);
    await assert.rejects(gateway.update('om_reply',body),(error:unknown)=>(error instanceof FeishuRateLimitError)===retry);
  }
});

test('createGroup and CoT endpoints classify rate limits and retryable origin GET failures', async () => {
  for (const code of [230020, 99991400]) {
    const gateway = new FeishuGateway(config, { api: { request: async () => ({ code }) } });
    await assert.rejects(gateway.createGroup('ou_owner', 'Title', 'uuid-1'), FeishuRateLimitError);
  }
  const http429 = new FeishuGateway(config, { api: { request: async () => { throw { response: { status: 429, data: {} } }; } } });
  await assert.rejects(http429.createGroup('ou_owner', 'Title', 'uuid-2'), FeishuRateLimitError);
  await assert.rejects(http429.createCot({ chatId: 'oc_group' }), FeishuRateLimitError);

  for (const code of [99991400, 230020, 230049]) {
    const gateway = new FeishuGateway(config, { api: { request: async () => ({ code }) } });
    await assert.rejects(gateway.createCot({ chatId: 'oc_group' }), FeishuRateLimitError);
  }

  // Transient 5xx on the read-only origin GET check throws RetryableCotError instead of permanently rejecting.
  const transientGet = new FeishuGateway(config, {
    api: { request: async () => { throw { response: { status: 503, data: {} } }; } },
  });
  await assert.rejects(transientGet.createCot({ chatId: 'oc_group' }, 'om_origin'), RetryableCotError);
});

test('decodeMessage retains parent_id and readMessage decodes text, interactive cards, images and enforces chat scope', async () => {
  const incoming = decodeMessage(messageEnvelope({ ...rootMessage, parent_id: 'om_quoted_1' }), appId, botId);
  assert.equal(incoming?.parentId, 'om_quoted_1');

  const cardQuoted = decodeQuotedMessage({
    message_id: 'om_alert',
    chat_id: 'oc_group',
    msg_type: 'interactive',
    deleted: false,
    body: {
      content: JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '告警通知' } },
        body: {
          elements: [
            { tag: 'markdown', content: '登录保护触发' },
            { tag: 'button', text: { tag: 'plain_text', content: '忽略按钮文本' } },
          ],
        },
      }),
    },
  }, 'oc_group');
  assert.equal(cardQuoted?.text, '告警通知\n登录保护触发');

  // Cross-chat and deleted messages must be rejected.
  assert.equal(decodeQuotedMessage({ message_id: 'om_alert', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"secret"}' } }, 'oc_group'), undefined);
  assert.equal(decodeQuotedMessage({ message_id: 'om_alert', chat_id: 'oc_group', msg_type: 'text', deleted: true, body: { content: '{"text":"gone"}' } }, 'oc_group'), undefined);

  const gateway = new FeishuGateway(config, {
    api: {
      request: async () => ({
        code: 0,
        data: {
          items: [{
            message_id: 'om_img_quote',
            chat_id: 'oc_group',
            msg_type: 'image',
            deleted: false,
            body: { content: JSON.stringify({ image_key: 'img_v3_quoted', file_name: 'err.png' }) },
          }],
        },
      }),
    },
  });
  const quoted = await gateway.readMessage('om_img_quote', 'oc_group');
  assert.deepEqual(quoted, {
    messageId: 'om_img_quote',
    msgType: 'image',
    text: '',
    resources: [{ kind: 'image', key: 'img_v3_quoted', name: 'err.png' }],
  });
});

test('extracts thread_id and strips auto-inserted leading @mentions before slash commands', () => {
  const mentions = [
    { key: '@_user_1', id: { open_id: 'ou_alert_bot' }, name: 'Alert Bot' },
    { key: '@_user_2', id: { open_id: botId }, name: 'Bridge Bot' },
    { key: '@_user_3', id: { open_id: 'ou_member' }, name: 'Alice' },
  ];
  const parse = (text: string, extra: Record<string, unknown> = {}) =>
    decodeMessage(messageEnvelope({
      ...rootMessage,
      parent_id: 'om_root',
      mentions,
      content: JSON.stringify({ text }),
      ...extra,
    }), appId, botId);

  // 普通群引用回复不带 thread_id；话题内回复带 omt_ 前缀 thread_id
  assert.equal(parse('@_user_1 @_user_2 /new 排查问题')?.threadId, undefined);
  assert.equal(parse('@_user_1 @_user_2 /new 排查问题', { thread_id: 'omt_topic_1' })?.threadId, 'omt_topic_1');

  // 回复他人/告警机器人时自动带出的前置 @他人，在 @本机器人 + 斜杠命令时应自动剥离
  assert.equal(parse('@_user_1 @_user_2 /new 排查问题')?.text, '/new 排查问题');
  assert.equal(parse('@_user_1/new @_user_2')?.text, '/new');
  assert.equal(parse('@_user_2 @_user_1 /new 给 @_user_3 看')?.text, '/new 给 @Alice 看');
  assert.equal(parse('@_user_1 @_user_2 /status')?.text, '/status');

  // 普通消息、文件路径、未 @本机器人、/allow 严格校验均不受误伤
  assert.equal(parse('@_user_1 @_user_2 帮我看看这个问题')?.text, '@Alert Bot  帮我看看这个问题');
  assert.equal(parse('@_user_1 @_user_2 /etc/hosts 怎么改')?.text, '@Alert Bot  /etc/hosts 怎么改');
  assert.equal(parse('@_user_1 /new', { mentions: [mentions[0]] })?.mentioned, false);
  assert.equal(parse('@_user_1 /new', { mentions: [mentions[0]] })?.text, '@Alert Bot /new');
  assert.equal(parse('@_user_1 @_user_2 /allow @_user_3')?.allowTarget, undefined);

  // 富文本 post 回复同样剥离前置非本机器人 @提及
  const postDecoded = decodeMessage(messageEnvelope({
    ...rootMessage,
    parent_id: 'om_root',
    thread_id: 'omt_post_1',
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        content: [[
          { tag: 'at', user_id: 'ou_alert_bot', user_name: 'Alert Bot' },
          { tag: 'text', text: ' ' },
          { tag: 'at', user_id: botId, user_name: 'Bridge Bot' },
          { tag: 'text', text: ' /new 排查富文本' },
        ]],
      },
    }),
  }), appId, botId);
  assert.equal(postDecoded?.text, '/new 排查富文本');
  assert.equal(postDecoded?.threadId, 'omt_post_1');
});
