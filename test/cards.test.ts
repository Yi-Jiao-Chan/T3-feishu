import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answeredCard, card, normalizeCardContent } from '../src/cards.js';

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
  assert.equal(reply.body.elements[2].content,'```sh\n&gt; file\n```');
  assert.deepEqual(input.body.elements.map((element:any)=>element.tag),['markdown','markdown','markdown','hr','markdown']);
  assert.deepEqual(input.body.elements.at(-2),reply.body.elements.at(-2));
  assert.match(input.body.elements.at(-1).content,/用户消息 · T3/);
  assert.equal(reply.body.elements.at(-1).content,
    "<font color='grey'>Agy · **4 Hydrogen** (Low) · 上下文 29.54K/1.05M (3%) · </font><at id=\"ou_recipient\"></at>");
  const complex='> outer\n> > nested\n> ```sh\n> > file\n> ```';
  assert.equal(render('T3 回复',complex).body.elements[0].content,'> outer\n> > nested\n> ```sh\n> &gt; file\n> ```');
  assert(!render('T3 回复','hi',[],undefined,{mention:'all'}).body.elements[2].content.includes('<at'));
});

test('Mac attachment references keep their labels without becoming invalid Feishu image keys', () => {
  const text='只回复 MAC_ATTACH_OK [说明 (1).txt](t3-context://v1/file/file_id) ![截图.png](t3-context://v1/image/image_id) [website](https://example.com) ![native](img_valid)';
  const doc=render('用户消息',text);
  assert.equal(doc.body.elements[0].content,'只回复 MAC_ATTACH_OK 说明 (1).txt 截图.png [website](https://example.com) ![native](img_valid)');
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
  assert.equal(doc.body.elements[0].content,'已回答');
  assert.equal(doc.body.elements[1].content,'请选择 Alpha 或 Beta\n\n你的回答：Alpha\n\nPick several\n\n你的回答：A、B\n\nExplain\n\n你的回答：&lt;at id="all"&gt;\nplain text');
  assert(doc.body.elements.every((element:any)=>element.tag==='markdown'));
});
