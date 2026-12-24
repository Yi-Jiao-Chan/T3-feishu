import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { listLocalGitBranches, T3Client } from '../src/t3.js';
import { ProjectionCache } from '../src/t3-projection-cache.js';
import { UncertainWriteError, type Json } from '../src/types.js';

const token = 'mock-and-never-real-bearer';
const ticket = 'mock-and-never-real-ticket';
const time = '2026-12-08T01:01:00Z';
const committed = { type: 'image', id: 'committed.png', name: 'shot.png', mimeType: 'image/png', sizeBytes: 3 };
const mainThread = {
  id: 'thread', title: 'Main', projectId: 'project', providerInstanceId: 'agy-personal',
  lineage: {}, createdAt: time, archivedAt: null,
};
const project = { id: 'project', workspaceRoot: '/workspace', defaultModelSelection: null };
const bytes = Buffer.from([0, 127, 255]);

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for mock transport');
}

async function mock(t: TestContext, timeoutMs = 3000, version = '0.1.15', extraProjection: Json = {}, fullItems: Record<string, Json> = {}, historyItems: Json[] = [], shellThreads: Json[] = [], protocolVersion = 2) {
  const requests: Json[] = [];
  const paths: string[] = [];
  const uploads: Buffer[] = [];
  let rejectedHeader: string | undefined;
  let ticketCount = 0;
  let lastSocket: WebSocket | undefined;
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer(async (req, res) => {
    const path = req.url ?? '';
    paths.push(path);
    const send = (value: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (path === '/.well-known/t3/environment') {
      assert.equal(req.headers.authorization, undefined);
      send({ serverVersion: version, orchestrationProtocolVersion: protocolVersion, environmentId: 'server' });
    } else if (path === '/api/attachments/upload/mock.slot') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers['content-type'], 'image/png');
      uploads.push(await collect(req));
      res.writeHead(204).end();
    } else if (path === '/api/assets/mock.signature/shot.png') {
      assert.equal(req.headers.authorization, undefined);
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(bytes);
    } else if (req.headers.authorization !== `Bearer ${token}` || req.headers['x-t3-orchestration-protocol'] !== '2') {
      rejectedHeader = 'invalid auth headers';
      res.writeHead(401).end();
    } else if (path === '/api/auth/websocket-ticket/rpc') {
      assert.equal(req.method, 'POST');
      ticketCount++;
      send({ ticket, expiresAt: time });
    } else if (path === '/api/orchestration/shell') {
      send({
        schemaVersion: 3, snapshotSequence: 4, projects: [project],
        threads: [mainThread, ...shellThreads, { ...mainThread, id: 'sub', lineage: { relationshipToParent: 'subagent' } }],
        archivedThreads: [{ ...mainThread, id: 'archived', archivedAt: time }],
      });
    } else if (path === '/api/orchestration/threads/thread') {
      send({ snapshotSequence: 14, projection: { thread: mainThread, runs: [
        {id:'removed',userMessageId:'queued-message',status:'cancelled'},
        {id:'unrelated',userMessageId:'other-message',status:'cancelled'},
        {id:'still-queued',userMessageId:'live-message',status:'queued'},
      ] } });
    } else if (path === '/api/orchestration/threads/thread/bounded') {
      send({
        snapshotSequence: 13, historyCursor: 'first+/', hasMoreHistory: true,
        projection: {
          thread: { ...mainThread, worktreePath: '/worktree' },
          runs: [{ id: 'r', status: 'running', ordinal: 3, modelSelection: {instanceId: 'claude-work'} }],
          messages: [
            { id: 'new', threadId: 'thread', role: 'assistant', text: 'new', streaming: true, runId: 'r', createdAt: '2026-12-08T02:01:00Z', attachments: [committed] },
            { id: 'foreign', threadId: 'child', role: 'assistant', text: 'exclude', createdAt: time },
          ],
          runtimeRequests: [
            { id: 'approval', status: 'pending', responseCapability: { type: 'live' } },
            { id: 'question', status: 'pending', responseCapability: { type: 'message' } },
            { id: 'stale', status: 'pending', responseCapability: { type: 'not_resumable' } },
          ],
          turnItems: [
            { type: 'approval_request', requestId: 'approval', runId: 'r', prompt: 'Run gate?', options: [{ decision: 'accept' }, { decision: 'decline' }] },
            { type: 'user_input_request', requestId: 'question', runId: 'r', questions: [
              { id: 'q1', question: 'Pick one', options: [{ label: 'First', value: 'x' }] },
              { id: 'q2', question: 'Pick several', multiSelect: true, options: [] },
            ] },
            { type: 'approval_request', requestId: 'stale', prompt: 'Do not echo' },
            { id:'command-1', threadId:'thread', type: 'command_execution', status: 'running', runId: 'r', input: token, ordinal: 2 },
            { id: 'thought', threadId: 'thread', type: 'reasoning', status: 'completed', runId: 'r', text: 'visible preview', textOmitted: true, streaming: false, startedAt: time, updatedAt: time },
            { id: 'foreign-thought', threadId: 'child', type: 'reasoning', text: 'not local', streaming: true },
            { id:'answered-item',threadId:'thread',type:'user_input_request',status:'completed',requestId:'answered',questions:[
              {id:'single',question:'Alpha or Beta?',options:[{label:'Alpha',value:'1'},{label:'Beta',value:'2'}]},
              {id:'many',question:'Pick several',multiSelect:true,options:[{label:'First, with comma',value:'a'},{label:'Second',value:'b'}]},
              {id:'open',question:'Explain',options:[]},
            ],questionAnswer:{requestId:'answered',answers:{single:'1',many:['a','b'],open:'literal, text'}}},
            { id:'foreign-answer',threadId:'child',type:'user_input_request',status:'completed',requestId:'foreign',questions:[
              {id:'q',question:'Do not expose',options:[]},
            ],questionAnswer:{requestId:'foreign',answers:{q:'private'}}},
            { id:'cancelled-question',threadId:'thread',type:'user_input_request',status:'cancelled',requestId:'cancelled',questions:[
              {id:'q',question:'Unanswered',options:[]},
            ]},
          ],
          ...extraProjection,
        },
      });
    } else if (path === '/api/orchestration/threads/thread/history?cursor=first%2B%2F') {
      send({ snapshotSequence: 13, hasMoreHistory: true, nextCursor: 'older', items: [], messages: [
        { id: 'older', threadId: 'thread', role: 'user', text: 'older', createdAt: time },
      ] });
    } else if (path === '/api/orchestration/threads/thread/history?cursor=older') {
      send({ snapshotSequence: 13, hasMoreHistory: false, nextCursor: null, items: [
        { sourceThreadId: 'thread', visibility: 'local', item: { messageId: 'oldest', type: 'assistant_message', text: 'oldest', startedAt: '2026-12-08T00:00:00Z' } },
        { sourceThreadId: 'thread', visibility: 'inherited', item: { messageId: 'inherited', type: 'assistant_message', text: 'leave out' } },
        { sourceThreadId: 'thread', visibility: 'local', item: { id: 'old-thought', threadId: 'thread', type: 'reasoning', text: 'older visible thinking', streaming: false, startedAt: time } },
        { sourceThreadId: 'thread', visibility: 'inherited', item: { id: 'inherited-thought', type: 'reasoning', text: 'leave out' } },
        ...historyItems,
      ] });
    } else {
      res.writeHead(404).end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    assert.equal(url.pathname, '/ws');
    assert.equal(url.searchParams.get('orchestrationProtocol'), '2');
    assert.equal(url.searchParams.get('wsTicket'), ticket);
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', socket => {
    lastSocket = socket;
    socket.on('message', data => {
      const request = JSON.parse(data.toString()) as Json;
      requests.push(request);
      if (request._tag !== 'Request') return;
      const payload = request.payload as Json;
      const write = (value: Json) => socket.send(JSON.stringify(value));
      const result = (value: Json) => write({
        _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value },
      });
      switch (request.tag) {
        case 'orchestration.subscribeShell':
          write({ _tag: 'Chunk', requestId: request.id, values: [
            { kind: 'snapshot', snapshot: { snapshotSequence: 4 } }, { kind: 'synchronized' },
          ] });
          break;
        case 'orchestration.subscribeThread':
          write({ _tag: 'Chunk', requestId: request.id, values: [
            { kind: 'event', sequence: 14, event: { type: 'message.updated' } },
            { kind: 'synchronized' },
          ] });
          break;
        case 'orchestration.dispatchCommand':
          if (payload.commandId === 'uncertain') break;
          if (payload.commandId === 'denied') {
            write({ _tag: 'Exit', requestId: request.id, exit: {
              _tag: 'Failure', cause: [{ _tag: 'Fail', error: { message: `Sensitive ${ticket}` } }],
            } });
            break;
          }
          if (payload.commandId === 'drop') {
            socket.terminate();
            break;
          }
          result({ sequence: 15 });
          break;
        case 'orchestration.launchThread':
          result({ threadId: payload.threadId, resumed: false });
          break;
        case 'attachments.createUploadUrl':
          result({ attachmentId: 'pending', relativeUrl: '/api/attachments/upload/mock.slot', expiresAt: 1000 });
          break;
        case 'assets.createUrl':
          result({ relativeUrl: '/api/assets/mock.signature/shot.png', expiresAt: 2000 });
          break;
        case 'server.getConfig':
          result({ providers: [
            { instanceId: 'agy-personal', driver: 'antigravity', enabled: true, models: [
              { slug: 'fallback' },
              { slug: 'default', isDefault: true },
              { slug: 'level', capabilities: { optionDescriptors: [
                { id: 'unrelated', type: 'boolean' },
                { id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'high', isDefault: true }] },
              ] } },
            ], usageLimits: {
              checkedAt: time,
              windows: [
                { id: 'gemini-5h', kind: 'session', label: 'Gemini · 5h', usedPercent: 16, resetsAt: '2026-12-15T12:40:45.000Z', windowDurationMins: 300 },
                { id: 'gemini-weekly', kind: 'weekly', label: 'Gemini · Weekly', usedPercent: 8, resetsAt: '2026-12-21T13:26:58.000Z', windowDurationMins: 10080 },
              ],
            } },
            { instanceId: 'claude-work', driver: 'claudeAgent', enabled: true },
            { instanceId: 'codex-side', driver: 'codex', enabled: true, models: [{ slug: 'reasoner', capabilities: { optionDescriptors: [
              { id: 'effort', type: 'select', options: [{ id: 'low' }, { id: 'xhigh' }] },
            ] } }] },
          ] });
          break;
        case 'server.refreshProviders':
          result({ providers: [] });
          break;
        case 'orchestration.getTurnItem':
          if (payload.itemId !== 'thought' || Object.hasOwn(fullItems,'thought')) { result({ item: fullItems[String(payload.itemId)] }); break; }
          assert.deepEqual(payload,{threadId:'thread',itemId:'thought'});
          result({item:{id:'thought',threadId:'thread',type:'reasoning',text:'full visible thinking',runId:'r',streaming:false,startedAt:time,updatedAt:time}});
          break;
        default:
          assert.fail(`unexpected RPC tag ${request.tag}`);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const client = new T3Client({ origin: `http://127.0.0.1:${address.port}`, token, timeoutMs });
  t.after(async () => {
    await client.close();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(rejectedHeader, undefined);
  });
  return {
    client, paths, requests, uploads,
    ticketCount: () => ticketCount,
    push: (msg: Json) => lastSocket?.send(JSON.stringify(msg)),
  };
}

async function collect(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('sessionCreationChoices exposes reasoning levels and launchThread carries the picked one', async t => {
  const { client, requests } = await mock(t);
  const choices = await client.sessionCreationChoices();
  assert.deepEqual(choices.providers[0]?.models[2]?.effort,
    { id: 'thought_level', choices: [{ id: 'low', isDefault: false }, { id: 'high', isDefault: true }] });
  assert.deepEqual(choices.providers[1]?.models[0]?.effort,
    { id: 'effort', choices: [{ id: 'low', isDefault: false }, { id: 'xhigh', isDefault: false }] });
  assert.equal(choices.providers[0]?.models[0]?.effort, undefined, 'models without a level select stay plain');
  await client.create('project', 'thread-level', 'Title', 'agy-personal', 'cmd-level', 'level', 'high');
  const launched = requests.filter(request => request.tag === 'orchestration.launchThread');
  assert.deepEqual((launched[0] as { payload: { modelSelection: unknown } }).payload.modelSelection,
    { instanceId: 'agy-personal', model: 'level', options: [{ id: 'thought_level', value: 'high' }] });
  await client.create('project', 'thread-unsupported', 'Title', 'agy-personal', 'cmd-unsupported', 'level', 'ultrathink');
  assert.deepEqual((requests.filter(request => request.tag === 'orchestration.launchThread').at(-1) as { payload: { modelSelection: unknown } }).payload.modelSelection,
    { instanceId: 'agy-personal', model: 'level' }, 'a level the model lacks is dropped');
  await client.create('project', 'thread-harness', 'Title', 'codex-side', 'cmd-harness', 'reasoner', 'xhigh');
  assert.deepEqual((requests.filter(request => request.tag === 'orchestration.launchThread').at(-1) as { payload: { modelSelection: unknown } }).payload.modelSelection,
    { instanceId: 'codex-side', model: 'reasoner', options: [{ id: 'effort', value: 'xhigh' }] }, 'each harness keeps its own descriptor id');
});

test('connects with a scoped ticket, normalizes history, and invalidates per-thread', async t => {
  const { client, paths, requests } = await mock(t);
  const changes: (string | undefined)[] = [];
  client.onChange(threadId => changes.push(threadId));
  await client.connect();
  assert.deepEqual(await client.threads(), [
    { id: 'thread', title: 'Main', projectId: 'project', provider: 'agy-personal', cwd: '/workspace', parentId: undefined, createdAt: time, archived: false, sideChat: false, settled:false },
    { id: 'archived', title: 'Main', projectId: 'project', provider: 'agy-personal', cwd: '/workspace', parentId: undefined, createdAt: time, archived: true, sideChat: false, settled:false },
  ]);
  const snapshot = await client.snapshot('thread');
  assert.equal(snapshot.thread.cwd, '/worktree');
  assert.equal(snapshot.activeRunId, 'r');
  assert.equal(snapshot.sequence, 13);
  assert.deepEqual(snapshot.messages.map(message => message.id), ['oldest', 'older', 'new']);
  assert.equal(snapshot.messages[2]?.complete, false);
  assert.equal(snapshot.messages[2]?.providerLabel,'Claude Code');
  assert.deepEqual(snapshot.reasoning?.map(r=>[r.id,r.text,r.complete]),[['old-thought','older visible thinking',true],['thought','full visible thinking',true]]);
  assert.deepEqual(snapshot.cotRuns?.[0]?.items.map(i=>[i.kind,i.text??i.title]),[['reasoning','full visible thinking'],['tool','执行：[敏感内容已省略]']]);
  assert(!JSON.stringify(snapshot.cotRuns).includes(token));
  assert.deepEqual(snapshot.requests.map(request => request.id), ['approval', 'question']);
  assert.deepEqual(snapshot.progress, ['命令进行中']);
  await waitFor(() => changes.includes('thread'));
  const subscription = requests.find(request => request.tag === 'orchestration.subscribeThread');
  assert.deepEqual(subscription?.payload, { threadId: 'thread', afterSequence: 13, acceptBoundedSnapshot: true, requestCompletionMarker: true });
  assert(requests.some(frame => frame._tag === 'Ack' && frame.requestId === subscription?.id));
  await client.snapshot('thread');
  assert.equal(paths.filter(path => path.includes('/history?')).length, 2);
  assert.equal(requests.filter(r=>r.tag==='orchestration.getTurnItem').length,1);
});

test('projects reply settings and the context window of the corresponding run',async t=>{
  const {client}=await mock(t,3000,'0.1.15',{
    thread:{...mainThread,settledOverride:'settled',modelSelection:{instanceId:'agy-personal',model:'switch-later'}},
    runs:[
      {id:'older',ordinal:1,status:'completed',startedAt:time,providerThreadId:'pt',modelSelection:{instanceId:'agy-personal',model:'old'}},
      {id:'latest',ordinal:2,status:'completed',startedAt:time,providerThreadId:'pt',modelSelection:{instanceId:'agy-personal',model:'new',options:[{id:'thought_level',value:'low'}]}},
      {id:'older-other',ordinal:3,status:'completed',startedAt:time,providerThreadId:'other',modelSelection:{instanceId:'claude-work',model:'glm'}},
    ],
    attempts:[{runId:'older-other',providerTurnId:'pt-turn'}],
    providerTurns:[{id:'pt-turn',ordinal:1,tokenUsage:{usedTokens:100,maxTokens:200}}],
    providerThreads:[{id:'pt',contextUsage:{usedTokens:25,maxTokens:1500}}],
    messages:['older','latest','older-other'].map(runId=>({id:'r-'+runId,runId,role:'assistant',text:'reply',createdAt:time})),
  });
  const snapshot=await client.snapshot('thread');
  assert.equal(snapshot.thread.settled,true);
  const selected=snapshot.messages.filter(m=>m.id.startsWith('r-'));
  assert.deepEqual(selected.map(m=>[m.model,m.effort,m.contextWindow]),[
    ['old',undefined,undefined],
    ['new','low',{usedTokens:25,maxTokens:1500}],
    ['glm',undefined,{usedTokens:100,maxTokens:200}],
  ]);
});

test('reads completed question answers from T3 and maps native option values back to labels',async t=>{
  const {client}=await mock(t);
  const snapshot=await client.snapshot('thread');
  assert.deepEqual(snapshot.answeredRequests?.map(r=>({id:r.id,questions:r.questions.map(q=>q.text),answers:{...r.answers}})),[{
    id:'answered',questions:['Alpha or Beta?','Pick several','Explain'],
    answers:{single:['Alpha'],many:['First, with comma','Second'],open:['literal, text']},
  }]);
  assert(!snapshot.requests.some(r=>r.id==='answered'));
});

test('reads only authoritative resolved approval decisions and matches commands by native identity',async t=>{
  const decisions=['accept','acceptForSession','acceptAlways','decline','cancel'];
  const ids=[...decisions,'missing','unknown','pending','foreign','inherited'];
  const approvalItem=(id:string)=>({id:`item-${id}`,threadId:id==='foreign'?'child':'thread',type:'approval_request',requestId:id,runId:'approval-run',status:'completed',prompt:`Approve ${id}`,nativeItemRef:{driver:'any-harness',nativeId:id}});
  const exactCommand={id:'exact-command',threadId:'thread',type:'command_execution',runId:'approval-run',input:'pwd',nativeItemRef:{driver:'any-harness',nativeId:'accept'}};
  const pendingCommand={...exactCommand,id:'pending-command',nativeItemRef:{driver:'any-harness',nativeId:'pending'}};
  const {client}=await mock(t,3000,'0.1.15',{
    runtimeRequests:ids.map(id=>({id,status:id==='pending'?'pending':'resolved',decision:id==='missing'?undefined:id==='unknown'?'unrecognized':decisions.includes(id)?id:'accept',responseCapability:{type:'live'}})),
    turnItems:[
      ...ids.filter(id=>id!=='inherited').map(approvalItem),
      exactCommand, pendingCommand,
      {id:'wrong-run',threadId:'thread',type:'command_execution',runId:'another-run',input:'wrong run',nativeItemRef:{driver:'any-harness',nativeId:'accept'}},
      {id:'wrong-driver',threadId:'thread',type:'command_execution',runId:'approval-run',input:'wrong driver',nativeItemRef:{driver:'other-harness',nativeId:'accept'}},
      {id:'foreign-command',threadId:'child',type:'command_execution',runId:'approval-run',input:'private command',nativeItemRef:{driver:'any-harness',nativeId:'accept'}},
    ],
    visibleTurnItems:[
      ...[exactCommand,pendingCommand].map(item=>({sourceThreadId:'thread',visibility:'local',item:{...item}})),
      {sourceThreadId:'parent',visibility:'inherited',item:approvalItem('inherited')},
    ],
  });
  const snapshot=await client.snapshot('thread');
  assert.deepEqual(snapshot.resolvedApprovals,decisions.map(decision=>({id:decision,title:`Approve ${decision}`+(decision==='accept'?'\n\n命令：pwd':''),decision})));
  assert.deepEqual(snapshot.requests.map(r=>r.id),['pending']);
  assert.equal(snapshot.requests[0]?.title,'Approve pending\n\n命令：pwd');
});

test('loads omitted public tool bodies generically, retains real output and caches settled revisions',async t=>{
  const command={id:'cmd',threadId:'thread',runId:'r',type:'command_execution',status:'completed',input:'pwd',outputOmitted:true,updatedAt:time};
  const fullItems:Record<string,Json>={cmd:{...command,outputOmitted:false,output:'/workspace\n',exitCode:0}};
  const {client,requests,push}=await mock(t,3000,'0.1.15',{
    turnItems:[command,
      {id:'read',threadId:'thread',runId:'r',type:'dynamic_tool',status:'completed',toolName:'Read',input:{file_path:'a.ts',api_key:'test-secret-value'},output:{text:'file contents'},nativeItemRef:{secret:'do not publish'}},
      {id:'patch',threadId:'thread',runId:'r',type:'file_change',status:'completed',fileName:'a.ts',diffStr:'-before\n+after'},
      {id:'private-tool',threadId:'child',runId:'r',type:'command_execution',status:'completed',input:'private input',outputOmitted:true},
    ],visibleTurnItems:[{sourceThreadId:'parent',visibility:'inherited',item:{...command,id:'inherited',input:'inherited input'}}],
  },fullItems);
  const first=(await client.snapshot('thread')).cotRuns![0]!.items;
  assert.deepEqual(first.find(i=>i.id==='cmd'),{id:'cmd',kind:'tool',title:'执行：pwd',status:'completed',input:'pwd',output:'/workspace',exitCode:0,timestamp:Date.parse(time)});
  assert.equal(first.find(i=>i.id==='read')?.title,'读取 a.ts');
  assert.match(first.find(i=>i.id==='read')?.output??'',/file contents/);
  assert.match(first.find(i=>i.id==='patch')?.output??'',/\+after/);
  assert(!JSON.stringify(first).includes('test-secret-value'));
  assert(!JSON.stringify(first).includes('do not publish'));
  assert(!first.some(i=>i.id==='private-tool'||i.id==='inherited'));
  await client.snapshot('thread');
  assert.equal(requests.filter(r=>r.tag==='orchestration.getTurnItem'&&(r.payload as Json).itemId==='cmd').length,1);
  command.updatedAt='2026-12-08T01:02:00Z';fullItems.cmd={...fullItems.cmd,updatedAt:command.updatedAt,output:'corrected output'};
  // A live subscription serves snapshot() from the in-memory projection, so a
  // remote change reaches it as a turn-item event instead of an HTTP refetch.
  await waitFor(() => requests.some(request => request.tag === 'orchestration.subscribeThread'));
  const subId = String(requests.find(request => request.tag === 'orchestration.subscribeThread')?.id);
  const acksBefore = requests.filter(frame => frame._tag === 'Ack').length;
  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 15, event: { type: 'turn-item.updated', payload: {...command, outputOmitted: true} } },
  ] });
  await waitFor(() => requests.filter(frame => frame._tag === 'Ack').length > acksBefore);
  assert.equal((await client.snapshot('thread')).cotRuns![0]!.items.find(i=>i.id==='cmd')?.output,'corrected output');
});

test('rejects mismatched full tool identities and retries without losing the visible command',async t=>{
  const command={id:'cmd',threadId:'thread',runId:'r',type:'command_execution',status:'completed',input:'pwd',outputOmitted:true,updatedAt:time};
  const fullItems:Record<string,Json>={cmd:{...command,threadId:'other',output:'foreign output'}};
  const {client}=await mock(t,3000,'0.1.15',{turnItems:[command]},fullItems);
  for(const mismatch of [{threadId:'other'},{runId:'other'},{type:'dynamic_tool'},{id:'other'}]){
    fullItems.cmd={...command,outputOmitted:false,output:'foreign output',...mismatch};
    const item=(await client.snapshot('thread')).cotRuns![0]!.items[0]!;
    assert.equal(item.input,'pwd');assert.match(item.output??'',/暂未完整加载/);assert(!item.output?.includes('foreign output'));
  }
  fullItems.cmd={...command,outputOmitted:false,output:'real output'};
  assert.equal((await client.snapshot('thread')).cotRuns![0]!.items[0]!.output,'real output');
});

test('projects paged reasoning, tools, explicit commentary and plans without inheriting other threads',async t=>{
  const base={threadId:'thread',runId:'r',startedAt:time,updatedAt:time,status:'completed'};
  const local=(item:Json)=>({sourceThreadId:'thread',visibility:'local',item:{...base,...item}});
  const inherited=(item:Json)=>({sourceThreadId:'other',visibility:'inherited',item:{...base,...item}});
  const {client}=await mock(t,3000,'0.1.15',{
    turnItems:[
      {...base,id:'latest-thought',type:'reasoning',text:'second',ordinal:4},
      {...base,id:'cmd',type:'command_execution',input:'pwd',output:'/current',ordinal:5},
      {...base,id:'todo',type:'todo_list',steps:[{text:'Do work',status:'running'}],ordinal:6},
      {...base,id:'final-item',type:'assistant_message',phase:'final_answer',messageId:'final',text:'answer',ordinal:7},
      {...base,id:'side',type:'assistant_message',phase:'commentary',delivery:'async',messageId:'notice',text:'external notice'},
    ],
    messages:[
      {...base,id:'public-message',role:'assistant',text:'Visible update',createdAt:time},
      {...base,id:'final',role:'assistant',text:'answer',createdAt:time},
    ],
  },{},[
    local({id:'early-thought',type:'reasoning',text:'first',ordinal:1}),
    local({id:'old-tool',type:'command_execution',input:'pwd',output:'/old',ordinal:2}),
    local({id:'commentary',type:'assistant_message',phase:'commentary',messageId:'public-message',text:'',textOmitted:true,ordinal:3}),
    local({id:'plan',type:'proposed_plan',markdown:'Run checks',ordinal:3}),
    local({id:'cmd',type:'command_execution',input:'stale',output:'/stale',ordinal:5}),
    inherited({id:'hidden-tool',type:'command_execution',input:'must not send'}),
  ]);
  const snapshot=await client.snapshot('thread');
  const items=snapshot.cotRuns![0]!.items;
  assert.deepEqual(items.map(item=>item.id),['early-thought','old-tool','commentary','plan','latest-thought','cmd','todo']);
  assert.equal(items[1]?.output,'/old');
  assert.equal(items[2]?.messageId,'public-message');
  assert.match(items[2]?.text??'',/Visible update/);
  assert.match(items[3]?.text??'',/Run checks/);
  assert.equal(items[5]?.output,'/current');
  assert.match(items[6]?.text??'',/Do work（进行中）/);
  assert(snapshot.messages.some(message=>message.id==='final' && message.text==='answer'));
});

test('compacts completed English Agy reasoning while preserving public progress and tool evidence',async t=>{
  const long='Reviewing the working tree changes across the core implementation and test files to verify the recent bridge task modifications before proceeding.';
  const mixed=`**实际发现** ${long}`;
  const snippet=['```sh','go test ./...','','git diff --check','```'].join('\n');
  const base={threadId:'thread',runId:'agy-run',startedAt:time,updatedAt:time,status:'completed'};
  const thought=(id:string,text:string,extra:Json={})=>({...base,id,type:'reasoning',text,streaming:false,...extra});
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'},{id:'codex-thread',driver:'codex'}],
    runs:[
      {id:'agy-run',status:'running',providerThreadId:'agy-thread'},
      {id:'codex-run',status:'completed',providerThreadId:'codex-thread'},
    ],
    messages:[
      {...base,id:'visible',role:'assistant',text:long,createdAt:time},
      {...base,id:'mid-run-update',role:'assistant',text:'All submissions started. Waiting for the results.',createdAt:time},
      {...base,id:'final-reply',role:'assistant',text:long,createdAt:time},
    ],
    turnItems:[
      thought('verbose',long),
      thought('streaming-lead','Reviewing the working tree',{status:'running',streaming:true}),
      thought('bilingual',mixed),
      thought('brief','Exit code 1.'),
      thought('snippet',`${long}\n\n${snippet}\n\n验证失败。`),
      thought('other-harness',long,{runId:'codex-run'}),
      thought('provider-attempt',long,{providerThreadId:'codex-thread'}),
      {...base,id:'mid-run-item',type:'assistant_message',phase:'final_answer',messageId:'mid-run-update'},
      {...base,id:'output',type:'command_execution',status:'failed',input:'go test ./...',output:'FAIL TestBridgeStop',exitCode:1},
      {...base,id:'plan',type:'proposed_plan',markdown:long},
      {...base,id:'progress',type:'assistant_message',phase:'commentary',messageId:'visible',text:long},
      {...base,id:'answer',type:'assistant_message',phase:'final_answer',messageId:'final-reply',text:long},
    ],
  });
  const snapshot=await client.snapshot('thread');
  const agy=new Map(snapshot.cotRuns!.find(run=>run.runId==='agy-run')!.items.map(item=>[item.id,item]));
  assert(!agy.has('verbose'));
  assert(!agy.has('streaming-lead'));
  assert(!snapshot.reasoning?.some(item=>['verbose','streaming-lead'].includes(item.id)));
  assert.equal(agy.get('bilingual')?.text,mixed);
  assert.equal(agy.get('snippet')?.text,`${snippet}\n\n验证失败。`);
  assert.equal(agy.get('brief')?.text,'Exit code 1.');
  assert.equal(agy.get('output')?.status,'failed');
  assert.equal(agy.get('output')?.exitCode,1);
  assert.equal(agy.get('output')?.output,'FAIL TestBridgeStop');
  assert.equal(agy.get('progress')?.text,`**执行进展**\n${long}`);
  assert.equal(agy.get('plan')?.text,`**计划**\n${long}`);
  assert.equal(agy.get('mid-run-item')?.messageId,'mid-run-update');
  assert.equal(snapshot.messages.find(message=>message.id==='final-reply')?.text,long);
  assert.equal(snapshot.messages.find(message=>message.id==='final-reply')?.replyPlacement,'pending');
  assert.equal(snapshot.cotRuns!.find(run=>run.runId==='codex-run')!.items[0]?.text,long);
  assert.equal(agy.get('provider-attempt')?.text,long);
});

test('omits verbose Claude extended thinking and housekeeping tools while keeping progress and tool calls',async t=>{
  const base={threadId:'thread',runId:'claude-run',startedAt:time,updatedAt:time,status:'completed'};
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'claude-thread',driver:'claudeAgent'}],
    runs:[{id:'claude-run',status:'running',providerThreadId:'claude-thread'}],
    messages:[{...base,id:'prog-msg',role:'assistant',text:'先读取配置确认默认参数。',createdAt:time}],
    turnItems:[
      {...base,id:'claude-think',type:'reasoning',text:'Long internal thinking draft...'.repeat(100),streaming:false,ordinal:1},
      {...base,id:'claude-search',type:'dynamic_tool',toolName:'ToolSearch',ordinal:2},
      {...base,id:'claude-todo',type:'dynamic_tool',toolName:'TodoWrite',ordinal:3},
      {...base,id:'claude-prog',type:'assistant_message',phase:'commentary',messageId:'prog-msg',ordinal:4},
      {...base,id:'claude-cmd',type:'command_execution',input:'git status',output:'clean',exitCode:0,ordinal:5},
    ],
  });
  const snapshot=await client.snapshot('thread');
  const items=snapshot.cotRuns!.find(run=>run.runId==='claude-run')!.items;
  assert.deepEqual(items.map(item=>item.id),['claude-prog','claude-cmd']);
  assert.equal(items[0]?.text,'**执行进展**\n先读取配置确认默认参数。');
  assert(!snapshot.reasoning?.some(r=>r.id==='claude-think'));
});

test('compacts verbose English OpenCode reasoning while keeping bold section headings',async t=>{
  const long='I am currently distilling the primary source material into clear and accessible prose while verifying every paragraph against the repository instructions before writing.';
  const base={threadId:'thread',runId:'oc-run',startedAt:time,updatedAt:time,status:'completed'};
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'oc-thread',driver:'opencode'}],
    runs:[{id:'oc-run',status:'running',providerThreadId:'oc-thread'}],
    turnItems:[
      {...base,id:'oc-think',type:'reasoning',text:`**Synthesizing core translated concepts**\n\n${long}`,streaming:false,ordinal:1},
    ],
  });
  const snapshot=await client.snapshot('thread');
  const items=snapshot.cotRuns!.find(run=>run.runId==='oc-run')!.items;
  assert.deepEqual(items.map(item=>[item.id,item.text]),[['oc-think','**Synthesizing core translated concepts**']]);
});

test('attaches html_render visuals with their preceding html_preview PNG to the following reply',async t=>{
  const base={threadId:'thread',runId:'vis-run',startedAt:time,updatedAt:time,status:'completed'};
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'}],
    runs:[{id:'vis-run',status:'completed',providerThreadId:'agy-thread'}],
    messages:[{...base,id:'vis-reply',role:'assistant',text:'你看下上面图里的 4 个决策点。',createdAt:time}],
    turnItems:[
      {...base,id:'prev-1',type:'dynamic_tool',toolName:'t3-code.html_preview',ordinal:1,
        output:'{"width":728}\n[Resource offloaded to file:///tmp/old.png]'},
      {...base,id:'prev-2',type:'dynamic_tool',toolName:'t3-code.html_preview',ordinal:2,
        output:'{"width":728}\n[Resource offloaded to file:///tmp/final.png]'},
      {...base,id:'rend-1',type:'dynamic_tool',toolName:'t3-code.html_render',ordinal:3,
        output:JSON.stringify({htmlRender:{attachmentId:'att-html-1',title:'方案评审版'}})},
      {...base,id:'reply-item',type:'assistant_message',phase:'final_answer',messageId:'vis-reply',ordinal:4},
    ],
  });
  const snapshot=await client.snapshot('thread');
  const reply=snapshot.messages.find(m=>m.id==='vis-reply');
  assert.deepEqual(reply?.renderedVisuals,[{
    id:'rend-1',
    title:'方案评审版',
    pngPath:'/tmp/final.png',
    htmlAttachmentId:'att-html-1',
  }]);
});

test('extracts inline base64 PNG from MCP html_preview output and waits for non-pending answer',async t=>{
  const base={threadId:'thread',runId:'vis-b64-run',startedAt:time,updatedAt:time,status:'completed'};
  const pngB64=Buffer.from([0x89,0x50,0x4e,0x47,1,2,3,4]).toString('base64');
  // 运行中仅有未定性的前置消息（无 final_answer），不应提前挂载 visual
  const {client:runningClient}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'}],
    runs:[{id:'vis-b64-run',status:'running',providerThreadId:'agy-thread'}],
    messages:[{...base,id:'vis-lead',role:'assistant',text:'我先做个 Demo 给你看：',createdAt:time}],
    turnItems:[
      {...base,id:'lead-item',type:'assistant_message',messageId:'vis-lead',ordinal:1},
      {...base,id:'prev-b64',type:'dynamic_tool',toolName:'t3-code.html_preview',ordinal:2,
        output:{content:[{type:'image',mimeType:'image/png',data:pngB64}]}},
      {...base,id:'rend-b64',type:'dynamic_tool',toolName:'t3-code.html_render',ordinal:3,
        output:JSON.stringify({htmlRender:{attachmentId:'att-html-b64',title:'额度 Demo'}})},
    ],
  });
  const runningSnap=await runningClient.snapshot('thread');
  assert.equal(runningSnap.messages.find(m=>m.id==='vis-lead')?.renderedVisuals,undefined);

  // 最终回答出现后，挂载到最终回答并携带 imageBase64
  const {client:doneClient}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'}],
    runs:[{id:'vis-b64-run',status:'completed',providerThreadId:'agy-thread'}],
    messages:[
      {...base,id:'vis-lead',role:'assistant',text:'我先做个 Demo 给你看：',createdAt:time},
      {...base,id:'vis-final',role:'assistant',text:'你看 Demo 1/2/3 选哪个？',createdAt:time},
    ],
    turnItems:[
      {...base,id:'lead-item',type:'assistant_message',messageId:'vis-lead',ordinal:1},
      {...base,id:'prev-b64',type:'dynamic_tool',toolName:'t3-code.html_preview',ordinal:2,
        output:{content:[{type:'image',mimeType:'image/png',data:pngB64}]}},
      {...base,id:'rend-b64',type:'dynamic_tool',toolName:'t3-code.html_render',ordinal:3,
        output:JSON.stringify({htmlRender:{attachmentId:'att-html-b64',title:'额度 Demo'}})},
      {...base,id:'final-item',type:'assistant_message',phase:'final_answer',messageId:'vis-final',ordinal:4},
    ],
  });
  const doneSnap=await doneClient.snapshot('thread');
  assert.equal(doneSnap.messages.find(m=>m.id==='vis-lead')?.renderedVisuals,undefined);
  assert.deepEqual(doneSnap.messages.find(m=>m.id==='vis-final')?.renderedVisuals,[{
    id:'rend-b64',
    title:'额度 Demo',
    imageBase64:pngB64,
    imageMimeType:'image/png',
    htmlAttachmentId:'att-html-b64',
  }]);
});

test('omits empty cancelled or steer-promoted placeholder runs from cotRuns',async t=>{
  const base={threadId:'thread',startedAt:time,updatedAt:time};
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'}],
    runs:[
      {id:'run-active',status:'running',userMessageId:'u1',providerThreadId:'agy-thread'},
      {id:'run-placeholder',status:'interrupted',userMessageId:'u-steer',providerThreadId:'agy-thread'},
      {id:'run-cancelled',status:'cancelled',userMessageId:'u-cancel',providerThreadId:'agy-thread'},
    ],
    turnItems:[
      {...base,id:'cmd-1',runId:'run-active',type:'command_execution',status:'running',input:'echo ok',ordinal:1},
      {...base,id:'steer-1',runId:'run-active',type:'user_message',inputIntent:'promoted_queued_to_steer',messageId:'u-steer',status:'completed',ordinal:2},
    ],
  });
  const snapshot=await client.snapshot('thread');
  assert.deepEqual(snapshot.cotRuns?.map(r=>r.runId),['run-active']);
});

test('keeps ordinal order in cotRuns and drops pure housekeeping tools',async t=>{
  const base={threadId:'thread',runId:'r',status:'completed',updatedAt:time};
  const {client}=await mock(t,3000,'0.1.15',{
    turnItems:[
      // 'second' has a later ordinal but an earlier timestamp than 'first'.
      {...base,id:'second',type:'dynamic_tool',toolName:'Read',ordinal:2,startedAt:'2026-12-08T00:00:00Z'},
      {...base,id:'guard',type:'dynamic_tool',toolName:'mcp__t3-code__watch_pull_request',ordinal:3,startedAt:'2026-12-08T03:00:00Z'},
      {...base,id:'wait',type:'dynamic_tool',toolName:'t3_background_wait',ordinal:4,startedAt:'2026-12-08T03:00:00Z'},
      {...base,id:'links',type:'dynamic_tool',toolName:'Bridge.link_pull_request',ordinal:5,startedAt:'2026-12-08T03:00:00Z'},
      {...base,id:'first',type:'dynamic_tool',toolName:'Bash',ordinal:1,startedAt:'2026-12-08T02:00:00Z'},
    ],
  });
  const snapshot=await client.snapshot('thread');
  const items=snapshot.cotRuns![0]!.items;
  assert.deepEqual(items.map(item=>item.id),['first','second']);
  // Equal-or-inverted timestamps are nudged to stay strictly monotonic.
  assert.equal(items[0]!.timestamp,Date.parse('2026-12-08T02:00:00Z'));
  assert.equal(items[1]!.timestamp,Date.parse('2026-12-08T02:00:00Z')+1);
  assert(!JSON.stringify(snapshot.cotRuns).includes('watch_pull_request'));
  assert(!JSON.stringify(snapshot.cotRuns).includes('t3_background_wait'));
});

test('folds settled pending messages into CoT while a subagent is live or the message stays silent',async t=>{
  const base={threadId:'thread',runId:'r',status:'completed',updatedAt:time};
  const scenario=(messageId:string,createdAt:string,subagents:Json[])=>({
    ...(subagents.length?{subagents}:{}),
    messages:[{...base,id:messageId,role:'assistant',text:`${messageId} interim`,createdAt,complete:true}],
    turnItems:[{...base,id:`${messageId}-item`,type:'assistant_message',messageId,ordinal:1}],
  });
  const agent=[{id:'agent',threadId:'thread',status:'running',updatedAt:new Date().toISOString(),
    driver:'claudeAgent',providerInstanceId:'claude-work'}];
  // A live delegated agent: a settled pending message joins CoT immediately.
  const live=await (await mock(t,3000,'0.1.15',scenario('fresh-msg',new Date().toISOString(),agent))).client;
  const withAgent=await live.snapshot('thread');
  assert.equal(withAgent.subagents?.length,1);
  const folded=withAgent.cotRuns![0]!.items;
  assert.deepEqual(folded.map(item=>item.id),['fresh-msg-item']);
  assert(folded[0]!.messageId==='fresh-msg'&&folded[0]!.complete&&folded[0]!.text.startsWith('**执行进展**'));

  // Without it, a fresh pending message still waits for the timeline to classify it.
  const quiet=await (await mock(t,3000,'0.1.15',scenario('fresh-msg',new Date().toISOString(),[]))).client;
  const withoutAgent=await quiet.snapshot('thread');
  assert.deepEqual(withoutAgent.cotRuns![0]!.items,[]);
  assert.equal(withoutAgent.messages.find(value=>value.id==='fresh-msg')?.replyPlacement,'pending');

  // A message silent for 5s escapes the pending slot even without a subagent.
  const silent=await (await mock(t,3000,'0.1.15',scenario('old-msg',time,[]))).client;
  const afterSilence=await silent.snapshot('thread');
  assert.deepEqual(afterSilence.cotRuns![0]!.items.map(item=>item.id),['old-msg-item']);
  assert.equal(afterSilence.messages.find(value=>value.id==='old-msg')?.replyPlacement,'pending');
});

test('does not cache an omitted or mismatched reasoning body and retries the same revision',async t=>{
  const preview={id:'thought',threadId:'thread',runId:'r',type:'reasoning',text:'T3 preview…',textOmitted:true,
    status:'completed',streaming:false,updatedAt:time};
  const fullItems:Record<string,Json>={thought:{...preview,text:'still omitted'}};
  const {client,requests}=await mock(t,3000,'0.1.15',{turnItems:[preview]},fullItems);
  for(const mismatch of [{textOmitted:true},{runId:'other'},{threadId:'other'}]){
    fullItems.thought={...preview,textOmitted:false,text:'foreign detail',...mismatch};
    const item=(await client.snapshot('thread')).cotRuns![0]!.items[0]!;
    assert(item.detailOmitted);
    assert.match(item.text??'',/T3 preview/);
    assert(!item.text?.includes('foreign detail'));
  }
  fullItems.thought={...preview,text:'complete payload',textOmitted:false};
  for(let i=0;i<2;i++){
    const item=(await client.snapshot('thread')).cotRuns![0]!.items[0]!;
    assert.equal(item.text,'complete payload');
    assert.equal(item.detailOmitted,undefined);
  }
  assert.equal(requests.filter(r=>r.tag==='orchestration.getTurnItem').length,4);
});

test('hides the Agy goal completion trailer from the mirrored reply and preserves literal examples',async t=>{
  const trailer='<!-- GOAL_COMPLETE -->';
  const fenced=['```html',trailer,'```'].join('\n');
  const message=(id:string,runId:string,role:string,text:string)=>({id,threadId:'thread',runId,role,text,createdAt:time,streaming:false});
  const {client}=await mock(t,3000,'0.1.15',{
    providerThreads:[{id:'agy-thread',driver:'antigravity'}],
    runs:[
      {id:'goal',userMessageId:'goal-input',providerThreadId:'agy-thread',status:'completed'},
      {id:'ordinary',userMessageId:'ordinary-input',providerThreadId:'agy-thread',status:'completed'},
    ],
    messages:[
      message('goal-input','goal','user',`/goal Explain ${trailer}`),
      message('with-trailer','goal','assistant',`T3_FEISHU_GOAL_OK\r\n\r\n${trailer}\n`),
      message('fenced-example','goal','assistant',fenced),
      message('trailer-only','goal','assistant',trailer),
      message('ordinary-input','ordinary','user','Show a comment'),
      message('ordinary-output','ordinary','assistant',`Example\n${trailer}`),
    ],
  });
  const byId=new Map((await client.snapshot('thread')).messages.map(item=>[item.id,item.text]));
  assert.equal(byId.get('with-trailer'),'T3_FEISHU_GOAL_OK');
  assert.equal(byId.get('goal-input'),`/goal Explain ${trailer}`);
  assert.equal(byId.get('fenced-example'),fenced);
  assert.equal(byId.get('trailer-only'),'目标已完成');
  assert.equal(byId.get('ordinary-output'),`Example\n${trailer}`);
});

test('counts only T3 queued runs explicitly held after stopping', async t=>{
  const {client}=await mock(t,3000,'0.1.15',{runs:[
    {id:'paused',status:'queued',queueHeld:true},
    {id:'regular',status:'queued'},
    {id:'old',status:'cancelled',queueHeld:true},
  ]});
  assert.equal((await client.snapshot('thread')).heldQueueCount,1);
});

test('looks up only requested removed queue runs from the full projection',async t=>{
  const {client,paths}=await mock(t);
  assert(!(await client.snapshot('thread')).queueRuns?.some(run=>run.id==='removed'));
  assert(!paths.includes('/api/orchestration/threads/thread'));
  const runs=await client.removedQueueRuns('thread',['removed','still-queued','missing']);
  assert.deepEqual(runs.map(({id,userMessageId,status})=>({id,userMessageId,status})),[
    {id:'removed',userMessageId:'queued-message',status:'cancelled'},
  ]);
  assert.equal(paths.filter(path=>path==='/api/orchestration/threads/thread').length,1);
});

test('uses T3 native queued-message promotion without sending the input anew', async t=>{
  const {client,requests}=await mock(t,3000,'0.1.15',{
    runs:[{id:'r',status:'running',activeAttemptId:'attempt',providerThreadId:'provider-thread'},
      {id:'queued',status:'queued',queuePosition:1,userMessageId:'original'}],
    providerThreads:[{id:'provider-thread',providerSessionId:'session'}],
    providerSessions:[{id:'session',capabilities:{turns:{supportsActiveSteering:true}}}],
    providerTurns:[{runAttemptId:'attempt',status:'running'}],
  });
  const snapshot=await client.snapshot('thread');
  assert.equal(snapshot.steerTargetRunId,'r');
  assert.equal(snapshot.queueRuns?.[0]?.userMessageId,'original');
  await client.queueAction('thread','queued',{kind:'steer',targetRunId:'r'},'steer-once');
  const dispatch=requests.find(request=>request.tag==='orchestration.dispatchCommand');
  assert.deepEqual(dispatch?.payload,{type:'queued-message.promote-to-steer',queuedRunId:'queued',
    targetRunId:'r',threadId:'thread',commandId:'steer-once'});
});

test('uses the parent lifecycle record for local subagents and sends native thread Stop to the child',async t=>{
  const base={id:'agent-id',threadId:'thread',origin:'app_owned',title:'Watch task',driver:'claudeAgent',
    providerInstanceId:'claude-work',childThreadId:'child-a',status:'waiting',startedAt:time,updatedAt:time,
    prompt:'Do not expose the launch prompt',progress:`Still waiting. Credential: ${token}`,
    modelSelection:{model:'glm-5.3-flash[1m]'}};
  const {client,requests}=await mock(t,3000,'0.1.15',{
    subagents:[base,{...base,id:'foreign',threadId:'another-parent',childThreadId:'foreign-child'},
      {...base,id:'remote',remoteChild:{threadId:'remote-child'},childThreadId:'remote-child'},
      {...base,id:'native',origin:'provider_native',childThreadId:'native-child'}],
    turnItems:[{id:'tool-item',threadId:'thread',subagentId:'agent-id',type:'subagent',status:'completed'}],
  });
  const agents=(await client.snapshot('thread')).subagents!;
  assert.deepEqual(agents.map(agent=>[agent.id,agent.childThreadId]),[
    ['agent-id','child-a'],['remote',undefined],['native',undefined],
  ]);
  assert.equal(agents[0]?.status,'waiting');
  assert.equal(agents[0]?.harness,'Claude Code');
  assert.equal(agents[0]?.model,'glm-5.3-flash[1m]');
  assert.match(agents[0]?.detail??'',/Still waiting.*敏感内容已省略/);
  assert(!JSON.stringify(agents).includes(token));
  assert(!JSON.stringify(agents).includes('Do not expose the launch prompt'));
  await client.stopSubagent('child-a','stop-child-1');
  assert.deepEqual(requests.find(request=>request.tag==='orchestration.dispatchCommand')?.payload,
    {type:'thread.stop',threadId:'child-a',commandId:'stop-child-1'});
});

test('projects promoted and direct steer user items for CoT splitting',async t=>{
  const steer={id:'steer-item',threadId:'thread',type:'user_message',messageId:'steer-message',runId:'r',
    inputIntent:'promoted_queued_to_steer'};
  const directSteer={id:'direct-steer-item',threadId:'thread',type:'user_message',messageId:'direct-steer-message',runId:'r',
    inputIntent:'steer',status:'completed'};
  const {client}=await mock(t,3000,'0.1.15',{
    runs:[{id:'r',status:'running',userMessageId:'original'}],
    turnItems:[{...steer,status:'completed'},directSteer,
      {...steer,id:'unrelated',messageId:'not-local',threadId:'other',status:'completed'}],
  },{},[
    {sourceThreadId:'thread',visibility:'local',item:{...steer,status:'pending'}},
    {sourceThreadId:'thread',visibility:'local',item:{...steer,id:'older-item',messageId:'older-steer',runId:'older',status:'completed'}},
  ]);
  const snapshot=await client.snapshot('thread');
  assert.deepEqual(snapshot.queueRuns?.map(run=>run.userMessageId),['original']);
  assert.deepEqual(snapshot.promotedSteers,[
    {userMessageId:'steer-message',runId:'r',status:'completed'},
    {userMessageId:'older-steer',runId:'older',status:'completed'},
    {userMessageId:'direct-steer-message',runId:'r',status:'completed'},
  ]);
});

test('uses real attachment HTTP bodies and submits stable writes with exact run/request IDs', async t => {
  const { client, requests, uploads } = await mock(t);
  const snapshot = await client.snapshot('thread');
  const attachment = await client.upload('thread', bytes, 'shot.png', 'image/png');
  assert.deepEqual(uploads, [bytes]);
  await client.send('thread', { commandId: 'cmd', messageId: 'message', text: 'keep this', attachments: [attachment] });
  const sent = requests.find(request => (request.payload as Json | undefined)?.commandId === 'cmd');
  assert.deepEqual(sent?.payload, {
    type: 'message.dispatch', createdBy: 'user', creationSource: 'web', threadId: 'thread',
    commandId: 'cmd', messageId: 'message', text: 'keep this', attachments: [attachment.reference],
    dispatchMode: { type: 'queue_after_active' }, explicitQueue: true,
  });
  const currentAttachment = snapshot.messages[2]?.attachments[0];
  assert(currentAttachment);
  assert.deepEqual(await client.download('thread', currentAttachment, 3), bytes);
  await assert.rejects(client.download('thread', { ...currentAttachment, sizeBytes: 0 }, 2), /size limit/);
  await client.stop('thread', 'r', 'stop');
  const approval = snapshot.requests[0];
  const question = snapshot.requests[1];
  assert(approval && question);
  await client.respond('thread', approval, { decision: 'accept' }, 'approve');
  await client.respond('thread', question, { answers: { q1: ['First'], q2: ['one', 'two'] } }, 'answer');
  await client.fork('thread', 'side', 'fork');
  await client.create('project', 'created', 'Agy Thread', 'agy', 'create');
  const payload = (id: string) => requests.find(request => (request.payload as Json | undefined)?.commandId === id)?.payload;
  assert.deepEqual(payload('stop'), { type: 'run.interrupt', threadId: 'thread', runId: 'r', commandId: 'stop', holdQueue: true });
  assert.deepEqual(payload('approve'), { type: 'runtime-request.respond', threadId: 'thread', requestId: 'approval', commandId: 'approve', decision: 'accept' });
  assert.deepEqual(payload('answer'), { type: 'runtime-request.respond', threadId: 'thread', requestId: 'question', commandId: 'answer', answers: { q1: 'x', q2: ['one', 'two'] } });
  assert.equal((payload('fork') as Json).sideChat, true);
  assert.deepEqual((payload('create') as Json).modelSelection, { instanceId: 'agy-personal', model: 'default' });
});

test('keeps remote secret text out of errors and treats lost write results as uncertain', async t => {
  const { client, requests, ticketCount } = await mock(t, 350);
  await client.connect();
  await client.snapshot('thread');
  await waitFor(() => requests.some(frame => frame._tag === 'Ack' && frame.requestId === '2'));
  await assert.rejects(client.stop('thread', 'r', 'denied'), (error: Error) =>
    !(error instanceof UncertainWriteError) && /rejected/.test(error.message) && !error.message.includes(ticket));
  await assert.rejects(client.stop('thread', 'r', 'uncertain'), UncertainWriteError);
  await assert.rejects(client.stop('thread', 'r', 'drop'), UncertainWriteError);
  await client.connect();
  assert.equal(ticketCount(), 2);
  await waitFor(() => requests.filter(request => request.tag === 'orchestration.subscribeThread').length === 2);
  const resumed = requests.filter(request => request.tag === 'orchestration.subscribeThread').at(-1);
  assert.equal((resumed?.payload as Json).afterSequence, 14);
  assert.equal(requests.filter(request => (request.payload as Json | undefined)?.commandId === 'drop').length, 1);
  assert(!requests.some(request => request._tag === 'Interrupt'));
});

test('accepts newer server versions when orchestration protocol matches, and rejects unsupported protocol versions', async t => {
  const compatible = await mock(t, 3000, '0.2.0');
  const info = await compatible.client.info();
  assert.equal(info.version, '0.2.0');
  await compatible.client.connect();

  const incompatible = await mock(t, 3000, '0.2.0', {}, {}, [], [], 3);
  await assert.rejects(incompatible.client.connect(), /expected orchestration protocol 2/);
  assert.equal(incompatible.ticketCount(), 0);
});

test('mirrors a direct side-chat handoff from bounded history without exposing internal agent inputs',async t=>{
  const side={...mainThread,id:'side',lineage:{parentThreadId:'thread',sideChat:true}};
  const unrelated={...side,id:'other-side',lineage:{parentThreadId:'other',sideChat:true}};
  const workflow={...side,id:'workflow',lineage:{parentThreadId:'thread',sideChat:true,workflowStep:true}};
  const base={threadId:'thread',role:'user',runId:'r',createdAt:time,createdBy:'agent',creationSource:'mcp',text:'Delivered to parent'};
  const local=(id:string,details:Json={})=>({
    sourceThreadId:'thread',visibility:'local',
    item:{...base,type:'user_message',messageId:id,senderThreadId:'side',startedAt:time,...details},
  });
  const {client}=await mock(t,3000,'0.1.15',{
    messages:[
      {...base,id:'current',senderThreadId:'side'},
      {...base,id:'server-seed',creationSource:'server'},
      {...base,id:'other-parent',senderThreadId:'other-side'},
      {...base,id:'workflow',senderThreadId:'workflow'},
      {...base,id:'subagent',senderThreadId:'sub'},
      {...base,id:'other-thread',senderThreadId:'side',threadId:'other'},
    ],
    visibleTurnItems:[local('current'),{...local('inherited'),visibility:'inherited'}],
  },{},[
    local('historical'),
    local('provider-input',{creationSource:'provider'}),
    local('workflow-input',{workflowScript:true}),
    local('notification',{notification:{}}),
  ],[side,unrelated,workflow]);
  const snap=await client.snapshot('thread');
  assert.deepEqual(snap.messages.map(m=>[m.id,m.role,m.sideChatHandoff]),[
    ['oldest','assistant',undefined],['older','user',undefined],
    ['historical','user',true],['current','user',true],
  ]);
  assert(snap.messages.filter(m=>m.sideChatHandoff).every(m=>m.text==='Delivered to parent'));
});

test('serves snapshots from the WebSocket projection cache and patches incremental events in place', async t => {
  const { client, paths, requests, push } = await mock(t);
  const changes: (string | undefined)[] = [];
  client.onChange(threadId => changes.push(threadId));
  const bounded = () => paths.filter(path => path.endsWith('/bounded')).length;
  const threadChanges = () => changes.filter(id => id === 'thread').length;
  const acks = () => requests.filter(frame => frame._tag === 'Ack').length;
  await client.snapshot('thread');
  await waitFor(() => requests.some(request => request.tag === 'orchestration.subscribeThread'));
  const subId = String(requests.find(request => request.tag === 'orchestration.subscribeThread')?.id);
  // The default subscribe reply carries a payload-less message.updated, which
  // must have dropped the HTTP-seeded cache before the WS snapshot arrives.
  await waitFor(() => acks() >= 2 && threadChanges() >= 1);
  assert.equal(bounded(), 1);

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'snapshot', snapshotSequence: 20, projection: {
      thread: { ...mainThread, worktreePath: '/worktree' },
      runs: [{ id: 'r', status: 'running', ordinal: 3, modelSelection: { instanceId: 'claude-work' } }],
      messages: [{ id: 'ws-msg', threadId: 'thread', role: 'assistant', text: 'before', streaming: true, runId: 'r', createdAt: time }],
    }, hasMoreHistory: false },
  ] });
  await waitFor(() => acks() >= 3);
  let snap = await client.snapshot('thread');
  assert.equal(bounded(), 1, 'a live subscription must serve snapshot() from memory');
  assert.equal(snap.sequence, 20);
  assert.equal(snap.messages.find(message => message.id === 'ws-msg')?.text, 'before');

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 21, event: { type: 'message.updated', payload:
      { id: 'ws-msg', threadId: 'thread', role: 'assistant', text: 'after', streaming: true, runId: 'r', createdAt: time } } },
    { kind: 'event', sequence: 22, event: { type: 'turn-item.updated', payload:
      { id: 'ws-item', threadId: 'thread', type: 'command_execution', status: 'running', runId: 'r', input: 'echo hi', ordinal: 5 } } },
    { kind: 'event', sequence: 23, event: { type: 'run.updated', payload:
      { id: 'r', status: 'running', ordinal: 3, modelSelection: { instanceId: 'claude-work' } } } },
    { kind: 'event', sequence: 24, event: { type: 'thread.updated', payload: { title: 'Renamed' } } },
  ] });
  await waitFor(() => acks() >= 4);
  snap = await client.snapshot('thread');
  assert.equal(bounded(), 1, 'incremental events patch the projection without HTTP refetches');
  assert.equal(snap.sequence, 24);
  assert.equal(snap.messages.find(message => message.id === 'ws-msg')?.text, 'after');
  assert.equal(snap.thread.title, 'Renamed');
  assert.deepEqual(snap.progress, ['命令进行中']);
  assert(snap.cotRuns?.[0]?.items.some(item =>
    item.id === 'ws-item' && item.kind === 'tool' && item.title === '执行：echo hi' && item.status === 'inProgress'));

  // Housekeeping noise updates the cached sequence but must not wake onChange.
  const noiseChanges = threadChanges();
  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 25, event: { type: 'node.updated', payload: { id: 'node' } } },
    { kind: 'event', sequence: 26, event: { type: 'thread.visit-recorded' } },
  ] });
  await waitFor(() => acks() >= 5);
  assert.equal(threadChanges(), noiseChanges, 'noise events must not notify listeners');
  assert.equal((await client.snapshot('thread')).sequence, 26);
  assert.equal(bounded(), 1);

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 27, event: { type: 'mystery.event', payload: { id: 'x' } } },
  ] });
  await waitFor(() => acks() >= 6);
  snap = await client.snapshot('thread');
  assert.equal(bounded(), 2, 'unknown events invalidate the cache and refetch');
  assert.equal(snap.sequence, 13);

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 28, event: { type: 'checkpoint.rollback-requested' } },
  ] });
  await waitFor(() => acks() >= 7);
  snap = await client.snapshot('thread');
  assert.equal(bounded(), 3, 'rollback requests invalidate the cache and refetch');
  assert.equal(snap.sequence, 13);
});

test('projects turnTokenUsage, TTFT, and single/multi-step streaming tok/s across providers', async t => {
  const { client } = await mock(t, 3000, '0.1.15', {
    providerThreads: [
      { id: 'pt-single', driver: 'antigravity' },
      { id: 'pt-multi', driver: 'opencode' },
    ],
    providerTurns: [
      {
        id: 'turn-single', providerThreadId: 'pt-single', runAttemptId: 'att-single', ordinal: 1, status: 'completed',
        startedAt: '2026-12-15T07:00:00.000Z', completedAt: '2026-12-15T07:00:10.000Z',
        turnTokenUsage: { inputTokens: 200_000, cachedInputTokens: 196_000, cacheCreationTokens: 0, outputTokens: 800 },
      },
      {
        id: 'turn-multi', providerThreadId: 'pt-multi', runAttemptId: 'att-multi', ordinal: 2, status: 'completed',
        startedAt: '2026-12-15T07:01:00.000Z', completedAt: '2026-12-15T07:02:00.000Z',
        tokenUsage: { usedTokens: 70_000, maxTokens: 1_048_576, inputTokens: 69_400, cachedInputTokens: 65_000, outputTokens: 600 },
        turnTokenUsage: { inputTokens: 500_000, cachedInputTokens: 400_000, cacheCreationTokens: 0, outputTokens: 4_000 },
      },
    ],
    attempts: [
      { id: 'att-single', runId: 'run-single', providerTurnId: null },
      { id: 'att-multi', runId: 'run-multi', providerTurnId: 'turn-multi' },
    ],
    runs: [
      { id: 'run-single', ordinal: 1, status: 'completed', providerInstanceId: 'antigravity', providerThreadId: 'pt-single', userMessageId: 'u1', startedAt: '2026-12-15T07:00:00.000Z', completedAt: '2026-12-15T07:00:10.000Z', modelSelection: { instanceId: 'antigravity', model: 'gemini-4-neon' } },
      { id: 'run-multi', ordinal: 2, status: 'completed', providerInstanceId: 'opencode', providerThreadId: 'pt-multi', userMessageId: 'u2', startedAt: '2026-12-15T07:01:00.000Z', completedAt: '2026-12-15T07:02:00.000Z', modelSelection: { instanceId: 'opencode', model: 'gemini-4-neon' } },
    ],
    messages: [
      { id: 'a-single', role: 'assistant', text: '单步回复', runId: 'run-single', streaming: false, createdAt: '2026-12-15T07:00:06.000Z', updatedAt: '2026-12-15T07:00:10.000Z' },
      { id: 'a-multi', role: 'assistant', text: '多步回复', runId: 'run-multi', streaming: false, createdAt: '2026-12-15T07:01:56.000Z', updatedAt: '2026-12-15T07:02:00.000Z' },
    ],
    visibleTurnItems: [
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'r1', threadId: 'thread', runId: 'run-single', providerTurnId: 'turn-single', type: 'reasoning', ordinal: 1, startedAt: '2026-12-15T07:00:05.000Z', completedAt: '2026-12-15T07:00:06.000Z', text: 'thinking', streaming: false } },
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'm1', threadId: 'thread', runId: 'run-single', providerTurnId: 'turn-single', type: 'assistant_message', messageId: 'a-single', ordinal: 2, startedAt: '2026-12-15T07:00:06.000Z', completedAt: '2026-12-15T07:00:10.000Z', text: '单步回复', streaming: false } },
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'r2a', threadId: 'thread', runId: 'run-multi', providerTurnId: 'turn-multi', type: 'reasoning', ordinal: 3, startedAt: '2026-12-15T07:01:04.000Z', completedAt: '2026-12-15T07:01:06.000Z', text: 'plan', streaming: false } },
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'cmd1', threadId: 'thread', runId: 'run-multi', providerTurnId: 'turn-multi', type: 'command_execution', ordinal: 4, startedAt: '2026-12-15T07:01:06.000Z', completedAt: '2026-12-15T07:01:55.000Z', status: 'completed', command: 'npm test' } },
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'm2', threadId: 'thread', runId: 'run-multi', providerTurnId: 'turn-multi', type: 'assistant_message', messageId: 'a-multi', ordinal: 5, startedAt: '2026-12-15T07:01:56.000Z', completedAt: '2026-12-15T07:02:00.000Z', text: '多步回复', streaming: false } },
    ],
  });
  const snap = await client.snapshot('thread');
  assert.equal(snap.completedTurnUsages?.length, 2);

  const single = snap.messages.find(m => m.id === 'a-single')?.turnMetrics;
  assert.equal(single?.turnUsage?.inputTokens, 200_000);
  assert.equal(single?.turnUsage?.cachedInputTokens, 196_000);
  assert.equal(single?.turnUsage?.outputTokens, 800);
  assert.equal(single?.ttftMs, 5_000);
  assert.equal(single?.durationMs, 10_000);
  assert.equal(single?.tokensPerSec, 160);

  const multi = snap.messages.find(m => m.id === 'a-multi')?.turnMetrics;
  assert.equal(multi?.turnUsage?.inputTokens, 500_000);
  assert.equal(multi?.ttftMs, 4_000);
  assert.equal(multi?.durationMs, 60_000);
  // 多步工具回合剔除了 49s 的 npm test 耗时，仅按最后一步 600 tokens / 4s = 150 tok/s 计算
  assert.equal(multi?.tokensPerSec, 150);
});

test('counts leading tool calls toward TTFT and measures final reply streaming tok/s for Agy multi-tool turns', async t => {
  const { client } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'pt-agy', driver: 'antigravity' }],
    providerTurns: [{
      id: 'turn-agy', providerThreadId: 'pt-agy', runAttemptId: 'att-agy', ordinal: 1, status: 'completed',
      startedAt: '2026-12-15T10:41:30.000Z', completedAt: '2026-12-15T10:43:36.000Z',
      turnTokenUsage: { inputTokens: 4_000_000, cachedInputTokens: 3_960_000, cacheCreationTokens: 0, outputTokens: 6_500 },
    }],
    attempts: [{ id: 'att-agy', runId: 'run-agy', providerTurnId: null }],
    runs: [{
      id: 'run-agy', ordinal: 1, status: 'completed', providerInstanceId: 'antigravity', providerThreadId: 'pt-agy',
      userMessageId: 'u1', startedAt: '2026-12-15T10:41:30.000Z', completedAt: '2026-12-15T10:43:36.000Z',
      modelSelection: { instanceId: 'antigravity', model: 'gemini-4-neon' },
    }],
    messages: [{
      id: 'a-agy', role: 'assistant', text: '这是一段用于测试流式速度的中文回复正文。'.repeat(50),
      runId: 'run-agy', streaming: false, createdAt: '2026-12-15T10:43:32.000Z', updatedAt: '2026-12-15T10:43:36.000Z',
    }],
    visibleTurnItems: [
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'cmd-first', threadId: 'thread', runId: 'run-agy', providerTurnId: 'turn-agy', type: 'command_execution', ordinal: 1, startedAt: '2026-12-15T10:41:40.000Z', completedAt: '2026-12-15T10:43:31.000Z', status: 'completed', command: 'python3 big.py' } },
      { sourceThreadId: 'thread', visibility: 'local', item: { id: 'msg-final', threadId: 'thread', runId: 'run-agy', providerTurnId: 'turn-agy', type: 'assistant_message', messageId: 'a-agy', ordinal: 2, startedAt: '2026-12-15T10:43:32.000Z', completedAt: '2026-12-15T10:43:36.000Z', text: '这是一段用于测试流式速度的中文回复正文。'.repeat(50), streaming: false } },
    ],
  });
  const snap = await client.snapshot('thread');
  const metrics = snap.messages.find(m => m.id === 'a-agy')?.turnMetrics;
  assert.equal(metrics?.ttftMs, 10_000, '首字应取首个模型工具调用时间 10s，而非拖到 2 分钟后的正文');
  assert(metrics?.tokensPerSec && metrics.tokensPerSec >= 100 && metrics.tokensPerSec <= 250,
    `应按最终正文流式时长估算合理速度，实际为 ${metrics?.tokensPerSec}`);
});

test('ProjectionCache evicts oldest watched thread and setWatched ignores evicted entries', () => {
  const cache = new ProjectionCache();
  for (let i = 0; i < 64; i++) {
    assert.equal(cache.watch(`t-${i}`, i), undefined);
  }
  assert.equal(cache.watch('t-64', 64), 't-0');
  assert.equal(cache.watchedSequence('t-0'), undefined);
  // Stale WS frames for an evicted thread must not resurrect it past the 64 cap.
  cache.setWatched('t-0', 999);
  assert.equal(cache.watchedSequence('t-0'), undefined);
  assert.equal([...cache.watchedThreadIds()].length, 64);
  cache.setWatched('t-1', 100);
  assert.equal(cache.watchedSequence('t-1'), 100);
});

test('ProjectionCache preserves prior tokenUsage on partial provider-turn updates and invalidates completed turns missing tokenUsage', () => {
  const cache = new ProjectionCache();
  cache.applySnapshot('t-1', {
    projection: {
      thread: { id: 't-1' },
      runs: [{ id: 'run-1', status: 'running', activeAttemptId: 'att-1' }],
      attempts: [{ id: 'att-1', runId: 'run-1', providerTurnId: null }],
      providerTurns: [{ id: 'turn-1', runAttemptId: 'att-1', status: 'running', tokenUsage: { usedTokens: 90_457, maxTokens: 512_000, outputTokens: 231 } }],
      providerThreads: [{ id: 'pt-1', contextUsage: { usedTokens: 90_457, maxTokens: 512_000 } }],
    },
  }, 10);

  // Completed provider-turn update without tokenUsage must preserve existing tokenUsage and stay cached
  const outcome1 = cache.applyEvent('t-1', {
    type: 'provider-turn.updated',
    payload: { id: 'turn-1', runAttemptId: 'att-1', status: 'completed', turnTokenUsage: { inputTokens: 1_000_000, cachedInputTokens: 920_000, outputTokens: 40_000 } },
  }, 11);
  assert.equal(outcome1, 'applied');
  const turn1 = (cache.getProjection('t-1')?.projection.providerTurns as Json[])[0];
  assert.deepEqual(turn1?.tokenUsage, { usedTokens: 90_457, maxTokens: 512_000, outputTokens: 231 });

  // Completed run update with tokenUsage already present stays cached
  const outcome2 = cache.applyEvent('t-1', {
    type: 'run.updated',
    payload: { id: 'run-1', status: 'completed', activeAttemptId: 'att-1' },
  }, 12);
  assert.equal(outcome2, 'applied');

  // Completed provider-turn update when no tokenUsage was ever received must invalidate cache to trigger snapshot refresh
  cache.applySnapshot('t-2', {
    projection: {
      thread: { id: 't-2' },
      runs: [{ id: 'run-2', status: 'running', activeAttemptId: 'att-2' }],
      attempts: [{ id: 'att-2', runId: 'run-2', providerTurnId: null }],
      providerTurns: [{ id: 'turn-2', runAttemptId: 'att-2', status: 'running' }],
    },
  }, 20);
  const outcome3 = cache.applyEvent('t-2', {
    type: 'provider-turn.updated',
    payload: { id: 'turn-2', runAttemptId: 'att-2', status: 'completed', turnTokenUsage: { inputTokens: 500_000, cachedInputTokens: 460_000, outputTokens: 20_000 } },
  }, 21);
  assert.equal(outcome3, 'invalidate');
  assert.equal(cache.getProjection('t-2'), undefined);
});

test('T3Client interrupts evicted WS subscriptions and throttles lagging bounded retries', async t => {
  const frames: Json[] = [];
  let wsSocket: WebSocket | undefined;
  let boundedSeq = 13;
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const send = (value: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (path === '/.well-known/t3/environment') {
      send({ serverVersion: '0.1.15', orchestrationProtocolVersion: 2, environmentId: 'server' });
    } else if (path === '/api/auth/websocket-ticket/rpc') {
      send({ ticket, expiresAt: time });
    } else if (path === '/api/orchestration/shell') {
      send({ schemaVersion: 3, snapshotSequence: 4, projects: [project], threads: [], archivedThreads: [] });
    } else if (path.endsWith('/bounded')) {
      const id = decodeURIComponent(path.slice('/api/orchestration/threads/'.length, -'/bounded'.length));
      send({
        snapshotSequence: boundedSeq,
        projection: {
          thread: { ...mainThread, id },
          runs: [], messages: [], runtimeRequests: [], turnItems: [],
        },
      });
    } else {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      wsSocket = ws;
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as Json;
        frames.push(frame);
        if (frame._tag === 'Request' && frame.tag === 'server.getConfig') {
          ws.send(JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value: { providers: [] } } }));
        }
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const client = new T3Client({ origin: `http://127.0.0.1:${port}`, token, timeoutMs: 3000 });
  t.after(async () => {
    await client.close();
    wss.close();
    server.close();
  });

  await client.connect();
  await waitFor(() => Boolean(wsSocket));

  // Subscribe to 65 threads; the 65th must evict t-0 and send an Interrupt frame for its subscription.
  for (let i = 0; i < 65; i++) {
    await client.snapshot(`t-${i}`);
  }
  const t0Sub = frames.find(f => f._tag === 'Request' && f.tag === 'orchestration.subscribeThread' && (f.payload as Json)?.threadId === 't-0');
  assert(t0Sub, 't-0 should have been subscribed');
  await waitFor(() => frames.some(f => f._tag === 'Interrupt' && f.requestId === t0Sub.id));

  // Simulate WS advancing ahead of HTTP /bounded for t-64, then verify lag notifications are throttled.
  const t64Sub = frames.find(f => f._tag === 'Request' && f.tag === 'orchestration.subscribeThread' && (f.payload as Json)?.threadId === 't-64');
  assert(t64Sub);
  wsSocket!.send(JSON.stringify({
    _tag: 'Chunk', requestId: t64Sub.id,
    values: [{ kind: 'event', sequence: 50, event: { type: 'checkpoint.rollback-requested', payload: {} } }],
  }));
  const notifications: (string | undefined)[] = [];
  client.onChange(id => notifications.push(id));
  await waitFor(() => notifications.includes('t-64'));
  notifications.length = 0;

  boundedSeq = 10; // Behind watched=50
  await client.snapshot('t-64');
  await client.snapshot('t-64');
  await client.snapshot('t-64');
  assert.equal(notifications.filter(id => id === 't-64').length, 1, 'lagging /bounded retries must be throttled within 2s');
});

test('projects parked/native subagents with friendly models and fetches subagentActivity without WS subscription', async t => {
  let childHits = 0;
  let childPhase: 'running' | 'settled' = 'running';
  const wsFrames: Json[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const send = (value: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (path === '/.well-known/t3/environment') {
      send({ serverVersion: '0.1.15', orchestrationProtocolVersion: 2, environmentId: 'server' });
    } else if (path === '/api/auth/websocket-ticket/rpc') {
      send({ ticket, expiresAt: time });
    } else if (path === '/api/orchestration/shell') {
      send({ schemaVersion: 3, snapshotSequence: 4, projects: [project], threads: [mainThread], archivedThreads: [] });
    } else if (path === '/api/orchestration/threads/thread/bounded') {
      send({
        snapshotSequence: 10,
        projection: {
          thread: mainThread,
          runs: [],
          messages: [],
          runtimeRequests: [],
          turnItems: [],
          subagents: [
            {
              id: 'parked-agent', threadId: 'thread', origin: 'provider_native',
              childThreadId: 'child-parked', runId: 'run-1', title: 'Parked worker',
              driver: 'antigravity', providerInstanceId: 'agy-personal',
              status: 'idle', parked: true, executedModel: 'gemini-4-neon-xhigh',
              startedAt: time, updatedAt: time,
            },
            {
              id: 'native-done', threadId: 'thread', origin: 'provider_native',
              childThreadId: 'child-native', runId: 'run-1', title: 'Native worker',
              driver: 'antigravity', providerInstanceId: 'agy-personal',
              status: 'idle', executedModel: 'catalog-base-high',
              startedAt: time, completedAt: '2026-12-08T01:02:00Z', updatedAt: '2026-12-08T01:02:00Z',
            },
            {
              id: 'custom-slug', threadId: 'thread', origin: 'provider_native',
              runId: 'run-2', title: 'Custom model worker',
              driver: 'claudeAgent', providerInstanceId: 'claude-work',
              status: 'running', executedModel: 'my-custom-v2',
              startedAt: time, updatedAt: time,
            },
          ],
        },
      });
    } else if (path === '/api/orchestration/threads/child-native/bounded') {
      childHits++;
      if (childPhase === 'running') {
        send({
          snapshotSequence: 20,
          projection: {
            thread: { id: 'child-native', updatedAt: '2026-12-08T01:01:30Z' },
            visibleTurnItems: [
              { visibility: 'local', item: { id: 't1', type: 'dynamic_tool', toolName: 'TodoWrite', status: 'completed', updatedAt: '2026-12-08T01:01:05Z' } },
              { visibility: 'local', item: { id: 't2', type: 'dynamic_tool', toolName: 'read_file', status: 'completed', input: { Path: '/repo/src/cards.ts' }, updatedAt: '2026-12-08T01:01:10Z' } },
              { visibility: 'local', item: { id: 't3', type: 'command_execution', status: 'running', input: `npm test -- ${token}`, updatedAt: '2026-12-08T01:01:25Z' } },
            ],
            messages: [
              { id: 'm1', role: 'assistant', text: `初步检查完成 ${token}`, createdAt: '2026-12-08T01:01:20Z' },
            ],
          },
        });
      } else {
        send({
          snapshotSequence: 25,
          projection: {
            thread: { id: 'child-native', updatedAt: '2026-12-08T01:02:00Z' },
            visibleTurnItems: [
              { visibility: 'local', item: { id: 't2', type: 'dynamic_tool', toolName: 'read_file', status: 'completed', input: { Path: '/repo/src/cards.ts' }, updatedAt: '2026-12-08T01:01:10Z' } },
              { visibility: 'local', item: { id: 't3', type: 'command_execution', status: 'completed', input: 'npm test', updatedAt: '2026-12-08T01:01:50Z' } },
              { visibility: 'local', item: { id: 'a1', type: 'assistant_message', messageId: 'm2', updatedAt: '2026-12-08T01:02:00Z' } },
            ],
            messages: [
              { id: 'm2', role: 'assistant', text: '全部检查通过，共修复 2 处边界问题。', createdAt: '2026-12-08T01:02:00Z' },
            ],
          },
        });
      }
    } else {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as Json;
        wsFrames.push(frame);
        if (frame._tag === 'Request' && frame.tag === 'server.getConfig') {
          ws.send(JSON.stringify({
            _tag: 'Exit', requestId: frame.id,
            exit: {
              _tag: 'Success',
              value: {
                providers: [
                  {
                    instanceId: 'agy-personal', driver: 'antigravity', enabled: true,
                    models: [{ slug: 'catalog-base', name: 'Catalog Pro' }],
                  },
                  { instanceId: 'claude-work', driver: 'claudeAgent', enabled: true, models: [] },
                ],
              },
            },
          }));
        }
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const client = new T3Client({ origin: `http://127.0.0.1:${port}`, token, timeoutMs: 3000 });
  t.after(async () => {
    await client.close();
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  await client.connect();
  const snap = await client.snapshot('thread');
  const byId = new Map((snap.subagents ?? []).map(agent => [agent.id, agent]));

  assert.equal(byId.get('parked-agent')?.status, 'waiting', 'idle + parked=true should normalize to waiting');
  assert.equal(byId.get('parked-agent')?.childThreadId, undefined, 'provider_native must not set interactive childThreadId');
  assert.equal(byId.get('parked-agent')?.readonlyThreadId, 'child-parked', 'provider_native should retain readonlyThreadId');
  assert.equal(byId.get('parked-agent')?.runId, 'run-1', 'subagent should retain runId');
  assert.equal(byId.get('parked-agent')?.model, 'Gemini 4 Neon (Extra High)', 'known slug with xhigh suffix should be formatted cleanly');

  assert.equal(byId.get('native-done')?.status, 'idle', 'unparked idle stays idle');
  assert.equal(byId.get('native-done')?.readonlyThreadId, 'child-native');
  assert.equal(byId.get('native-done')?.model, 'Catalog Pro (High)', 'suffix stripped to hit modelLabels should format with effort');
  assert.equal(byId.get('custom-slug')?.model, 'my-custom-v2', 'unknown custom model slug should stay intact');

  // Running fetch extracts activity (excluding housekeeping tool TodoWrite) and redacts credentials.
  const first = await client.subagentActivity('child-native');
  assert.equal(childHits, 1, 'first subagentActivity call should hit HTTP /bounded once');
  assert.equal(first?.stepCount, 2, 'housekeeping TodoWrite must be excluded from stepCount');
  assert.match(first?.currentAction ?? '', /^执行：npm test -- \[敏感内容已省略\]$/, 'running tool summary should be chosen and redacted');
  assert.equal(first?.latestReply, '初步检查完成 [敏感内容已省略]', 'latestReply should redact credentials');
  assert(
    !wsFrames.some(f => f._tag === 'Request' && f.tag === 'orchestration.subscribeThread' && (f.payload as Json)?.threadId === 'child-native'),
    'subagentActivity must not create a WS subscription for the child thread',
  );

  // Repeated non-settled call within 12s TTL hits cache without another HTTP request.
  const cached = await client.subagentActivity('child-native');
  assert.equal(childHits, 1, 'second call within 12s TTL should hit cache');
  assert.deepEqual(cached, first);

  // Transitioning to settled: true bypasses the non-settled cache and caches permanently for that revision.
  childPhase = 'settled';
  const settled = await client.subagentActivity('child-native', { settled: true, revision: 'rev-1' });
  assert.equal(childHits, 2, 'settled fetch should refresh final reply immediately');
  assert.equal(settled?.stepCount, 2);
  assert.equal(settled?.currentAction, '全部检查通过，共修复 2 处边界问题。');
  assert.equal(settled?.latestReply, '全部检查通过，共修复 2 处边界问题。');

  const settledAgain = await client.subagentActivity('child-native', { settled: true, revision: 'rev-1' });
  assert.equal(childHits, 2, 'settled cache entry should be reused for same revision without refetching');
  assert.deepEqual(settledAgain, settled);

  // A reusable subagent waking back to running (settled: false) must bypass the old settled cache.
  childPhase = 'running';
  const resumed = await client.subagentActivity('child-native', { settled: false });
  assert.equal(childHits, 3, 'resumed running subagent must bypass settled cache');
  assert.equal(resumed?.stepCount, 2);
});

test('create passes runtimeMode and workspaceStrategy to launchThread and listLocalGitBranches orders default/current branches', async t => {
  const { client, requests } = await mock(t);
  await client.create('project', 'thread-wt', 'Worktree Task', 'agy-personal', 'cmd-wt', 'default', undefined, {
    runtimeMode: 'auto',
    workspaceStrategy: { type: 'worktree', baseRef: 'origin/main', startFromOrigin: true, branch: 'feat/demo' },
  });
  const launch = requests.filter(request => request.tag === 'orchestration.launchThread').at(-1) as {
    payload: { runtimeMode: unknown; workspaceStrategy: unknown };
  };
  assert.equal(launch.payload.runtimeMode, 'auto');
  assert.deepEqual(launch.payload.workspaceStrategy, {
    type: 'worktree', baseRef: 'origin/main', startFromOrigin: true, branch: 'feat/demo',
  });

  // Default runtimeMode when omitted is full-access.
  await client.create('project', 'thread-default', 'Default Task', 'agy-personal', 'cmd-def');
  const defLaunch = requests.filter(request => request.tag === 'orchestration.launchThread').at(-1) as {
    payload: { runtimeMode: unknown; workspaceStrategy: unknown };
  };
  assert.equal(defLaunch.payload.runtimeMode, 'full-access');
  assert.deepEqual(defLaunch.payload.workspaceStrategy, { type: 'root' });

  // Non-git directory returns empty branch list safely.
  const emptyDir = mkdtempSync(join(tmpdir(), 't3-feishu-nongit-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  assert.deepEqual(await listLocalGitBranches(emptyDir), []);

  // Real temporary git repo returns main/current branches cleanly.
  const repoDir = mkdtempSync(join(tmpdir(), 't3-feishu-git-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: repoDir,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
  });
  git(['init', '-b', 'main']);
  git(['commit', '--allow-empty', '-m', 'init']);
  git(['checkout', '-b', 'feat/work']);
  const branches = await listLocalGitBranches(repoDir);
  assert.equal(branches[0]?.name, 'main');
  assert.equal(branches[0]?.isDefault, true);
  assert.equal(branches[1]?.name, 'feat/work');
  assert.equal(branches[1]?.isCurrent, true);
});

test('projects scheduled task and webhook initial user prompts while keeping internal workflow scripts hidden', async t => {
  const { client } = await mock(t, 3000, '0.1.15', {
    runs: [
      { id: 'run-sched', status: 'running', scheduledTaskId: 'task-1', userMessageId: 'msg-sched' },
      { id: 'run-hook', status: 'completed', creationSource: 'webhook', userMessageId: 'msg-hook' },
    ],
    messages: [
      { id: 'msg-sched', threadId: 'thread', role: 'user', runId: 'run-sched', createdAt: time, createdBy: 'system', creationSource: 'server', text: '每30分钟同步一次分支' },
      { id: 'msg-hook', threadId: 'thread', role: 'user', runId: 'run-hook', createdAt: time, createdBy: 'system', creationSource: 'webhook', text: 'Webhook 触发构建检查' },
      { id: 'msg-wf', threadId: 'thread', role: 'user', runId: 'run-sched', createdAt: time, createdBy: 'system', workflowScript: true, text: '内部脚本不应外泄' },
    ],
  });
  const snap = await client.snapshot('thread');
  const sched = snap.messages.find(m => m.id === 'msg-sched');
  const hook = snap.messages.find(m => m.id === 'msg-hook');
  assert.equal(sched?.text, '每30分钟同步一次分支');
  assert.equal(sched?.inputSource, 'scheduled');
  assert.equal(hook?.text, 'Webhook 触发构建检查');
  assert.equal(hook?.inputSource, 'webhook');
  assert.equal(snap.messages.find(m => m.id === 'msg-wf'), undefined, 'workflowScript messages must remain hidden');
});

test('releases all quiescent streaming Agy pending updates into CoT without waiting for streaming=false', async t => {
  const staleAt = new Date(Date.now() - 8_000).toISOString();
  const waitAt = new Date(Date.now() - 3_000).toISOString();
  const freshAt = new Date().toISOString();
  const base = { threadId: 'thread', runId: 'agy-run', status: 'running', streaming: true };

  // 1. 仍在流式吐字（<2s）的播报不应提前进 CoT
  const { client: liveClient } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'agy-pt', driver: 'antigravity' }],
    runs: [{ id: 'agy-run', status: 'running', providerThreadId: 'agy-pt' }],
    messages: [{ id: 'm-fresh', threadId: 'thread', runId: 'agy-run', role: 'assistant', text: '阶段排查结论：\n\n- 发现问题一\n- 发现问题二', createdAt: freshAt, streaming: true }],
    turnItems: [{ ...base, id: 'item-fresh', type: 'assistant_message', messageId: 'm-fresh', startedAt: freshAt, updatedAt: freshAt, ordinal: 1 }],
  });
  const liveSnap = await liveClient.snapshot('thread');
  assert.deepEqual(liveSnap.cotRuns?.[0]?.items, [], '刚产出的流式播报不应提前进 CoT');

  // 2. 挂载了活跃 schedule 定时器且静止 >=2s 的短状态提示，即便 streaming=true 也立刻进 CoT
  const { client: waitClient } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'agy-pt', driver: 'antigravity' }],
    runs: [{ id: 'agy-run', status: 'running', providerThreadId: 'agy-pt' }],
    messages: [{ id: 'm-short', threadId: 'thread', runId: 'agy-run', role: 'assistant', text: '已设好 10 分钟定时唤醒，届时复查进度。', createdAt: waitAt, streaming: true }],
    turnItems: [
      { threadId: 'thread', runId: 'agy-run', id: 'sched-1', type: 'dynamic_tool', toolName: 'Run schedule', status: 'running', startedAt: waitAt, updatedAt: waitAt, ordinal: 1 },
      { ...base, id: 'item-short', type: 'assistant_message', messageId: 'm-short', startedAt: waitAt, updatedAt: waitAt, ordinal: 2 },
    ],
  });
  const waitSnap = await waitClient.snapshot('thread');
  const shortMsg = waitSnap.messages.find(m => m.id === 'm-short');
  assert.equal(shortMsg?.complete, false, '消息本身仍保留 T3 原始 complete=false 状态');
  assert.equal(waitSnap.cotRuns?.[0]?.items.some(i => i.messageId === 'm-short'), true, '短状态提示在静止 >=2s 后即便 streaming=true 也应进入 CoT');

  // 3. 静止 >=5s 的长段阶段汇报同样统一进 CoT（不提前挂载可视化，留待最终回复卡）
  const { client: reportClient } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'agy-pt', driver: 'antigravity' }],
    runs: [{ id: 'agy-run', status: 'running', providerThreadId: 'agy-pt' }],
    messages: [{ id: 'm-report', threadId: 'thread', runId: 'agy-run', role: 'assistant', text: '### 阶段性取证结论\n\n- 根因 A：T3 未及时关闭 streaming\n- 根因 B：门控误拦', createdAt: staleAt, streaming: true }],
    turnItems: [
      { threadId: 'thread', runId: 'agy-run', id: 'rend-1', type: 'dynamic_tool', toolName: 't3-code.html_render', status: 'completed', output: JSON.stringify({ htmlRender: { attachmentId: 'att-interim', title: '阶段对比图' } }), startedAt: staleAt, updatedAt: staleAt, ordinal: 1 },
      { ...base, id: 'item-report', type: 'assistant_message', messageId: 'm-report', startedAt: staleAt, updatedAt: staleAt, ordinal: 2 },
    ],
  });
  const reportSnap = await reportClient.snapshot('thread');
  const reportMsg = reportSnap.messages.find(m => m.id === 'm-report');
  assert.equal(reportMsg?.replyPlacement, 'pending', '时间线仍保持 pending');
  assert.equal(reportMsg?.renderedVisuals, undefined, 'pending 阶段播报不应提前挂载可视化');
  assert.equal(reportSnap.cotRuns?.[0]?.items.some(i => i.messageId === 'm-report'), true, '静止的较长阶段汇报同样统一走原生 CoT');

  // 4. 活跃子代理并存且阶段汇报已 complete=true 时，立刻进入 CoT
  const { client: subClient } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'agy-pt', driver: 'antigravity' }],
    runs: [{ id: 'agy-run', status: 'running', providerThreadId: 'agy-pt' }],
    subagents: [{ id: 'sub-1', threadId: 'thread', childThreadId: 'child-1', status: 'running', createdAt: freshAt, updatedAt: freshAt }],
    messages: [{ id: 'm-sub-report', threadId: 'thread', runId: 'agy-run', role: 'assistant', text: '### 阶段性汇报\n\n- 子代理已派发\n- 关键指标正常', createdAt: freshAt, streaming: false }],
    turnItems: [{ threadId: 'thread', runId: 'agy-run', id: 'item-sub-report', type: 'assistant_message', messageId: 'm-sub-report', status: 'completed', streaming: false, startedAt: freshAt, updatedAt: freshAt, ordinal: 1 }],
  });
  const subSnap = await subClient.snapshot('thread');
  assert.equal(subSnap.cotRuns?.[0]?.items.some(i => i.messageId === 'm-sub-report'), true, '活跃子代理下已落盘的阶段汇报应立刻进入 CoT');
});

test('redacts secrets in Codex reasoning, formats GPT/Codex subagent slugs, and maps claude alias', async t => {
  const { client, requests } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'codex-pt', driver: 'codex' }],
    runs: [{ id: 'codex-run', status: 'running', providerThreadId: 'codex-pt' }],
    turnItems: [{
      threadId: 'thread',
      runId: 'codex-run',
      id: 'codex-reason',
      type: 'reasoning',
      text: `Checking curl with Bearer sk-secret1234567890 and ${token}`,
      streaming: false,
      startedAt: time,
      updatedAt: time,
      ordinal: 1,
    }],
    subagents: [
      {
        id: 'sub-gpt',
        threadId: 'thread',
        origin: 'app_owned',
        title: 'Codex worker',
        driver: 'codex',
        providerInstanceId: 'codex-side',
        status: 'running',
        executedModel: 'gpt-5.3-codex-xhigh',
        startedAt: time,
        updatedAt: time,
      },
    ],
  });
  const snap = await client.snapshot('thread');
  const reasoningItem = snap.cotRuns?.find(run => run.runId === 'codex-run')?.items[0];
  assert.ok(reasoningItem, 'Codex reasoning summary 应保留在 CoT 中');
  assert(!reasoningItem.text?.includes('sk-secret1234567890'), 'Codex reasoning 中的 Bearer 密钥必须脱敏');
  assert(!reasoningItem.text?.includes(token), 'Codex reasoning 中的 T3 token 必须脱敏');
  assert.equal(snap.subagents?.[0]?.model, 'GPT 5.3 Codex (Extra High)', '未命中目录的 GPT/Codex slug 应友好格式化');

  // claude 别名在 create() 时应自动映射到 claudeAgent（进入模型校验而非报 provider 未启用）
  await assert.rejects(
    () => client.create('project', 'new-claude-thread', 'Title', 'claude', 'cmd-claude-alias', 'claude-4'),
    /requested provider has no available model/,
    'claude 别名应解析到已启用的 claudeAgent 实例而非报 provider 未启用',
  );
  // 未知别名仍报 provider 未启用
  await assert.rejects(
    () => client.create('project', 'new-unknown-thread', 'Title', 'unknown-driver', 'cmd-unknown', 'm1'),
    /requested provider is not enabled/,
  );
  void requests;
});

test('holds Claude and Codex WS messages as pending until turn-item arrives and defers Claude/OpenCode final_answer', async t => {
  const { client, requests, push } = await mock(t);
  await client.snapshot('thread');
  await waitFor(() => requests.some(request => request.tag === 'orchestration.subscribeThread'));
  const subId = String(requests.find(request => request.tag === 'orchestration.subscribeThread')?.id);
  const acks = () => requests.filter(frame => frame._tag === 'Ack').length;
  await waitFor(() => acks() >= 2);

  // 1. Claude Code：WS 中 message.created 先于 turn-item.created 到达时，必须保持 pending，不得漏成正式回复卡
  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'snapshot', snapshotSequence: 30, projection: {
      thread: mainThread,
      providerThreads: [{ id: 'pt-claude', driver: 'claudeAgent' }],
      runs: [{ id: 'run-c', status: 'running', ordinal: 1, providerThreadId: 'pt-claude', modelSelection: { instanceId: 'claude-work' } }],
      messages: [],
      turnItems: [],
      visibleTurnItems: [],
    }, hasMoreHistory: false },
  ] });
  await waitFor(() => acks() >= 3);

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 31, event: { type: 'message.created', payload: {
      id: 'c-mid-1', threadId: 'thread', role: 'assistant', text: '目录是空的，我先加载 skill 看看。', streaming: false, runId: 'run-c', createdAt: new Date().toISOString(),
    } } },
  ] });
  await waitFor(() => acks() >= 4);
  let snap = await client.snapshot('thread');
  assert.equal(snap.messages.find(m => m.id === 'c-mid-1')?.replyPlacement, 'pending', 'Claude message.created 先到时必须先标 pending');

  // 随后 turn-item.created 与后续工具到达，顺滑归入 CoT 执行进展
  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 32, event: { type: 'turn-item.created', payload: {
      id: 'item-c-mid-1', threadId: 'thread', runId: 'run-c', type: 'assistant_message', messageId: 'c-mid-1', text: '目录是空的，我先加载 skill 看看。', streaming: false, status: 'completed', ordinal: 1, startedAt: time, updatedAt: time,
    } } },
    { kind: 'event', sequence: 33, event: { type: 'turn-item.created', payload: {
      id: 'item-c-tool-1', threadId: 'thread', runId: 'run-c', type: 'dynamic_tool', toolName: 'Skill', status: 'running', ordinal: 2, startedAt: time, updatedAt: time,
    } } },
  ] });
  await waitFor(() => acks() >= 5);
  snap = await client.snapshot('thread');
  assert.equal(snap.messages.find(m => m.id === 'c-mid-1')?.replyPlacement, 'progress', 'Claude 后续工具出现后应归为 progress');
  assert.equal(snap.cotRuns?.find(r => r.runId === 'run-c')?.items.some(i => i.messageId === 'c-mid-1'), true, 'Claude 阶段进展应进入 CoT');

  // 2. Codex：message.created 先到时同样挂起 pending（防 commentary 泄漏）；turn-item 到达后 commentary 进 CoT，final_answer 实时直出卡片
  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'snapshot', snapshotSequence: 40, projection: {
      thread: mainThread,
      providerThreads: [{ id: 'pt-codex', driver: 'codex' }],
      runs: [{ id: 'run-x', status: 'running', ordinal: 2, providerThreadId: 'pt-codex', modelSelection: { instanceId: 'codex-work' } }],
      messages: [],
      turnItems: [],
      visibleTurnItems: [],
    }, hasMoreHistory: false },
  ] });
  await waitFor(() => acks() >= 6);

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 41, event: { type: 'message.created', payload: {
      id: 'x-commentary', threadId: 'thread', role: 'assistant', text: 'Checking repo state...', streaming: false, runId: 'run-x', createdAt: new Date().toISOString(),
    } } },
  ] });
  await waitFor(() => acks() >= 7);
  snap = await client.snapshot('thread');
  assert.equal(snap.messages.find(m => m.id === 'x-commentary')?.replyPlacement, 'pending', 'Codex message.created 先于 turn-item 到达时必须挂起 pending');

  push({ _tag: 'Chunk', requestId: subId, values: [
    { kind: 'event', sequence: 42, event: { type: 'turn-item.created', payload: {
      id: 'item-x-comm', threadId: 'thread', runId: 'run-x', type: 'assistant_message', phase: 'commentary', messageId: 'x-commentary', text: 'Checking repo state...', streaming: false, status: 'completed', ordinal: 1, startedAt: time, updatedAt: time,
    } } },
    { kind: 'event', sequence: 43, event: { type: 'message.created', payload: {
      id: 'x-final', threadId: 'thread', role: 'assistant', text: 'All tests pass.', streaming: true, runId: 'run-x', createdAt: new Date().toISOString(),
    } } },
    { kind: 'event', sequence: 44, event: { type: 'turn-item.created', payload: {
      id: 'item-x-final', threadId: 'thread', runId: 'run-x', type: 'assistant_message', phase: 'final_answer', messageId: 'x-final', text: 'All tests pass.', streaming: true, status: 'running', ordinal: 2, startedAt: time, updatedAt: time,
    } } },
  ] });
  await waitFor(() => acks() >= 8);
  snap = await client.snapshot('thread');
  assert.equal(snap.messages.find(m => m.id === 'x-commentary')?.replyPlacement, 'progress', 'Codex commentary 应归入 progress');
  assert.equal(snap.messages.find(m => m.id === 'x-final')?.replyPlacement, 'answer', 'Codex 原生 final_answer 保留实时卡片输出');

  // 3. Claude Code 与 OpenCode 中途即使偶发 phase=final_answer（含仅通过 nativeItemRef.driver 识别），也应延后判定并在出现后续工具时归入 progress
  const { client: deferClient } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'pt-oc', driver: 'opencode' }],
    runs: [
      { id: 'run-oc', status: 'running', providerThreadId: 'pt-oc' },
      { id: 'run-cl-ref', status: 'running' },
    ],
    messages: [
      { id: 'oc-wait', threadId: 'thread', runId: 'run-oc', role: 'assistant', text: '正在等待并行调研结果返回。', createdAt: new Date().toISOString(), streaming: false },
      { id: 'cl-mid', threadId: 'thread', runId: 'run-cl-ref', role: 'assistant', text: '先检查配置再继续。', createdAt: new Date().toISOString(), streaming: false },
    ],
    turnItems: [
      { id: 'item-oc-wait', threadId: 'thread', runId: 'run-oc', type: 'assistant_message', phase: 'final_answer', messageId: 'oc-wait', status: 'completed', ordinal: 1, startedAt: time, updatedAt: time },
      { id: 'item-cl-mid', threadId: 'thread', runId: 'run-cl-ref', type: 'assistant_message', phase: 'final_answer', messageId: 'cl-mid', nativeItemRef: { driver: 'claudeAgent', nativeId: 'm1' }, status: 'completed', ordinal: 1, startedAt: time, updatedAt: time },
      { id: 'item-cl-cmd', threadId: 'thread', runId: 'run-cl-ref', type: 'command_execution', input: 'ls', status: 'running', ordinal: 2, startedAt: time, updatedAt: time },
    ],
  });
  const deferSnap = await deferClient.snapshot('thread');
  assert.equal(deferSnap.messages.find(m => m.id === 'oc-wait')?.replyPlacement, 'pending', 'OpenCode 运行中 final_answer 应延后保持 pending');
  assert.equal(deferSnap.messages.find(m => m.id === 'cl-mid')?.replyPlacement, 'progress', 'Claude 运行中 final_answer 后接工具应降级进 CoT progress');
});

test('CoT progress preserves angle brackets inside inline code while escaping prose tags', async t => {
  const { client } = await mock(t, 3000, '0.1.15', {
    providerThreads: [{ id: 'pt-agy', driver: 'antigravity' }],
    runs: [{ id: 'run-cot', status: 'running', providerThreadId: 'pt-agy' }],
    messages: [
      { id: 'm-prog', threadId: 'thread', runId: 'run-cot', role: 'assistant', text: '延迟 `< 1s`，正在检查 `POST /v1/<ref>/rpc` 与 <at id="all">提示</at>。', createdAt: time, streaming: false },
    ],
    turnItems: [
      { id: 'i-prog', threadId: 'thread', runId: 'run-cot', type: 'assistant_message', messageId: 'm-prog', status: 'completed', ordinal: 1, startedAt: time, updatedAt: time },
      { id: 'i-tool', threadId: 'thread', runId: 'run-cot', type: 'command_execution', input: 'npm test', status: 'running', ordinal: 2, startedAt: time, updatedAt: time },
    ],
  });
  const snap = await client.snapshot('thread');
  const progressItem = snap.cotRuns?.find(r => r.runId === 'run-cot')?.items.find(i => i.messageId === 'm-prog');
  assert.equal(
    progressItem?.text,
    '**执行进展**\n延迟 `< 1s`，正在检查 `POST /v1/<ref>/rpc` 与 &lt;at id="all"&gt;提示&lt;/at&gt;。',
    'CoT progress should keep raw < > inside inline code while escaping prose tags',
  );
});
