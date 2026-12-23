import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answeredCard, card, errorFields, feishuSendBody, maskEmails, newSessionPickerCard, normalizeCardContent, subagentBoardCard, subagentCard } from '../src/cards.js';
import { MAX_CARD_REQUEST_BYTES, paginateBody } from '../src/message-body.js';
import type { Json } from '../src/types.js';

function render(...args: Parameters<typeof card>): any {
  return JSON.parse(card(...args).content);
}

test('escapes native tags in markdown while retaining generated footer markup', () => {
  const doc = render('T3 回复', '**hello** <at id="all">x</at>', [], undefined, {source:'Codex · T3 <at>'});
  assert.equal(doc.body.elements[0].content, '**hello** &lt;at id="all"&gt;x&lt;/at&gt;');
  assert.equal(doc.body.elements[2].content, "<font color='grey'>Codex · T3 &lt;at&gt;</font>");
  assert.equal(render('Agy / T3 回复', 'legacy').body.elements[2].content, "<font color='grey'>T3</font>");
});

test('uses the same footer layout for user messages and replies and keeps native quote markers',()=>{
  const text='介绍如下\n\n> 第一段 <at id=all></at>\n>\n> **第二段** A > B\n\n```sh\n> file\n```';
  const reply=render('T3 回复',text,[],undefined,{source:'Agy',model:'4 Hydrogen',effort:'Low',
    context:'上下文 29.54K/1.05M (3%)',mention:'ou_recipient'});
  const input=render('用户消息',text);
  assert.equal(reply.body.elements[0].content,'介绍如下');
  assert.equal(reply.body.elements[1].content,'> 第一段 &lt;at id=all&gt;&lt;/at&gt;<br><br>**第二段** A &gt; B');
  assert.equal(reply.body.elements[2].content,'```sh\n> file\n```');
  assert.deepEqual(input.body.elements.map((element:any)=>element.tag),['markdown','markdown','markdown','markdown']);
  assert.equal(input.body.elements[0].content,"<text_tag color='wathet'>用户消息</text_tag>");
  const handoff=render('用户消息','handoff',[],undefined,{source:'侧聊回传'});
  assert.equal(handoff.body.elements[0].content,"<text_tag color='purple'>侧聊回传</text_tag>");
  assert.equal(reply.header,undefined);
  assert.equal(reply.body.elements.at(-1).content,
    "<font color='grey'>Agy · **4 Hydrogen** (Low) · 上下文 29.54K/1.05M (3%) · </font><at id=\"ou_recipient\"></at>");
  const complex='> outer\n> > nested\n> ```sh\n> > file\n> ```';
  assert.equal(render('T3 回复',complex).body.elements[0].content,'> outer\n> > nested\n> ```sh\n> > file\n> ```');
  assert(!render('T3 回复','hi',[],undefined,{mention:'all'}).body.elements[2].content.includes('<at'));
});

test('Mac attachment references keep their labels without becoming invalid Feishu image keys', () => {
  const text='只回复 MAC_ATTACH_OK [说明 (1).txt](t3-context://v1/file/file_id) ![截图.png](t3-context://v1/image/image_id) [website](https://example.com) ![native](img_valid)';
  const doc=render('用户消息',text);
  assert.equal(doc.body.elements[1].content,'只回复 MAC_ATTACH_OK 说明 (1).txt 截图.png [website](https://example.com) ![native](img_valid)');
  const nested=render('需要回答','Question',[],undefined,{details:'![带\\]括号.png](t3-context://v1/image/image_id)'});
  assert.equal(nested.body.elements[2].elements[0].content,'带\\]括号.png');
  const normalized=JSON.stringify(doc);
  assert.equal(normalizeCardContent(normalized),normalized);
});

test('thinking is folded, escapes its content, and reflects completion', () => {
  const active = render('思考过程', '**plan** <at id="all">');
  assert.equal(active.config.width_mode, 'default');
  assert.equal(active.body.elements.length, 1);
  assert.equal(active.body.elements[0].expanded, false);
  assert.equal(active.body.elements[0].header.title.content, '思考中');
  assert.equal(active.body.elements[0].elements[0].content, '**plan** &lt;at id="all"&gt;');
  const complete = render('思考过程', 'done', [], undefined, {complete:true});
  assert.equal(complete.body.elements[0].expanded, false);
  assert.equal(complete.body.elements[0].header.title.content, '思考过程');
});

test('preserves callback tokens for normal buttons and form submission', () => {
  const normal = render('需要审批', 'approve', [{label:'同意',token:'approval-token'}]);
  assert.equal(normal.body.elements[2].columns[0].elements[0].behaviors[0].value.token, 'approval-token');
  const form = render('需要回答', 'answer', [{label:'提交',token:'answer-token'}], [{id:'choice',text:'选择 <at>',options:['A','B'],multiple:false}]);
  const elements = form.body.elements[2].elements;
  assert.equal(elements[0].content, '选择 &lt;at&gt;');
  assert.equal(elements[1].name, 'q0');
  assert.equal(elements[1].tag, 'select_static');
  assert.equal(elements[1].required, true);
  assert.deepEqual(elements[1].options, [
    {text:{tag:'plain_text',content:'A'},value:'option_0'},
    {text:{tag:'plain_text',content:'B'},value:'option_1'},
  ]);
  assert.equal(elements[2].value, undefined, 'Card 2.0 ignores this legacy field');
  assert.equal(elements[2].form_action_type, 'submit');
  assert.equal(elements[2].name, 'submit_answer-token');
  assert.deepEqual(elements[2].behaviors, [{type:'callback',value:{token:'answer-token'}}]);
});

test('choice questions use native selects and only open questions use text inputs', () => {
  const form = render('需要回答','answer',[{label:'提交',token:'token'}],[
    {id:'single',text:'Pick one',options:['A, B','<at id="all">'],multiple:false},
    {id:'multi',text:'Pick several',options:['Alpha','Beta'],multiple:true},
    {id:'open',text:'Explain',options:[],multiple:false},
  ]).body.elements.find((element:any)=>element.tag==='form');
  const fields = form.elements.filter((element:any)=>element.name?.startsWith('q'));
  assert.deepEqual(fields.map((field:any)=>[field.name,field.tag]),[
    ['q0','select_static'],['q1','multi_select_static'],['q2','input'],
  ]);
  assert.equal(fields[0].options[1].text.tag,'plain_text');
  assert.equal(fields[0].options[1].text.content,'<at id="all">');
  assert.equal(fields[1].required,true);
  assert.equal(fields[1].selected_values,undefined,'do not silently preselect answers');
  assert.equal(fields[2].input_type,'multiline_text');
  assert.equal(fields[2].rows,1);
});

test('collapses details and completed progress while running progress stays expanded', () => {
  const doc = render('需要审批', 'body', [], undefined, {details:'request <id>'});
  assert.equal(doc.body.elements[2].expanded, false);
  assert.equal(doc.body.elements[2].elements[0].content, 'request &lt;id&gt;');
  assert.equal(render('执行进度','正在运行').body.elements[0].expanded, true);
  assert.equal(render('执行进度','本轮已结束。').body.elements[0].expanded, false);
});

test('answered cards preserve each question and answer without interactive controls', () => {
  const message=answeredCard({id:'request',questions:[
    {id:'one',text:'请选择 Alpha 或 Beta',options:['Alpha','Beta'],multiple:false},
    {id:'many',text:'Pick several',options:['A','B'],multiple:true},
    {id:'open',text:'Explain',options:[],multiple:false},
  ],answers:{one:['Alpha'],many:['A','B'],open:['<at id="all">\nplain text']}});
  const doc=JSON.parse(message.content);
  assert.equal(doc.config.width_mode,'default');
  assert.equal(doc.body.elements[0].content,"<text_tag color='green'>已回答</text_tag>");
  assert.equal(doc.body.elements[1].content,'请选择 Alpha 或 Beta\n\n你的回答：Alpha\n\nPick several\n\n你的回答：A、B\n\nExplain\n\n你的回答：&lt;at id="all"&gt;\nplain text');
  assert(doc.body.elements.every((element:any)=>element.tag==='markdown'));
});

const replyTarget={chatId:'oc_test_group'};
const testUuid='00000000-0000-4000-8000-000000000000';
const buildReply=(bodyElements:Json[],first:boolean)=>card('T3 回复','',[],undefined,{
  bodyElements,source:'Agy',model:'Gemini 4 Hydrogen',effort:'Low',mention:first?'ou_example':undefined,
});
const requestBytes=(body:Json[],first:boolean)=>Buffer.byteLength(JSON.stringify(feishuSendBody(replyTarget,buildReply(body,first),testUuid)));

test('gives top-level headings and wide tables their own components while retaining compact Markdown',()=>{
  const source=[
    '# **结果**','正文\n\n- 第一点\n- 第二点','> 引用第一段\n>\n> 引用第二段','## 详情',
    '| **编号** | 详情 | 状态 | 备注 |\n| --- | --- | --- | --- |\n| 1 | `a\\|b` | **通过** | <at id=all> |',
    '| 短 | 表 |\n| --- | --- |\n| a | b |',
    '~~~ts\nconst first = 1;\n\nconst second = 2;\n~~~',
  ].join('\n\n');
  const {pages,overflow}=paginateBody(source,requestBytes,true);
  assert(!overflow);
  const parts=pages[0]!;
  assert.equal(parts[0]?.text_size,'heading-3');
  assert.equal(parts[0]?.content,'**结果**');
  assert.equal(parts[1]?.content,'正文\n\n- 第一点\n- 第二点');
  assert.equal(parts[1]?.text_size,'normal_v2');
  assert.equal(parts[2]?.content,'> 引用第一段<br><br>引用第二段');
  assert.equal(parts[3]?.content,'**详情**');
  assert.equal(parts[3]?.text_size,'normal_v2');
  const table=parts[4]!;
  assert.equal(table.tag,'table');
  assert.equal(table.row_height,'auto');
  assert.equal((table.columns as Json[])[0]?.display_name,'编号');
  assert.deepEqual(table.rows,[{c0:'1',c1:'`a|b`',c2:'**通过**',c3:'&lt;at id=all&gt;'}]);
  assert.match(String(parts[5]?.content),/\| 短 \| 表 \|/);
  assert.match(String(parts[5]?.content),/~~~ts\nconst first = 1;\n\nconst second = 2;\n~~~/);
});

test('degrades image destinations while leaving code, escaped examples and native keys intact',()=>{
  const source=[
    '![上传](img_v3_00abc_1) ![外链](https://example.com/a(b).png) ![文件](file:///tmp/x.png) ![坏](img_fake) ![]()',
    '[附件](t3-context://v1/file/abc) ![本地](t3-context://v1/image/abc) \\![示例](https://example.com/x.png)',
    '[![链接图片](https://example.com/link.png)][web] ![参考图][image]',
    '`![内联](https://example.com/x.png)`',
    '````md\n```\n![例子](t3-context://v1/image/abc)\n```\n````',
    '[web]: https://example.com/\n[image]: https://example.com/y.png',
  ].join('\n\n');
  const {pages}=paginateBody(source,requestBytes,true);
  const result=JSON.parse(buildReply(pages[0]!,false).content).body.elements[0].content;
  assert.match(result,/!\[上传\]\(img_v3_00abc_1\) \[外链\]\(https:\/\/example.com\/a%28b%29.png\) 文件 坏 图片/);
  assert(result.includes('附件 本地 \\![示例](https://example.com/x.png)'));
  assert(result.includes('[链接图片](https://example.com/)'));
  assert(result.includes('[参考图](https://example.com/y.png)'));
  assert(result.includes('`![内联](https://example.com/x.png)`'));
  assert(result.includes('````md\n```\n![例子](t3-context://v1/image/abc)\n```\n````'));
});

test('paginates fenced code by complete lines using actual Feishu JSON bytes',()=>{
  const lines=Array.from({length:170},(_,index)=>`// ${index} ${'🙂"<x>'.repeat(27)}`);
  const source=['```ts',...lines,'```'].join('\n');
  const {pages,overflow}=paginateBody(source,requestBytes,true);
  assert(!overflow);
  assert(pages.length>1);
  const rendered=pages.flatMap((elements,index)=>{
    assert(requestBytes(elements,index===0)<=MAX_CARD_REQUEST_BYTES);
    const payload=buildReply(elements,index===0);
    assert.equal(payload.content.includes('<at id='),index===0);
    const content=String(elements[0]?.content).split('\n');
    assert.equal(content.shift(),'```ts');
    assert.equal(content.pop(),'```');
    return content;
  });
  assert.deepEqual(rendered,lines);
});

test('repeats a Markdown table header across pages without splitting rows',()=>{
  const header='| 编号 | 说明 |\n| --- | --- |';
  const rows=Array.from({length:28},(_,index)=>`| ${index} | ${'🙂\\|'.repeat(220)} |`);
  const {pages,overflow}=paginateBody([header,...rows].join('\n'),requestBytes,true);
  assert(!overflow);
  assert(pages.length>1);
  const rendered=pages.flatMap((elements,index)=>{
    assert(requestBytes(elements,index===0)<=MAX_CARD_REQUEST_BYTES);
    const content=String(elements[0]?.content);
    assert(content.startsWith(header+'\n'));
    return content.slice(header.length+1).split('\n');
  });
  assert.deepEqual(rendered,rows);
});

test('renders a clean compact subagent card with status pill, cleaned summary, collapsible details and footer',()=>{
  const start='2026-01-01T00:00:00.000Z';
  const end='2026-01-01T00:02:18.000Z';
  const doc=JSON.parse(subagentCard({
    id:'s1',
    title:'Create ppe_madapter_test lane and dry-run deploy',
    harness:'Claude Code',
    model:'ark-hub/glm-5.3-flash[1m]',
    status:'completed',
    stepCount:7,
    detail:'Requested model glm-5.3-flash[1m]; the provider reported running glm-5.3-flash. 两步都已按指令完成，全程使用 `axon-cli deploy`，无错误。 ## 步骤 1: 创建泳道 **预览** 校验通过。' + '补充说明内容。'.repeat(18) + '…（详情已省略，请在 T3 查看）{"raw":"json"}',
    startedAt:start,
    completedAt:end,
    updatedAt:end,
  },true).content);
  assert.equal(doc.config.width_mode,'compact');
  assert.equal(
    doc.body.elements[0].content,
    "<text_tag color='green'>已完成</text_tag> **Create ppe\\_madapter\\_test lane and dry-run deploy**\n<font color='grey'>Claude · glm-5.3-flash\\[1m\\] · 2m 18s · 7 步</font>",
  );
  assert.match(doc.body.elements[1].content,/^<font color='grey'>两步都已按指令完成/);
  assert(!doc.body.elements[1].content.includes('Requested model'),'model fallback prefix should be stripped');
  assert(!doc.body.elements[1].content.includes('##'),'heading markers should be stripped');
  assert(!doc.body.elements[1].content.includes('```'),'code fences should be stripped');
  assert(!doc.body.elements[1].content.includes('详情已省略'),'ellipsis truncation tail should be stripped');
  assert.equal(doc.body.elements[2].tag,'collapsible_panel');
  assert.equal(doc.body.elements[2].expanded,false);
  assert.equal(doc.body.elements[2].header.title.content,'展开摘要');
  assert.equal(doc.body.elements[3].tag,'hr');
  assert.equal(doc.body.elements[4].content,"<font color='grey'>回复话题查看或继续</font>");
});

test('aggregates read-only subagents into one compact progress board',()=>{
  const start='2026-01-01T00:00:00.000Z';
  const doc=JSON.parse(subagentBoardCard([
    {id:'a',title:'整理纪要',status:'completed',model:'glm-4.5',detail:'x'.repeat(200),
      startedAt:'2025-12-31T23:59:00.000Z',completedAt:start,updatedAt:start},
    {id:'b',title:'第二项调查',status:'running',harness:'Agy',detail:'进行中',startedAt:start,updatedAt:start},
    {id:'c',title:'第三项调查',status:'waiting',updatedAt:start},
  ]).content);
  assert.equal(doc.config.width_mode,'compact');
  assert.equal(
    doc.body.elements[0].content,
    "<text_tag color='blue'>子任务进度</text_tag> <font color='blue'>▰▰</font><font color='grey'>▱▱▱</font> **已完成 1 / 3** <font color='grey'>· 运行中 1 · 等待中 1</font>",
  );
  const text=doc.body.elements.map((element:any)=>element.content).filter(Boolean).join('\n');
  assert.match(text,/<text_tag color='green'>已完成<\/text_tag> \*\*整理纪要\*\*/);
  assert.match(text,/glm-4\.5 · 1m/);
  assert.match(text,/<text_tag color='blue'>运行中<\/text_tag> \*\*第二项调查\*\*/);
  assert.match(text,/<text_tag color='orange'>等待中<\/text_tag> \*\*第三项调查\*\*/);
  assert(text.includes(`↳ ${'x'.repeat(109)}…`),'超长详情截断为 110 字内并带箭头前缀');
  assert(!text.includes('x'.repeat(110)),'主条不应直接展开超过 110 字');
  const detailPanel=doc.body.elements.find((el:any)=>el.tag==='collapsible_panel');
  assert(detailPanel,'超长摘要应附带折叠详情面板');
  assert.equal(detailPanel.header.title.content,'查看完整摘要 (1)');
  assert.match(text,/发 \/agents 查看本会话全部子任务/);
});

test('subagentBoardCard handles idle completion, running elapsed minutes, steps, activity and failure details panel', () => {
  const runningStart = new Date(Date.now() - 5 * 60_000 - 15_000).toISOString();
  const doneStart = '2026-01-01T00:00:00.000Z';
  const doneEnd = '2026-01-01T00:08:50.000Z';
  const mixed = JSON.parse(subagentBoardCard([
    {
      id: 'idle-done', title: '文档调研', status: 'idle', harness: 'Agy',
      model: 'Gemini 4 Neon (Extra High)', detail: '结论：已完成全部调研。',
      startedAt: doneStart, completedAt: doneEnd, updatedAt: doneEnd, stepCount: 6,
    },
    {
      id: 'idle-standby', title: '待命助手', status: 'idle', updatedAt: doneEnd,
    },
    {
      id: 'active-run', title: '单测修复', status: 'running', harness: 'Agy',
      startedAt: runningStart, updatedAt: runningStart, stepCount: 4,
      activity: '执行：npm test', detail: '旧进度描述',
    },
    {
      id: 'failed-one', title: '远程部署', status: 'failed',
      detail: '构建失败：退出码 1', startedAt: doneStart, completedAt: '2026-01-01T00:00:53.000Z', updatedAt: doneEnd,
    },
  ], { part: 2 }).content);

  assert.equal(
    mixed.body.elements[0].content,
    "<text_tag color='blue'>子任务进度 #2</text_tag> <font color='red'>▰▰▰▰</font><font color='grey'>▱</font> **已完成 3 / 4** <font color='grey'>· 失败 1 · 运行中 1</font>",
  );
  assert.match(mixed.body.elements[1].content, /<text_tag color='green'>已完成<\/text_tag> \*\*文档调研\*\*/);
  assert.match(mixed.body.elements[1].content, /Agy · Gemini 4 Neon \(Extra High\) · 8m 50s · 6 步/);
  assert.match(mixed.body.elements[1].content, /↳ 结论：已完成全部调研。/);
  assert.match(mixed.body.elements[2].content, /<text_tag color='turquoise'>已待命<\/text_tag> \*\*待命助手\*\*/);
  assert.match(mixed.body.elements[3].content, /已跑 5m · 4 步/);
  assert.match(mixed.body.elements[3].content, /↳ 执行：npm test/);
  assert(!mixed.body.elements[3].content.includes('旧进度描述'), '运行中应优先展示实时 activity');
  assert.match(mixed.body.elements[4].content, /<text_tag color='red'>失败<\/text_tag> \*\*远程部署\*\*/);
  assert.match(mixed.body.elements[4].content, /53s/);

  const panelEl = mixed.body.elements.find((el: any) => el.tag === 'collapsible_panel');
  assert(panelEl, '存在失败条目时应展示折叠详情面板');
  assert.equal(panelEl.header.title.content, '查看失败与完整摘要 (1)');
  assert.match(panelEl.elements[0].content, /\*\*远程部署\*\*\n构建失败：退出码 1/);

  // All finished cleanly (idle with completedAt) shows green tag, full green bar, and total span on round board.
  const doneAgents = [
    { id: 'd1', title: '任务一', status: 'idle' as const, startedAt: doneStart, completedAt: '2026-01-01T00:01:00.000Z', updatedAt: doneEnd },
    { id: 'd2', title: '任务二', status: 'completed' as const, startedAt: '2026-01-01T00:00:30.000Z', completedAt: doneEnd, updatedAt: doneEnd },
  ];
  const roundDone = JSON.parse(subagentBoardCard(doneAgents).content);
  assert.equal(
    roundDone.body.elements[0].content,
    "<text_tag color='green'>子任务进度</text_tag> <font color='green'>▰▰▰▰▰</font> **已完成 2 / 2** <font color='grey'>· 总耗时 8m 50s</font>",
  );
  // Overview board omits cross-round total span and displays truncation notice.
  const overviewDone = JSON.parse(subagentBoardCard(doneAgents, { heading: '会话子任务总览', totalCount: 15 }).content);
  assert.equal(
    overviewDone.body.elements[0].content,
    "<text_tag color='green'>会话子任务总览</text_tag> <font color='green'>▰▰▰▰▰</font> **已完成 2 / 2**",
  );
  assert.equal(overviewDone.body.elements.at(-1).content, "<font color='grey'>仅展示最近 2 / 15 个子任务</font>");
});

test('styles side chat, approval buttons and queue status pills with semantic tags',()=>{
  const side=render('T3 侧聊','帮忙申请 ACL 权限');
  assert.equal(side.body.elements[0].content,"<text_tag color='purple'>T3 侧聊</text_tag>");
  assert.equal(side.body.elements[2].tag,'hr');
  assert.match(side.body.elements[3].content,/在「回复话题」中继续侧聊/);

  const approval=render('需要审批','执行命令',[
    {label:'允许一次',token:'t1'},
    {label:'本会话允许',token:'t2'},
    {label:'拒绝',token:'t3'},
  ]);
  assert.equal(approval.body.elements[0].content,"<text_tag color='orange'>需要审批</text_tag>");
  const types=approval.body.elements[2].columns.map((col:any)=>col.elements[0].type);
  assert.deepEqual(types,['primary','default','danger']);

  const queue=render('已排队','队列第 1 条',[
    {label:'追加引导',token:'q1'},
    {label:'移除',token:'q2'},
  ],undefined,{statusOnly:true});
  assert.equal(queue.body.elements[0].content,"<text_tag color='orange'>已排队</text_tag> <font color='grey'>· 队列第 1 条</font>");
  assert.deepEqual(queue.body.elements[1].columns.map((col:any)=>col.elements[0].type),['primary','danger']);
});

test('masks email addresses with (at) in card content while preserving scoped packages and tags', () => {
  assert.equal(maskEmails('61978764+Yi-Jiao-Chan@users.noreply.github.com'), '61978764+Yi-Jiao-Chan(at)users.noreply.github.com');
  assert.equal(maskEmails('@larksuiteoapi/node-sdk and <at id="ou_123"></at>'), '@larksuiteoapi/node-sdk and <at id="ou_123"></at>');

  const doc = render('T3 回复', '邮箱 `alice+dev@example.com`、远端 `git@example.org:owner/repo.git` 和包 `@scope/pkg`');
  assert.match(doc.body.elements[0].content, /`alice\+dev\(at\)example\.com`/);
  assert.match(doc.body.elements[0].content, /`git\(at\)example\.org:owner\/repo\.git`/);
  assert(!doc.body.elements[0].content.includes('&lt;A&gt;'), 'masked emails in code spans must not emit HTML entities');
  assert.match(doc.body.elements[0].content, /@scope\/pkg/);

  const raw = JSON.stringify({
    schema: '2.0',
    body: {
      elements: [
        { tag: 'markdown', content: 'old payload user@test.io' },
        { tag: 'table', rows: [{ c0: 'Bob', c1: 'bob.smith@sub.domain.org' }] },
        { tag: 'plain_text', content: 'plain user@test.io' },
      ],
    },
  });
  const normalized = JSON.parse(normalizeCardContent(raw));
  assert.equal(normalized.body.elements[0].content, 'old payload user(at)test.io');
  assert.equal(normalized.body.elements[1].rows[0].c1, 'bob.smith(at)sub.domain.org');
  assert.equal(normalized.body.elements[2].content, 'plain user(at)test.io');
});

test('errorFields extracts numeric status and platform code without exposing messages', () => {
  const apiErr = Object.assign(new Error('sensitive body'), { status: 400, code: 230028 });
  assert.deepEqual(errorFields(apiErr), { kind: 'Error', status: 400, code: 230028 });
  assert.deepEqual(errorFields(new TypeError('bad')), { kind: 'TypeError' });
  assert.deepEqual(errorFields('raw'), { kind: 'UnknownError' });
});

test('embeds images and file attachment annotations inside user and reply cards', () => {
  const single = render('用户消息', '看图', [], undefined, {
    source: '用户消息',
    images: [{ key: 'img_v3_1', name: 'shot.png' }],
    files: ['trace.log'],
    filesInThread: true,
  });
  assert.equal(single.body.elements[2].tag, 'img');
  assert.equal(single.body.elements[2].img_key, 'img_v3_1');
  assert.equal(single.body.elements[2].preview, true);
  assert.match(single.body.elements[3].content, /附件（见回复话题）：trace\.log/);

  const imageOnly = render('用户消息', '', [], undefined, {
    source: '用户消息',
    bodyElements: [],
    images: [
      { key: 'img_v3_1', name: '1.png' },
      { key: 'img_v3_2', name: '2.png' },
      { key: 'img_v3_3', name: '3.png' },
      { key: 'img_v3_4', name: '4.png' },
    ],
  });
  assert.equal(imageOnly.body.elements.length, 2);
  assert.equal(imageOnly.body.elements[1].tag, 'img_combination');
  assert.equal(imageOnly.body.elements[1].combination_mode, 'bisect');
  assert.equal(imageOnly.body.elements[1].img_list.length, 4);

  const five = render('用户消息', '五张图', [], undefined, {
    source: '用户消息',
    images: [
      { key: 'img_v3_1', name: '1.png' },
      { key: 'img_v3_2', name: '2.png' },
      { key: 'img_v3_3', name: '3.png' },
      { key: 'img_v3_4', name: '4.png' },
      { key: 'img_v3_5', name: '5.png' },
    ],
    files: ['a.txt'],
    filesInThread: false,
  });
  assert.equal(five.body.elements[2].combination_mode, 'triple');
  assert.equal(five.body.elements[3].combination_mode, 'double');
  assert.match(five.body.elements[4].content, /附件：a\.txt/);
});

test('renders Fusion C footer with identity badge, performance line, and progress bars for context and quotas', () => {
  const twoLine = render('T3 回复', '完成。', [], undefined, {
    footerLayout: {
      identity: 'Agy · Gemini 4 Neon',
      effort: 'Medium',
      perf: ['首字 8.1s', '72 tok/s', '耗时 1m 11s'],
      context: { text: '455K/1.05M', bar: { percent: 43, color: 'blue' } },
      cache: { percent: 99 },
      quotas: [
        { label: '5h', percent: 86, bar: { percent: 86, color: 'green' }, reset: '20:40' },
        { label: '7d', percent: 92, bar: { percent: 92, color: 'green' } },
      ],
    },
    mention: 'ou_owner',
  });
  const elements = twoLine.body.elements;
  assert.equal(elements.at(-3).tag, 'hr');
  assert.equal(
    elements.at(-2).content,
    "<text_tag color='indigo'>Agy · Gemini 4 Neon</text_tag> <font color='grey'>Medium │ 首字 8.1s · 72 tok/s · 耗时 1m 11s</font>",
  );
  assert(!elements.at(-2).content.includes('<at id='));
  assert.equal(
    elements.at(-1).content,
    "<font color='blue'>▰▰</font><font color='grey'>▱▱▱</font> <font color='grey'>455K/1.05M</font><font color='grey'> · </font><font color='grey'>缓存 99%</font><font color='grey'> │ </font><font color='grey'>5h </font><font color='green'>▰▰▰▰</font><font color='grey'>▱</font><font color='grey'> 86% (20:40)</font><font color='grey'> · </font><font color='grey'>7d </font><font color='green'>▰▰▰▰▰</font><font color='grey'> 92% · </font><at id=\"ou_owner\"></at>",
  );
});

test('maskEmails preserves package version specifiers and multi_select_static omits initial_index', () => {
  const versionCard = render('T3 回复', '已安装 typescript@5.9.3 和 node@22.16.0，联系 dev@example.com。');
  const content = String(versionCard.body.elements[0].content);
  assert(content.includes('typescript@5.9.3'));
  assert(content.includes('node@22.16.0'));
  assert(content.includes('dev(at)example.com'));

  const formCard = render('需要回答', '请选择', [{ label: '提交', token: 'tok' }], [
    { id: 'q0', text: '多选', multiple: true, options: ['A', 'B'], initialIndex: 0 },
    { id: 'q1', text: '单选', multiple: false, options: ['X', 'Y'], initialIndex: 1 },
  ]);
  const form = formCard.body.elements.find((e: { tag?: string }) => e.tag === 'form');
  const multi = form.elements.find((e: { tag?: string }) => e.tag === 'multi_select_static');
  const single = form.elements.find((e: { tag?: string }) => e.tag === 'select_static');
  assert(!('initial_index' in multi));
  assert(!('initial_option' in multi));
  assert.equal(single.initial_option, 'option_1');
});

test('renders streaming status badge, cache write label, page note and failed visual placeholder', () => {
  const streamingCard = render('T3 正在回复', '部分内容', [], undefined, {
    footerLayout: {
      identity: 'Agy · Gemini 4 Neon',
      effort: 'High',
      perf: [],
    },
  });
  assert.equal(
    streamingCard.body.elements.at(-1).content,
    "<text_tag color='indigo'>Agy · Gemini 4 Neon</text_tag> <font color='grey'>High</font> <font color='blue'>生成中…</font>",
    'streaming card should append blue 生成中… badge on footer line 1',
  );

  const doneCard = render('T3 回复', '完整内容', [], undefined, {
    footerLayout: {
      identity: 'Agy · Gemini 4 Neon',
      effort: 'High',
      perf: ['首字 1.2s', '耗时 5s'],
      cache: { percent: 0, label: '写入缓存', color: 'grey' },
    },
  });
  assert(!doneCard.body.elements.at(-2).content.includes('生成中…'), 'completed card must not show 生成中…');
  assert.equal(
    doneCard.body.elements.at(-1).content,
    "<font color='grey'>写入缓存</font>",
    'cache write label should render in grey instead of red 0%',
  );

  const firstPage = render('T3 回复', '第一页', [], undefined, {
    pageNote: '第 1 / 2 页 · 续见下条',
    mention: 'ou_owner',
  });
  assert.equal(
    firstPage.body.elements.at(-1).content,
    "<font color='grey'>第 1 / 2 页 · 续见下条 · </font><at id=\"ou_owner\"></at>",
    'non-final page should render lightweight page note with mention intact',
  );

  const visualFallback = render('T3 回复', '分析完成', [], undefined, {
    failedVisuals: ['架构图'],
  });
  assert(
    visualFallback.body.elements.some((el: { content?: string }) =>
      typeof el.content === 'string' && el.content.includes("<font color='grey'>可视化「架构图」暂未同步，请在 T3 查看</font>")),
    'failed visuals should render grey placeholder note',
  );
});

test('subagentBoardCard stays within MAX_CARD_REQUEST_BYTES for 12 dense Chinese agents with quotes and avoids self-referential /agents hint', () => {
  const now = new Date().toISOString();
  const agents = Array.from({ length: 12 }, (_, i) => ({
    id: `dense-${i}`,
    title: `超长中文子任务标题_${i}_"quoted_identifier"_检查配置与代码边界_${'中文'.repeat(30)}`,
    harness: 'Agy',
    model: 'Gemini 4 Neon (Extra High)',
    status: 'failed' as const,
    stepCount: 25 + i,
    detail: `详细报错摘要_"field_name"_${'发生校验失败并输出详细堆栈定位信息，包含关键符号_与"引号"。'.repeat(25)}`,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  }));
  const msg = subagentBoardCard(agents, { heading: '会话子任务总览', totalCount: 12 });
  const wireBytes = Buffer.byteLength(JSON.stringify(
    feishuSendBody({ chatId: 'oc_test_chat_id_0123456789' }, msg, '00000000-0000-4000-8000-000000000000'),
  ));
  assert(wireBytes <= 29_000, `board card wire bytes (${wireBytes}) must stay <= 29000`);
  const doc = JSON.parse(msg.content);
  const footer = String(doc.body.elements.at(-1)?.content ?? '');
  assert(footer.includes('共 12 个子任务'), 'overview board with all items shown should display total count');
  assert(!footer.includes('/agents'), 'overview board should not tell user to run /agents again');
});

test('newSessionPickerCard renders plan B two-column layout and card() supports open_url jump buttons', () => {
  const picker = JSON.parse(newSessionPickerCard({
    intro: '说明',
    projects: ['repo-a', 'repo-b'],
    projectIndex: 0,
    projectToken: 'tok_proj',
    workspaceOptions: ['原地干活（项目根目录）', '新建分支（Worktree）'],
    workspaceIndex: 1,
    workspaceToken: 'tok_ws',
    branches: ['origin/main（默认）', 'main（当前）'],
    branchIndex: 0,
    models: ['Agy · Gemini 4 Neon'],
    modelIndex: 0,
    modelToken: 'tok_model',
    runtimeModes: ['全部权限（无需审批）', '每次审批'],
    runtimeModeIndex: 0,
    runtimeModeToken: 'tok_runtime',
    efforts: ['默认', 'medium'],
    effortIndex: 1,
    effortToken: 'tok_effort',
    firstInput: '测试任务',
    submitToken: 'tok_submit',
  }).content);
  assert.equal(picker.config.width_mode, 'default');
  assert.equal(picker.body.elements[2].tag, 'column_set', 'project and workspace selects sit side by side outside form');
  const outside = picker.body.elements.filter((e: { tag?: string }) => e.tag !== 'form');
  const outsideTokens = JSON.stringify(outside);
  assert(outsideTokens.includes('tok_model'), 'model select sits outside form with callback token');
  assert(outsideTokens.includes('tok_runtime'), 'runtimeMode select sits outside form with callback token');
  assert(outsideTokens.includes('tok_effort'), 'effort select sits outside form with callback token');
  const form = picker.body.elements.find((e: { tag?: string }) => e.tag === 'form');
  assert(form, 'form container must exist');
  assert.equal(form.elements[0].tag, 'column_set', 'worktree branch and custom branch input sit side by side');
  assert.equal(form.elements[0].columns[1].elements[1].required, false, 'custom branch name input is optional');

  const jump = render('会话已创建', '已完成', [{ label: '前往新群', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_123' }]);
  const btn = jump.body.elements.at(-1).columns[0].elements[0];
  assert.equal(btn.type, 'primary');
  assert.deepEqual(btn.behaviors, [{ type: 'open_url', default_url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_123' }]);
});

test('paginateBody caps native table components at 5 per card', () => {
  const table = (idx: number) => [
    `### 表格 ${idx}`,
    '| 列1 | 列2 | 列3 | 列4 |',
    '| --- | --- | --- | --- |',
    `| a${idx} | b${idx} | c${idx} | d${idx} |`,
  ].join('\n');
  const source = Array.from({ length: 7 }, (_, i) => table(i + 1)).join('\n\n');
  const { pages, overflow } = paginateBody(source, requestBytes, true);
  assert.equal(overflow, false, '7 个小表格应在 2 页内完成分页而不溢出');
  assert.equal(pages.length, 2, '7 个原生表格应自动拆分为 2 张卡片');
  for (const [pageIdx, page] of pages.entries()) {
    const count = page.filter(el => el.tag === 'table').length;
    assert(count <= 5, `第 ${pageIdx + 1} 页包含 ${count} 个原生 table，超出飞书单卡上限 5`);
  }
  assert.equal(pages[0]!.filter(el => el.tag === 'table').length, 5);
  assert.equal(pages[1]!.filter(el => el.tag === 'table').length, 2);
});

test('keeps raw < > inside inline and fenced code, omits backslashes in text_tag, and degrades file:// links', () => {
  const source = [
    '耗时 `< 1s`，路径 `POST /v1/<ref>/rpc`，双反引号 ``a ` < b``，正文 <at id="all">x</at> 与 \\`<tag>\\`。',
    '```<x>``` 紧跟正文 <font color="red">hi</font> 与未闭合 ` <at>',
    '```go\nif waitDur < 0 && count > 1 {\n  // git@example.org:team/repo.git\n}\n```',
    '> ```sh\n> echo <ok>\n\n<at id="all"></at>',
    '补齐 `.gitignore`、[install.sh](file:///workspace/scripts/install.sh) 与 [`config.json`](file:///workspace/config.json)，保留 [文档](https://example.com/docs) 与 `[demo](file:///workspace/demo)`。',
  ].join('\n\n');
  const { pages, overflow } = paginateBody(source, requestBytes, true);
  assert.equal(overflow, false, 'sample should fit in one page');
  const reply = JSON.parse(card('T3 回复', '', [], undefined, {
    bodyElements: pages[0]!,
    footerLayout: {
      identity: 'Claude Code · glm-5.3-flash[1m]',
      effort: 'High',
      perf: ['首字 1.2s'],
    },
  }).content);

  const body = String(reply.body.elements[0].content);
  assert(body.includes('`< 1s`'), 'inline code must keep raw < without &lt;');
  assert(body.includes('`POST /v1/<ref>/rpc`'), 'inline code placeholders must keep raw < >');
  assert(body.includes('``a ` < b``'), 'multi-backtick inline code must keep raw <');
  assert(body.includes('&lt;at id="all"&gt;x&lt;/at&gt;'), 'prose tags must remain HTML-escaped');
  assert(body.includes('\\`&lt;tag&gt;\\`'), 'escaped backticks must not open a code span');
  assert(body.includes('```<x>``` 紧跟正文 &lt;font color="red"&gt;hi&lt;/font&gt; 与未闭合 ` &lt;at&gt;'), 'triple-backtick inline code stays raw while following prose and unmatched backtick are escaped');
  assert(body.includes('```go\nif waitDur < 0 && count > 1 {\n  // git(at)example.org:team/repo.git\n}\n```'), 'fenced code keeps raw < > and masks emails with (at)');
  assert(body.includes('> ```sh\n> echo <ok>\n\n&lt;at id="all"&gt;&lt;/at&gt;'), 'exiting a blockquote must close an unclosed fence so following tags are escaped');
  assert(body.includes('补齐 `.gitignore`、install.sh 与 `config.json`'), 'file:// links should degrade to their label text');
  assert(body.includes('[文档](https://example.com/docs)'), 'https:// links must remain clickable');
  assert(body.includes('`[demo](file:///workspace/demo)`'), 'file:// text inside inline code must stay untouched');

  const direct = render('T3 回复', '查看 [notes.md](file:///workspace/notes.md#L10)');
  assert.equal(direct.body.elements[0].content, '查看 notes.md', 'direct card() should also degrade file:// links');

  const footerLine1 = String(reply.body.elements.at(-1).content);
  assert(footerLine1.includes("<text_tag color='indigo'>Claude Code · glm-5.3-flash[1m]</text_tag>"), 'text_tag must not insert Markdown backslashes before [1m]');

  const board = JSON.parse(subagentBoardCard([{
    id: 's-link',
    title: '调研任务',
    status: 'completed',
    detail: '报告已写入 [report.md](file:///workspace/report.md) 并完成校验。',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }], { heading: '子任务[1]' }).content);
  assert(String(board.body.elements[0].content).includes("<text_tag color='green'>子任务[1]</text_tag>"), 'board heading text_tag must not escape brackets with backslashes');
  assert(String(board.body.elements[1].content).includes('报告已写入 report.md 并完成校验。'), 'subagent detail should strip markdown link destinations');
});
