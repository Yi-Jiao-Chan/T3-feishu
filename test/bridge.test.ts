import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Bridge } from '../src/bridge.js';
import { card } from '../src/cards.js';
import { decodeCardClick } from '../src/feishu.js';
import type { Config } from '../src/config.js';
import { Store, stableId } from '../src/store.js';
import {
  FeishuRateLimitError,
  RetryableCotError,
  UncertainWriteError,
  type Attachment,
  type CardClick,
  type ChatMessage,
  type CotEvent,
  type FeishuPort,
  type Incoming,
  type PendingRequest,
  type PlatformMessage,
  type QueueAction,
  type QueueRun,
  type Submission,
  type Subagent,
  type SubagentActivity,
  type T3Port,
  type Target,
  type ThreadInfo,
  type ThreadSnapshot,
} from '../src/types.js';

const appId = 'cli_example';
const owner = 'ou_owner';
const chat = 'oc_bound';
const oldTimestamp = '2000-01-01T00:00:00.000Z';

function incoming(id: string, text: string, senderId = owner): Incoming {
  return { id, appId, senderId, chatId: chat, isPrivate: true, mentioned: false, text, resources: [] };
}

function message(id: string, role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, text, createdAt: new Date().toISOString(), complete: true, attachments: [], ...extra };
}

function thread(id: string, extra: Partial<ThreadInfo> = {}): ThreadSnapshot {
  return {
    thread: {
      id, projectId: 'project', provider: 'antigravity', title: id,
      cwd: '/workspace', createdAt: oldTimestamp, sideChat: false, archived: false, ...extra,
    },
    messages: [], requests: [], sequence: 0, progress: [],
  };
}

const approval: PendingRequest = {
  id: 'permission-1', runId: 'run-1', kind: 'approval',
  title: '允许运行验证命令吗？', questions: [], decisions: ['accept', 'decline'], raw: {},
};

test('bot allowlist binds identity, group, mention and expiry; commands remain human-only', async t => {
  const f=fixture(t);
  f.bridge.config.feishu.allowedBots=[{openId:'ou_cli_bot',chatId:chat,expiresAt:new Date(Date.now()+60000).toISOString()}];
  const base={...incoming('bot-input','only reply OK','ou_cli_bot'),senderType:'bot' as const,isPrivate:false,mentioned:true};
  await f.bridge.accept({...base,id:'wrong-group',chatId:'oc_other'});
  await f.bridge.accept({...base,id:'wrong-sender',senderId:'ou_other_bot'});
  await f.bridge.accept({...base,id:'no-mention',mentioned:false});
  await f.bridge.accept({...base,id:'private',isPrivate:true});
  await f.bridge.accept({...base,id:'bind-command',text:'/bind another-thread'});
  await f.bridge.accept(base);
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,1);
  assert.equal(f.t3.submissions[0]?.submission.text,'only reply OK');
  await f.bridge.accept({...base,id:'expired-in-queue'});
  f.bridge.config.feishu.allowedBots[0]!.expiresAt='2000-01-01T00:00:00Z';
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,1);
});

type CardNode = {
  tag?: string;
  name?: string;
  initial_option?: string;
  default_value?: string;
  required?: boolean;
  form_action_type?: string;
  placeholder?: { content: string };
  options?: { text: { content: string }; value: string }[];
  behaviors?: { type?: string; default_url?: string; value?: { token?: string } }[];
  elements?: CardNode[];
  columns?: { elements?: CardNode[] }[];
};

function flattenCardNodes(nodes: CardNode[] | undefined): CardNode[] {
  const out: CardNode[] = [];
  for (const node of nodes ?? []) {
    out.push(node);
    if (node.elements) out.push(...flattenCardNodes(node.elements));
    if (node.columns) {
      for (const col of node.columns) out.push(...flattenCardNodes(col.elements));
    }
  }
  return out;
}

function formFields(sent: Sent): CardNode[] {
  const doc = JSON.parse(sent.message.content) as { body: { elements: CardNode[] } };
  const form = doc.body.elements.find(element => element.tag === 'form');
  return flattenCardNodes(form?.elements);
}

function headerSelects(sent: Sent): CardNode[] {
  const doc = JSON.parse(sent.message.content) as { body: { elements: CardNode[] } };
  const outside = doc.body.elements.filter(element => element.tag !== 'form');
  return flattenCardNodes(outside).filter(element => element.tag === 'select_static');
}

function formClick(sent: Sent, id: string, form: Record<string, unknown>, senderId = owner): CardClick {
  const fields = formFields(sent);
  const name = fields.find(element => element.form_action_type === 'submit')!.name;
  return decodeCardClick({
    header: { event_id: id, app_id: appId },
    event: { operator: { open_id: senderId }, context: { open_chat_id: sent.target.chatId, open_message_id: sent.id },
      action: { tag: 'button', name, form_value: form } },
  }, appId)!;
}

function latestCard(feishu: FeishuStub, sent: Sent): Sent {
  const updated = [...feishu.updates].reverse().find(update => update.id === sent.id);
  return updated ? { ...sent, message: updated.message } : sent;
}

function selectClick(sent: Sent, id: string, selectIndex: number, option: string, senderId = owner): CardClick {
  const select = headerSelects(sent)[selectIndex]!;
  const token = select.behaviors?.[0]?.value?.token;
  assert(token, `select #${selectIndex} should have a callback token`);
  return decodeCardClick({
    header: { event_id: id, app_id: appId },
    event: { operator: { open_id: senderId }, context: { open_chat_id: sent.target.chatId, open_message_id: sent.id },
      action: { tag: 'select_static', option, value: { token } } },
  }, appId)!;
}

test('/new posts a picker card; submitting it creates a session bound to the group', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-group','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh'});
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,0,'nothing is created before the card is submitted');
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert(cardSent,'picker card should be sent');
  const [project, workspace, model, runtimeMode, effort] = headerSelects(cardSent);
  const fields = formFields(cardSent);
  const firstInput = fields.find(e => e.name === 'firstInput')!;
  assert.deepEqual(project?.options?.map(o=>o.text.content),['Project']);
  assert.equal(project?.initial_option,'option_0','single project is preselected');
  assert.deepEqual(workspace?.options?.map(o=>o.text.content),['原地干活（项目根目录）']);
  assert.match(String(model?.options?.[0]?.text.content),/^Agy · /);
  assert.equal(model?.initial_option,'option_0','default favorite model is preselected');
  assert.equal(runtimeMode?.initial_option,'option_0','full-access is preselected by default');
  assert.deepEqual(effort?.options?.map(o=>o.text.content),['默认','low','medium','high','xhigh']);
  assert.equal(effort?.initial_option,'option_2','the preselected model default level is preselected');
  assert.equal(firstInput.default_value,undefined,'no default input for a bare /new');
  assert.equal(firstInput.placeholder?.content,'发送给新会话的首轮任务');
  await f.bridge.acceptClick(formClick(cardSent,'new-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'修个Bug'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  assert.equal(f.t3.creations[0]?.project,'project');
  assert.equal(f.t3.creations[0]?.title,'修个Bug','the first input seeds the session title');
  assert.equal(f.t3.creations[0]?.provider,'antigravity');
  assert.equal(f.t3.creations[0]?.model,'gemini-4-neon');
  assert.equal(f.t3.creations[0]?.effort,undefined,'the neutral option leaves the level unset');
  assert.equal(f.t3.creations[0]?.runtimeMode,'full-access','default runtime mode is full-access');
  assert.deepEqual(f.t3.creations[0]?.workspaceStrategy,{type:'root'});
  assert.equal(f.t3.submissions.length,1,'the first input is dispatched to the new session');
  assert.equal(f.t3.submissions[0]?.threadId,f.t3.creations[0]?.threadId);
  assert.equal(f.t3.submissions[0]?.submission.text,'修个Bug');
  assert.ok(f.feishu.updates.some(update=>update.id===cardSent.id&&update.message.content.includes('会话已创建')),
    'the picker form is retired into a read-only confirmation');
  const binding=f.store.target('oc_fresh');
  assert.ok(binding,'group-level binding should exist');
  assert.equal(binding.root_id,'');
  assert.equal(binding.thread_id,f.t3.creations[0]?.threadId);
});

test('/new seeds the title from free text and preselects an explicit project id', async t => {
  const f=fixture(t);
  f.t3.choices.projects.push({id:'project-two',name:'Second'});
  await f.bridge.accept({...incoming('new-explicit','/new project-two 显式标题'),isPrivate:false,mentioned:true,chatId:'oc_fresh3'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  const [project] = headerSelects(cardSent);
  const firstInput = formFields(cardSent).find(e => e.name === 'firstInput')!;
  assert.deepEqual(project?.options?.map(o=>o.text.content),['Project','Second']);
  assert.equal(project?.initial_option,'option_1','explicit project id is preselected');
  assert.equal(firstInput.default_value,'显式标题');
  await f.bridge.acceptClick(formClick(cardSent,'explicit-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'显式标题'}));
  await f.bridge.tick();
  assert.deepEqual(f.t3.creations,[{
    project:'project-two',threadId:f.t3.creations[0]?.threadId,title:'显式标题',provider:'antigravity',
    model:'gemini-4-neon',effort:undefined,runtimeMode:'full-access',workspaceStrategy:{type:'root'},
  }]);
});

test('/new offers every allowed project on the card instead of guessing', async t => {
  const f=fixture(t);
  f.t3.choices.projects.push({id:'project-two',name:'Second'});
  await f.bridge.accept({...incoming('new-ambiguous','/new 随便'),isPrivate:false,mentioned:true,chatId:'oc_fresh4'});
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,0);
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert(cardSent.message.content.includes('Project')&&cardSent.message.content.includes('Second'));
  // Switch to Second via the header project select, then submit the updated card.
  await f.bridge.acceptClick(selectClick(cardSent,'ambiguous-pick',0,'option_1'));
  await f.bridge.tick();
  const updated = latestCard(f.feishu, cardSent);
  await f.bridge.acceptClick(formClick(updated,'ambiguous-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'随便'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations[0]?.project,'project-two');
});

test('a picked reasoning level reaches the created session', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-effort','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh9'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  await f.bridge.acceptClick(formClick(cardSent,'effort-submit',{model:'option_0',runtimeMode:'option_3',effort:'option_4',firstInput:'高强度任务'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations[0]?.effort,'xhigh');
  assert.equal(f.t3.creations[0]?.model,'gemini-4-neon');
  assert.equal(f.t3.creations[0]?.runtimeMode,'approval-required');
});

test('a picker card falls back to provider defaults when no model is favorited', async t => {
  const f=fixture(t);
  f.t3.choices.favorites=[];
  await f.bridge.accept({...incoming('new-fallback','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh5'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert.match(String(headerSelects(cardSent)[2]?.options?.[0]?.text.content),/^Agy · /);
});

test('resubmitting the same picker card reconciles to one session', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-twice','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh6'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  // Keep the pre-submission form: retiring the card removes it from the live message.
  const beforeRetirement={...cardSent,message:{...cardSent.message,content:cardSent.message.content}};
  await f.bridge.acceptClick(formClick(cardSent,'first-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'A'}));
  await f.bridge.tick();
  assert.ok(f.feishu.updates.some(update=>update.id===cardSent.id&&update.message.content.includes('会话已创建')));
  await f.bridge.acceptClick(formClick(beforeRetirement,'second-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'B'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1,'the shared draft ID keeps both submissions on one thread');
  assert.equal(f.store.target('oc_fresh6')?.title,'A','the first submission wins');
});

test('a lost dispatch ACK for the first input retries through the card row', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-retry','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh10'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  f.t3.loseNextSendAck=true;
  await f.bridge.acceptClick(formClick(cardSent,'retry-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'重试任务'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  assert.equal(f.t3.submissions.length,1,'the input reached T3 before the ACK was lost');
  await f.bridge.tick();
  await f.bridge.tick();
  const binding=f.store.target('oc_fresh10');
  assert.ok(binding,'the binding survives the retry');
  assert.equal(f.t3.active.get(binding.thread_id)?.messages.filter(m=>m.text==='重试任务').length,1,
    'the retry reconciles instead of duplicating the first input');
});

test('only the owner may submit the picker card', async t => {
  const f=fixture(t);
  f.bridge.config.feishu.allowedUsers.push('ou_member');
  await f.bridge.accept({...incoming('new-member','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh7'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  await f.bridge.acceptClick(formClick(cardSent,'member-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'x'},'ou_member'));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,0);
});

test('/new in a topic binds an independent session while the group keeps its own', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-topic','/new 话题任务'),isPrivate:false,mentioned:true,rootId:'om_topic'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert(cardSent.target.rootId==='om_topic','picker card lands in the topic');
  await f.bridge.acceptClick(formClick(cardSent,'topic-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_3',firstInput:'话题任务'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  const topicBinding=f.store.target(chat,'om_topic');
  assert.ok(topicBinding,'topic binding should exist');
  assert.equal(topicBinding.thread_id,f.t3.creations[0]?.threadId);
  assert.equal(f.store.target(chat)?.thread_id,'main');
});

test('/new is rejected where the group or topic already has a session', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-bound-group','/new'),isPrivate:false,mentioned:true});
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,0);
  const reply=[...f.feishu.sent.values()].find(sent=>sent.message.content.includes('当前位置已绑定会话'));
  assert.ok(reply,'rejection reply should be sent');
});

test('a posted picker card settles its /new row so later ticks cannot re-reject it', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-settled','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh11'});
  await f.bridge.tick();
  const drafts=[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('新建 T3 会话'));
  assert.equal(drafts.length,1);
  const cardSent=drafts[0]!;
  await f.bridge.acceptClick(formClick(cardSent,'settled-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'任务'}));
  await f.bridge.tick();
  await f.bridge.tick();
  await f.bridge.tick();
  assert.ok(![...f.feishu.sent.values()].some(sent=>sent.message.content.includes('已绑定会话')||sent.message.content.includes('请在未绑定')),
    'settled rows must not produce rejection cards after the click');
  assert.equal(f.t3.creations.length,1);
});

test('a topic group timeline message is its own topic root for /new and replies', async t => {
  const f=fixture(t);
  f.feishu.topicGroups=['oc_topicgroup'];
  // Sending /new on the shared timeline opens a new topic; the message itself
  // is that topic's root, so the session must bind by the message ID.
  await f.bridge.accept({...incoming('om_timeline_root','/new'),isPrivate:false,mentioned:true,chatId:'oc_topicgroup'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert.equal(cardSent.target.rootId,'om_timeline_root','the timeline message itself becomes the topic root');
  assert.ok(cardSent.message.content.includes('话题'),'the card describes a topic binding');
  await f.bridge.acceptClick(formClick(cardSent,'topic-group-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'话题任务'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  assert.equal(f.store.target('oc_topicgroup','om_timeline_root')?.thread_id,f.t3.creations[0]?.threadId);
  assert.equal(f.store.target('oc_topicgroup'),undefined,'the timeline itself stays unbound');
  // A reply inside that topic routes to the same session as the topic root.
  await f.bridge.accept({...incoming('topic-reply','继续'),isPrivate:false,mentioned:true,chatId:'oc_topicgroup',rootId:'om_timeline_root'});
  await f.bridge.tick();
  const sent=f.t3.submissions.find(s=>s.threadId===f.t3.creations[0]?.threadId&&s.submission.text.includes('继续'));
  assert.ok(sent,'the topic reply reaches the session bound to the topic root');
  // A second timeline /new opens another independent topic.
  await f.bridge.accept({...incoming('om_second_root','/new'),isPrivate:false,mentioned:true,chatId:'oc_topicgroup'});
  await f.bridge.tick();
  const secondCard=[...f.feishu.sent.values()].find(sent=>sent.message.content.includes('新建 T3 会话'));
  assert.ok(secondCard&&secondCard!==cardSent,'a fresh card is staged for the new topic');
  assert.equal(secondCard?.target.rootId,'om_second_root');
  assert.equal(f.t3.creations.length,1,'the first topic binding is untouched');
});

test('submitting a stale duplicate card gets an explicit expiry note', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('new-dup','/new'),isPrivate:false,mentioned:true,chatId:'oc_fresh12'});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  const beforeRetirement={...cardSent,message:{...cardSent.message}};
  await f.bridge.acceptClick(formClick(cardSent,'dup-first',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'A'}));
  await f.bridge.tick();
  await f.bridge.acceptClick(formClick(beforeRetirement,'dup-second',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'B'}));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  assert.ok([...f.feishu.sent.values()].some(sent=>sent.message.content.includes('这张卡片已失效')),
    'the stale card gets an explicit note instead of silence');
});

test('a private /new opens a managed group with a jump link button', async t => {
  const f=fixture(t);
  const privateChat='oc_private_chat';
  await f.bridge.accept({...incoming('new-private','/new 放疗问题'),chatId:privateChat});
  await f.bridge.tick();
  const cardSent=findSent(f.feishu,'新建 T3 会话')!;
  assert(cardSent&&cardSent.target.chatId===privateChat,'picker card should be sent in the private chat');
  assert(cardSent.message.content.includes('新建飞书群'),'the card explains the group plan');
  await f.bridge.acceptClick(formClick(cardSent,'private-submit',{model:'option_0',runtimeMode:'option_0',effort:'option_0',firstInput:'放疗问题'}));
  await f.bridge.tick();
  await f.bridge.tick();
  assert.equal(f.t3.creations.length,1);
  assert.equal(f.feishu.createdGroups.length,1,'a managed group is created exactly once');
  const threadId=f.t3.creations[0]!.threadId;
  assert.equal(f.store.binding(threadId)?.chat_id,'oc_group_1','the session binds to the new group');
  assert.equal(f.store.target(privateChat),undefined,'the private chat stays unbound');
  const retired=[...f.feishu.sent.values()].find(sent=>sent.message.content.includes('会话已创建'));
  assert.ok(retired&&retired.target.chatId===privateChat&&retired.message.content.includes('新群'),
    'the private chat gets a pointer to the group');
  const retiredNodes = flattenCardNodes(JSON.parse(retired!.message.content).body.elements);
  const jumpButton = retiredNodes.find(node => node.tag === 'button');
  assert.equal(jumpButton?.behaviors?.[0]?.type, 'open_url', 'confirmation card should have an open_url button');
  assert.equal(
    jumpButton?.behaviors?.[0]?.default_url,
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_group_1',
    'jump button should point to the newly created Feishu group',
  );
  assert.ok(f.t3.submissions.some(s=>s.threadId===threadId&&s.submission.text.includes('放疗问题')),
    'the first input is dispatched');
});

test('/new follows project defaultThreadEnvMode, switches workspace/project dynamically, and launches worktree', async t => {
  const f = fixture(t);
  f.t3.choices.projects = [
    { id: 'proj-local', name: 'LocalRepo' },
    { id: 'proj-wt', name: 'WorktreeRepo', defaultThreadEnvMode: 'worktree' },
  ];
  f.t3.branchesByProject.set('proj-local', [
    { name: 'origin/main', isRemote: true, isDefault: true },
    { name: 'main', isRemote: false, isCurrent: true },
  ]);
  f.t3.branchesByProject.set('proj-wt', [
    { name: 'origin/develop', isRemote: true, isDefault: true },
    { name: 'feat/existing', isRemote: false, isCurrent: true },
  ]);

  await f.bridge.accept({ ...incoming('new-wt-flow', '/new proj-wt 测试分支'), isPrivate: false, mentioned: true, chatId: 'oc_wt_chat' });
  await f.bridge.tick();
  const cardSent = findSent(f.feishu, '新建 T3 会话')!;
  const [, wsSelect1] = headerSelects(cardSent);
  assert.equal(wsSelect1?.initial_option, 'option_1', 'worktree project should default to worktree mode');
  const baseRef1 = formFields(cardSent).find(e => e.name === 'baseRef');
  assert.deepEqual(baseRef1?.options?.map(o => o.text.content), ['origin/develop（默认）', 'feat/existing（当前）']);

  // Switch project to proj-local -> defaults back to root and hides baseRef.
  await f.bridge.acceptClick(selectClick(cardSent, 'switch-proj', 0, 'option_0'));
  await f.bridge.tick();
  const afterProjSwitch = latestCard(f.feishu, cardSent);
  const [projSelect2, wsSelect2] = headerSelects(afterProjSwitch);
  assert.equal(projSelect2?.initial_option, 'option_0');
  assert.equal(wsSelect2?.initial_option, 'option_0', 'project without defaultThreadEnvMode should default to root');
  assert.equal(formFields(afterProjSwitch).find(e => e.name === 'baseRef'), undefined, 'root mode hides baseRef');

  // Switch workspace to worktree on proj-local -> reveals proj-local branches.
  await f.bridge.acceptClick(selectClick(afterProjSwitch, 'switch-ws', 1, 'option_1'));
  await f.bridge.tick();
  const afterWsSwitch = latestCard(f.feishu, cardSent);
  const baseRef3 = formFields(afterWsSwitch).find(e => e.name === 'baseRef');
  assert.deepEqual(baseRef3?.options?.map(o => o.text.content), ['origin/main（默认）', 'main（当前）']);

  // Submit with local branch 'main' and custom branch name 'feat/custom'.
  await f.bridge.acceptClick(formClick(afterWsSwitch, 'wt-submit', {
    baseRef: 'option_1',
    branch: 'feat/custom',
    model: 'option_0',
    runtimeMode: 'option_1',
    effort: 'option_2',
    firstInput: '测试分支',
  }));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length, 1);
  assert.deepEqual(f.t3.creations[0]?.workspaceStrategy, {
    type: 'worktree',
    baseRef: 'main',
    startFromOrigin: false,
    branch: 'feat/custom',
  });
  assert.equal(f.t3.creations[0]?.runtimeMode, 'auto');
  const doneCard = latestCard(f.feishu, cardSent);
  assert.ok(doneCard.message.content.includes('feat/custom'), 'confirmation card should summarize worktree branch');
  assert.ok(doneCard.message.content.includes('自动（Auto）'), 'confirmation card should summarize runtime mode');
});

test('group /new emits native CoT without passing card callback id as origin', async t => {
  const f = fixture(t);
  const cotOrigins: (string | undefined)[] = [];
  f.feishu.createCot = async (_target, origin) => {
    cotOrigins.push(origin);
    if (origin && !/^om_[\w-]+$/.test(origin)) throw new Error('Feishu identifier is invalid');
    return { messageId: 'om_cot_new', cotId: 'cot_new' };
  };
  await f.bridge.accept({ ...incoming('new-cot-group', '/new'), isPrivate: false, mentioned: true, chatId: 'oc_cot_group' });
  await f.bridge.tick();
  const cardSent = findSent(f.feishu, '新建 T3 会话')!;
  await f.bridge.acceptClick(formClick(cardSent, 'cot-submit', { model: 'option_0', runtimeMode: 'option_0', effort: 'option_0', firstInput: '排查告警' }));
  await f.bridge.tick();
  const createdThreadId = f.t3.creations[0]!.threadId;
  const firstMsgId = f.t3.submissions[0]!.submission.messageId;
  const snap = f.t3.active.get(createdThreadId)!;
  snap.cotRuns = [{
    threadId: createdThreadId,
    runId: 'run-first',
    userMessageId: firstMsgId,
    createdAt: new Date().toISOString(),
    status: 'inProgress',
    items: [{ id: 'think-1', kind: 'reasoning', text: '正在排查告警日志', complete: false, timestamp: Date.now() }],
  }];
  await f.bridge.tick();
  assert.equal(cotOrigins.length, 1, 'native CoT should be created for group /new first turn');
  assert.equal(cotOrigins[0], undefined, 'card callback id must never be passed as Feishu origin_message_id');
  assert(f.feishu.cotEvents.length > 0, 'CoT events should flush to the group');
});

test('quoted messages are injected into both /new sessions and existing bound sessions', async t => {
  const f = fixture(t);
  f.feishu.quotedMessages.set('om_alert_card', {
    messageId: 'om_alert_card',
    msgType: 'interactive',
    text: '[warning] 登录保护触发',
    resources: [],
  });
  f.feishu.quotedMessages.set('om_bug_msg', {
    messageId: 'om_bug_msg',
    msgType: 'text',
    text: '报错：connection reset by peer',
    resources: [],
  });

  // 1. Quoting an alert message with /new in an unbound group attaches preview and injects quote even with empty firstInput.
  await f.bridge.accept({
    ...incoming('om_new_quote', '/new'),
    isPrivate: false,
    mentioned: true,
    chatId: 'oc_quote_new',
    rootId: 'om_alert_card',
    parentId: 'om_alert_card',
  });
  await f.bridge.tick();
  const cardSent = findSent(f.feishu, '新建 T3 会话')!;
  assert.ok(cardSent.message.content.includes('已附带引用消息'), 'picker card should display quoted message preview');
  assert.equal(formFields(cardSent).find(e => e.name === 'firstInput')?.required, false, 'firstInput should be optional when a quote is attached');
  await f.bridge.acceptClick(formClick(cardSent, 'quote-submit', { model: 'option_0', runtimeMode: 'option_0', effort: 'option_0', firstInput: '' }));
  await f.bridge.tick();
  assert.equal(f.t3.creations.length, 1);
  assert.equal(f.t3.submissions[0]?.submission.text, '[引用消息]\n[warning] 登录保护触发');

  // 2. Quoting a message in an already-bound group prepends the quoted content before the user's prompt.
  await f.bridge.accept({
    ...incoming('om_reply_quote', '帮我看看这个报错'),
    isPrivate: false,
    mentioned: true,
    chatId: chat,
    rootId: 'om_bug_msg',
    parentId: 'om_bug_msg',
  });
  await f.bridge.tick();
  const boundSub = f.t3.submissions.find(s => s.threadId === 'main');
  assert.equal(boundSub?.submission.text, '[引用消息]\n报错：connection reset by peer\n\n帮我看看这个报错');
});

test('scheduled task auto-discovered thread mirrors its initial prompt card even if message timestamp precedes thread createdAt', async t => {
  const f = fixture(t, { discovery: { enabled: true, projectIds: [], roots: [], providers: [] } });
  const now = Date.now();
  const threadCreatedAt = new Date(now + 1000).toISOString();
  const earlierMsgAt = new Date(now + 500).toISOString();
  const schedSnap = thread('sched-thread', {
    title: '每30分钟同步任务',
    createdAt: threadCreatedAt,
  });
  schedSnap.messages.push(
    message('sched-input-1', 'user', '执行定时同步 master -> feat/eval', { createdAt: earlierMsgAt, inputSource: 'scheduled' }),
  );
  f.t3.active.set('sched-thread', schedSnap);
  await f.bridge.tick();
  await f.bridge.tick();
  const binding = f.store.binding('sched-thread');
  assert.ok(binding, 'scheduled thread should be auto-discovered and bound to a group');
  const mirror = [...f.feishu.sent.values()].find(sent =>
    sent.target.chatId === binding.chat_id && sent.message.content.includes('执行定时同步'));
  assert.ok(mirror, 'initial scheduled prompt should be mirrored into the new Feishu group');
  assert.ok(mirror.message.content.includes('定时任务'), 'scheduled prompt card should display 定时任务 tag');
});

test('unbound guidance mentions /new', async t => {
  const f=fixture(t);
  await f.bridge.accept({...incoming('unbound-hello','你好'),isPrivate:true,chatId:'oc_fresh8'});
  await f.bridge.tick();
  const reply=[...f.feishu.sent.values()].find(sent=>sent.message.content.includes('未绑定 T3 会话'));
  assert.ok(reply,'guidance reply should be sent');
  assert.ok(reply.message.content.includes('/new'),'guidance should mention /new');
});

class T3Stub implements T3Port {
  readonly active = new Map<string, ThreadSnapshot>([['main', thread('main')]]);
  readonly submissions: { threadId: string; submission: Submission }[] = [];
  readonly forks: { parent: string; child: string; commandId: string }[] = [];
  readonly responses: { threadId: string; requestId: string; decision?: string; answers?: Record<string,string[]> }[] = [];
  readonly downloaded: string[] = [];
  readonly creations: {
    project: string;
    threadId: string;
    title: string;
    provider?: string;
    model?: string;
    effort?: string;
    runtimeMode?: import('../src/types.js').RuntimeMode;
    workspaceStrategy?: import('../src/types.js').WorkspaceStrategy;
  }[] = [];
  readonly branchesByProject = new Map<string, import('../src/types.js').ProjectBranch[]>();
  readonly choices: import('../src/types.js').SessionChoices = {
    projects: [{ id: 'project', name: 'Project' }],
    providers: [{
      instanceId: 'antigravity', displayName: 'Agy',
      models: [
        { slug: 'gemini-4-neon', name: 'Gemini 4 Neon', isDefault: true,
          effort: { id: 'thought_level', choices: [{ id: 'low', isDefault: false }, { id: 'medium', isDefault: true }, { id: 'high', isDefault: false }, { id: 'xhigh', isDefault: false }] } },
        { slug: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', isDefault: false },
      ],
    }],
    favorites: [{ provider: 'antigravity', model: 'gemini-4-neon' }],
    defaultSelection: { instanceId: 'antigravity', model: 'gemini-4-neon' },
  };
  loseNextSendAck = false;
  exposeSideChats = false;
  readonly snapshotCalls: string[] = [];
  readonly subagentActivities = new Map<string, SubagentActivity>();
  readonly subagentActivityCalls: { childThreadId: string; settled?: boolean }[] = [];
  listener?: (threadId?: string) => void;

  async connect() {}
  async close() {}
  async info() { return { version: '0.1.15', environmentId: 'one-environment' }; }
  async threads() {
    return [...this.active.values()].map(snapshot => snapshot.thread).filter(value => this.exposeSideChats||!value.sideChat);
  }
  async snapshot(threadId: string) {
    this.snapshotCalls.push(threadId);
    const snapshot = this.active.get(threadId);
    assert(snapshot, `unknown test thread ${threadId}`);
    return structuredClone(snapshot);
  }
  async subagentActivity(childThreadId: string, options?: { settled?: boolean }) {
    this.subagentActivityCalls.push({ childThreadId, settled: options?.settled });
    const activity = this.subagentActivities.get(childThreadId);
    return activity ? structuredClone(activity) : undefined;
  }
  async send(threadId: string, submission: Submission) {
    this.submissions.push({ threadId, submission: structuredClone(submission) });
    const snapshot = this.active.get(threadId);
    assert(snapshot);
    if (!snapshot.messages.some(value => value.id === submission.messageId)) {
      snapshot.messages.push(message(submission.messageId, 'user', submission.text, {
        attachments: submission.attachments,
      }));
    }
    if (this.loseNextSendAck) {
      this.loseNextSendAck = false;
      throw new UncertainWriteError('T3 accepted the input before disconnecting');
    }
  }
  async upload(): Promise<Attachment> { throw new Error('Unexpected T3 upload'); }
  async download(_threadId: string, attachment: Attachment, maxBytes: number) {
    this.downloaded.push(attachment.id);
    if (attachment.sizeBytes > maxBytes) throw new Error('Attachment exceeds size limit');
    return Uint8Array.of(1, 2);
  }
  async stop(_threadId: string, _runId: string, _commandId: string) { throw new Error('Unexpected T3 stop'); }
  async stopSubagent(_threadId: string, _commandId: string) { throw new Error('Unexpected T3 subagent stop'); }
  async queueAction(_threadId: string, _runId: string, _action: QueueAction, _commandId: string) {
    throw new Error('Unexpected T3 queue action');
  }
  async removedQueueRuns(_threadId: string, _runIds: string[]): Promise<QueueRun[]> { return []; }
  async respond(threadId: string, request: PendingRequest, response: { decision?: string; answers?: Record<string,string[]> }) {
    this.responses.push({ threadId, requestId: request.id, ...structuredClone(response) });
    const snapshot = this.active.get(threadId);
    assert(snapshot);
    snapshot.requests = snapshot.requests.filter(value => value.id !== request.id);
    if(request.kind==='question'&&response.answers){
      (snapshot.answeredRequests??=[]).push({id:request.id,questions:structuredClone(request.questions),answers:structuredClone(response.answers)});
    }
    if(request.kind==='approval'&&response.decision){
      (snapshot.resolvedApprovals??=[]).push({id:request.id,title:request.title,decision:response.decision});
    }
  }
  async fork(parent: string, child: string, commandId: string) {
    this.forks.push({ parent, child, commandId });
    if (!this.active.has(child)) this.active.set(child, thread(child, { parentId: parent, sideChat: true }));
  }
  async create(
    project: string,
    threadId: string,
    title: string,
    provider?: string,
    _commandId?: string,
    model?: string,
    effort?: string,
    options?: import('../src/types.js').CreateThreadOptions,
  ) {
    this.creations.push({
      project, threadId, title, provider, model, effort,
      runtimeMode: options?.runtimeMode,
      workspaceStrategy: options?.workspaceStrategy,
    });
    if (!this.active.has(threadId)) this.active.set(threadId, thread(threadId, { title }));
  }
  async listBranches(projectId: string) { return structuredClone(this.branchesByProject.get(projectId) ?? []); }
  async sessionCreationChoices() { return structuredClone(this.choices); }
  onChange(listener: (threadId?: string) => void) { this.listener = listener; return () => { this.listener = undefined; }; }
  fire(threadId?: string) { this.listener?.(threadId); }
}

type Sent = { id: string; target: Target; message: PlatformMessage };
class FeishuStub implements FeishuPort {
  readonly sent = new Map<string, Sent>();
  readonly attempts: { target: Target; message: PlatformMessage; uuid: string }[] = [];
  readonly updates: { id: string; message: PlatformMessage }[] = [];
  readonly createdGroups: string[] = [];
  readonly renamedGroups: {chatId:string;title:string}[] = [];
  readonly cotEvents: CotEvent[] = [];
  readonly reactions: {messageId:string;emoji?:string;removed?:string}[] = [];
  readonly quotedMessages = new Map<string, import('../src/types.js').QuotedMessage>();
  failGroupName?: string;
  loseNextSendAck = false;
  topicGroups: readonly string[] = [];
  onMessage?: (value: Incoming) => Promise<void>;

  async start(onMessage: (value: Incoming) => Promise<void>) { this.onMessage = onMessage; }
  async close() { this.onMessage = undefined; }
  async botId() { return 'ou_bot'; }
  async createGroup(_ownerId: string, title: string) {
    this.createdGroups.push(title);
    if (title === this.failGroupName) throw new Error('This group cannot be created');
    return `oc_group_${this.createdGroups.length}`;
  }
  async renameGroup(chatId:string,title:string) { this.renamedGroups.push({chatId,title}); }
  async createCot(_target?: Target, _origin?: string) { return {messageId:'om_native',cotId:'cot_native'}; }
  async readMessage(messageId: string, _chatId: string) { return structuredClone(this.quotedMessages.get(messageId)); }
  async appendCot(_message: unknown, events: CotEvent[]) { this.cotEvents.push(...events); }
  async completeCot() {}
  async addReaction(messageId:string,emoji:string) {
    this.reactions.push({messageId,emoji});
    return 'reaction_'+this.reactions.length;
  }
  async deleteReaction(messageId:string,reactionId:string) {
    this.reactions.push({messageId,removed:reactionId});
  }
  async findReaction(_messageId:string,_emoji:string):Promise<string|undefined> { return undefined; }
  async send(target: Target, value: PlatformMessage, uuid: string) {
    this.attempts.push({ target, message: value, uuid });
    const existing = this.sent.get(uuid);
    if (existing) return existing.id;
    const id = `om_${this.sent.size + 1}`;
    this.sent.set(uuid, { id, target, message: value });
    if (this.loseNextSendAck) {
      this.loseNextSendAck = false;
      throw new UncertainWriteError('Feishu delivered the card before disconnecting');
    }
    return id;
  }
  async update(id: string, value: PlatformMessage) {
    this.updates.push({ id, message: value });
    const stored = [...this.sent.values()].find(record => record.id === id);
    assert(stored, `cannot PATCH undelivered message ${id}`);
    stored.message = value;
  }
  async download(): Promise<Uint8Array> { throw new Error('Unexpected Feishu download'); }
  async upload(_kind:'image'|'file',_bytes:Uint8Array,_name:string) { return 'mock-resource'; }
  async isOwnerOnlyGroup() { return true; }
  async isTopicGroup(chatId: string) { return this.topicGroups.includes(chatId); }
}

function fixture(testContext: TestContext, overrides: Partial<Config> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 't3-feishu-bridge-'));
  const config: Config = {
    t3: { origin: 'http://localhost', tokenFile: '/mock/t3.token', expectedVersion: '0.1.15' },
    feishu: { appId, secretFile: '/mock/feishu.secret', ownerId: owner, allowedUsers: [owner], domain: 'feishu' },
    discovery: { enabled: false, projectIds: [], roots: [], providers: [] },
    defaults: { provider: 'antigravity', runtimeMode: 'full-access' }, pollMs: 60_000, maxAttachmentBytes: 64,
    stateDirectory: directory,
    ...overrides,
  };
  const t3 = new T3Stub();
  const feishu = new FeishuStub();
  let store = new Store(directory);
  store.bind('main', { chatId: chat }, 'main', oldTimestamp);
  let bridge = new Bridge(structuredClone(config), store, t3, feishu, () => {});
  testContext.after(async () => {
    await bridge.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    t3, feishu,
    get store() { return store; },
    get bridge() { return bridge; },
    async restart(nextConfig = config) {
      await bridge.stop();
      store.close();
      store = new Store(directory);
      bridge = new Bridge(structuredClone(nextConfig), store, t3, feishu, () => {});
    },
  };
}

test('reports an interrupted run and its held queue once in the originating Feishu group',async t=>{
  const f=fixture(t), snap=f.t3.active.get('main')!;
  snap.activeRunId='stop-target';
  snap.cotRuns=[{threadId:'main',runId:'stop-target',status:'inProgress',createdAt:new Date().toISOString(),items:[]}];
  let stopCalls=0;
  f.t3.stop=async (threadId,runId)=>{
    assert.equal(threadId,'main');
    assert.equal(runId,'stop-target');
    stopCalls++;
    snap.activeRunId=undefined;
    snap.cotRuns![0]!.status='interrupted';
    snap.heldQueueCount=1;
  };
  const input=incoming('stop-request','/stop');
  await f.bridge.accept(input);
  await f.bridge.tick();
  await f.restart();
  await f.bridge.accept(input);
  await f.bridge.tick();
  const replies=[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('当前轮已停止。'));
  assert.equal(stopCalls,1);
  assert.equal(replies.length,1);
  assert.equal(replies[0]?.target.chatId,chat);
  assert.match(replies[0]?.message.content??'',/还有 1 条任务暂停在队列中/);
});

test('acknowledges stop submission while the original run remains active',async t=>{
  const f=fixture(t);
  f.t3.active.get('main')!.activeRunId='stop-target';
  f.t3.stop=async()=>{};
  await f.bridge.accept(incoming('async-stop','/stop'));
  await f.bridge.tick();
  const reply=[...f.feishu.sent.values()][0];
  assert.match(reply?.message.content??'',/停止请求已提交/);
});

test('renders and updates one Feishu queue card and sends native steer for its authorized input',async t=>{
  const f=fixture(t);
  const send={...incoming('om_queued_origin','Add this'),isPrivate:false,mentioned:true};
  await f.bridge.accept(send);
  await f.bridge.tick();
  const {messageId}=f.t3.submissions[0]!.submission;
  const snap=f.t3.active.get('main')!;
  snap.activeRunId='active-first';
  snap.steerTargetRunId='active-first';
  snap.queueRuns=[{id:'queued',userMessageId:messageId,status:'queued',position:1,held:false,steerPending:false,freshContext:false}];
  await f.bridge.tick();
  const key=`queue:main:${messageId}`;
  const button=(kind:string)=>{
    const row=f.store.db.prepare('SELECT token FROM actions WHERE request_id=? AND json_extract(payload,\'$.queue.kind\')=? ORDER BY rowid DESC LIMIT 1').get('queued',kind);
    assert(row);
    return String(row.token);
  };
  const click=(id:string,token:string,messageId:string,senderId=owner)=>({id,token,messageId,senderId,appId,chatId:chat});
  const cardId=f.store.deliveredId(key)!;
  assert.equal(typeof cardId,'string');
  assert.deepEqual(f.feishu.reactions,[{messageId:'om_queued_origin',emoji:'OneSecond'}]);
  const stale=button('steer');

  snap.activeRunId='active-second';
  snap.steerTargetRunId='active-second';
  await f.bridge.tick();
  const current=button('steer');
  await f.bridge.acceptClick(click('wrong-card',current,'wrong-message'));
  await f.bridge.acceptClick(click('stale-card',stale,cardId));
  await f.bridge.tick();
  assert.equal(f.store.deliveredId(key),cardId);

  const operations:QueueAction[]=[];
  f.t3.queueAction=async (threadId,runId,action)=>{
    assert.equal(threadId,'main');
    assert.equal(runId,'queued');
    operations.push(action);
    // T3 removes the consumed queue row before exposing the next snapshot.
    snap.queueRuns=[];
    snap.promotedSteers=[{userMessageId:messageId,runId:'active-second',status:'pending'}];
    snap.messages.find(item=>item.id===messageId)!.runId='active-second';
  };
  const input=click('valid-steer',current,cardId);
  await f.bridge.acceptClick(input);
  await f.bridge.tick();
  const delivered=[...f.feishu.sent.values()].find(sent=>sent.id===cardId);
  assert.match(delivered?.message.content??'',/正在追加引导/);
  assert(!delivered?.message.content.includes('callback'));
  await f.restart();
  await f.bridge.acceptClick(input);
  snap.promotedSteers[0]!.status='completed';
  await f.bridge.tick();
  assert.deepEqual(operations,[{kind:'steer',targetRunId:'active-second'}]);
  assert.equal(f.t3.submissions.length,1);
  assert.match(delivered?.message.content??'',/已追加引导/);
  assert(!delivered?.message.content.includes('callback'));
  assert.deepEqual(f.feishu.reactions,[
    {messageId:'om_queued_origin',emoji:'OneSecond'},{messageId:'om_queued_origin',removed:'reaction_1'},
    {messageId:'om_queued_origin',emoji:'OnIt'},
  ]);
  snap.queueRuns=[{id:'active-second',userMessageId:'original',status:'completed',position:0,
    held:false,steerPending:false,freshContext:false}];
  snap.messages.push(message('final-steer-reply','assistant','Final answer',{runId:'active-second'}));
  await f.bridge.tick();
  await f.bridge.tick();
  // 兼容状态卡的纯文本与 text_tag 两种标题渲染，验证终态落卡即可。
  assert.match(delivered?.message.content??'',/已追加引导(?:<\/text_tag>)?\s*(?:<font color='grey'>)?· 已完成/);
  assert.deepEqual(f.feishu.reactions.at(-1),{messageId:'om_queued_origin',emoji:'CheckMark'});
  assert.equal(f.store.deliveredId(key),cardId);
});

test('a held Feishu queue item has continue and removal controls, but cannot steer',async t=>{
  const f=fixture(t);
  await f.bridge.accept(incoming('om_held_input','Wait for stop'));
  await f.bridge.tick();
  const snap=f.t3.active.get('main')!;
  const messageId=f.t3.submissions[0]!.submission.messageId;
  const key=`queue:main:${messageId}`;
  snap.queueRuns=[{id:'held',userMessageId:messageId,
    status:'queued',position:1,held:true,steerPending:false,freshContext:false}];
  await f.bridge.tick();
  const cardId=f.store.deliveredId(key)!;
  const sent=[...f.feishu.sent.values()].find(item=>item.id===cardId);
  assert.match(sent?.message.content??'',/队列已暂停.*继续执行.*移除/);
  assert(!sent?.message.content.includes('追加引导'));
  const start=f.store.db.prepare("SELECT token FROM actions WHERE request_id='held' AND json_extract(payload,'$.queue.kind')='start'").get();
  const operations:QueueAction[]=[];
  f.t3.queueAction=async (_threadId,_runId,action)=>{
    operations.push(action);
    snap.queueRuns![0]!.status='running';
    snap.activeRunId='held';
  };
  await f.bridge.acceptClick({id:'start-held',token:String(start?.token),messageId:cardId,senderId:owner,appId,chatId:chat});
  await f.bridge.tick();
  assert.deepEqual(operations,[{kind:'start'}]);
  assert.equal(f.store.deliveredId(key),cardId);
  assert.match(sent?.message.content??'',/已进入会话/);
});

test('closes the original Feishu card after T3 omits an accepted queue cancellation',async t=>{
  const f=fixture(t);
  const origin='om_remove_origin';
  await f.bridge.accept(incoming(origin,'Remove this queued message'));
  await f.bridge.tick();
  const {messageId}=f.t3.submissions[0]!.submission;
  const snap=f.t3.active.get('main')!;
  const run:QueueRun={id:'queued-remove',userMessageId:messageId,status:'queued',position:1,
    held:false,steerPending:false,freshContext:false};
  snap.queueRuns=[run];
  await f.bridge.tick();
  const cardId=f.store.deliveredId(`queue:main:${messageId}`)!;
  const token=f.store.db.prepare("SELECT token FROM actions WHERE request_id=? AND json_extract(payload,'$.queue.kind')='cancel'")
    .get(run.id)?.token;
  assert.equal(typeof token,'string');
  const sent=f.feishu.sent.size;
  let cancelled=0;
  f.t3.queueAction=async (threadId,runId,action)=>{
    assert.deepEqual([threadId,runId,action],['main',run.id,{kind:'cancel'}]);
    cancelled++;
    snap.queueRuns=[];
    snap.messages=snap.messages.filter(item=>item.id!==messageId);
  };
  let lookups=0;
  f.t3.removedQueueRuns=async (threadId,runIds)=>{
    assert.deepEqual([threadId,runIds],['main',[run.id]]);
    if(++lookups===1)throw new Error('Full detail temporarily unavailable');
    return [{...run,status:'cancelled'}];
  };
  const click={id:'remove-click',token:String(token),messageId:cardId,senderId:owner,appId,chatId:chat};
  await f.bridge.acceptClick(click);
  await f.bridge.tick();
  assert.equal(cancelled,1);
  assert.equal(f.feishu.updates.length,0);
  await f.restart();
  await f.bridge.acceptClick(click);
  await f.bridge.tick();
  await f.bridge.tick();
  assert.equal(cancelled,1);
  assert.equal(lookups,2);
  assert.equal(f.feishu.sent.size,sent);
  assert.equal(f.feishu.updates.length,1);
  assert.equal(f.feishu.updates[0]?.id,cardId);
  assert.match(f.feishu.updates[0]?.message.content??'',/已移除/);
  assert(!f.feishu.updates[0]?.message.content.includes('callback'));
  assert.deepEqual(f.feishu.reactions,[{messageId:origin,emoji:'OneSecond'},{messageId:origin,removed:'reaction_1'}]);
});

test('requeue after an unread steer updates the original card across run IDs and restart',async t=>{
  const f=fixture(t);
  await f.bridge.accept(incoming('om_requeued_input','Read my steering message'));
  await f.bridge.tick();
  const messageId=f.t3.submissions[0]!.submission.messageId;
  const snap=f.t3.active.get('main')!;
  const first={id:'first-queue',userMessageId:messageId,status:'queued',position:1,
    held:false,steerPending:false,freshContext:false};
  snap.activeRunId='running';
  snap.steerTargetRunId='running';
  snap.queueRuns=[first];
  await f.bridge.tick();
  const key=`queue:main:${messageId}`;
  const cardId=f.store.deliveredId(key)!;
  assert.equal(typeof cardId,'string');
  const oldToken=f.store.db.prepare("SELECT token FROM actions WHERE request_id='first-queue' AND json_extract(payload,'$.queue.kind')='steer'").get()?.token;
  assert.equal(typeof oldToken,'string');
  const received=f.feishu.sent.size;
  await f.restart();
  snap.activeRunId=undefined;
  snap.steerTargetRunId=undefined;
  snap.queueRuns=[{...first,id:'requeued',held:true},{...first,status:'cancelled'}];
  snap.promotedSteers=[{userMessageId:messageId,runId:'failed-original',status:'pending'}];
  await f.bridge.tick();
  // T3 can drop the original cancelled run from subsequent snapshots.
  snap.queueRuns=snap.queueRuns.slice(0,1);
  await f.bridge.tick();
  assert.equal(f.store.deliveredId(key),cardId);
  assert.equal(f.feishu.sent.size,received);
  const card=[...f.feishu.sent.values()].find(sent=>sent.id===cardId);
  assert.match(card?.message.content??'',/队列已暂停.*原消息已重新排队.*继续执行/);
  assert(!card?.message.content.includes('追加引导'));
  const obsolete={id:'obsolete-steer',token:String(oldToken),messageId:cardId,senderId:owner,appId,chatId:chat};
  await f.bridge.acceptClick(obsolete);
  await f.bridge.tick();
  const inbox=f.store.db.prepare('SELECT state FROM inbox WHERE kind=? AND json_extract(payload,\'$.id\')=?').get('action',obsolete.id);
  assert.equal(inbox?.state,'ignored');
});

test('explicit commentary streams in CoT once while final answers remain chat messages', async t => {
  const f = fixture(t), snapshot = f.t3.active.get('main')!;
  const startedAt = new Date().toISOString();
  const update = message('update','assistant','Checking the files',{runId:'run',replyPlacement:'progress'});
  const attachment: Attachment = {id:'report',name:'report.txt',mimeType:'text/plain',sizeBytes:1,reference:{}};
  update.attachments.push(attachment);
  snapshot.messages.push(update);
  snapshot.cotRuns = [{
    threadId:'main',runId:'run',createdAt:startedAt,status:'inProgress',
    items:[{id:'progress',messageId:'update',kind:'reasoning',text:update.text,complete:true,timestamp:Date.now()}],
  }];
  await f.bridge.tick();
  assert(f.feishu.cotEvents.some(event=>event.content.includes(update.text)));
  assert(![...f.feishu.sent.values()].some(sent=>sent.message.content.includes(update.text)));
  assert([...f.feishu.sent.values()].some(sent=>sent.message.type==='file'));
  // A provider can promote the same assistant item to the final answer.
  snapshot.cotRuns[0]!.status='completed';
  snapshot.cotRuns[0]!.items=[];
  update.text='Finished checking';
  update.replyPlacement='answer';
  await f.bridge.tick();
  assert([...f.feishu.sent.values()].some(sent=>sent.message.content.includes(update.text)));
  assert(!f.feishu.cotEvents.some(event=>event.content.includes(update.text)));
});

function findSent(feishu: FeishuStub, text: string): Sent | undefined {
  return [...feishu.sent.values()].find(record => record.message.content.includes(text));
}

test('uses the same subagent card and isolates the topic, its queue, approvals and native stop',async t=>{
  const f=fixture(t);
  const now=new Date().toISOString();
  const agent:Subagent={id:'agent-a',childThreadId:'child-a',title:'Delegated review',
    harness:'Claude Code',model:'glm-5.3-flash[1m]',status:'waiting',detail:'Waiting on a background check',
    startedAt:now,updatedAt:now};
  const main=f.t3.active.get('main')!;
  main.subagents=[agent,{...agent,id:'agent-b',childThreadId:'child-b',title:'Sibling review'}];
  const child=thread('child-a',{parentId:'main',subagentParentId:'main',provider:'claudeAgent'});
  const other=thread('child-b',{parentId:'main',subagentParentId:'main',provider:'claudeAgent'});
  child.messages.push(message('child-answer','assistant','Worker started the background check'));
  child.requests=[approval];
  other.requests=[approval];
  f.t3.active.set(child.thread.id,child);
  f.t3.active.set(other.thread.id,other);
  await f.bridge.tick();
  const root=findSent(f.feishu,agent.title)!;
  const siblingRoot=findSent(f.feishu,'Sibling review')!;
  assert.deepEqual(root.target,{chatId:chat,rootId:undefined});
  assert.match(root.message.content,/等待中.*Delegated review/);
  assert.match(root.message.content,/Claude · glm/);
  assert.equal(f.store.binding('child-a')?.root_id,root.id);
  assert.equal(f.store.binding('child-b')?.root_id,siblingRoot.id);
  assert.equal(f.feishu.createdGroups.length,0);
  await f.restart();
  await f.bridge.tick();
  assert.deepEqual(findSent(f.feishu,'Worker started the background check')?.target,{chatId:chat,rootId:root.id});
  const cards=[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes(approval.title));
  const ownApproval=cards.find(sent=>sent.target.rootId===root.id)!;
  const otherApproval=cards.find(sent=>sent.target.rootId===siblingRoot.id)!;
  const click={id:'approval-by-owner',senderId:owner,appId,chatId:chat,messageId:ownApproval.id,token:cardToken(ownApproval)};
  await f.bridge.acceptClick({...click,id:'cross-topic-approval',messageId:otherApproval.id});
  await f.bridge.acceptClick(click);
  const input={...incoming('om_child_followup','New instruction for the worker'),isPrivate:false,rootId:root.id};
  await f.bridge.accept(input);
  await f.bridge.tick();
  assert.deepEqual(f.t3.responses,[{threadId:'child-a',requestId:approval.id,decision:'accept'}]);
  assert.deepEqual(f.t3.submissions.map(call=>call.threadId),['child-a']);
  assert.equal(other.requests.length,1);
  const queued=f.t3.submissions[0]!.submission.messageId;
  child.activeRunId='child-run';
  child.steerTargetRunId=child.activeRunId;
  child.queueRuns=[{id:'child-queued',userMessageId:queued,status:'queued',held:false,position:1,steerPending:false,freshContext:false}];
  await f.bridge.tick();
  const queueCard=findSent(f.feishu,'追加引导')!;
  assert.deepEqual(queueCard.target,{chatId:chat,rootId:root.id});
  const steering:unknown[]=[];
  f.t3.queueAction=async (threadId,runId,action)=>{steering.push({threadId,runId,action});};
  const steerToken=String(f.store.db.prepare("SELECT token FROM actions WHERE request_id='child-queued' AND json_extract(payload,'$.queue.kind')='steer'").get()?.token);
  await f.bridge.acceptClick({...click,id:'child-steer',messageId:queueCard.id,token:steerToken});
  await f.bridge.tick();
  assert.deepEqual(steering,[{threadId:'child-a',runId:'child-queued',action:{kind:'steer',targetRunId:'child-run'}}]);
  delete child.activeRunId;
  const stops:string[]=[];
  f.t3.stopSubagent=async threadId=>{stops.push(threadId);};
  await f.bridge.accept({...input,id:'om_child_stop',text:'/stop'});
  await f.bridge.tick();
  assert.deepEqual(stops,['child-a']);
  agent.status='interrupted';
  agent.completedAt=new Date(Date.parse(now)+60000).toISOString();
  await f.bridge.tick();
  assert.match(root.message.content,/已停止.*1m/);
  assert.equal(f.feishu.updates.filter(update=>update.id===root.id).length,1);
  assert.match(siblingRoot.message.content,/等待中/);
});

test('reacts to a directly started subagent topic input without sending a queue card',async t=>{
  const f=fixture(t);
  const child=thread('child-direct',{parentId:'main',subagentParentId:'main'});
  f.t3.active.set(child.thread.id,child);
  f.store.bind(child.thread.id,{chatId:chat,rootId:'om_child_topic'},'Child',oldTimestamp,'main');
  const input={...incoming('om_direct_child','Any progress?'),isPrivate:false,rootId:'om_child_topic'};
  await f.bridge.accept(input);
  await f.bridge.tick();
  const {messageId}=f.t3.submissions[0]!.submission;
  const run:QueueRun={id:'direct-run',userMessageId:messageId,status:'running',position:0,held:false,steerPending:false,freshContext:false};
  child.queueRuns=[run];
  await f.bridge.tick();
  assert.deepEqual(f.feishu.reactions,[{messageId:input.id,emoji:'OnIt'}]);

  run.status='completed';
  child.messages.push(message('direct-answer','assistant','It finished',{runId:run.id,replyPlacement:'answer'}));
  await f.bridge.tick();
  assert.deepEqual(findSent(f.feishu,'It finished')?.target,{chatId:chat,rootId:input.rootId});
  assert.deepEqual(f.feishu.reactions,[
    {messageId:input.id,emoji:'OnIt'},{messageId:input.id,removed:'reaction_1'},{messageId:input.id,emoji:'CheckMark'},
  ]);
  await f.restart();
  await f.bridge.tick();
  assert.deepEqual(f.feishu.reactions,[
    {messageId:input.id,emoji:'OnIt'},{messageId:input.id,removed:'reaction_1'},{messageId:input.id,emoji:'CheckMark'},
  ]);
  assert.equal(f.store.deliveredId(`queue:${child.thread.id}:${messageId}`),undefined);
});

test('only backfills recent direct reactions when T3 already completed before the first poll',async t=>{
  const f=fixture(t),main=f.t3.active.get('main')!;
  const inputs=[incoming('om_already_finished','Recent'),incoming('om_old_finished','Historical')];
  for(const input of inputs)await f.bridge.accept(input);
  await f.bridge.tick();
  f.store.db.prepare("UPDATE inbox SET created_at=? WHERE json_extract(payload,'$.id')=?").run(oldTimestamp,inputs[1]!.id);
  main.queueRuns=f.t3.submissions.map(({submission},index)=>{
    const id=`fast-run-${index}`;
    main.messages.push(message(`fast-reply-${index}`,'assistant','Fast reply',{runId:id,replyPlacement:'answer'}));
    return {id,userMessageId:submission.messageId,status:'completed',position:0,held:false,steerPending:false,freshContext:false};
  });
  await f.bridge.tick();
  await f.bridge.tick();
  assert.equal(f.feishu.reactions.at(-1)?.emoji,'CheckMark');
  assert(f.feishu.reactions.every(reaction=>reaction.messageId===inputs[0]!.id));
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE key LIKE 'queue:%'").get()?.n,0);
});

test('skips finished historical agents and never forwards an unbound board card to the parent',async t=>{
  const f=fixture(t);
  const now=new Date().toISOString();
  const parent=f.t3.active.get('main')!;
  parent.subagents=[
    {id:'historical',childThreadId:'old-child',title:'Historical agent',status:'completed',updatedAt:oldTimestamp},
    {id:'native',title:'Provider task',status:'running',updatedAt:now},
  ];
  f.feishu.loseNextSendAck=true;
  await f.bridge.tick();
  assert.equal(findSent(f.feishu,'Historical agent'),undefined);
  const board=findSent(f.feishu,'Provider task')!;
  assert.match(board.message.content,/发 \/agents 查看本会话全部子任务/);
  assert(!f.store.deliveredId(`subagent-board:${JSON.parse(f.store.meta('subagentBoards:main')!)[0].boardId}`),
    '丢失回执的发送在重试对账前保持未知状态');
  await f.bridge.accept({...incoming('om_native_topic','This must never reach the parent'),rootId:board.id,isPrivate:false});
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,0);
  assert.equal(findSent(f.feishu,'子任务看板仅同步进度'),undefined,'发送尚未确认时回复先等待对账');
  f.store.db.prepare("UPDATE outbox SET retry_at=0 WHERE key LIKE 'subagent%'").run();
  await f.bridge.tick();
  f.store.db.prepare('UPDATE inbox SET retry_at=0').run();
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,0);
  assert.equal(findSent(f.feishu,'子任务看板仅同步进度')?.target.rootId,board.id);
});

test('pre-upgrade read-only cards keep updating in place while fresh agents use the board',async t=>{
  const f=fixture(t);
  const now=new Date().toISOString();
  const main=f.t3.active.get('main')!;
  const legacyKey=`subagent:${stableId('main','legacy')}`;
  f.store.stage(legacyKey,{chatId:chat},card('子 Agent','Legacy read-only'));
  await f.bridge.flush();
  const legacyId=f.store.deliveredId(legacyKey)!;
  assert.equal(typeof legacyId,'string');
  main.subagents=[
    {id:'legacy',title:'Legacy read-only',status:'running',startedAt:now,updatedAt:now},
    {id:'fresh',title:'Fresh read-only',status:'running',startedAt:now,updatedAt:now},
  ];
  await f.bridge.tick();
  const legacy=[...f.feishu.sent.values()].find(sent=>sent.id===legacyId)!;
  assert.match(legacy.message.content,/仅同步状态/);
  assert.match(legacy.message.content,/运行中/);
  const boards=[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('子任务进度'));
  assert.equal(boards.length,1,'新只读子任务仍聚合到看板卡');
  const stored=JSON.parse(f.store.meta('subagentBoards:main')!) as {agentIds:string[]}[];
  assert.deepEqual(stored[0]?.agentIds,['fresh']);
  await f.bridge.accept({...incoming('om_legacy_reply','进度如何'),isPrivate:false,rootId:legacyId});
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,0);
  assert.equal(findSent(f.feishu,'此子 Agent 的话题仅同步状态')?.target.rootId,legacyId);
});

test('parallel read-only subagents share one board card and a later round opens a new one',async t=>{
  const f=fixture(t);
  const now=new Date().toISOString();
  const main=f.t3.active.get('main')!;
  const agent=(id:string,extra:Partial<Subagent>={}):Subagent=>({
    id,title:`任务 ${id}`,status:'running',detail:'正在执行',startedAt:now,updatedAt:now,...extra});
  main.subagents=[agent('a'),agent('b'),agent('c')];
  await f.bridge.tick();
  const boards=()=>[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('子任务进度'));
  assert.equal(boards().length,1,'同一轮并行派发的只读子任务只发一张看板卡');
  const board=boards()[0]!;
  assert.deepEqual(board.target,{chatId:chat,rootId:undefined});
  assert.match(board.message.content,/已完成 0 \/ 3.*运行中 3/);
  for(const id of ['a','b','c'])assert.match(board.message.content,new RegExp(`任务 ${id}`));
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE key LIKE 'subagent:%'").get()?.n,0);
  const batches=()=>JSON.parse(f.store.meta('subagentBoards:main')!) as {boardId:string;agentIds:string[];active:boolean}[];
  assert.deepEqual(batches()[0]?.agentIds,['a','b','c']);
  assert.equal(batches()[0]?.active,true);

  main.subagents[0]!.status='completed';
  main.subagents[0]!.completedAt=new Date(Date.parse(now)+60000).toISOString();
  await f.bridge.tick();
  assert.equal(f.feishu.updates.filter(update=>update.id===board.id).length,1,'状态变化原地更新同一张看板卡');
  assert.match(board.message.content,/已完成 1 \/ 3.*运行中 2/);
  assert.match(board.message.content,/1m/);

  for(const agent of main.subagents){
    agent.status='completed';
    agent.completedAt=new Date(Date.parse(now)+120000).toISOString();
  }
  await f.bridge.tick();
  assert.match(board.message.content,/已完成 3 \/ 3\*\*/);
  assert.equal(batches()[0]?.active,false);

  // 下一轮新派只读子任务：开启新看板卡，而不是覆盖已结束的旧看板。
  main.activeRunId='round-2';
  main.subagents=[...main.subagents,agent('d',{detail:'下一轮任务'})];
  await f.bridge.tick();
  assert.equal(boards().length,2);
  assert(!board.message.content.includes('任务 d'),'已结束的看板不再追加新子任务');
  assert.match(boards()[1]!.message.content,/已完成 0 \/ 1.*运行中 1/);
  assert.match(boards()[1]!.message.content,/下一轮任务/);
  assert.equal(batches().length,2);
  assert.deepEqual(batches()[1]?.agentIds,['d']);
  assert.equal(batches()[1]?.active,true);
  assert.equal(batches()[0]?.active,false);
  assert.equal(f.store.deliveredId(`subagent-board:${batches()[0]!.boardId}`),board.id);
  assert.equal(f.feishu.updates.filter(update=>update.id===board.id).length,2,'旧看板的最后一次更新是本轮终态');
});

test('an interactive subagent keeps its topic root while read-only peers share the board',async t=>{
  const f=fixture(t);
  const now=new Date().toISOString();
  const main=f.t3.active.get('main')!;
  const interactive:Subagent={id:'agent-live',childThreadId:'child-live',title:'可交互任务',
    status:'running',startedAt:now,updatedAt:now};
  const readOnly=(id:string):Subagent=>({id,title:`只读任务 ${id}`,status:'running',startedAt:now,updatedAt:now});
  main.subagents=[readOnly('r1'),interactive,readOnly('r2')];
  const child=thread('child-live',{parentId:'main',subagentParentId:'main',provider:'claudeAgent'});
  f.t3.active.set('child-live',child);
  await f.bridge.tick();
  const root=findSent(f.feishu,'可交互任务')!;
  assert.deepEqual(root.target,{chatId:chat,rootId:undefined});
  assert.equal(f.store.binding('child-live')?.root_id,root.id,'可交互子任务仍激活独立话题');
  const boards=[...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('子任务进度'));
  assert.equal(boards.length,1);
  assert.match(boards[0]!.message.content,/已完成 0 \/ 2.*运行中 2/);
  assert(!boards[0]!.message.content.includes('可交互任务'));
  const stored=JSON.parse(f.store.meta('subagentBoards:main')!) as {agentIds:string[]}[];
  assert.deepEqual(stored[0]?.agentIds,['r1','r2']);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE key LIKE 'subagent:%'").get()?.n,1);
});

test('queue cards only appear while they still offer controls',async t=>{
  const f=fixture(t);
  await f.bridge.accept(incoming('om_light_queue','Guide the current run'));
  await f.bridge.tick();
  const snap=f.t3.active.get('main')!;
  const messageId=f.t3.submissions[0]!.submission.messageId;
  const key=`queue:main:${messageId}`;
  snap.activeRunId='live-run';
  snap.steerTargetRunId='live-run';
  snap.queueRuns=[{id:'light',userMessageId:messageId,status:'queued',position:1,held:false,steerPending:true,freshContext:false}];
  await f.bridge.tick();
  assert.equal(f.store.deliveredId(key),undefined,'无按钮的 steerPending 排队项不再新建纯状态卡');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE key LIKE 'queue:%'").get()?.n,0);
  assert.deepEqual(f.feishu.reactions,[{messageId:'om_light_queue',emoji:'OneSecond'}]);

  snap.queueRuns![0]!.steerPending=false;
  await f.bridge.tick();
  const cardId=f.store.deliveredId(key)!;
  assert.equal(typeof cardId,'string','有可操作按钮的排队项仍正常建卡');
  const token=f.store.db.prepare("SELECT token FROM actions WHERE request_id='light' AND json_extract(payload,'$.queue.kind')='steer'").get()?.token;
  assert.equal(typeof token,'string');
  const operations:QueueAction[]=[];
  f.t3.queueAction=async (_threadId,_runId,action)=>{operations.push(action);};
  await f.bridge.acceptClick({id:'light-steer',token:String(token),messageId:cardId,senderId:owner,appId,chatId:chat});
  await f.bridge.tick();
  assert.deepEqual(operations,[{kind:'steer',targetRunId:'live-run'}]);

  snap.queueRuns![0]!.steerPending=true;
  await f.bridge.tick();
  const card=[...f.feishu.sent.values()].find(sent=>sent.id===cardId);
  assert.match(card?.message.content??'',/正在追加引导/);
  assert(!card?.message.content.includes('callback'),'已有卡片原地更新并移除旧按钮');
});

function cardToken(sent: Sent): string {
  type Button = { behaviors: { value: { token: string } }[] };
  const value = JSON.parse(sent.message.content) as {
    body: { elements: { columns?: { elements: Button[] }[] }[] };
  };
  const token = value.body.elements.find(element => element.columns)?.columns?.[0]?.elements[0]?.behaviors[0]?.value.token;
  assert(token);
  return token;
}

const questionRequest: PendingRequest = {
  id:'question-1',runId:'run-1',kind:'question',title:'Choose and explain',decisions:[],raw:{},
  questions:[
    {id:'single',text:'Pick one',options:['Alpha','Beta'],multiple:false},
    {id:'multi',text:'Pick several',options:['First, with comma','Second'],multiple:true},
    {id:'open',text:'Explain',options:[],multiple:false},
  ],
};

function questionClick(sent: Sent, id: string, form: Record<string,unknown>): CardClick {
  const doc=JSON.parse(sent.message.content);
  const fields=doc.body.elements.find((element:any)=>element.tag==='form').elements;
  const name=fields.find((element:any)=>element.form_action_type==='submit').name;
  const click=decodeCardClick({
    header:{event_id:id,app_id:appId},
    event:{operator:{open_id:owner},context:{open_chat_id:chat,open_message_id:sent.id},
      action:{tag:'button',name,form_value:form}},
  },appId);
  assert(click);
  return click;
}

test('native single/multi-select form submits intact answers once, including after restart', async t => {
  const app=fixture(t);
  app.t3.active.get('main')!.requests.push(structuredClone(questionRequest));
  await app.bridge.tick();
  const sent=findSent(app.feishu,questionRequest.title)!;
  assert(sent);
  const click=questionClick(sent,'cb_choices',{q0:'option_1',q1:['option_0','option_1'],q2:'  text, with，commas\nand newline  '});
  await app.restart();
  await app.bridge.acceptClick(click);
  await app.bridge.acceptClick(click);
  await app.bridge.tick();
  assert.deepEqual(app.t3.responses,[{
    threadId:'main',requestId:questionRequest.id,
    answers:{single:['Beta'],multi:['First, with comma','Second'],open:['  text, with，commas\nand newline  ']},
  }]);
  assert(app.feishu.updates.some(update=>update.id===sent.id));
  assert(sent.message.content.includes('已回答'));
  assert(sent.message.content.includes('你的回答：Beta'));
  assert(sent.message.content.includes('Pick one'));
  assert(!sent.message.content.includes('form_action_type'));
  await app.restart();
  await app.bridge.tick();
  assert(sent.message.content.includes('你的回答：Beta'));
  await app.bridge.acceptClick({...click,id:'cb_stale_choices'});
  await app.bridge.tick();
  assert.equal(app.t3.responses.length,1,'stale buttons must not resume a different request');
});

test('restores answered questions from T3 history after restart without posting unrelated old questions',async t=>{
  const app=fixture(t);
  const snapshot=app.t3.active.get('main')!;
  snapshot.requests.push(structuredClone(questionRequest));
  await app.bridge.tick();
  const sent=findSent(app.feishu,questionRequest.title)!;assert(sent);
  // Simulate a Mac-side answer while an older bridge closes the original card.
  snapshot.requests=[];
  await app.bridge.tick();
  assert(sent.message.content.includes('请求已结束'));
  snapshot.answeredRequests=[
    {id:questionRequest.id,questions:questionRequest.questions,answers:{single:['Alpha'],multi:['Second'],open:['From Mac']}},
    {id:'unrelated-old-request',questions:questionRequest.questions,answers:{single:['Beta']}},
  ];
  const before=app.feishu.sent.size;
  await app.restart();await app.bridge.tick();
  assert.equal(app.feishu.sent.size,before);
  assert(sent.message.content.includes('Pick one'));
  assert(sent.message.content.includes('你的回答：Alpha'));
  assert(sent.message.content.includes('From Mac'));
  assert(!sent.message.content.includes('form_action_type'));
  assert.equal(app.t3.responses.length,0,'history synchronization never submits an answer');
});

test('approval callbacks retain every supported decision in the original readonly card',async t=>{
  const app=fixture(t),snapshot=app.t3.active.get('main')!;
  for(const [decision,label] of [['accept','允许一次'],['acceptForSession','本会话允许'],['acceptAlways','永久允许'],['decline','拒绝'],['cancel','取消']]){
    const request={...approval,id:`approval-${decision}`,title:'Ran command\n\n命令：pwd',decisions:[decision!]};
    snapshot.requests=[request];await app.bridge.tick();
    const sent=[...app.feishu.sent.values()].find(s=>s.message.content.includes('behaviors')&&s.message.content.includes('pwd'))!;assert(sent);
    const click={id:`click-${decision}`,appId,senderId:owner,chatId:chat,messageId:sent.id,token:cardToken(sent)};
    const before=app.feishu.sent.size;
    await app.bridge.acceptClick(click);await app.bridge.tick();
    assert.equal(app.t3.responses.at(-1)?.decision,decision);
    assert.equal(app.feishu.sent.size,before);
    const doc=JSON.parse(sent.message.content);
    assert.equal(doc.config.width_mode,'default');
    // 兼容状态卡的纯文本与 text_tag 两种标题渲染。
    assert(['审批已处理',"<text_tag color='green'>审批已处理</text_tag>"].includes(doc.body.elements[0].content));
    assert.equal(doc.body.elements[1].content,`Ran command\n\n命令：pwd\n\n你的选择：${label}`);
    assert(doc.body.elements.every((e:{tag:string})=>e.tag==='markdown'));
    const count=app.t3.responses.length;
    await app.bridge.acceptClick({...click,id:`stale-${decision}`});await app.bridge.tick();
    assert.equal(app.t3.responses.length,count);
  }
});

test('restores approvals resolved in T3 after restart without publishing unrelated history',async t=>{
  const app=fixture(t),snapshot=app.t3.active.get('main')!;
  snapshot.requests=[structuredClone(approval)];await app.bridge.tick();
  const sent=findSent(app.feishu,approval.title)!;assert(sent);
  snapshot.requests=[];await app.bridge.tick();
  assert(sent.message.content.includes('请求已结束'));
  snapshot.resolvedApprovals=[
    {id:approval.id,title:'Ran command\n\n命令：pwd',decision:'decline'},
    {id:'unrelated-old-approval',title:'Never broadcast',decision:'accept'},
  ];
  const before=app.feishu.sent.size;
  await app.restart();await app.bridge.tick();
  assert.equal(app.feishu.sent.size,before);
  assert(sent.message.content.includes('你的选择：拒绝'));
  assert(sent.message.content.includes('命令：pwd'));
  assert(!sent.message.content.includes('behaviors'));
  assert.equal(app.t3.responses.length,0,'historical decisions must never be resubmitted');
  const updates=app.feishu.updates.length;
  await app.bridge.tick();assert.equal(app.feishu.updates.length,updates);
});

test('rejects missing, unknown or wrongly shaped select values without consuming the request', async t => {
  const app=fixture(t);
  app.t3.active.get('main')!.requests.push(structuredClone(questionRequest));
  await app.bridge.tick();
  const sent=findSent(app.feishu,questionRequest.title)!;
  assert(sent);
  const valid={q0:'option_0',q1:['option_0'],q2:'explanation'};
  const invalid=[
    {q0:''},{q0:['option_0']},{q0:'Alpha'},{q0:'option_99'},
    {q1:'option_0,option_1'},{q1:[]},{q1:['option_0','option_99']},{q1:[0]},
    {q2:'   '},{q2:['explanation']},
  ];
  for(const [index,change] of invalid.entries()){
    await app.bridge.acceptClick(questionClick(sent,`cb_invalid_${index}`,{...valid,...change}));
    await app.bridge.tick();
  }
  const click=questionClick(sent,'cb_name_binding',valid);
  assert.equal(await app.bridge.acceptClick({...click,id:'cb_unauthorized',senderId:'ou_unknown'}),false);
  await app.bridge.acceptClick({...click,id:'cb_wrong_message',messageId:'om_other'});
  await app.bridge.acceptClick({...click,id:'cb_wrong_chat',chatId:'oc_other'});
  await app.bridge.tick();
  assert.equal(app.t3.responses.length,0);
  assert.equal(app.t3.active.get('main')!.requests.length,1);
});

test('deduplicates redeliveries by event ID and accepts independent equal text', async t => {
  const app = fixture(t);
  await app.bridge.start();
  assert(app.feishu.onMessage);
  await app.feishu.onMessage(incoming('om_1', 'Run the same task'));
  await app.feishu.onMessage(incoming('om_1', 'Run the same task'));
  await app.feishu.onMessage(incoming('om_2', 'Run the same task'));
  await app.bridge.tick();
  await app.feishu.onMessage(incoming('om_1', 'Run the same task'));
  await app.bridge.tick();

  assert.deepEqual(app.t3.submissions.map(call => call.submission.text), ['Run the same task', 'Run the same task']);
  assert.equal(new Set(app.t3.submissions.map(call => call.submission.messageId)).size, 2);
});

test('syncs visible reasoning and provider labels, retaining the same card after completion and restart', async t => {
  const f=fixture(t),s=f.t3.active.get('main')!;
  s.activeRunId='thinking-run';
  s.reasoning=[{id:'thought',runId:s.activeRunId,text:'visible thinking <at>',createdAt:new Date().toISOString(),complete:false}];
  await f.bridge.tick();
  const initial=findSent(f.feishu,'visible thinking &lt;at&gt;');assert(initial);
  assert.equal(JSON.parse(initial.message.content).body.elements[0].expanded,false);
  s.reasoning[0]!.text+=' finished';s.reasoning[0]!.complete=true;s.activeRunId=undefined;
  s.messages.push(message('answer','assistant','finished answer',{providerLabel:'Claude Code'}));
  await f.bridge.tick();
  assert.equal(findSent(f.feishu,'visible thinking &lt;at&gt; finished')?.id,initial.id);
  const answer=findSent(f.feishu,'finished answer');assert(answer?.message.content.includes("<text_tag color='indigo'>Claude</text_tag>"));assert(!answer.message.content.includes('Agy'));
  const count=f.feishu.sent.size;
  await f.restart();await f.bridge.tick();assert.equal(f.feishu.sent.size,count);
});

test('publishes a native CoT lifecycle between its Mac input and final answer without duplicate thinking cards',async t=>{
  const f=fixture(t),s=f.t3.active.get('main')!,now=new Date().toISOString(),order:string[]=[];
  s.reasoning=[{id:'native-thought',runId:'native-run',text:'visible thought',createdAt:now,complete:true}];
  s.messages=[message('mac-input','user','input'),message('native-answer','assistant','native final',{runId:'native-run',providerLabel:'Agy'})];
  s.cotRuns=[{threadId:'main',runId:'native-run',userMessageId:'mac-input',createdAt:now,status:'completed',items:[{id:'native-thought',kind:'reasoning',text:'visible thought',complete:true,timestamp:Date.now()}]}];
  const originalSend=f.feishu.send.bind(f.feishu);
  f.feishu.send=async(target,value,uuid)=>{order.push(value.content.includes('native final')?'answer':'input');return originalSend(target,value,uuid)};
  f.feishu.createCot=async(target,origin)=>{assert.equal(origin,f.store.deliveredId('message:main:mac-input:0'));assert.equal(target.chatId,chat);order.push('create');return{messageId:'om_cot',cotId:'cot_1'}};
  f.feishu.appendCot=async(_message,events)=>{assert(events.some(e=>e.event_type==='REASONING_MESSAGE_CONTENT'));order.push('append')};
  f.feishu.completeCot=async()=>{order.push('complete')};
  await f.bridge.tick();assert.deepEqual(order,['input','create','append','complete','answer']);
  assert(!findSent(f.feishu,'visible thought'));assert.equal(f.store.db.prepare("SELECT state FROM cot_streams").get()?.state,'closed');
  await f.restart();await f.bridge.tick();assert.equal(order.length,5);
});

test('does not replay paginated thinking when completed runs leave the T3 snapshot',async t=>{
  const f=fixture(t),s=f.t3.active.get('main')!,now=new Date().toISOString();
  const delivered={id:'native-history',runId:'closed-run',text:'Already shown in native CoT',createdAt:now,complete:true};
  s.reasoning=[delivered];
  s.cotRuns=[{threadId:'main',runId:'closed-run',createdAt:now,status:'completed',items:[
    {id:delivered.id,kind:'reasoning',text:delivered.text,complete:true,timestamp:Date.parse(now)},
  ]}];
  await f.bridge.tick();
  assert.equal(f.store.db.prepare("SELECT state FROM cot_streams").get()?.state,'closed');
  s.cotRuns=[];
  s.activeRunId='current-run';
  s.reasoning.push(
    {...delivered,id:'older-history',runId:'another-closed-run',text:'Late historical entry'},
    {...delivered,id:'no-run-history',runId:undefined,text:'Unscoped historical entry'},
    {...delivered,id:'current-work',runId:s.activeRunId,text:'Current standalone fallback',complete:false},
  );
  await f.restart();
  await f.bridge.tick();
  assert.deepEqual(f.store.db.prepare("SELECT key FROM outbox WHERE key LIKE 'reasoning:%'").all().map(row=>row.key),
    ['reasoning:main:current-work:0']);
  assert(findSent(f.feishu,'Current standalone fallback'));
});

test('keeps standalone cards suppressed when known CoT progress is paged out or loses its placement',async t=>{
  const f=fixture(t),s=f.t3.active.get('main')!,now=new Date().toISOString();
  const runId='old-progress-run';
  const first=message('first-progress','assistant','Started the tool batch',{runId,replyPlacement:'progress'});
  const second=message('second-progress','assistant','Waiting for the tool batch',{runId,replyPlacement:'progress'});
  s.messages=[first,second];
  s.cotRuns=[{threadId:'main',runId,createdAt:now,status:'completed',items:[first,second].map(m=>({
    id:`item-${m.id}`,kind:'reasoning',messageId:m.id,text:m.text,complete:true,timestamp:Date.parse(now),
  }))}];
  await f.bridge.tick();
  assert.equal(f.store.db.prepare("SELECT state FROM cot_streams").get()?.state,'closed');
  assert(f.feishu.cotEvents.some(event=>event.content.includes(second.text)));
  s.cotRuns=[];
  delete second.replyPlacement;
  await f.restart();
  await f.bridge.tick();
  assert.equal(f.feishu.sent.size,0);

  second.replyPlacement='answer';
  await f.bridge.tick();
  assert.equal(f.feishu.sent.size,1);
  assert(findSent(f.feishu,second.text));
});

test('a pending message folded into CoT still posts its final answer card when the run settles',async t=>{
  const f=fixture(t),snap=f.t3.active.get('main')!;
  const now=new Date().toISOString();
  const runId='pending-run';
  snap.activeRunId=runId;
  snap.subagents=[{id:'agent',title:'Delegated work',status:'running',startedAt:now,updatedAt:now}];
  const trapped=message('trapped','assistant','已完成初步排查，等待子任务返回结论。',{runId,replyPlacement:'pending'});
  snap.messages.push(trapped);
  snap.cotRuns=[{threadId:'main',runId,createdAt:now,status:'inProgress',items:[
    {id:'trapped-item',kind:'reasoning' as const,messageId:'trapped',text:trapped.text,complete:true,timestamp:Date.parse(now)},
  ]}];
  await f.bridge.tick();
  assert(f.feishu.cotEvents.some(event=>event.content.includes('已完成初步排查')));
  assert(!findSent(f.feishu,'已完成初步排查'),'a pending message folded into CoT must not open a chat mirror');

  // The run settles and T3 promotes the pending message to the final answer.
  snap.cotRuns![0]!.status='completed';
  snap.cotRuns![0]!.items=[];
  trapped.replyPlacement='answer';
  await f.bridge.tick();
  const card=findSent(f.feishu,'已完成初步排查');
  assert(card,'the promoted answer must still reach the chat as a reply card');
  assert(card!.message.content.includes("<text_tag color='indigo'>"),'it keeps the reply-card layout instead of a progress card');
});

test('a completed steer closes the current CoT segment and anchors the next one under its Feishu message',async t=>{
  const f=fixture(t),snap=f.t3.active.get('main')!;
  await f.bridge.accept(incoming('om_steer_input','换个方向试试'));
  await f.bridge.tick();
  const steerMessageId=f.t3.submissions[0]!.submission.messageId;
  assert(f.store.isOrigin(steerMessageId),'the steer input keeps its Feishu origin receipt');
  snap.messages.find(value=>value.id===steerMessageId)!.runId='cot-run';
  snap.activeRunId='cot-run';
  const created:{origin?:string}[]=[];
  f.feishu.createCot=async(_target,origin)=>{created.push({origin});return {messageId:`om_cot_${created.length}`,cotId:`cot_${created.length}`};};
  snap.cotRuns=[{threadId:'main',runId:'cot-run',userMessageId:'seed-input',createdAt:new Date().toISOString(),
    status:'inProgress',items:[{id:'segment-one',kind:'reasoning' as const,text:'第一段执行进展',complete:true,timestamp:Date.now()}]}];
  await f.bridge.tick();
  assert.deepEqual(created,[{origin:undefined}],'the first segment opens without a Feishu anchor');

  // The queue input is promoted into a completed steer of the live run.
  snap.promotedSteers=[{userMessageId:steerMessageId,runId:'cot-run',status:'completed'}];
  snap.cotRuns![0]!.items.push({id:'segment-two',kind:'reasoning' as const,text:'第二段执行进展',complete:true,timestamp:Date.now()});
  await f.bridge.tick();
  assert.deepEqual(created.map(entry=>entry.origin),[undefined,'om_steer_input']);
  assert(f.feishu.cotEvents.some(event=>event.content.includes('第二段执行进展')));
  await f.bridge.tick();
  assert.equal(created.length,2,'later ticks keep appending to the steered segment');
});

test('reconciles a committed T3 message after ACK loss and a SQLite reopen', async t => {
  const app = fixture(t);
  const input = incoming('om_lost', 'Do this once');
  app.t3.loseNextSendAck = true;
  await app.bridge.accept(input);
  await app.bridge.tick();
  assert.equal(app.t3.submissions.length, 1);
  assert.equal(app.store.pending(Date.now() + 60_000).length, 1);
  const committed = app.t3.submissions[0]!.submission.messageId;

  await app.restart();
  app.store.db.prepare('UPDATE inbox SET retry_at=0').run();
  await app.bridge.accept(input);
  await app.bridge.tick();
  await app.bridge.tick();

  assert.equal(app.store.pending().length, 0);
  assert.equal(app.t3.submissions.length, 1, 'the committed message is recovered from the authoritative snapshot');
  assert.deepEqual(app.t3.active.get('main')!.messages.map(value => value.id), [committed]);
});

test('rechecks queued messages and card callbacks after a sender is revoked', async t => {
  const revoked = 'ou_previous_member';
  const withMember: Config['feishu'] = {
    appId, secretFile: '/mock/secret', ownerId: owner, allowedUsers: [owner, revoked], domain: 'feishu',
  };
  const app = fixture(t, { feishu: withMember });
  app.t3.active.get('main')!.requests.push(approval);
  await app.bridge.tick();
  const sent = findSent(app.feishu, approval.title);
  assert(sent);
  const token = cardToken(sent);
  await app.bridge.accept(incoming('om_before_revocation', 'Do not execute', revoked));
  const click: CardClick = { id: 'cb_before_revocation', appId, senderId: revoked, chatId: chat, messageId: sent.id, token };
  await app.bridge.acceptClick(click);
  assert.equal(app.store.pending().length, 2);

  await app.restart({ ...app.bridge.config, feishu: { ...withMember, allowedUsers: [owner] } });
  await app.bridge.tick();
  assert.equal(app.t3.submissions.length, 0);
  assert.equal(app.t3.responses.length, 0);

  await app.bridge.acceptClick({ ...click, id: 'cb_owner', senderId: owner });
  await app.bridge.accept(incoming('om_owner', 'Owner may continue'));
  await app.bridge.tick();
  assert.deepEqual(app.t3.responses, [{ threadId: 'main', requestId: approval.id, decision: 'accept' }]);
  assert.deepEqual(app.t3.submissions.map(call => call.submission.text), ['Owner may continue']);
  assert.equal(app.store.pending().length, 0);
});

test('isolates a new thread that fails to create a Feishu group', async t => {
  const app = fixture(t, { discovery: { enabled: true, projectIds: [], roots: [], providers: [] } });
  const newThread = thread('unavailable new group', { createdAt: new Date(Date.now() + 1000).toISOString() });
  newThread.messages.push(message('new-thread-input', 'user', 'Start remote thread'));
  app.t3.active.set(newThread.thread.id, newThread);
  app.feishu.failGroupName = '📌 🤖 '+newThread.thread.title;
  app.t3.active.get('main')!.messages.push(message('existing-reply', 'assistant', 'Existing reply continues'));
  await app.bridge.accept(incoming('om_existing_input', 'Existing group input'));

  await app.bridge.tick();

  assert.deepEqual(app.feishu.createdGroups, [app.feishu.failGroupName]);
  assert.deepEqual(app.t3.submissions.map(call => [call.threadId, call.submission.text]), [['main', 'Existing group input']]);
  assert(findSent(app.feishu, 'Existing reply continues'));
});

test('creates silent managed groups and only renames those groups when the thread is settled or reopened',async t=>{
  const f=fixture(t,{discovery:{enabled:true,projectIds:[],roots:[],providers:[]}});
  const snap=thread('auto',{title:'🤖 New task',createdAt:oldTimestamp,settled:false});
  f.store.setMeta('discoverySince',oldTimestamp);
  snap.messages.push(message('t3-input','user','Hello'));
  f.t3.active.set('auto',snap);
  await f.bridge.tick();
  assert.deepEqual(f.feishu.createdGroups,['📌 🤖 New task']);
  assert.equal(f.feishu.sent.size,1);
  assert.match([...f.feishu.sent.values()][0]!.message.content,/<text_tag color='wathet'>用户消息<\/text_tag>/);
  assert(!f.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get('welcome:auto'));
  snap.thread.settled=true;
  f.t3.active.get('main')!.thread.title='Rename manually bound thread';
  await f.bridge.tick();
  snap.thread.settled=false;
  snap.thread.title='Updated title';
  await f.bridge.tick();
  await f.bridge.tick();
  assert.deepEqual(f.feishu.renamedGroups,[
    {chatId:'oc_group_1',title:'🤖 New task'},
    {chatId:'oc_group_1',title:'📌 🤖 Updated title'},
  ]);
});

test('/allow restricts a real grant to its group and the member can only use their own steer action',async t=>{
  const f=fixture(t), member='ou_member';
  f.store.bind('side',{chatId:chat,rootId:'om_side'},'Side',oldTimestamp);
  f.t3.active.set('side',thread('side'));
  const grant={...incoming('om_grant','/allow'),isPrivate:false,mentioned:true,allowTarget:member};
  await f.bridge.accept({...grant,id:'forged-grant',senderId:member});
  await f.bridge.accept({...grant,id:'private-grant',isPrivate:true});
  await f.bridge.tick();
  assert(!f.store.isAllowedGroupMember(chat,member));
  await f.bridge.accept(grant);
  await f.bridge.accept(grant);
  await f.bridge.tick();
  await f.restart();
  const prompt={...incoming('om_allowed','Please review',member),isPrivate:false,mentioned:true};
  await f.bridge.accept({...prompt,id:'cross-group',chatId:'oc_other'});
  await f.bridge.accept({...prompt,id:'dm',isPrivate:true});
  await f.bridge.accept({...prompt,id:'no-mention',mentioned:false});
  await f.bridge.accept({...prompt,id:'try-stop',text:'/stop'});
  await f.bridge.accept({...prompt,id:'try-allow',text:'/allow',allowTarget:'ou_other'});
  await f.bridge.accept({...prompt,id:'side-prompt',rootId:'om_side'});
  await f.bridge.accept(prompt);
  await f.bridge.tick();
  assert.deepEqual(f.t3.submissions.map(call=>call.threadId),['side','main']);
  assert(!f.store.isAllowedGroupMember(chat,'ou_other'));
  const snap=f.t3.active.get('main')!, messageId=f.t3.submissions[1]!.submission.messageId;
  snap.queueRuns=[{id:'member-queued',userMessageId:messageId,status:'queued',position:1,held:false,steerPending:false,freshContext:false}];
  snap.steerTargetRunId='active';
  snap.requests=[approval];
  await f.bridge.tick();
  const token=(kind:string)=>String(f.store.db.prepare("SELECT token FROM actions WHERE request_id='member-queued' AND json_extract(payload,'$.queue.kind')=?").get(kind)?.token);
  const base={id:'valid-steer',senderId:member,chatId:chat,appId,messageId:f.store.deliveredId(`queue:main:${messageId}`)!};
  assert.equal(await f.bridge.acceptClick({...base,id:'cancel',token:token('cancel')}),false);
  assert.equal(await f.bridge.acceptClick({...base,id:'cross-scope',chatId:'oc_other',token:token('steer')}),false);
  assert.equal(await f.bridge.acceptClick({...base,id:'approve',token:cardToken(findSent(f.feishu,approval.title)!)}),false);
  const calls:QueueAction[]=[];
  f.t3.queueAction=async (_threadId,_runId,action)=>{calls.push(action);};
  assert.equal(await f.bridge.acceptClick({...base,token:token('steer')}),true);
  await f.bridge.tick();
  assert.deepEqual(calls,[{kind:'steer',targetRunId:'active'}]);
});

test('mentions the original Feishu sender once and keeps earlier reply context without notifying on upgrade',async t=>{
  const f=fixture(t);
  const cutoff=new Date().toISOString();
  f.store.setMeta('replyMentionsSince',cutoff);
  await f.bridge.accept(incoming('om_origin','Prompt'));
  await f.bridge.tick();
  const snap=f.t3.active.get('main')!;
  const input=f.t3.submissions[0]!.submission.messageId;
  snap.queueRuns=[{id:'completed',userMessageId:input,status:'completed',position:0,held:false,steerPending:false,freshContext:false}];
  snap.messages.push(
    message('old-reply','assistant','Historic reply',{runId:'completed',createdAt:oldTimestamp}),
    message('new-reply','assistant','New reply',{runId:'completed',createdAt:cutoff,model:'test-model',
      effort:'low',contextWindow:{usedTokens:250,maxTokens:1000}}),
  );
  // The earlier card belongs to another run, so it must not affect this run's mention.
  snap.messages.find(m=>m.id==='old-reply')!.runId='previous';
  snap.queueRuns.push({...snap.queueRuns[0]!,id:'previous'});
  snap.messages.push(message('second-reply','assistant','Another item',{runId:'completed',createdAt:cutoff}));
  await f.bridge.tick();
  const sent=findSent(f.feishu,'New reply')!;
  assert.match(sent.message.content,/<text_tag color='indigo'>[^<]*test-model<\/text_tag> <font color='grey'>Low<\/font>/);
  assert.match(sent.message.content,/250\/1K/);
  assert.match(sent.message.content,/<at id=\\"ou_owner\\"/);
  assert(!findSent(f.feishu,'Historic reply')?.message.content.includes('<at'));
  assert(!findSent(f.feishu,'Another item')?.message.content.includes('<at'));
  // Bounded history can lose both the run and its per-run metadata.
  snap.queueRuns=[];
  const historical=snap.messages.find(m=>m.id==='new-reply')!;
  delete historical.contextWindow;
  delete historical.model;
  delete historical.effort;
  await f.restart();
  await f.bridge.tick();
  assert.match(sent.message.content,/<text_tag color='indigo'>[^<]*test-model<\/text_tag> <font color='grey'>Low<\/font>/);
  assert.match(sent.message.content,/250\/1K/);
  assert.match(sent.message.content,/<at id=\\"ou_owner\\"/);
  assert.equal(f.feishu.updates.length,0);
});

test('mentions the latest steering sender on the final reply when T3 reuses a completed run',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t);
  f.bridge.config.feishu.allowedUsers.push('ou_steering_sender');
  f.store.group('main');
  f.store.groupState('main','created',chat);
  await f.bridge.accept(incoming('om_original_input','Initial prompt'));
  await f.bridge.tick();
  const snap=f.t3.active.get('main')!;
  const run:QueueRun={id:'reopened',userMessageId:f.t3.submissions[0]!.submission.messageId,status:'completed',
    position:0,held:false,steerPending:false,freshContext:false};
  snap.queueRuns=[run];
  snap.messages.push(message('original-result','assistant','Original result',{runId:run.id}));
  await f.bridge.tick();
  const original=findSent(f.feishu,'Original result')!;
  assert(original.message.content.includes('ou_owner'));

  t.mock.timers.tick(1_000);
  run.status='running';
  await f.bridge.accept(incoming('om_steering_input','A follow-up','ou_steering_sender'));
  await f.bridge.tick();
  const inputId=f.t3.submissions[1]!.submission.messageId;
  snap.promotedSteers=[{runId:run.id,userMessageId:inputId,status:'completed'}];
  const interim=message('interim','assistant','An intermediate result',{runId:run.id});
  t.mock.timers.tick(1_000);
  const final=message('steering-final','assistant','Final steering result',{runId:run.id,complete:false});
  snap.messages.push(interim,final);
  await f.bridge.tick();
  const sent=findSent(f.feishu,'Final steering result')!;
  assert(!sent.message.content.includes('<at id='));

  run.status='completed';
  final.complete=true;
  await f.bridge.tick();
  assert(sent.message.content.includes('ou_steering_sender'));
  assert(original.message.content.includes('ou_owner'));
  assert(!findSent(f.feishu,'An intermediate result')!.message.content.includes('<at id='));
  assert.equal(f.feishu.updates.filter(update=>update.id===sent.id).length,1);

  t.mock.timers.tick(1_000);
  snap.messages.push(message('client-steer','user','Prompt from T3 steering',{runId:run.id}));
  snap.promotedSteers.push({runId:run.id,userMessageId:'client-steer',status:'completed'});
  t.mock.timers.tick(1_000);
  snap.messages.push(message('client-final','assistant','Final T3 steering result',{runId:run.id}));
  await f.bridge.tick();
  assert(findSent(f.feishu,'Final T3 steering result')!.message.content.includes('ou_owner'));
  assert(sent.message.content.includes('ou_steering_sender'));

  const updates=f.feishu.updates.length;
  snap.queueRuns=[];
  snap.promotedSteers=[];
  await f.restart();
  await f.bridge.tick();
  assert.equal(f.feishu.updates.length,updates);
});

test('does not add steering mentions to old replies on upgrade',async t=>{
  const f=fixture(t);
  f.store.group('main');
  f.store.groupState('main','created',chat);
  const snapshot=f.t3.active.get('main')!;
  snapshot.queueRuns=[{id:'historic',userMessageId:'start',status:'completed',position:0,
    held:false,steerPending:false,freshContext:false}];
  snapshot.promotedSteers=[{runId:'historic',userMessageId:'old-steer',status:'completed'}];
  snapshot.messages=[
    message('old-steer','user','Old steering input',{runId:'historic',createdAt:oldTimestamp}),
    message('old-result','assistant','Historic steering response',{runId:'historic',createdAt:oldTimestamp}),
  ];
  await f.bridge.tick();
  assert(!findSent(f.feishu,'Historic steering response')!.message.content.includes('<at id='));
});

test('an oversized attachment leaves later text and approvals deliverable', async t => {
  const app = fixture(t);
  const oversized: Attachment = { id: 'large', name: 'large.png', mimeType: 'image/png', sizeBytes: 128, reference: {} };
  const snapshot = app.t3.active.get('main')!;
  snapshot.messages.push(
    message('message-large', 'user', 'Mac pasted large image', { attachments: [oversized] }),
    message('message-later', 'assistant', 'Later output still arrives'),
  );
  snapshot.requests.push(approval);

  await app.bridge.tick();

  assert(findSent(app.feishu, 'Later output still arrives'));
  const sent = findSent(app.feishu, approval.title);
  assert(sent, 'a stale or oversized file must not stall the pending approval card');
  await app.bridge.acceptClick({ id: 'cb_after_large', appId, senderId: owner, chatId: chat, messageId: sent.id, token: cardToken(sent) });
  await app.bridge.tick();
  assert.deepEqual(app.t3.responses, [{ threadId: 'main', requestId: approval.id, decision: 'accept' }]);
});

test('after a Feishu send ACK loss, replays the first body then patches the latest streamed text', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = fixture(t);
  const streamed = message('stream-1', 'assistant', 'Part one', { complete: false });
  const snapshot = app.t3.active.get('main')!;
  snapshot.messages.push(streamed);
  app.feishu.loseNextSendAck = true;
  await app.bridge.tick();
  assert.equal(app.feishu.attempts.length, 1);
  const first = app.feishu.attempts[0]!;
  const firstCard = app.feishu.sent.get(first.uuid);
  assert(firstCard);

  snapshot.messages[0] = { ...streamed, text: 'Part one and part two', complete: true };
  await app.restart();
  t.mock.timers.tick(60_000);
  await app.bridge.tick();
  await app.bridge.tick();

  assert.equal(app.feishu.attempts.length, 2);
  assert.deepEqual(app.feishu.attempts[1], first, 'a duplicate nonce must carry the original POST body');
  assert.equal(app.feishu.sent.size, 1);
  assert.deepEqual(app.feishu.updates.map(update => update.id), [firstCard.id]);
  assert(firstCard.message.content.includes('Part one and part two'));
});

test('recovers a /btw child message with a lost T3 ACK without reforking or reposting', async t => {
  const app = fixture(t);
  app.t3.loseNextSendAck = true;
  const input = incoming('om_side', '/btw What changed in the side task?');
  await app.bridge.accept(input);
  await app.bridge.tick();

  assert.equal(app.t3.forks.length, 1);
  const fork = app.t3.forks[0]!;
  assert.equal(fork.parent, 'main');
  assert.deepEqual(app.t3.submissions.map(call => [call.threadId, call.submission.text]), [[fork.child, 'What changed in the side task?']]);
  const topic = [...app.feishu.sent.values()].find(value => value.message.content.includes('T3 侧聊'));
  assert(topic);
  app.t3.active.get(fork.child)!.messages.push(message('side-reply', 'assistant', 'Side answer only in its topic'));

  await app.restart();
  await app.bridge.accept(input);
  await app.bridge.tick();
  await app.bridge.tick();

  assert.equal(app.store.pending().length, 0);
  assert.equal(app.t3.forks.length, 1);
  assert.equal(app.t3.submissions.length, 1);
  assert.equal([...app.feishu.sent.values()].filter(value => value.message.content.includes('T3 侧聊')).length, 1);
  assert.deepEqual(findSent(app.feishu, 'Side answer only in its topic')?.target, { chatId: chat, rootId: topic.id });
});

test('attaches an existing T3 desktop side chat to its parent group exactly once',async t=>{
  const f=fixture(t),now=new Date().toISOString();
  f.t3.exposeSideChats=true;
  const child=thread('desktop-child',{parentId:'main',sideChat:true,title:'Desktop side question',createdAt:now});
  child.messages=[
    message('desktop-question','user','Question from the T3 composer',{attachments:[
      {id:'side-image',name:'shot.png',mimeType:'image/png',sizeBytes:2,reference:{}},
    ]}),
    message('desktop-answer','assistant','Desktop side answer'),
  ];
  f.t3.active.set(child.thread.id,child);
  const old=thread('old-desktop-side',{parentId:'main',sideChat:true,title:'Old desktop side'});
  old.messages=[message('old-question','user','Historical desktop question',{createdAt:oldTimestamp})];
  f.t3.active.set(old.thread.id,old);
  const unrelated=thread('other-side',{parentId:'unbound-parent',sideChat:true,title:'Unbound desktop side',createdAt:now});
  unrelated.messages=[message('unbound-question','user','Unrelated question')];
  f.t3.active.set(unrelated.thread.id,unrelated);

  f.feishu.loseNextSendAck=true;
  await f.bridge.tick();
  const root=findSent(f.feishu,'Question from the T3 composer')!;
  assert.deepEqual(root.target,{chatId:chat,rootId:undefined});
  assert.equal(f.store.binding(child.thread.id),undefined);
  const reply={...incoming('om_desktop_followup','Follow up on this desktop side chat'),isPrivate:false,rootId:root.id};
  await f.bridge.accept(reply);
  await f.restart();
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length,0,'an uncertain topic must never route to the main session');
  f.store.db.prepare("UPDATE outbox SET retry_at=0 WHERE key LIKE 'desktop-side:%'").run();
  await f.bridge.tick();
  f.store.db.prepare('UPDATE inbox SET retry_at=0').run();
  await f.bridge.tick();
  assert.equal(f.store.binding(child.thread.id)?.root_id,root.id);
  assert.deepEqual(f.t3.submissions.map(call=>call.threadId),[child.thread.id]);
  assert.deepEqual(findSent(f.feishu,'Desktop side answer')?.target,{chatId:chat,rootId:root.id});
  assert.deepEqual([...f.feishu.sent.values()].find(sent=>sent.message.type==='image')?.target,{chatId:chat,rootId:root.id});
  assert.equal([...f.feishu.sent.values()].filter(sent=>sent.message.content.includes('Question from the T3 composer')).length,1);
  assert(!findSent(f.feishu,'Historical desktop question'));
  assert(!findSent(f.feishu,'Unrelated question'));
  assert.equal(f.t3.forks.length,0);
  assert.equal(f.feishu.createdGroups.length,0);
});

test('updates the original streamed preview before delivering an exact Markdown attachment once',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t,{maxAttachmentBytes:200_000});
  const snap=f.t3.active.get('main')!;
  const overflow='## 超长正文\r\n\r\n'+ '超'.repeat(21_000);
  const messages:string[]=[];
  const calls:{bytes:Uint8Array;name:string}[]=[];
  f.feishu.upload=async (kind,bytes,name)=>{
    assert.equal(kind,'file');
    calls.push({bytes,name});
    return 'file_markdown_fixture';
  };
  const patch=f.feishu.update.bind(f.feishu);
  f.feishu.update=async (id,body)=>{messages.push('update');await patch(id,body);};
  const send=f.feishu.send.bind(f.feishu);
  f.feishu.send=async (target,body,uuid)=>{messages.push(body.type);return send(target,body,uuid);};
  const streamed=message('overflow','assistant','## 超长正文',{complete:false});
  snap.messages.push(streamed);
  await f.bridge.tick();
  const first=findSent(f.feishu,'超长正文')!;
  assert(first);
  assert.equal(calls.length,0);
  Object.assign(streamed,{text:overflow,complete:true});
  await f.bridge.tick();
  assert.deepEqual(messages,['interactive','update','file']);
  assert.equal(f.feishu.updates[0]?.id,first.id);
  assert.match(first.message.content,/完整内容请见随后发送的 Markdown 附件/);
  assert.deepEqual(calls,[{bytes:Buffer.from(overflow),name:'T3-完整正文.md'}]);
  const file=[...f.feishu.sent.values()].find(value=>value.message.type==='file')!;
  assert.deepEqual(file.target,first.target);
  assert.equal(JSON.parse(file.message.content).file_key,'file_markdown_fixture');
  await f.restart();
  await f.bridge.tick();
  assert.deepEqual(messages,['interactive','update','file']);
  assert.equal(calls.length,1);
});

test('an oversized individual block still shows a preview when its attachment exceeds the configured limit',async t=>{
  const f=fixture(t);
  f.t3.active.get('main')!.messages.push(message('one-line','assistant','开头 '+ '🙂'.repeat(9_000)));
  await f.bridge.tick();
  const reply=findSent(f.feishu,'开头')!;
  assert.equal([...f.feishu.sent.values()].filter(value=>value.message.type==='file').length,0);
  assert.match(reply.message.content,/完整内容请在 T3 查看/);
  assert.equal(JSON.parse(reply.message.content).body.elements[0].text.tag,'plain_text');
});

test('keeps continuation pages behind the first card while Feishu delivery is uncertain',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t);
  const code=Array.from({length:175},(_,index)=>`// code line ${index} ${'🙂'.repeat(60)}`);
  f.t3.active.get('main')!.messages.push(message('paged','assistant',['```ts',...code,'```'].join('\n')));
  f.feishu.loseNextSendAck=true;
  await f.bridge.tick();
  assert.equal(f.feishu.sent.size,1);
  assert.equal(f.feishu.attempts.length,1);
  t.mock.timers.tick(5_000);
  await f.bridge.tick();
  assert.equal(f.feishu.attempts[0]?.uuid,f.feishu.attempts[1]?.uuid);
  assert.equal(f.feishu.sent.size,2);
  const second=[...f.feishu.sent.values()][1]!;
  assert.match(second.message.content,/code line 174/);
});

test('notify help and personal settings work across bound groups and survive a restart',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T14:00:00Z')});
  const f=fixture(t);
  const member='ou_notify_member', otherChat='oc_other';
  f.store.allowGroupMember(chat,member);
  f.store.bind('other',{chatId:otherChat},'other',oldTimestamp);
  for(const [id,group] of [['main',chat],['other',otherChat]] as const){
    f.store.group(id);
    f.store.groupState(id,'created',group);
  }
  f.t3.active.set('other',thread('other'));
  const ownerCommand=async(id:string,text:string)=>{
    await f.bridge.accept(incoming(id,text));
    await f.bridge.tick();
  };
  function reply(id:string,text:string,threadId:string,inputId=`input-${id}`){
    const snapshot=f.t3.active.get(threadId)!;
    snapshot.queueRuns??=[];
    snapshot.queueRuns.push({id,userMessageId:inputId,status:'completed',completedAt:new Date().toISOString(),
      position:0,held:false,steerPending:false,freshContext:false});
    snapshot.messages.push(message(id,'assistant',text,{runId:id}));
  }
  await ownerCommand('om_notify_help','/help');
  await ownerCommand('om_notify_detail','/help /notify');
  const help=findSent(f.feishu,'查看当前群/话题或全局的 @ 设置')!;
  assert.match(help.message.content,/help notify/);
  const detail=findSent(f.feishu,'暂停到指定未来时间')!;
  for(const subcommand of ['status','on','off','snooze','until','quiet 23:00-08:00','quiet off','reset']){
    assert(detail.message.content.includes('/notify at '+subcommand));
  }
  await ownerCommand('om_notify_off','/notify at off');
  await ownerCommand('om_notify_snooze','/notify at snooze 1h30m');
  await ownerCommand('om_notify_quiet','/notify at quiet 23:00-08:00');
  await f.restart();
  await ownerCommand('om_notify_status','/notify at status');
  const policy=f.store.notificationHistory(owner,Date.now(),Date.now()).at(-1)?.policy;
  assert.equal(policy?.enabled,false);
  assert.equal(policy?.snoozeUntil,Date.now()+90*60_000);
  assert.deepEqual(policy?.quiet,{start:1380,end:480});

  t.mock.timers.tick(1000);
  reply('one-notification','First muted body','main');
  reply('two-notification','Second muted body','other');
  await f.bridge.accept({...incoming('om_member_prompt','Member prompt',member),isPrivate:false,mentioned:true});
  await f.bridge.tick();
  reply('member-notification','Member still gets a mention','main',f.t3.submissions[0]!.submission.messageId);
  await f.bridge.tick();
  const first=findSent(f.feishu,'First muted body')!;
  const second=findSent(f.feishu,'Second muted body')!;
  assert.equal(first.target.chatId,chat);
  assert.equal(second.target.chatId,otherChat);
  assert(!first.message.content.includes('<at id='));
  assert(!second.message.content.includes('<at id='));
  assert(findSent(f.feishu,'Member still gets a mention')!.message.content.includes(member));

  await f.bridge.accept({...incoming('om_member_off','/notify at off',member),isPrivate:false,mentioned:true});
  await f.bridge.accept({...incoming('om_denied_on','/notify at on','ou_stranger'),isPrivate:false,mentioned:true});
  await f.bridge.accept({...incoming('om_wrong_group','/notify at on',member),chatId:otherChat,isPrivate:false,mentioned:true});
  await f.bridge.tick();
  assert.equal(f.store.notificationHistory(member,Date.now(),Date.now(),{chatId:chat}).at(-1)?.policy.enabled,false,'群内 /notify 仅在当前群生效');
  assert.equal(f.store.notificationHistory(member,Date.now(),Date.now()).length,0,'群内 /notify 不得改写全局配置');
  assert.equal(f.store.notificationHistory('ou_stranger',Date.now(),Date.now(),{chatId:chat}).length,0);
  assert.equal(f.store.notificationHistory(owner,Date.now(),Date.now()).at(-1)?.policy.enabled,false);

  await ownerCommand('om_notify_on','/notify at on');
  const restored=f.store.notificationHistory(owner,Date.now(),Date.now()).at(-1)?.policy;
  assert.equal(restored?.enabled,true);
  assert.equal(restored?.snoozeUntil,undefined);
  assert.deepEqual(restored?.quiet,{start:1380,end:480});
  assert(!first.message.content.includes('<at id='));
  assert(!second.message.content.includes('<at id='));
  await ownerCommand('om_notify_until','/notify at until 2026-12-10 08:00');
  await ownerCommand('om_notify_clear','/notify at quiet off');
  assert.deepEqual(f.store.notificationHistory(owner,Date.now(),Date.now()).at(-1)?.policy,{
    enabled:true,timezone:'Asia/Shanghai',snoozeUntil:Date.parse('2026-12-10T00:00Z'),
  });
  await ownerCommand('om_reset','/notify at on');
  reply('new-notification','New body after enabling','other');
  await f.bridge.tick();
  assert(findSent(f.feishu,'New body after enabling')!.message.content.includes(owner));
  assert.equal(f.t3.submissions.length,1);
});

test('a rate-limited reply is delivered without a mention after crossing quiet hours',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T14:59:58Z')});
  const f=fixture(t);
  f.store.group('main');
  f.store.groupState('main','created',chat);
  await f.bridge.accept(incoming('om_quiet_window','/notify at quiet 23:00-08:00'));
  await f.bridge.tick();

  const snap=f.t3.active.get('main')!;
  snap.queueRuns=[{id:'retry',userMessageId:'t3-user',status:'completed',completedAt:new Date().toISOString(),
    position:0,held:false,steerPending:false,freshContext:false}];
  snap.messages.push(message('retry-reply','assistant','A limited reply body',{runId:'retry'}));
  const send=f.feishu.send.bind(f.feishu);
  let rejected=false;
  f.feishu.send=async (target,body,uuid)=>{
    if(!rejected&&body.content.includes('A limited reply body')){
      assert(body.content.includes('<at id='));
      rejected=true;
      throw new FeishuRateLimitError('rate limited');
    }
    return send(target,body,uuid);
  };
  await f.bridge.tick();
  assert(rejected);
  assert(!findSent(f.feishu,'A limited reply body'));
  t.mock.timers.tick(Date.parse('2026-12-10T00:01Z')-Date.now());
  await f.restart();
  await f.bridge.tick();
  assert(!findSent(f.feishu,'A limited reply body')!.message.content.includes('<at id='));
});

test('recovers a final reply waiting for a hidden input and anchors CoT to its side-chat handoff',async t=>{
  const f=fixture(t),snap=f.t3.active.get('main')!;
  const now=new Date().toISOString();
  const doc={threadId:'main',runId:'side-run',userMessageId:'hidden-resume',createdAt:now,status:'completed' as const,items:[]};
  snap.cotRuns=[doc];
  const order:string[]=[];
  const send=f.feishu.send.bind(f.feishu);
  f.feishu.send=async (target,body,uuid)=>{
    order.push(body.content.includes('Handoff content')?'handoff':'answer');
    return send(target,body,uuid);
  };
  f.feishu.createCot=async (_target,origin)=>{
    assert.equal(origin,f.store.deliveredId('message:main:handoff:0'));
    assert(origin);
    order.push('cot');
    return {messageId:'om_side_progress',cotId:'cot_side_progress'};
  };
  f.feishu.completeCot=async ()=>{order.push('complete');};
  // This represents a persisted ready stream from the previous bridge.
  await f.bridge.tick();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams').get()?.state,'ready');
  snap.messages.push(
    message('handoff','user','Handoff content',{runId:doc.runId,sideChatHandoff:true}),
    message('side-result','assistant','Final side result',{runId:doc.runId}),
  );
  await f.restart();
  await f.bridge.tick();
  assert.deepEqual(order,['handoff','cot','complete','answer']);
  assert.match(findSent(f.feishu,'Handoff content')!.message.content,/<text_tag color='purple'>侧聊回传<\/text_tag>/);
  assert.equal(f.t3.submissions.length,0);
  await f.bridge.tick();
  assert.equal(order.length,4);
});

test('a reply reaches the group when T3 never exposes the input used by native CoT',async t=>{
  const f=fixture(t),snap=f.t3.active.get('main')!;
  const now=new Date().toISOString();
  snap.cotRuns=[{threadId:'main',runId:'headless-run',userMessageId:'server-seed',createdAt:now,status:'completed',items:[]}];
  snap.messages.push(message('headless-result','assistant','Visible result with no anchor',{runId:'headless-run'}));
  let creates=0;
  f.feishu.createCot=async (target,origin)=>{
    assert.deepEqual(target,{chatId:chat,rootId:undefined});
    assert.equal(origin,undefined);
    creates++;
    return {messageId:'om_unanchored',cotId:'cot_unanchored'};
  };
  await f.bridge.tick();
  assert.equal(creates,1);
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams').get()?.state,'closed');
  assert(findSent(f.feishu,'Visible result with no anchor'));
});

test('waits briefly for a pending CoT input without blocking the final reply indefinitely',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),snap=f.t3.active.get('main')!;
  const runId='late-anchor';
  snap.cotRuns=[{threadId:'main',runId,userMessageId:'pending-input',createdAt:new Date().toISOString(),status:'completed',items:[]}];
  snap.messages.push(message('pending-input','user','An undeliverable anchor',{runId}),
    message('anchored-result','assistant','A result after the anchor timeout',{runId}));
  const send=f.feishu.send.bind(f.feishu);
  f.feishu.send=async (target,body,uuid)=>{
    if(body.content.includes('An undeliverable anchor'))throw new FeishuRateLimitError('limited');
    return send(target,body,uuid);
  };
  let cotCreates=0;
  f.feishu.createCot=async (_target,origin)=>{
    assert.equal(origin,undefined);
    cotCreates++;
    return {messageId:'om_late_progress',cotId:'cot_late_progress'};
  };
  await f.bridge.tick();
  assert.equal(cotCreates,0);
  assert(!findSent(f.feishu,'A result after the anchor timeout'));
  t.mock.timers.tick(30_001);
  await f.bridge.tick();
  assert.equal(cotCreates,1);
  assert(findSent(f.feishu,'A result after the anchor timeout'));
});

test('publishes visible replies between T3 steering messages while CoT is still running',async t=>{
  const f=fixture(t),snap=f.t3.active.get('main')!;
  const runId='steering-timeline';
  const doc={threadId:'main',runId,userMessageId:'timeline-input',createdAt:new Date().toISOString(),
    status:'inProgress' as 'inProgress'|'completed',items:[
      {id:'progress-timeline',kind:'reasoning' as const,messageId:'interim-timeline',text:'Work details',
        complete:true,timestamp:Date.now()},
    ]};
  snap.cotRuns=[doc];
  snap.messages.push(
    message('timeline-input','user','Start timeline',{runId}),
    message('interim-timeline','assistant','Folded progress only',{runId,replyPlacement:'progress'}),
    message('timeline-first','assistant','Visible first reply',{runId,replyPlacement:'answer'}),
  );
  await f.bridge.tick();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams').get()?.state,'active');
  assert(findSent(f.feishu,'Visible first reply'));
  assert(!findSent(f.feishu,'Folded progress only'));
  assert(f.feishu.cotEvents.some(event=>event.content.includes('Work details')));

  // Steering makes T3 reinterpret the already folded message as a possible
  // answer. The bridge must keep it in CoT across a restart and another steer.
  snap.messages.find(value=>value.id==='interim-timeline')!.replyPlacement='boundary-answer';
  doc.items=[];
  await f.restart();
  snap.messages.push(message('timeline-steer','user','Later steering input',{runId}));
  await f.bridge.tick();
  await f.bridge.tick();
  assert(!findSent(f.feishu,'Folded progress only'));
  snap.messages.push(
    message('timeline-pending','assistant','A reply awaiting classification',{runId,replyPlacement:'pending'}),
    message('timeline-second','assistant','Visible second reply',{runId,replyPlacement:'boundary-answer'}),
  );
  await f.bridge.tick();
  assert.equal(f.store.db.prepare('SELECT state FROM cot_streams').get()?.state,'active');
  assert(findSent(f.feishu,'Visible second reply'));
  assert(!findSent(f.feishu,'A reply awaiting classification'));
  const order=[...f.feishu.sent.values()].map(x=>{
    const body=x.message.content;
    return ['Start timeline','Visible first reply','Later steering input','Visible second reply'].find(label=>body.includes(label));
  });
  assert.deepEqual(order,['Start timeline','Visible first reply','Later steering input','Visible second reply']);
  doc.status='completed';
  await f.bridge.tick();
  assert.equal(f.feishu.sent.size,4);
});

// 事件驱动的 drain 由微任务驱动；setImmediate 每轮让出事件循环，
// 足以让若干轮增量同步和投递全部落定。
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
};

test('a T3 thread change wakes an incremental sync of only that thread', async t => {
  const f = fixture(t);
  f.store.bind('idle', { chatId: 'oc_idle' }, 'idle', oldTimestamp);
  f.t3.active.set('idle', thread('idle'));
  await f.bridge.start();
  assert.equal(f.t3.snapshotCalls.filter(id => id === 'main').length, 1, '首次全量对每个绑定各拉取一次 snapshot');
  assert.equal(f.t3.snapshotCalls.filter(id => id === 'idle').length, 1);
  f.t3.snapshotCalls.length = 0;
  f.t3.active.get('main')!.messages.push(message('incremental-answer', 'assistant', '增量回复'));
  f.t3.fire('main');
  await settle();
  assert.deepEqual(f.t3.snapshotCalls, ['main'], '增量唤醒只拉取变更会话的 snapshot，不再扫描空闲绑定');
  assert(findSent(f.feishu, '增量回复'), '增量轮次完成同步并投递新回复');
});

test('an accepted Feishu message submits to T3 immediately without waiting for the poll timer', async t => {
  // Mock 掉 setInterval：pollMs 定时器在测试内永远不触发。
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t);
  await f.bridge.start();
  assert(f.feishu.onMessage);
  await f.feishu.onMessage(incoming('om_instant', '立刻提交的任务'));
  await settle();
  assert.deepEqual(f.t3.submissions.map(call => call.submission.text), ['立刻提交的任务'],
    'accept 即唤醒消费并提交到 T3，无需等待 pollMs 定时器');
});

test('a full tick skips snapshots for archived threads and their subagent bindings', async t => {
  const f = fixture(t);
  f.t3.active.set('archived-old', thread('archived-old', { archived: true }));
  f.t3.active.set('child-of-archived', thread('child-of-archived', { parentId: 'archived-old', subagentParentId: 'archived-old' }));
  f.t3.active.set('live-thread', thread('live-thread'));
  f.store.bind('archived-old', { chatId: 'oc_old' }, 'old', oldTimestamp);
  f.store.bind('child-of-archived', { chatId: 'oc_old', rootId: 'om_old_topic' }, 'child', oldTimestamp, 'archived-old');
  f.store.bind('live-thread', { chatId: 'oc_live' }, 'live', oldTimestamp);
  await f.bridge.tick();
  assert.deepEqual([...f.t3.snapshotCalls].sort(), ['live-thread', 'main'],
    '已归档会话及其子任务绑定被跳过，不再发起 snapshot 请求');
});

test('a completed unchanged message skips repeat pagination work on later rounds', async t => {
  const f = fixture(t);
  f.t3.active.get('main')!.messages.push(message('stable-answer', 'assistant', '稳定的已完成回复'));
  // 首轮建立镜像；次轮镜像已存在，计算签名并写入缓存。
  await f.bridge.tick();
  assert(findSent(f.feishu, '稳定的已完成回复'));
  await f.bridge.tick();
  const bridge = f.bridge as unknown as { stageBody: (...args: unknown[]) => Promise<void> };
  const original = bridge.stageBody.bind(f.bridge);
  let stageCalls = 0;
  bridge.stageBody = async (...args: unknown[]) => { stageCalls++; return original(...args); };
  await f.bridge.tick();
  assert.equal(stageCalls, 0, '内容和 footer 未变时不重复执行 stageBody 分页计算');
  f.t3.active.get('main')!.messages[0]!.text = '内容更新后的回复';
  await f.bridge.tick();
  assert.equal(stageCalls, 1, '内容变化时重新分页并刷新卡片');
  assert(findSent(f.feishu, '内容更新后的回复'));
});

test('newly activated subagent topics sync their CoT immediately without waiting for full poll', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t);
  await f.bridge.start();
  const now = new Date().toISOString();
  const child = thread('child-instant', { parentId: 'main', subagentParentId: 'main', provider: 'claudeAgent' });
  child.cotRuns = [{
    threadId: 'child-instant',
    runId: 'child-run-1',
    createdAt: now,
    status: 'inProgress',
    items: [{ id: 'r1', kind: 'reasoning', text: '子任务实时思考', complete: false, timestamp: Date.now() }],
  }];
  f.t3.active.set('child-instant', child);
  f.t3.active.get('main')!.subagents = [{
    id: 'agent-instant',
    childThreadId: 'child-instant',
    title: '即时同步子任务',
    status: 'running',
    startedAt: now,
    updatedAt: now,
  }];
  const createdTargets: Array<{ chatId: string; rootId?: string }> = [];
  f.feishu.createCot = async (target) => {
    createdTargets.push(target);
    return { messageId: 'om_child_cot', cotId: 'cot_child_1' };
  };
  f.t3.fire('main');
  await settle();
  const root = findSent(f.feishu, '即时同步子任务');
  assert(root, '主群发出子任务卡片');
  assert.equal(f.store.binding('child-instant')?.root_id, root.id);
  assert(createdTargets.some(target => target.rootId === root.id), '子任务话题无需等待全量轮询即刻创建 CoT');
  assert(f.feishu.cotEvents.some(event => event.content.includes('子任务实时思考')));
  await f.bridge.stop();
});

test('notifies owner once via direct message on protocol mismatch and sends recovery when reconnected', async t => {
  const f = fixture(t);
  const directMessages: Array<{ openId: string; message: PlatformMessage; uuid: string }> = [];
  f.feishu.sendDirect = async (openId, msg, uuid) => {
    directMessages.push({ openId, message: msg, uuid });
    return `om_dm_${directMessages.length}`;
  };
  f.t3.info = async () => {
    throw new Error('T3 environment: expected orchestration protocol 2 (got protocol 3, server 0.2.0)');
  };

  await assert.rejects(() => f.bridge.start(), /expected orchestration protocol 2/);
  assert.equal(directMessages.length, 1);
  assert.equal(directMessages[0]?.openId, owner);
  assert(directMessages[0]?.message.content.includes('T3 连接异常'));
  assert(directMessages[0]?.message.content.includes('got protocol 3'));

  // 模拟 systemd 重启后再次失败：同一故障不重复刷屏。
  await assert.rejects(() => f.bridge.start(), /expected orchestration protocol 2/);
  assert.equal(directMessages.length, 1);

  // 恢复兼容后重新启动成功：发送恢复通知并清除故障指纹。
  f.t3.info = async () => ({ version: '0.2.0', environmentId: 'one-environment' });
  await f.bridge.start();
  await f.bridge.stop();
  assert.equal(directMessages.length, 2);
  assert(directMessages[1]?.message.content.includes('T3 连接已恢复'));
  assert.equal(f.store.meta('startupAlertFingerprint'), '');
});

test('embeds mirrored image attachments in the message card and sends file attachments in its reply thread', async t => {
  const f = fixture(t);
  f.t3.active.get('main')!.messages.push(message('msg-mixed', 'user', '帮忙看下这张图和日志', {
    attachments: [
      { id: 'img-1', name: 'screen.png', mimeType: 'image/png', sizeBytes: 16, reference: {} },
      { id: 'file-1', name: 'debug.log', mimeType: 'text/plain', sizeBytes: 32, reference: {} },
    ],
  }));

  await f.bridge.tick();

  const cardMsg = findSent(f.feishu, '帮忙看下这张图和日志');
  assert(cardMsg, '用户消息卡片应已发出');
  assert.deepEqual(cardMsg.target, { chatId: chat, rootId: undefined });
  const doc = JSON.parse(cardMsg.message.content);
  const imgNode = doc.body.elements.find((el: any) => el.tag === 'img');
  assert(imgNode, '图片应直接内嵌在卡片中');
  assert.equal(imgNode.preview, true);
  assert(doc.body.elements.some((el: any) => el.tag === 'markdown' && String(el.content).includes('附件（见回复话题）：debug.log')));

  const sentList = [...f.feishu.sent.values()];
  assert.equal(sentList.filter(s => s.message.type === 'image').length, 0, '不应再发送独立的图片消息');
  const fileMsg = sentList.find(s => s.message.type === 'file');
  assert(fileMsg, '非图片文件应作为独立文件消息发出');
  assert.deepEqual(fileMsg.target, { chatId: chat, rootId: cardMsg.id }, '非图片文件应回复到该用户消息卡片的话题中');
});

test('/help prints T3 slash commands separately for bound and unbound chats', async t => {
  const f = fixture(t);
  f.t3.choices = {
    projects: [{ id: 'proj', name: 'project' }],
    providers: [
      {
        instanceId: 'antigravity',
        displayName: 'Antigravity',
        models: [{ slug: 'gemini-4', name: 'Gemini 4', isDefault: true }],
        slashCommands: [
          { name: 'goal', description: 'Run until the specified goal is completely finished.' },
          { name: 'compact', description: 'Compact the conversation now.', input: undefined } as any,
          { name: 'help', description: 'Should be filtered because bridge handles /help' },
          ...Array.from({ length: 12 }, (_, i) => ({
            name: `skill-${i + 1}`,
            description: 'A long skill trigger description '.repeat(6),
          })),
        ],
      },
      {
        instanceId: 'claudeAgent',
        displayName: 'Claude',
        models: [{ slug: 'claude-4', name: 'Claude 4', isDefault: true }],
        slashCommands: [{ name: 'compact', description: 'Summarize the conversation', hint: '<instructions>' }],
      },
    ],
    favorites: [],
  };

  // 已绑定会话（默认 provider 为 antigravity）：无胶囊 + 双表格 + 折叠技能面板
  await f.bridge.accept({ ...incoming('om_help_bound', '/help'), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  const boundHelp = findSent(f.feishu, 'T3 常用斜杠指令（Antigravity）');
  assert(boundHelp, '已绑定会话应单独展示当前引擎的 T3 常用斜杠指令表格');
  const boundDoc = JSON.parse(boundHelp.message.content);
  assert(!boundHelp.message.content.includes('<text_tag'), '/help 卡片不应带有顶部胶囊');
  const tables = boundDoc.body.elements.filter((el: any) => el.tag === 'table');
  assert.equal(tables.length, 2, '应包含飞书桥接指令和 T3 常用斜杠指令两张表格');
  assert(boundHelp.message.content.includes('/btw'));
  assert(boundHelp.message.content.includes('长任务模式'));
  assert(boundDoc.body.elements.some((el: any) => el.tag === 'collapsible_panel' && el.header.title.content.includes('12 项')));
  assert(!boundHelp.message.content.includes('Should be filtered'));

  // 未绑定会话（私聊）：双表格汇总常用 T3 斜杠指令
  await f.bridge.accept({ ...incoming('om_help_unbound', '/help'), chatId: 'oc_p2p_unbound', isPrivate: true });
  await f.bridge.tick();
  const unboundHelp = findSent(f.feishu, '**T3 常用斜杠指令**');
  assert(unboundHelp, '未绑定会话应展示 T3 常用斜杠指令表格');
  assert(unboundHelp.message.content.includes('压缩上下文'));
});

test('embeds html_render preview PNG above the mirrored reply text in the Feishu card', async t => {
  const f = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-vis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pngPath = join(dir, 'preview.png');
  writeFileSync(pngPath, Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4));
  f.t3.active.get('main')!.messages.push(message('msg-visual', 'assistant', '你看下上面图里的 4 个决策点。', {
    renderedVisuals: [{ id: 'rend-1', title: '方案评审版', pngPath, htmlAttachmentId: 'att-html-1' }],
  }));

  await f.bridge.tick();

  const replyMsg = findSent(f.feishu, '你看下上面图里的 4 个决策点。');
  assert(replyMsg, '回复卡片应已发出');
  const doc = JSON.parse(replyMsg.message.content);
  assert.equal(doc.body.elements[0]?.tag, 'img', '可视化截图应嵌在回复正文上方');
  assert.equal(doc.body.elements[0]?.preview, true);
  assert.equal(doc.body.elements[0]?.alt?.content, '方案评审版');
  assert.match(String(doc.body.elements[1]?.content), /4 个决策点/);
});

test('uploads inline base64 visual PNG to card and deduplicates visual by visual.id across message switches', async t => {
  const f = fixture(t);
  const uploads: Array<{ kind: 'image' | 'file'; name: string; size: number }> = [];
  f.feishu.upload = async (kind, bytes, name) => {
    uploads.push({ kind, name, size: bytes.byteLength });
    return `mock-res-${uploads.length}`;
  };
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]).toString('base64');
  f.t3.active.get('main')!.messages.push(message('msg-b64-1', 'assistant', '看看上面三套 Demo。', {
    renderedVisuals: [{ id: 'rend-b64', title: '额度 Demo', imageBase64: pngB64, imageMimeType: 'image/png', htmlAttachmentId: 'att-html-b64' }],
  }));

  await f.bridge.tick();

  const replyMsg = findSent(f.feishu, '看看上面三套 Demo。');
  assert(replyMsg, '回复卡片应已发出');
  const doc = JSON.parse(replyMsg.message.content);
  assert.equal(doc.body.elements[0]?.tag, 'img', 'base64 截图应直接上传为图片嵌在正文上方');
  assert.equal(doc.body.elements[0]?.alt?.content, '额度 Demo');
  assert.equal([...f.feishu.sent.values()].filter(s => s.message.type === 'file').length, 0, '不应降级发送 HTML 文件');
  assert.deepEqual(uploads, [{ kind: 'image', name: '额度 Demo.png', size: 8 }]);

  // 同一 visual.id 即使换挂到另一条消息，也不应重复上传
  f.t3.active.get('main')!.messages.push(message('msg-b64-2', 'assistant', '补充说明。', {
    renderedVisuals: [{ id: 'rend-b64', title: '额度 Demo', imageBase64: pngB64, imageMimeType: 'image/png', htmlAttachmentId: 'att-html-b64' }],
  }));
  await f.bridge.tick();
  assert.equal(uploads.length, 1, '同一 visual.id 应命中缓存不重复上传');
});

test('displays cache hit rate, TTFT, tok/s, duration and T3 usageLimits countdown on 2-line reply footer', async t => {
  const f = fixture(t);
  const now = Date.now();
  const fiveHourReset = new Date(now + (80 * 60 + 30) * 1000).toISOString();
  const weeklyReset = new Date(now + ((6 * 24 + 1) * 3600 + 30) * 1000).toISOString();
  const snap = f.t3.active.get('main')!;
  snap.completedTurnUsages = [
    { turnId: 'turn-1', usage: { inputTokens: 200_000, cachedInputTokens: 196_000, outputTokens: 800 } },
  ];
  snap.messages.push(message('reply-turn-1', 'assistant', '第一轮回答', {
    runId: 'run-1',
    providerLabel: 'Agy',
    model: 'Gemini 4 Neon',
    effort: 'medium',
    contextWindow: { usedTokens: 200_000, maxTokens: 1_048_576 },
    turnMetrics: {
      turnId: 'turn-1',
      turnUsage: { inputTokens: 200_000, cachedInputTokens: 196_000, outputTokens: 800 },
      ttftMs: 5_200,
      tokensPerSec: 160,
      durationMs: 10_000,
    },
    usageLimits: [
      { label: '5h', remainingPercent: 85, resetsAt: fiveHourReset },
      { label: '7d', remainingPercent: 92, resetsAt: weeklyReset },
    ],
  }));
  await f.bridge.tick();

  const firstReply = findSent(f.feishu, '第一轮回答');
  assert(firstReply);
  const firstDoc = JSON.parse(firstReply.message.content);
  assert.equal(
    String(firstDoc.body.elements.at(-2)?.content),
    "<text_tag color='indigo'>Agy · Gemini 4 Neon</text_tag> <font color='grey'>Medium │ 首字 5.2s · 160 tok/s · 耗时 10s</font>",
  );
  assert.equal(
    String(firstDoc.body.elements.at(-1)?.content),
    "<font color='blue'>▰</font><font color='grey'>▱▱▱▱</font> <font color='grey'>200K/1.05M</font><font color='grey'> · </font><font color='grey'>缓存 98%</font><font color='grey'> │ </font><font color='grey'>5h </font><font color='green'>▰▰▰▰</font><font color='grey'>▱</font><font color='grey'> 85% (1h 20m)</font><font color='grey'> · </font><font color='grey'>7d </font><font color='green'>▰▰▰▰▰</font><font color='grey'> 92% (6d 1h)</font>",
  );

  // 无 usageLimits 时仅展示缓存，缓存 65% -> orange
  snap.messages.push(message('reply-turn-2', 'assistant', '第二轮回答', {
    runId: 'run-2',
    providerLabel: 'Claude Code',
    model: 'ark-hub/glm-5.3-flash',
    turnMetrics: {
      turnId: 'turn-2',
      turnUsage: { inputTokens: 300_000, cachedInputTokens: 195_000, outputTokens: 1_200 },
      ttftMs: 4_100,
      tokensPerSec: 150,
      durationMs: 75_000,
    },
  }));
  await f.bridge.tick();

  const secondReply = findSent(f.feishu, '第二轮回答');
  assert(secondReply);
  const secondDoc = JSON.parse(secondReply.message.content);
  assert.equal(
    String(secondDoc.body.elements.at(-2)?.content),
    "<text_tag color='indigo'>Claude · glm-5.3-flash</text_tag> <font color='grey'>首字 4.1s · 150 tok/s · 耗时 1m 15s</font>",
  );
  assert.equal(
    String(secondDoc.body.elements.at(-1)?.content),
    "<font color='orange'>缓存 65%</font>",
  );
});

test('applies contextWindowOverrides by provider, alias, and provider:model specificity', async t => {
  const f = fixture(t, {
    contextWindowOverrides: {
      antigravity: 512_000,
      'Agy:Gemini 4 Special': 256_000,
    },
  });
  const snap = f.t3.active.get('main')!;
  snap.messages.push(message('reply-override-1', 'assistant', '普通 Agy 回复', {
    runId: 'run-ov-1',
    providerLabel: 'Agy',
    model: 'Gemini 4 Neon',
    contextWindow: { usedTokens: 400_000, maxTokens: 1_048_576 },
  }));
  snap.messages.push(message('reply-override-2', 'assistant', '特定模型回复', {
    runId: 'run-ov-2',
    providerLabel: 'Agy',
    model: 'Gemini 4 Special',
    contextWindow: { usedTokens: 210_000, maxTokens: 1_048_576 },
  }));
  await f.bridge.tick();

  const first = findSent(f.feishu, '普通 Agy 回复');
  assert(first);
  const firstFooter = String(JSON.parse(first.message.content).body.elements.at(-1)?.content);
  // 400K / 512K = 78% -> orange (4 filled blocks)
  assert.equal(firstFooter, "<font color='orange'>▰▰▰▰</font><font color='grey'>▱</font> <font color='grey'>400K/512K</font>");

  const second = findSent(f.feishu, '特定模型回复');
  assert(second);
  const secondFooter = String(JSON.parse(second.message.content).body.elements.at(-1)?.content);
  // 210K / 256K = 82% -> red (4 filled blocks)
  assert.equal(secondFooter, "<font color='red'>▰▰▰▰</font><font color='grey'>▱</font> <font color='grey'>210K/256K</font>");
});

test('updates reaction to CheckMark for slash commands like /compact that complete without an assistant reply', async t => {
  const f = fixture(t);
  const snap = f.t3.active.get('main')!;
  const input = incoming('om_compact_cmd', '/compact');
  await f.bridge.accept(input);
  await f.bridge.tick();
  const { messageId } = f.t3.submissions[0]!.submission;
  const run: QueueRun = {
    id: 'compact-run', userMessageId: messageId, status: 'running',
    position: 0, held: false, steerPending: false, freshContext: false,
  };
  snap.queueRuns = [run];
  await f.bridge.tick();
  assert.deepEqual(f.feishu.reactions, [{ messageId: input.id, emoji: 'OnIt' }]);

  // /compact completes with no assistant chat message.
  run.status = 'completed';
  await f.bridge.tick();
  assert.deepEqual(f.feishu.reactions, [
    { messageId: input.id, emoji: 'OnIt' },
    { messageId: input.id, removed: 'reaction_1' },
    { messageId: input.id, emoji: 'CheckMark' },
  ]);
});

test('recovers from changing reaction state when Feishu has no existing reaction', async t => {
  const f = fixture(t);
  const snap = f.t3.active.get('main')!;
  const input = incoming('om_stuck_reaction', '/compact');
  await f.bridge.accept(input);
  await f.bridge.tick();
  const { messageId } = f.t3.submissions[0]!.submission;
  const run: QueueRun = {
    id: 'recover-run', userMessageId: messageId, status: 'completed',
    position: 0, held: false, steerPending: false, freshContext: false,
  };
  snap.queueRuns = [run];

  // Simulate an earlier addReaction failure that left changing: true with no reaction on Feishu.
  f.store.setMeta(`queueReaction:${input.id}`, JSON.stringify({
    changing: true, pendingEmoji: 'OnIt', retryReadAt: 0,
  }));
  f.feishu.findReaction = async () => undefined;

  await f.bridge.tick();
  assert.deepEqual(f.feishu.reactions, [{ messageId: input.id, emoji: 'CheckMark' }]);
  const saved = JSON.parse(f.store.meta(`queueReaction:${input.id}`)!) as { changing?: boolean; emoji: string };
  assert.equal(saved.changing, undefined);
  assert.equal(saved.emoji, 'CheckMark');
});

test('CoT retries with exponential backoff on rate limit or transient origin GET errors', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t);
  const snap = f.t3.active.get('main')!;
  const now = new Date().toISOString();
  snap.activeRunId = 'run-cot-retry';
  snap.cotRuns = [{
    threadId: 'main', runId: 'run-cot-retry', createdAt: now, status: 'inProgress',
    items: [{ id: 'r1', kind: 'reasoning', text: '分析中', complete: false, timestamp: Date.now() }],
  }];

  let calls = 0;
  const origCreateCot = f.feishu.createCot.bind(f.feishu);
  f.feishu.createCot = async (target, origin) => {
    calls++;
    if (calls === 1) throw new RetryableCotError('HTTP 503');
    if (calls === 2) throw new FeishuRateLimitError('rate limited');
    return origCreateCot(target, origin);
  };

  await f.bridge.tick();
  assert.equal(calls, 1);
  const key = stableId('cot', 'main', 'run-cot-retry');
  const row1 = f.store.db.prepare('SELECT state, attempts, retry_at FROM cot_streams WHERE key=?').get(key) as { state: string; attempts: number; retry_at: number };
  assert.equal(row1.state, 'ready');
  assert.equal(row1.attempts, 1);
  assert(row1.retry_at >= Date.now() + 5_000);

  // Too early: must not retry before retry_at.
  await f.bridge.tick();
  assert.equal(calls, 1);

  // After 5s: second attempt hits rate limit -> backs off 10s.
  t.mock.timers.tick(5_000);
  await f.bridge.tick();
  assert.equal(calls, 2);
  const row2 = f.store.db.prepare('SELECT state, attempts, retry_at FROM cot_streams WHERE key=?').get(key) as { state: string; attempts: number; retry_at: number };
  assert.equal(row2.state, 'ready');
  assert.equal(row2.attempts, 2);
  assert(row2.retry_at >= Date.now() + 10_000);

  // After 10s: succeeds and resets attempts.
  t.mock.timers.tick(10_000);
  await f.bridge.tick();
  assert.equal(calls, 3);
  const row3 = f.store.db.prepare('SELECT state, attempts, cot_id FROM cot_streams WHERE key=?').get(key) as { state: string; attempts: number; cot_id: string | null };
  assert.equal(row3.attempts, 0);
  assert.ok(row3.cot_id);
});

test('reports clear cards for oversized incoming messages and attachments without retrying forever', async t => {
  const f = fixture(t);

  // Oversized text (>48000 chars) and too many attachments (>8) stage clear warning cards.
  await f.bridge.accept(incoming('om_huge_text', 'a'.repeat(48_001)));
  await f.bridge.accept({
    ...incoming('om_many_files', 'too many'),
    resources: Array.from({ length: 9 }, (_, i) => ({ kind: 'file' as const, key: `fk_${i}`, name: `f${i}.txt` })),
  });
  await f.bridge.tick();
  const warnings = [...f.feishu.sent.values()].filter(s => s.message.content.includes('消息过长或附件数量超过上限'));
  assert.equal(warnings.length, 2);
  assert.equal(f.t3.submissions.length, 0);

  // Attachment exceeding maxAttachmentBytes marks inbox row as failed and sends a clear card.
  let downloads = 0;
  f.feishu.download = async () => {
    downloads++;
    throw new Error('Feishu resource exceeds the size limit');
  };
  await f.bridge.accept({
    ...incoming('om_big_file', 'check this'),
    resources: [{ kind: 'file', key: 'fk_big', name: 'huge.zip' }],
  });
  await f.bridge.tick();
  await f.bridge.tick();
  assert.equal(downloads, 1, 'oversized attachment must fail permanently without retrying');
  assert(findSent(f.feishu, '附件为空或超过大小限制'));
  const inboxRow = f.store.db.prepare('SELECT state FROM inbox WHERE id=?').get(stableId('in', appId, 'om_big_file')) as { state: string };
  assert.equal(inboxRow.state, 'failed');
});

test('handleClick recovers pending operation and sends feedback cards on expired, invalid or failed clicks', async t => {
  const f = fixture(t);

  // 1. Expired action token sends an expiry feedback card instead of going silent.
  const expiredToken = f.store.action('main', chat, 'req_expired', { decision: 'accept' });
  f.store.db.prepare('UPDATE actions SET expires_at=? WHERE token=?').run(new Date(Date.now() - 60_000).toISOString(), expiredToken);
  await f.bridge.acceptClick({ id: 'cb_expired', appId, senderId: owner, chatId: chat, messageId: 'om_any', token: expiredToken });
  await f.bridge.tick();
  assert(findSent(f.feishu, '这张操作卡片已过期或失效'));

  // 2. Blank firstInput on /new card sends a clear validation prompt.
  await f.bridge.accept({ ...incoming('om_new_blank', '/new'), isPrivate: false, mentioned: true, chatId: 'oc_blank_new' });
  await f.bridge.tick();
  const picker = findSent(f.feishu, '新建 T3 会话')!;
  await f.bridge.acceptClick(formClick(picker, 'cb_blank_new', { model: 'option_0', runtimeMode: 'option_0', effort: 'option_0', firstInput: '   ' }));
  await f.bridge.tick();
  assert(findSent(f.feishu, '请先选择项目并填写首轮输入后再提交'));

  // 3. handleClick resumes a persisted operation:<row.id> even if the original action token was pruned.
  const resumeId = stableId('click', appId, 'cb_resume_op');
  f.store.accept('action', resumeId, { id: 'cb_resume_op', appId, senderId: owner, chatId: 'oc_resume_new', messageId: 'om_p', token: 'pruned_token' });
  const draftId = stableId('new-draft', 'resumed');
  f.store.setMeta(`operation:${resumeId}`, JSON.stringify({
    kind: 'create', project: 'proj-1', id: stableId('new', draftId), firstInput: '恢复创建任务',
    draftId, target: { chatId: 'oc_resume_new' }, createdAt: new Date().toISOString(),
  }));
  await f.bridge.tick();
  assert(f.store.target('oc_resume_new'), 'operation:<row.id> must recover through handleClick');
  assert.equal(f.t3.submissions.at(-1)?.submission.text, '恢复创建任务');

  // 4. Failed action click (e.g. T3 rejects respond) sends an error feedback card.
  f.t3.active.get('main')!.requests.push(structuredClone(approval));
  await f.bridge.tick();
  const approvalCard = findSent(f.feishu, approval.title)!;
  const origRespond = f.t3.respond.bind(f.t3);
  f.t3.respond = async () => { throw new Error('command rejected by server'); };
  await f.bridge.acceptClick({
    id: 'cb_reject_err', appId, senderId: owner, chatId: chat, messageId: approvalCard.id, token: cardToken(approvalCard),
  });
  await f.bridge.tick();
  f.t3.respond = origRespond;
  assert(findSent(f.feishu, 'T3 或飞书拒绝了这次卡片操作'));
});

test('round 2 UX: cache write label, /new project name match, single-question /answer, rich /status, multi-page footer dedup, failed visual placeholder, and lazy threads', async t => {
  const f = fixture(t);
  const snap = f.t3.active.get('main')!;

  // 1. First cache write renders grey 写入缓存 instead of red 缓存 0%.
  snap.messages.push(message('cache-write', 'assistant', '首次写入缓存回复', {
    runId: 'run-cache-write',
    providerLabel: 'Claude Code',
    model: 'claude-sonnet-4',
    effort: 'high',
    contextWindow: { usedTokens: 40_000, maxTokens: 200_000 },
    turnMetrics: {
      turnId: 'turn-cw',
      durationMs: 2500,
      turnUsage: { inputTokens: 10_000, outputTokens: 500, cachedInputTokens: 0, cacheCreationTokens: 8_000 },
    },
  }));
  await f.bridge.tick();
  const cacheCard = findSent(f.feishu, '首次写入缓存回复')!;
  assert(cacheCard.message.content.includes("<font color='grey'>写入缓存</font>"), 'first cache write should show grey 写入缓存');
  assert(!cacheCard.message.content.includes('缓存 0%'), 'first cache write must not show red 缓存 0%');

  // 2. /new matches project name case-insensitively when unique and strips it from firstInput,
  // and localizes & pins T3's "No project" to the first dropdown option.
  f.t3.choices.projects.push({ id: 'project-two', name: 'AlphaApp' }, { id: 'scratch-id', name: 'No project' });
  await f.bridge.accept({ ...incoming('new-by-name', '/new alphaapp 修复登录'), isPrivate: false, mentioned: true, chatId: 'oc_name_match' });
  await f.bridge.tick();
  const nameCard = findSent(f.feishu, '新建 T3 会话')!;
  const projectSelect = headerSelects(nameCard)[0];
  assert.deepEqual(projectSelect?.options?.map(o => o.text.content), ['无项目（临时对话）', 'Project', 'AlphaApp']);
  assert.equal(projectSelect?.initial_option, 'option_2', '/new should preselect uniquely matched project name');
  assert.equal(formFields(nameCard).find(e => e.name === 'firstInput')?.default_value, '修复登录', '/new should strip matched project name from firstInput');

  // 3. Single pending question allows /answer <回答> without ID.
  snap.requests.push({
    id: 'req-q-only',
    kind: 'question',
    title: '选择方案',
    questions: [{ id: 'plan', text: '选哪个方案？', options: ['方案 A', '方案 B'], multiple: false }],
    decisions: [],
    raw: {},
  });
  await f.bridge.accept(incoming('om_answer_short', '/answer 方案 A'));
  await f.bridge.tick();
  assert.deepEqual(
    f.t3.responses.at(-1),
    { threadId: 'main', requestId: 'req-q-only', answers: { plan: ['方案 A'] } },
    'single pending question should accept /answer without request ID',
  );
  snap.requests.length = 0;

  // 4. /status includes title, state, model/effort, queued, approvals/questions, active subagents, and context %.
  snap.activeRunId = 'run-active';
  snap.queueRuns = [{ id: 'q1', userMessageId: 'u1', status: 'queued', position: 1, held: false, steerPending: false, freshContext: false }];
  snap.requests.push(
    structuredClone(approval),
    { id: 'req-q2', kind: 'question', title: '确认', questions: [{ id: 'q', text: '确认？', options: [], multiple: false }], decisions: [], raw: {} },
  );
  snap.subagents = [
    { id: 'sa1', title: '子任务', status: 'running', updatedAt: new Date().toISOString() },
    { id: 'sa2', title: '已完成子任务', status: 'completed', updatedAt: new Date().toISOString() },
  ];
  await f.bridge.accept(incoming('om_status_rich', '/status'));
  await f.bridge.tick();
  const statusCard = findSent(f.feishu, '活跃子 Agent 1')!;
  assert.ok(statusCard, '/status should report active subagent count');
  assert(statusCard.message.content.includes(snap.thread.title), '/status should include thread title');
  assert(statusCard.message.content.includes('运行中'), '/status should show running state');
  assert(statusCard.message.content.includes('排队 1'), '/status should show queued count');
  assert(statusCard.message.content.includes('审批 1') && statusCard.message.content.includes('问答 1'), '/status should split approval and question counts');
  assert(statusCard.message.content.includes('Claude Code · claude-sonnet-4 (High)'), '/status should show latest model and effort');
  assert(statusCard.message.content.includes('20%'), '/status should include context usage percentage');
  snap.activeRunId = undefined;
  snap.queueRuns = [];
  snap.requests.length = 0;
  snap.subagents = [];

  // 5. Multi-page reply renders page note on non-final pages (with mention on page 1) and full footer only on final page.
  await f.bridge.accept(incoming('om_multi_origin', '发一条多页任务'));
  await f.bridge.tick();
  const multiOriginId = f.t3.submissions.at(-1)!.submission.messageId;
  const longCode = ['```ts', ...Array.from({ length: 175 }, (_, i) => `// line ${i} ${'🙂'.repeat(60)}`), '```'].join('\n');
  snap.messages.push(message('multi-footer', 'assistant', longCode, {
    runId: 'run-multi',
    providerLabel: 'Agy',
    model: 'Gemini 4 Neon',
    turnMetrics: { turnId: 'turn-multi', durationMs: 4000 },
  }));
  snap.queueRuns = [{ id: 'run-multi', userMessageId: multiOriginId, status: 'completed', position: 0, held: false, steerPending: false, freshContext: false }];
  await f.bridge.tick();
  const page0Id = f.store.deliveredId('message:main:multi-footer:0')!;
  const page1Id = f.store.deliveredId('message:main:multi-footer:1')!;
  assert.ok(page0Id && page1Id, 'long reply should paginate into multiple pages');
  const page0Content = [...f.feishu.sent.values()].find(s => s.id === page0Id)!.message.content;
  const page1Content = [...f.feishu.sent.values()].find(s => s.id === page1Id)!.message.content;
  assert(page0Content.includes('第 1 / 2 页 · 续见下条'), 'first page should show lightweight page note');
  assert(!page0Content.includes('Gemini 4 Neon'), 'non-final page should omit full model footer');
  assert(page0Content.includes(`<at id=\\"${owner}\\"></at>`), 'first page should retain owner mention');
  assert(page1Content.includes('Gemini 4 Neon'), 'final page should render full model footer');
  assert(!page1Content.includes('续见下条'), 'final page should not show continuation page note');

  // 6. Failed renderedVisuals attach a grey placeholder note instead of dropping silently.
  snap.messages.push(message('visual-fail', 'assistant', '请看图表', {
    renderedVisuals: [{ id: 'vis-missing', title: '营收趋势图', pngPath: '/nonexistent/missing-chart.png' }],
  }));
  await f.bridge.tick();
  const visualCard = findSent(f.feishu, '请看图表')!;
  assert(visualCard.message.content.includes('可视化「营收趋势图」暂未同步，请在 T3 查看'), 'failed visual should render placeholder note');

  // 7. incrementalRound lazily skips t3.threads() for ordinary bound messages, but loads it for /sessions.
  let threadsCalls = 0;
  const origThreads = f.t3.threads.bind(f.t3);
  f.t3.threads = async () => { threadsCalls++; return origThreads(); };
  await f.bridge.accept(incoming('om_lazy_ordinary', '普通消息不需要 threads'));
  await (f.bridge as unknown as { incrementalRound(doShell?: boolean): Promise<void> }).incrementalRound(false);
  assert.equal(threadsCalls, 0, 'ordinary bound message in incrementalRound should not call t3.threads()');

  await f.bridge.accept(incoming('om_lazy_sessions', '/sessions'));
  await (f.bridge as unknown as { incrementalRound(doShell?: boolean): Promise<void> }).incrementalRound(false);
  assert.equal(threadsCalls, 1, '/sessions command should lazily call t3.threads() once');
  f.t3.threads = origThreads;
});

test('treats idle native subagents as finished and opens a new board per runId even while earlier runs stay active', async t => {
  const f = fixture(t);
  const now = new Date().toISOString();
  const doneAt = new Date(Date.parse(now) + 45_000).toISOString();
  const main = f.t3.active.get('main')!;
  main.subagents = [
    { id: 'r1-a', runId: 'run-1', title: '第一轮任务 A', status: 'running', startedAt: now, updatedAt: now },
    { id: 'r1-b', runId: 'run-1', title: '第一轮任务 B', status: 'running', startedAt: now, updatedAt: now },
  ];
  await f.bridge.tick();
  const boards = () => [...f.feishu.sent.values()].filter(sent => sent.message.content.includes('子任务进度'));
  const batches = () => JSON.parse(f.store.meta('subagentBoards:main')!) as {
    boardId: string; runId?: string; part?: number; agentIds: string[]; active: boolean;
  }[];
  assert.equal(boards().length, 1, '第 1 轮应创建首张看板卡');
  assert.equal(batches()[0]?.runId, 'run-1');
  assert.equal(batches()[0]?.active, true);

  // 第 1 轮仍有长任务在跑时，第 2 轮（新 runId）必须新发一张独立看板卡在群底部。
  main.subagents = [
    ...main.subagents,
    { id: 'r2-a', runId: 'run-2', title: '第二轮任务 A', status: 'running', startedAt: doneAt, updatedAt: doneAt },
  ];
  await f.bridge.tick();
  assert.equal(boards().length, 2, '不同 runId 即使前轮未结束也必须新开看板卡');
  assert(!boards()[0]!.message.content.includes('第二轮任务 A'), '第 2 轮任务不得并入第 1 轮老卡片');
  assert(boards()[1]!.message.content.includes('第二轮任务 A'), '第 2 轮新卡片应展示本轮任务');
  assert.deepEqual(batches().map(b => [b.runId, b.agentIds]), [
    ['run-1', ['r1-a', 'r1-b']],
    ['run-2', ['r2-a']],
  ]);

  // Antigravity 原生子代理完成后状态变为 idle：看板应计为已完成且 active=false。
  main.subagents[0]!.status = 'idle';
  main.subagents[0]!.completedAt = doneAt;
  main.subagents[0]!.updatedAt = doneAt;
  main.subagents[1]!.status = 'idle';
  main.subagents[1]!.completedAt = doneAt;
  main.subagents[1]!.updatedAt = doneAt;
  await f.bridge.tick();
  assert.match(boards()[0]!.message.content, /已完成 2 \/ 2\*\*/, 'idle 子任务应计入已完成计数');
  assert.match(boards()[0]!.message.content, /color='green'>子任务进度<\/text_tag>/, '全部 idle 完成应转绿标签');
  assert.equal(batches()[0]?.active, false, '第 1 轮全部 idle 后 active 应为 false');
  assert.equal(batches()[1]?.active, true, '第 2 轮仍在运行中');
});

test('enriches provider_native read-only subagents with live step activity and settled final reply', async t => {
  const f = fixture(t);
  const now = new Date().toISOString();
  const doneAt = new Date(Date.parse(now) + 90_000).toISOString();
  const main = f.t3.active.get('main')!;
  main.subagents = [
    {
      id: 'native-live', readonlyThreadId: 'child-live', runId: 'run-enrich',
      title: '代码审计', harness: 'Agy', model: 'Gemini 4 Neon (Extra High)',
      status: 'running', startedAt: now, updatedAt: now,
    },
    {
      id: 'native-done', readonlyThreadId: 'child-done', runId: 'run-enrich',
      title: '日志排查', harness: 'Agy',
      status: 'idle', startedAt: now, completedAt: doneAt, updatedAt: doneAt,
    },
  ];
  f.t3.subagentActivities.set('child-live', {
    stepCount: 5,
    currentAction: '读取 src/session-routing.ts',
  });
  f.t3.subagentActivities.set('child-done', {
    stepCount: 3,
    currentAction: '排查完毕',
    latestReply: '根因已定位：缺少子线程状态穿透。',
  });

  await f.bridge.tick();
  const board = [...f.feishu.sent.values()].find(sent => sent.message.content.includes('子任务进度'))!;
  assert.ok(board, '应发出聚合看板卡');
  assert(board.message.content.includes('5 步'), '运行中子任务应回填步数');
  assert(board.message.content.includes('↳ 读取 src/session-routing.ts'), '运行中子任务应回填实时步骤');
  assert(board.message.content.includes('3 步'), '已完成子任务应回填步数');
  assert(board.message.content.includes('↳ 根因已定位：缺少子线程状态穿透。'), '缺 result 的已完成子任务应回捞最终回复');
  assert.deepEqual(
    f.t3.subagentActivityCalls.sort((a, b) => a.childThreadId.localeCompare(b.childThreadId)),
    [
      { childThreadId: 'child-done', settled: true },
      { childThreadId: 'child-live', settled: false },
    ],
    '活跃态传 settled=false，结束态传 settled=true',
  );

  // 终态活动已持久化到 SQLite：即使下轮 snapshot 丢失已结束子任务详情，也不应再次请求 child-done，且历史翻页不洗没旧条目。
  f.t3.subagentActivityCalls.length = 0;
  delete main.subagents[1]!.detail;
  delete main.subagents[1]!.stepCount;
  await f.bridge.tick();
  assert.deepEqual(
    f.t3.subagentActivityCalls,
    [{ childThreadId: 'child-live', settled: false }],
    '已持久化终态活动不应重复查询 child-done',
  );
  assert(board.message.content.includes('↳ 根因已定位：缺少子线程状态穿透。'), '应从 SQLite 缓存恢复终态回复');

  // 模拟 T3 翻页导致 child-done 移出 snapshot.subagents：看板更新时不得洗没已有条目。
  main.subagents = [main.subagents[0]!];
  main.subagents[0]!.status = 'idle';
  main.subagents[0]!.completedAt = doneAt;
  main.subagents[0]!.updatedAt = doneAt;
  await f.bridge.tick();
  assert(board.message.content.includes('日志排查'), 'snapshot 缺失旧条目时看板缓存应保留历史条目');
  assert.match(board.message.content, /已完成 2 \/ 2\*\*/, '保留历史条目后总计数应仍为 2/2');
});

test('/agents command returns an empty notice or a sorted overview board card capped at 12 agents', async t => {
  const f = fixture(t);
  const main = f.t3.active.get('main')!;

  // 1. 无子任务记录时返回提示
  await f.bridge.accept(incoming('om_agents_empty', '/agents'));
  await f.bridge.tick();
  const emptyReply = findSent(f.feishu, '当前会话暂无子任务记录。');
  assert.ok(emptyReply, '无子任务时 /agents 应回复空提示');

  // 2. 有 14 条记录（含运行中与已完成）时按活跃优先 + updatedAt 倒序取前 12 条并穿透实时动态
  const baseMs = Date.now() - 60_000;
  main.subagents = Array.from({ length: 14 }, (_, i) => {
    const ts = new Date(baseMs + i * 1000).toISOString();
    if (i === 0) {
      return {
        id: 'old-running', readonlyThreadId: 'child-old-running',
        title: '最早启动但仍在跑', status: 'running' as const,
        startedAt: ts, updatedAt: ts,
      };
    }
    return {
      id: `done-${i}`, title: `已完成任务 ${i}`, status: 'completed' as const,
      startedAt: ts, completedAt: ts, updatedAt: ts,
    };
  });
  f.t3.subagentActivities.set('child-old-running', {
    stepCount: 9,
    currentAction: '执行：npm run check',
  });

  await f.bridge.accept(incoming('om_agents_list', '/agents'));
  await f.bridge.tick();
  const overview = findSent(f.feishu, '会话子任务总览');
  assert.ok(overview, '/agents 应回复会话子任务总览卡');
  const doc = JSON.parse(overview.message.content);
  assert.match(doc.body.elements[0].content, /<text_tag color='blue'>会话子任务总览<\/text_tag>/);
  assert.match(doc.body.elements[1].content, /\*\*最早启动但仍在跑\*\*/, '活跃中子任务应排在最前面');
  assert.match(doc.body.elements[1].content, /9 步/, '/agents 应先执行 enrichSubagents 穿透步数');
  assert.match(doc.body.elements[1].content, /↳ 执行：npm run check/);
  assert.match(doc.body.elements[2].content, /\*\*已完成任务 13\*\*/, '其余条目按 updatedAt 倒序排列');
  assert(!overview.message.content.includes('已完成任务 1**'), '超出 12 条的更早已完成任务应截断');
  assert(!overview.message.content.includes('已完成任务 2**'), '超出 12 条的更早已完成任务应截断');
  assert.equal(doc.body.elements.at(-1).content, "<font color='grey'>仅展示最近 12 / 14 个子任务</font>");
});

test('streams quiescent pending progress into CoT without interim cards, then posts final reply card with mention when settled', async t => {
  const f = fixture(t);
  const cutoff = new Date().toISOString();
  f.store.setMeta('replyMentionsSince', cutoff);
  await f.bridge.accept(incoming('om_long_run', '执行长程巡检任务'));
  await f.bridge.tick();
  const inputId = f.t3.submissions[0]!.submission.messageId;
  const snap = f.t3.active.get('main')!;
  const now = new Date().toISOString();
  const runId = 'long-run';
  snap.activeRunId = runId;
  snap.queueRuns = [{ id: runId, userMessageId: inputId, status: 'running', position: 0, held: false, steerPending: false, freshContext: false }];
  snap.messages.push(message(inputId, 'user', '执行长程巡检任务', { runId }));
  const checkpoint = message('m-progress', 'assistant', '### 第 1 阶段结论\n\n- 根因 A 已定位\n- 等待定时器进入第 2 阶段', {
    runId, complete: false, replyPlacement: 'pending', providerLabel: 'Agy', model: 'Gemini 4 Neon',
  });
  snap.messages.push(checkpoint);
  snap.cotRuns = [{
    threadId: 'main',
    runId,
    userMessageId: inputId,
    createdAt: now,
    status: 'inProgress',
    items: [{ id: 'item-progress', messageId: 'm-progress', kind: 'reasoning', text: `**执行进展**\n${checkpoint.text}`, complete: false, timestamp: Date.now() }],
  }];

  // 1. 停顿期阶段播报（即便较长且 complete=false）仅进入原生 CoT，不弹独立阶段进展卡片
  await f.bridge.tick();
  assert.equal(findSent(f.feishu, '第 1 阶段结论'), undefined, '停顿期阶段播报不应发出独立卡片');
  assert(
    f.feishu.cotEvents.some(ev => ev.content.includes('第 1 阶段结论')),
    '停顿期阶段播报应通过原生 CoT 实时推送',
  );

  // 2. 后续继续执行，该消息转为 progress，继续留在 CoT，不发卡片；整轮结束后仅最终回答发正式回复卡并 @owner
  checkpoint.complete = true;
  checkpoint.replyPlacement = 'progress';
  snap.activeRunId = undefined;
  snap.queueRuns[0]!.status = 'completed';
  snap.queueRuns[0]!.completedAt = new Date().toISOString();
  snap.cotRuns[0]!.status = 'completed';
  snap.cotRuns[0]!.items[0]!.complete = true;
  const finalMsg = message('m-final', 'assistant', '全部 38 题评测与归因已完成。', {
    runId, complete: true, replyPlacement: 'answer', providerLabel: 'Agy', model: 'Gemini 4 Neon',
  });
  snap.messages.push(finalMsg);
  await f.bridge.tick();
  assert.equal(findSent(f.feishu, '第 1 阶段结论'), undefined, '阶段进展留在 CoT，不重复发独立卡片');
  const finalCard = findSent(f.feishu, '全部 38 题评测与归因已完成。');
  assert.ok(finalCard, '整轮结束后的最终回答应发出正式回复卡');
  assert.match(finalCard.message.content, /<at id=\\"ou_owner\\"><\/at>/, '最终回答正常获得 @ 提醒');
});

test('backs off full-round sync for bindings whose T3 thread returns HTTP 404', async t => {
  const f = fixture(t);
  f.store.bind('gone-thread', { chatId: 'oc_gone' }, 'gone', oldTimestamp);
  let goneCalls = 0;
  const origSnapshot = f.t3.snapshot.bind(f.t3);
  f.t3.snapshot = async (id: string) => {
    if (id === 'gone-thread') {
      goneCalls++;
      throw new Error('T3 thread snapshot: HTTP 404');
    }
    return origSnapshot(id);
  };
  await f.bridge.tick();
  assert.equal(goneCalls, 1, '首次全量对账应尝试拉取一次');
  await f.bridge.tick();
  assert.equal(goneCalls, 1, '退避窗口内再次全量对账应跳过 404 绑定');
});

test('mentions owner on desktop replies in managed-group side chats without renaming group or pinging subagent topics', async t => {
  const f = fixture(t);
  const cutoff = new Date().toISOString();
  f.store.setMeta('replyMentionsSince', cutoff);
  // main 绑定在托管群 chat 中
  f.store.group('main');
  f.store.groupState('main', 'created', chat);
  const renamed: string[] = [];
  f.feishu.renameGroup = async (_chatId: string, title: string) => { renamed.push(title); };

  // 1. 同一托管群内的侧聊话题：桌面端发起提问（无飞书 origin），回复完成后应与主聊一致 @owner，且不改父群名
  const sideSnap = thread('side-thread', { parentId: 'main', sideChat: true, title: '侧聊新标题', createdAt: cutoff });
  sideSnap.queueRuns = [{ id: 'side-run', userMessageId: 'u-side-desktop', status: 'completed', position: 0, held: false, steerPending: false, freshContext: false }];
  sideSnap.messages.push(
    message('u-side-desktop', 'user', '桌面端侧聊提问', { runId: 'side-run', createdAt: cutoff }),
    message('a-side-desktop', 'assistant', '桌面端侧聊回复结论', { runId: 'side-run', createdAt: cutoff, replyPlacement: 'answer' }),
  );
  f.t3.active.set('side-thread', sideSnap);
  f.store.bind('side-thread', { chatId: chat, rootId: 'om_side_root' }, '旧侧聊标题', cutoff);

  // 2. 同一托管群内的子 Agent 话题：桌面端输出不应批量 @owner 刷屏
  const subSnap = thread('sub-thread', { subagentParentId: 'main', title: '子任务话题', createdAt: cutoff });
  subSnap.queueRuns = [{ id: 'sub-run', userMessageId: 'u-sub-desktop', status: 'completed', position: 0, held: false, steerPending: false, freshContext: false }];
  subSnap.messages.push(
    message('u-sub-desktop', 'user', '后台子任务指令', { runId: 'sub-run', createdAt: cutoff }),
    message('a-sub-desktop', 'assistant', '后台子任务结论', { runId: 'sub-run', createdAt: cutoff, replyPlacement: 'answer' }),
  );
  f.t3.active.set('sub-thread', subSnap);
  f.store.bind('sub-thread', { chatId: chat, rootId: 'om_sub_root' }, '子任务话题', cutoff, 'main');

  await f.bridge.tick();
  const sideReply = findSent(f.feishu, '桌面端侧聊回复结论');
  assert.ok(sideReply, '侧聊回复卡片应正常发送');
  assert.match(sideReply.message.content, /<at id=\\"ou_owner\\"><\/at>/, '托管群内的侧聊桌面回复完成后应与主聊一致 @owner');
  assert.equal(renamed.some(name => name.includes('侧聊新标题')), false, '侧聊标题变化不得修改父主聊托管群名称');

  const subReply = findSent(f.feishu, '后台子任务结论');
  assert.ok(subReply, '子 Agent 话题回复卡片应正常发送');
  assert(!subReply.message.content.includes('<at id='), '子 Agent 话题的桌面输出不得自动 @owner 刷屏');
});

test('records unified side-chat route for /side and skips polling side chats once parent thread is archived', async t => {
  const f = fixture(t);
  await f.bridge.accept(incoming('om_side_cmd', '/side 帮我核对一下配置差异'));
  await f.bridge.tick();
  assert.equal(f.t3.forks.length, 1, '/side 应创建一次侧聊分支');
  const childId = f.t3.forks[0]!.child;
  const routeRaw = f.store.meta(`route:desktop-side:${childId}`);
  assert.ok(routeRaw, '飞书 /side 侧聊应与桌面侧聊统一写入侧聊父子路由');
  const route = JSON.parse(routeRaw) as { threadId: string; parentId: string };
  assert.equal(route.threadId, childId);
  assert.equal(route.parentId, 'main');

  // 将父主聊归档后，全量轮询应联动跳过该侧聊，不再继续拉取其 snapshot
  f.t3.active.get('main')!.thread.archived = true;
  let sideReads = 0;
  const origSnapshot = f.t3.snapshot.bind(f.t3);
  f.t3.snapshot = async (id: string) => {
    if (id === childId) sideReads++;
    return origSnapshot(id);
  };
  await f.bridge.tick();
  assert.equal(sideReads, 0, '父主聊已归档时，全量轮询应联动跳过下属侧聊');
});

test('scopes /notify at to topic > group > global with private chat as global and supports reset', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T14:00:00Z') });
  const f = fixture(t);
  const cutoff = new Date().toISOString();
  f.store.setMeta('replyMentionsSince', cutoff);
  const otherChat = 'oc_other_scope';
  const sideRoot = 'om_side_scope_root';

  // 绑定主聊 A (chat)、主聊 B (otherChat) 以及群 A 内的侧聊话题 (sideRoot)
  f.store.group('main');
  f.store.groupState('main', 'created', chat);
  f.store.bind('other', { chatId: otherChat }, 'other', oldTimestamp);
  f.store.group('other');
  f.store.groupState('other', 'created', otherChat);
  f.t3.active.set('other', thread('other'));
  f.store.bind('side-a', { chatId: chat, rootId: sideRoot }, 'side-a', oldTimestamp);
  f.t3.active.set('side-a', thread('side-a', { parentId: 'main', sideChat: true }));

  const emitReply = (id: string, text: string, threadId: string) => {
    const snap = f.t3.active.get(threadId)!;
    snap.queueRuns ??= [];
    snap.queueRuns.push({
      id, userMessageId: `input-${id}`, status: 'completed',
      completedAt: new Date().toISOString(), position: 0, held: false, steerPending: false, freshContext: false,
    });
    snap.messages.push(message(id, 'assistant', text, { runId: id, replyPlacement: 'answer' }));
  };

  // 1. 私聊发 /notify at off -> 全局关闭，群 A、群 B、侧聊话题全部静音
  await f.bridge.accept(incoming('om_priv_off', '/notify at off'));
  await f.bridge.tick();
  t.mock.timers.tick(1000);
  emitReply('r-all-off-a', 'Global off in A', 'main');
  emitReply('r-all-off-b', 'Global off in B', 'other');
  emitReply('r-all-off-side', 'Global off in side', 'side-a');
  await f.bridge.tick();
  assert(!findSent(f.feishu, 'Global off in A')!.message.content.includes('<at id='), '全局关闭时群 A 应静音');
  assert(!findSent(f.feishu, 'Global off in B')!.message.content.includes('<at id='), '全局关闭时群 B 应静音');
  assert(!findSent(f.feishu, 'Global off in side')!.message.content.includes('<at id='), '全局关闭时侧聊应静音');

  // 2. 在群 A 主时间线发 /notify at on -> 群 A 及未覆盖的侧聊恢复 @，群 B 仍受全局关闭影响
  await f.bridge.accept({ ...incoming('om_grp_a_on', '/notify at on'), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  t.mock.timers.tick(1000);
  emitReply('r-a-on-a', 'Group A on in A', 'main');
  emitReply('r-a-on-b', 'Group A on in B', 'other');
  emitReply('r-a-on-side', 'Group A on in side', 'side-a');
  await f.bridge.tick();
  assert.match(findSent(f.feishu, 'Group A on in A')!.message.content, /<at id=\\"ou_owner\\"><\/at>/, '群 A 开启优先级应高于全局关闭');
  assert(!findSent(f.feishu, 'Group A on in B')!.message.content.includes('<at id='), '群 A 开启不得影响群 B');
  assert.match(findSent(f.feishu, 'Group A on in side')!.message.content, /<at id=\\"ou_owner\\"><\/at>/, '未单独覆盖的侧聊应继承所在群 A 的开启配置');

  // 3. 在群 A 的侧聊话题里发 /notify at off -> 仅该话题静音，群 A 主聊照常 @
  await f.bridge.accept({ ...incoming('om_topic_off', '/notify at off'), isPrivate: false, mentioned: true, rootId: sideRoot });
  await f.bridge.tick();
  t.mock.timers.tick(1000);
  emitReply('r-topic-off-a', 'Topic off in A', 'main');
  emitReply('r-topic-off-side', 'Topic off in side', 'side-a');
  await f.bridge.tick();
  assert.match(findSent(f.feishu, 'Topic off in A')!.message.content, /<at id=\\"ou_owner\\"><\/at>/, '话题关闭不得影响主群 A');
  assert(!findSent(f.feishu, 'Topic off in side')!.message.content.includes('<at id='), '话题关闭优先级高于群聊开启');

  // 4. 在普通群 A 回复一条普通主聊消息发 /notify at off -> 应归到群 A（而非无绑定的假话题）
  await f.bridge.accept({ ...incoming('om_reply_main_off', '/notify at off'), isPrivate: false, mentioned: true, rootId: 'om_plain_main_msg' });
  await f.bridge.tick();
  t.mock.timers.tick(1000);
  emitReply('r-plain-reply-a', 'Plain reply mutated group A', 'main');
  await f.bridge.tick();
  assert(!findSent(f.feishu, 'Plain reply mutated group A')!.message.content.includes('<at id='), '普通群回复主聊消息发 /notify 应落到本群作用域');

  // 5. 侧聊话题发 /notify at reset -> 恢复继承所在群 A（此时为 off）；私聊改全局 on + 群 A reset -> 群 A 恢复跟随全局 on
  await f.bridge.accept({ ...incoming('om_topic_reset', '/notify at reset'), isPrivate: false, mentioned: true, rootId: sideRoot });
  await f.bridge.accept(incoming('om_priv_on', '/notify at on'));
  await f.bridge.accept({ ...incoming('om_grp_a_reset', '/notify at reset'), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  t.mock.timers.tick(1000);
  emitReply('r-after-reset-a', 'After reset in A', 'main');
  emitReply('r-after-reset-side', 'After reset in side', 'side-a');
  await f.bridge.tick();
  assert.match(findSent(f.feishu, 'After reset in A')!.message.content, /<at id=\\"ou_owner\\"><\/at>/, '群 A reset 后应恢复继承全局 on');
  assert.match(findSent(f.feishu, 'After reset in side')!.message.content, /<at id=\\"ou_owner\\"><\/at>/, '话题 reset 后应随群 A 继承全局 on');
});

test('side-chat read-only subagent boards stay inside the side-chat topic and never block main-group replies', async t => {
  const f = fixture(t);
  const now = new Date().toISOString();
  const sideRoot = 'om_side_subagent_root';
  f.store.bind('side-sub', { chatId: chat, rootId: sideRoot }, '排查日志侧聊', oldTimestamp);
  f.store.setMeta('route:desktop-side:side-sub', JSON.stringify({
    threadId: 'side-sub', parentId: 'main', title: '排查日志侧聊', cutoff: oldTimestamp,
  }));
  const side = thread('side-sub', { parentId: 'main', sideChat: true, title: '排查日志侧聊' });
  side.subagents = [
    { id: 'side-r1', title: '检索日志', status: 'running', runId: 'run-1', startedAt: now, updatedAt: now },
  ];
  f.t3.active.set('side-sub', side);
  await f.bridge.tick();

  const boards = () => [...f.feishu.sent.values()].filter(sent => sent.message.content.includes('子任务进度'));
  assert.equal(boards().length, 1, '侧聊只读子任务应发出 1 张看板卡');
  assert.deepEqual(boards()[0]!.target, { chatId: chat, rootId: sideRoot }, '侧聊看板卡必须留在侧聊话题内而非群主流');

  // 状态变化继续原地更新同一张侧聊看板卡
  side.subagents[0]!.status = 'completed';
  side.subagents[0]!.completedAt = new Date(Date.parse(now) + 30_000).toISOString();
  side.subagents[0]!.updatedAt = side.subagents[0]!.completedAt;
  await f.bridge.tick();
  assert.equal(boards().length, 1, '完成态更新不得新建卡片');
  assert.equal(f.feishu.updates.filter(u => u.id === boards()[0]!.id).length, 1, '侧聊看板卡应原地更新');

  // 在侧聊中发 /agents 也回复到侧聊话题内
  await f.bridge.accept({ ...incoming('om_side_agents_cmd', '/agents'), isPrivate: false, mentioned: true, rootId: sideRoot });
  await f.bridge.tick();
  const overview = findSent(f.feishu, '会话子任务总览');
  assert.deepEqual(overview?.target, { chatId: chat, rootId: sideRoot }, '侧聊 /agents 总览应留在侧聊话题内');

  // 第二轮侧聊看板卡发送丢失回执时，不得干扰主群普通回复的路由
  f.feishu.loseNextSendAck = true;
  side.subagents = [
    ...side.subagents,
    { id: 'side-r2', title: '复核指标', status: 'running', runId: 'run-2', startedAt: now, updatedAt: now },
  ];
  await f.bridge.tick();
  assert.equal(boards().length, 2, '新一轮应开启第 2 张侧聊看板卡');
  assert.deepEqual(boards()[1]!.target, { chatId: chat, rootId: sideRoot }, '第 2 张侧聊看板卡也必须留在侧聊话题内');

  await f.bridge.accept({ ...incoming('om_main_plain_reply', '主会话继续执行'), isPrivate: false, mentioned: true, rootId: 'om_plain_msg_in_main' });
  await f.bridge.accept({ ...incoming('om_side_followup', '侧聊补充排查'), isPrivate: false, mentioned: true, rootId: sideRoot });
  await f.bridge.tick();
  assert.ok(f.t3.submissions.some(s => s.threadId === 'main' && s.submission.text.includes('主会话继续执行')),
    '侧聊看板卡回执未确认时，不得被 managedTopic 误判并阻塞主群普通回复');
  assert.ok(f.t3.submissions.some(s => s.threadId === 'side-sub' && s.submission.text.includes('侧聊补充排查')),
    '侧聊内部后续输入应正常路由到侧聊会话');
});

test('interactive subagent launched from a side chat opens a standalone group topic with side-chat origin while read-only peers stay in the side chat', async t => {
  const f = fixture(t);
  const now = new Date().toISOString();
  const sideRoot = 'om_side_mixed_root';
  const longSideTitle = '这是一条超过二十四个字的侧聊标题用于验证截断后依然保留右引号';
  f.store.bind('side-mixed', { chatId: chat, rootId: sideRoot }, longSideTitle, oldTimestamp);
  f.store.setMeta('route:desktop-side:side-mixed', JSON.stringify({
    threadId: 'side-mixed', parentId: 'main', title: longSideTitle, cutoff: oldTimestamp,
  }));
  const side = thread('side-mixed', { parentId: 'main', sideChat: true, title: longSideTitle });
  side.subagents = [
    { id: 'ro-in-side', title: '侧聊只读调研', status: 'running', runId: 'run-m', startedAt: now, updatedAt: now },
    { id: 'delegated-in-side', childThreadId: 'child-from-side', title: '侧聊委派实现', status: 'running', startedAt: now, updatedAt: now },
  ];
  f.t3.active.set('side-mixed', side);
  f.t3.active.set('child-from-side', thread('child-from-side', { parentId: 'side-mixed', subagentParentId: 'side-mixed', provider: 'claudeAgent' }));
  await f.bridge.tick();

  const board = [...f.feishu.sent.values()].find(sent => sent.message.content.includes('子任务进度'))!;
  assert.ok(board, '只读子任务应生成看板卡');
  assert.deepEqual(board.target, { chatId: chat, rootId: sideRoot }, '同轮只读子任务看板必须留在侧聊话题内');
  assert.ok(board.message.content.includes('侧聊只读调研'), '看板应包含只读子任务');
  assert.ok(!board.message.content.includes('侧聊委派实现'), '可交互委派子任务不并入只读看板');

  const interactiveCard = findSent(f.feishu, '侧聊委派实现')!;
  assert.deepEqual(interactiveCard.target, { chatId: chat, rootId: undefined }, '可交互委派子任务因飞书单层话题限制保持为顶级话题根');
  assert.equal(f.store.binding('child-from-side')?.root_id, interactiveCard.id, '可交互委派子任务应激活独立话题');
  assert.match(interactiveCard.message.content, /来自侧聊「这是一条超过二十四个字的侧聊标题用于验证截断后…」 · 回复话题继续/,
    '从侧聊发起的顶级委派卡片应注明侧聊来源并保留闭合引号');
});

test('/new binds the group on timeline quote replies and binds the topic when inside a thread', async t => {
  const f = fixture(t);
  f.feishu.quotedMessages.set('om_alert_1', {
    messageId: 'om_alert_1',
    msgType: 'interactive',
    text: '[warning] 告警 A',
    resources: [],
  });
  f.feishu.quotedMessages.set('om_alert_2', {
    messageId: 'om_alert_2',
    msgType: 'interactive',
    text: '[warning] 告警 B',
    resources: [],
  });

  // 1. 普通群主流点「回复（引用）」发 /new（无 threadId）：选择卡落在群主流，提交后绑定当前群并注入引用消息
  await f.bridge.accept({
    ...incoming('om_quote_timeline_1', '/new 查告警'),
    isPrivate: false,
    mentioned: true,
    chatId: 'oc_unbound_a',
    rootId: 'om_alert_1',
    parentId: 'om_alert_1',
  });
  await f.bridge.tick();
  const card1 = [...f.feishu.sent.values()].find(s => s.target.chatId === 'oc_unbound_a' && s.message.content.includes('新建 T3 会话'))!;
  assert.equal(card1.target.rootId, undefined, '群主流引用 /new 的选择卡应留在群主流而非误入话题');
  await f.bridge.acceptClick(formClick(card1, 'submit-quote-group', {
    model: 'option_0', runtimeMode: 'option_0', effort: 'option_0', firstInput: '查告警',
  }));
  await f.bridge.tick();
  assert.ok(f.store.target('oc_unbound_a'), '群主流引用 /new 应绑定当前群聊');
  assert.equal(f.store.target('oc_unbound_a', 'om_alert_1'), undefined, '群主流引用 /new 不应绑定为话题');
  assert.equal(f.t3.submissions[0]?.submission.text, '[引用消息]\n[warning] 告警 A\n\n查告警');

  // 2. 已绑定群主流点「回复（引用）」普通消息发 /new（无 threadId）：识别为群主流并提示已绑定
  await f.bridge.accept({
    ...incoming('om_quote_bound_timeline', '/new'),
    isPrivate: false,
    mentioned: true,
    chatId: chat,
    rootId: 'om_alert_2',
    parentId: 'om_alert_2',
  });
  await f.bridge.tick();
  const rejected = [...f.feishu.sent.values()].find(s => s.target.chatId === chat && s.message.content.includes('当前位置已绑定会话'));
  assert.ok(rejected, '已绑定群在群主流引用普通消息发 /new 应提示群已绑定');
  assert.equal(rejected.target.rootId, undefined, '提示卡片应留在群主流');

  // 3. 在同一条消息的真正话题内（带 threadId）发 /new：选择卡落在话题内并绑定独立话题会话，保留群主会话不变
  await f.bridge.accept({
    ...incoming('om_in_topic_new', '/new 话题排查'),
    isPrivate: false,
    mentioned: true,
    chatId: chat,
    rootId: 'om_alert_2',
    parentId: 'om_alert_2',
    threadId: 'omt_alert_2',
  });
  await f.bridge.tick();
  const card2 = [...f.feishu.sent.values()].find(s => s.target.chatId === chat && s.message.content.includes('新建 T3 会话'))!;
  assert.equal(card2.target.rootId, 'om_alert_2', '话题内（带 threadId）发 /new 选择卡应留在话题内');
  await f.bridge.acceptClick(formClick(card2, 'submit-topic-thread', {
    model: 'option_0', runtimeMode: 'option_0', effort: 'option_0', firstInput: '话题排查',
  }));
  await f.bridge.tick();
  assert.ok(f.store.target(chat, 'om_alert_2'), '话题内发 /new 应绑定当前话题');
  assert.equal(f.store.target(chat)?.thread_id, 'main', '原群主会话绑定保持不变');
});

test('/new preserves model, runtimeMode, and effort across project/workspace switches and skips redundant patches', async t => {
  const f = fixture(t);
  f.t3.choices.projects = [
    { id: 'proj-nogit', name: 'NoGitRepo' },
    { id: 'proj-a', name: 'RepoA' },
    { id: 'proj-b', name: 'RepoB' },
  ];
  f.t3.choices.providers.push({
    instanceId: 'claudeAgent',
    displayName: 'Claude Code',
    models: [{
      slug: 'claude-sonnet',
      name: 'Claude Sonnet',
      isDefault: true,
      effort: { optionId: 'effort', choices: [{ id: 'medium', label: 'Medium', isDefault: true }, { id: 'xhigh', label: 'XHigh' }] },
    }],
  });
  f.t3.choices.favorites.push({ provider: 'claudeAgent', model: 'claude-sonnet' });
  f.t3.branchesByProject.set('proj-a', [{ name: 'origin/main', isRemote: true, isDefault: true }]);
  f.t3.branchesByProject.set('proj-b', [{ name: 'origin/release', isRemote: true, isDefault: true }]);

  await f.bridge.accept({ ...incoming('new-preserve', '/new proj-a'), isPrivate: false, mentioned: true, chatId: 'oc_preserve' });
  await f.bridge.tick();
  const cardSent = findSent(f.feishu, '新建 T3 会话')!;
  assert.equal(f.feishu.updates.length, 0, '初始发卡后不应有更新');

  // 1. 修改模型、审批模式、思考强度：持久化到草稿但不 PATCH 卡片（保留输入框手打内容）。
  await f.bridge.acceptClick(selectClick(cardSent, 'pick-model', 2, 'option_1'));
  await f.bridge.acceptClick(selectClick(cardSent, 'pick-runtime', 3, 'option_3'));
  await f.bridge.acceptClick(selectClick(cardSent, 'pick-effort', 4, 'option_4'));
  await f.bridge.tick();
  assert.equal(f.feishu.updates.length, 0, '修改模型/审批模式/思考强度不应触发卡片 PATCH');

  // 2. 在同为 Git + 默认 root 的项目间切换（RepoA -> RepoB）：可见控件无变化，同样跳过 PATCH。
  await f.bridge.acceptClick(selectClick(cardSent, 'pick-proj-b', 0, 'option_2'));
  await f.bridge.tick();
  assert.equal(f.feishu.updates.length, 0, '同模式项目切换不应触发冗余卡片 PATCH');

  // 3. 切换工作区为 worktree：触发 PATCH 展开 RepoB 分支，且所有已选项 100% 保留。
  await f.bridge.acceptClick(selectClick(cardSent, 'pick-ws-wt', 1, 'option_1'));
  await f.bridge.tick();
  assert.equal(f.feishu.updates.length, 1, '切换到 worktree 应 PATCH 卡片以展开分支字段');
  const afterWs = latestCard(f.feishu, cardSent);
  const [proj1, ws1, model1, runtime1, effort1] = headerSelects(afterWs);
  assert.equal(proj1?.initial_option, 'option_2', '工作区切换后应保留先前选中的 RepoB');
  assert.equal(ws1?.initial_option, 'option_1', '工作区应更新为 worktree');
  assert.equal(model1?.initial_option, 'option_1', '工作区切换后应保留模型选择');
  assert.equal(runtime1?.initial_option, 'option_3', '工作区切换后应保留审批模式选择');
  assert.equal(effort1?.initial_option, 'option_4', '工作区切换后应保留思考强度选择');
  assert.deepEqual(
    formFields(afterWs).find(e => e.name === 'baseRef')?.options?.map(o => o.text.content),
    ['origin/release（默认）'],
    'worktree 应展示 RepoB 的分支列表',
  );

  // 4. 从 worktree 切到无 Git 分支项目（NoGitRepo）再切回 RepoA：两次均触发 PATCH，但模型/审批/思考强度仍全部保留。
  await f.bridge.acceptClick(selectClick(afterWs, 'pick-proj-nogit', 0, 'option_0'));
  await f.bridge.tick();
  const afterNoGit = latestCard(f.feishu, cardSent);
  assert.equal(headerSelects(afterNoGit)[1]?.options?.length, 1, '无 Git 分支项目仅保留原地干活');
  assert.equal(headerSelects(afterNoGit)[2]?.initial_option, 'option_1', '切到无 Git 项目后仍保留模型');
  assert.equal(headerSelects(afterNoGit)[3]?.initial_option, 'option_3', '切到无 Git 项目后仍保留审批模式');
  assert.equal(headerSelects(afterNoGit)[4]?.initial_option, 'option_4', '切到无 Git 项目后仍保留思考强度');

  await f.bridge.acceptClick(selectClick(afterNoGit, 'pick-proj-a', 0, 'option_1'));
  await f.bridge.tick();
  const afterRepoA = latestCard(f.feishu, cardSent);
  assert.equal(headerSelects(afterRepoA)[1]?.options?.length, 2, '切回 Git 项目应重新开放新建分支选项');
  assert.equal(headerSelects(afterRepoA)[2]?.initial_option, 'option_1', '切回 Git 项目后仍保留模型');
  assert.equal(headerSelects(afterRepoA)[3]?.initial_option, 'option_3', '切回 Git 项目后仍保留审批模式');
  assert.equal(headerSelects(afterRepoA)[4]?.initial_option, 'option_4', '切回 Git 项目后仍保留思考强度');

  // 5. 模拟真实飞书提交流程：表单仅携带 firstInput，所有外置下拉选择均从草稿生效。
  await f.bridge.acceptClick(formClick(afterRepoA, 'submit-preserved', { firstInput: '排查线上告警' }));
  await f.bridge.tick();
  assert.deepEqual(f.t3.creations, [{
    project: 'proj-a',
    threadId: f.t3.creations[0]?.threadId,
    title: '排查线上告警',
    provider: 'claudeAgent',
    model: 'claude-sonnet',
    effort: 'xhigh',
    runtimeMode: 'approval-required',
    workspaceStrategy: { type: 'root' },
  }]);

  // 6. 会话已创建后重放旧下拉回调，不应把确认卡片覆写回选择卡。
  const updateCountAfterSubmit = f.feishu.updates.length;
  await f.bridge.acceptClick(selectClick(afterRepoA, 'stale-switch-after-submit', 1, 'option_1'));
  await f.bridge.tick();
  assert.equal(f.feishu.updates.length, updateCountAfterSubmit, '已创建的确认卡片不应被旧下拉回调覆盖');
  assert.ok(findSent(f.feishu, '当前位置已绑定会话，这张卡片已失效'), '旧卡片回调应明确提示已失效');
});

test('/open toggles small-group access with cached member count and unlocks all card buttons', async t => {
  const f = fixture(t);
  const memberA = 'ou_colleague_a';
  const memberB = 'ou_colleague_b';
  let userCountCalls = 0;
  let currentGroupCount = 6;
  f.feishu.readGroupUserCount = async () => {
    userCountCalls++;
    return currentGroupCount;
  };

  // 默认关闭，在群里发 /open 提示需在私聊操作
  await f.bridge.accept({ ...incoming('om_open_in_group', '/open on'), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  assert.ok(findSent(f.feishu, '请在私聊中发送 `/open`'), '群聊执行 /open 应提示改用私聊');
  assert.equal(f.store.groupOpenPolicy().enabled, false, '默认应保持关闭');

  // 私聊开启并自定义人数为 6
  await f.bridge.accept({ ...incoming('om_open_on', '/open 6'), isPrivate: true, chatId: 'oc_dm' });
  await f.bridge.tick();
  assert.deepEqual(f.store.groupOpenPolicy(), { enabled: true, maxMembers: 6 }, '私聊 /open 6 应开启并持久化阈值');

  // 首次由其他成员对话时查一次群人数并缓存，后续成员直接复用缓存不再查
  await f.bridge.accept({ ...incoming('om_m1', '帮我看看构建日志', memberA), isPrivate: false, mentioned: true });
  await f.bridge.accept({ ...incoming('om_m2', '我也补充一下报错', memberB), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  assert.equal(userCountCalls, 1, '同一群只应在首次非白名单成员对话时查一次人数');
  assert.deepEqual(f.t3.submissions.map(s => s.submission.text), ['帮我看看构建日志', '我也补充一下报错']);

  // 重启后仍复用持久化的人数缓存，不再重复查飞书
  await f.restart();
  f.feishu.readGroupUserCount = async () => {
    userCountCalls++;
    return currentGroupCount;
  };
  await f.bridge.accept({ ...incoming('om_m3', '重启后再问一次', memberA), isPrivate: false, mentioned: true });
  await f.bridge.tick();
  assert.equal(userCountCalls, 1, '重启后应复用已缓存的群人数');

  // 开启 /open 后放开全部卡片按钮：包括审批(decision)与他人排队消息的移除(cancel)
  const snap = f.t3.active.get('main')!;
  const msgId = f.t3.submissions[0]!.submission.messageId;
  snap.queueRuns = [{ id: 'q-open', userMessageId: msgId, status: 'queued', position: 1, held: false, steerPending: false, freshContext: false }];
  snap.steerTargetRunId = 'active-open';
  snap.requests = [approval];
  await f.bridge.tick();

  const cancelToken = String(f.store.db.prepare("SELECT token FROM actions WHERE request_id='q-open' AND json_extract(payload,'$.queue.kind')='cancel'").get()?.token);
  const approveToken = cardToken(findSent(f.feishu, approval.title)!);
  const queueOps: QueueAction[] = [];
  f.t3.queueAction = async (_tid, _rid, action) => { queueOps.push(action); };

  assert.equal(await f.bridge.acceptClick({
    id: 'cb_cancel_by_b', senderId: memberB, chatId: chat, appId,
    messageId: f.store.deliveredId(`queue:main:${msgId}`)!, token: cancelToken,
  }), true, '开启后同事应可点击移除排队按钮');
  assert.equal(await f.bridge.acceptClick({
    id: 'cb_approve_by_b', senderId: memberB, chatId: chat, appId,
    messageId: f.store.deliveredId(`request:main:${approval.id}`)!, token: approveToken,
  }), true, '开启后同事应可点击审批按钮');
  await f.bridge.tick();
  assert.deepEqual(queueOps, [{ kind: 'cancel' }], '同事点击移除按钮应实际下发 cancel');
  assert.equal(f.t3.responses.length, 1, '同事点击审批按钮应实际下发审批结果');

  // 关闭 /open 后恢复严格模式
  await f.bridge.accept({ ...incoming('om_open_off', '/open off'), isPrivate: true, chatId: 'oc_dm' });
  await f.bridge.tick();
  assert.equal(f.store.groupOpenPolicy().enabled, false, '私聊 /open off 应关闭模式');
  assert.equal(await f.bridge.acceptClick({
    id: 'cb_after_off', senderId: memberB, chatId: chat, appId,
    messageId: f.store.deliveredId(`request:main:${approval.id}`)!, token: approveToken,
  }), false, '关闭后非白名单成员不应再能点击审批卡片');
});

test('replies with a brief rate-limited hint card in topic when unauthorized member mentions bot', async t => {
  const f = fixture(t);
  const outsider = 'ou_outsider';
  f.store.bind('topic-1', { chatId: chat, rootId: 'om_topic_root' }, 'Topic 1', oldTimestamp);
  f.t3.active.set('topic-1', thread('topic-1'));

  // 1) 未开启 /open 时，在已绑定话题内 @机器人：回复简要提示卡片到该话题，且同一人冷却期内不重复刷屏
  await f.bridge.accept({ ...incoming('om_unauth_1', '帮我查一下', outsider), isPrivate: false, mentioned: true, rootId: 'om_topic_root' });
  await f.bridge.accept({ ...incoming('om_unauth_2', '怎么没理我', outsider), isPrivate: false, mentioned: true, rootId: 'om_topic_root' });
  await f.bridge.tick();
  assert.equal(f.t3.submissions.length, 0, '未授权消息不得提交给 T3');
  const hints = [...f.feishu.sent.values()].filter(s => s.message.content.includes('暂未获得本群机器人使用权限'));
  assert.equal(hints.length, 1, '冷却期内同一用户只应收到一次提示卡片');
  assert.equal(hints[0]?.target.rootId, 'om_topic_root', '提示卡片应回复在原话题下');

  // 2) 开启 /open 8 但群人数为 12 人时，另一位未授权成员收到人数超限提示
  const outsider2 = 'ou_outsider_2';
  f.store.setGroupOpenPolicy({ enabled: true, maxMembers: 8 });
  f.feishu.readGroupUserCount = async () => 12;
  await f.bridge.accept({ ...incoming('om_unauth_3', '我能用吗', outsider2), isPrivate: false, mentioned: true, rootId: 'om_topic_root' });
  await f.bridge.tick();
  const largeHint = findSent(f.feishu, '已超过自动开放上限（8 人）');
  assert.ok(largeHint, '超过人数上限应给出包含实际人数与上限的提示卡片');
  assert.equal(largeHint.target.rootId, 'om_topic_root', '超限提示卡片也应回复在原话题下');
});

test('deduplicates quoted messages that are already in thread context while injecting new ones once', async t => {
  const f = fixture(t);
  const readCalls: string[] = [];
  const messages = new Map<string, QuotedMessage>([
    ['om_ext_1', { messageId: 'om_ext_1', msgType: 'text', text: '外部群消息内容', resources: [] }],
    ['om_bot_reply_card', { messageId: 'om_bot_reply_card', msgType: 'interactive', text: '机器人之前发过的正文回复', resources: [] }],
    ['om_status_card', { messageId: 'om_status_card', msgType: 'interactive', text: '状态卡片非对话上下文', resources: [] }],
  ]);
  f.feishu.readMessage = async messageId => {
    readCalls.push(messageId);
    return messages.get(messageId);
  };

  // 1) 首次引用一条未进过上下文的群消息 -> 带入上下文并记录
  await f.bridge.accept({ ...incoming('om_user_1', '帮我总结上面这段'), isPrivate: false, mentioned: true, parentId: 'om_ext_1' });
  await f.bridge.tick();
  assert.equal(readCalls.length, 1, '首次引用外部消息应读取其内容');
  assert.match(f.t3.submissions[0]!.submission.text, /\[引用消息\]\n外部群消息内容\n\n帮我总结上面这段/);

  // 2) 再次引用同一条外部消息 -> 已在上下文中，不再读取也不重复拼接
  await f.bridge.accept({ ...incoming('om_user_2', '顺便检查里面的数字'), isPrivate: false, mentioned: true, parentId: 'om_ext_1' });
  await f.bridge.tick();
  assert.equal(readCalls.length, 1, '已进入上下文的被引用消息不应重复拉取');
  assert.equal(f.t3.submissions[1]!.submission.text, '顺便检查里面的数字');

  // 3) 引用用户之前发给机器人的消息 om_user_1 -> 已在上下文中，不重复带入
  await f.bridge.accept({ ...incoming('om_user_3', '按我刚才说的改'), isPrivate: false, mentioned: true, parentId: 'om_user_1' });
  await f.bridge.tick();
  assert.equal(readCalls.length, 1, '引用历史已发送的用户消息不应重复拉取');
  assert.equal(f.t3.submissions[2]!.submission.text, '按我刚才说的改');

  // 4) 引用机器人同步出的本会话回复卡片 (outbox key = msg:main:...) -> 已在上下文中，不重复带入
  f.store.db.prepare("INSERT INTO outbox(key,chat_id,root_id,payload,hash,sent_hash,message_id,state,nonce,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('msg:main:r1:0', chat, '', '{}', 'h1', 'h1', 'om_bot_reply_card', 'sent', 'n1', new Date().toISOString());
  await f.bridge.accept({ ...incoming('om_user_4', '把第二步展开'), isPrivate: false, mentioned: true, parentId: 'om_bot_reply_card' });
  await f.bridge.tick();
  assert.equal(readCalls.length, 1, '引用本会话同步回复卡片不应重复拉取');
  assert.equal(f.t3.submissions[3]!.submission.text, '把第二步展开');

  // 5) 引用非对话上下文卡片 (outbox key = reply:...) -> 首次带入，二次不重复
  f.store.db.prepare("INSERT INTO outbox(key,chat_id,root_id,payload,hash,sent_hash,message_id,state,nonce,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('reply:status-1', chat, '', '{}', 'h2', 'h2', 'om_status_card', 'sent', 'n2', new Date().toISOString());
  await f.bridge.accept({ ...incoming('om_user_5', '解释下这个状态'), isPrivate: false, mentioned: true, parentId: 'om_status_card' });
  await f.bridge.tick();
  assert.deepEqual(readCalls, ['om_ext_1', 'om_status_card'], '非对话上下文卡片首次引用应带入');
  assert.match(f.t3.submissions[4]!.submission.text, /\[引用消息\]\n状态卡片非对话上下文\n\n解释下这个状态/);

  await f.bridge.accept({ ...incoming('om_user_6', '再补充一条'), isPrivate: false, mentioned: true, parentId: 'om_status_card' });
  await f.bridge.tick();
  assert.deepEqual(readCalls, ['om_ext_1', 'om_status_card'], '非对话上下文卡片二次引用不应重复带入');
  assert.equal(f.t3.submissions[5]!.submission.text, '再补充一条');
});
