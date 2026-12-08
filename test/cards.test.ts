import { test } from 'node:test';
import assert from 'node:assert/strict';
import { card } from '../src/cards.js';

function render(...args: Parameters<typeof card>): any {
  return JSON.parse(card(...args).content);
}

test('escapes native tags in markdown while retaining generated footer markup', () => {
  const doc = render('Agy / T3 回复', '**hello** <at id="all">x</at>', [], undefined, {source:'T3 <at>'});
  assert.equal(doc.body.elements[0].content, '**hello** &lt;at id="all"&gt;x&lt;/at&gt;');
  assert.equal(doc.body.elements[2].content, "<font color='grey'>T3 &lt;at&gt;</font>");
});

test('preserves callback tokens for normal buttons and form submission', () => {
  const normal = render('需要审批', 'approve', [{label:'同意',token:'approval-token'}]);
  assert.equal(normal.body.elements[2].columns[0].elements[0].behaviors[0].value.token, 'approval-token');
  const form = render('需要回答', 'answer', [{label:'提交',token:'answer-token'}], [{text:'选择 <at>',options:['A','B']}]);
  const elements = form.body.elements[2].elements;
  assert.equal(elements[0].content, '选择 &lt;at&gt;');
  assert.equal(elements[2].name, 'q0');
  assert.equal(elements[2].input_type, 'multiline_text');
  assert.deepEqual(elements[3].value, {token:'answer-token'});
  assert.equal(elements[3].form_action_type, 'submit');
  assert.equal(elements[3].name, 'submit');
  assert.equal(elements[3].behaviors, undefined);
});

test('collapses details and completed progress while running progress stays expanded', () => {
  const doc = render('需要审批', 'body', [], undefined, {details:'request <id>'});
  assert.equal(doc.body.elements[2].expanded, false);
  assert.equal(doc.body.elements[2].elements[0].content, 'request &lt;id&gt;');
  assert.equal(render('执行进度','正在运行').body.elements[0].expanded, true);
  assert.equal(render('执行进度','本轮已结束。').body.elements[0].expanded, false);
});
