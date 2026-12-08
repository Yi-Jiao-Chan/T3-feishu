import assert from 'node:assert/strict';
import test from 'node:test';
import { clipPreview, publicToolText, toolPreview } from '../src/tool-preview.js';

test('tool previews remove credentials and controls while retaining commands, diffs and output',()=>{
  const value=publicToolText('curl -H "Authorization: Bearer abcdef123456"\nAPI_KEY="secret-value"\nTOKEN=hidden\nknown-credential\u202e\u0000\tresult',['known-credential']);
  for(const secret of ['abcdef123456','secret-value','hidden','known-credential','\u202e','\u0000'])assert(!value.includes(secret));
  assert(value.includes('curl'));assert(value.includes('\n'));assert(value.includes('\tresult'));
  assert.equal(clipPreview('short',10),'short');
  const clipped=clipPreview('开头'+ '🧪'.repeat(2000)+'结尾',100);
  assert(clipped.startsWith('开头'));assert(clipped.endsWith('结尾'));assert.match(clipped,/省略/);assert(Array.from(clipped).length<=100);
});

test('projects only typed public tool fields across search, file changes and subagents',()=>{
  assert.deepEqual(toolPreview({type:'file_search',pattern:'needle',results:[{fileName:'a.ts',line:4,preview:'matched line',secret:'private'}]}),{input:'needle',output:'a.ts:4\nmatched line'});
  assert.deepEqual(toolPreview({type:'web_search',patterns:['term'],results:[{title:'Docs',url:'https://example.com',snippet:'text'}]}),{input:'term',output:'Docs\nhttps://example.com\ntext'});
  assert.deepEqual(toolPreview({type:'subagent',prompt:'Check tests',progress:'Running',result:'Passed'}),{input:'Check tests',output:'Passed'});
  assert.deepEqual(toolPreview({type:'file_change',fileName:'a.ts',changes:[{operation:'update',path:'a.ts'}],oldStr:'before',newStr:'after'}),{input:'a.ts\nupdate a.ts',output:'原内容：\nbefore\n\n新内容：\nafter'});
  assert.deepEqual(toolPreview({type:'system_notice',input:'do not forward',output:'private'}),{});
  assert(!('exitCode' in toolPreview({type:'command_execution',input:'pwd',output:'done'})));
});
