import assert from 'node:assert/strict';
import test from 'node:test';
import { clipPreview, publicToolText, toolPreview, toolSummaryTitle } from '../src/tool-preview.js';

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

test('formats concise readable tool summary titles across all tool types',()=>{
  assert.equal(toolSummaryTitle({type:'command_execution',input:'npx tsc --noEmit && npm test\necho done'},'命令执行'),'执行：npx tsc --noEmit && npm test');
  assert.equal(toolSummaryTitle({type:'file_change',fileName:'/abs/path/src/cards.ts'},'文件修改'),'修改 src/cards.ts');
  assert.equal(toolSummaryTitle({type:'file_change',changes:[{path:'src/a.ts'},{path:'src/b.ts'}]},'文件修改'),'修改 src/a.ts 等 2 个文件');
  assert.equal(toolSummaryTitle({type:'dynamic_tool',toolName:'Read',input:{Path:'/home/user/proj/src/t3.ts'}},'工具调用'),'读取 src/t3.ts');
  assert.equal(toolSummaryTitle({type:'dynamic_tool',toolName:'Grep',input:{pattern:'housekeepingTool'}},'工具调用'),'搜索：housekeepingTool');
  assert.equal(toolSummaryTitle({type:'subagent',title:'调研代码库'},'子任务'),'子任务：调研代码库');
  assert.equal(toolSummaryTitle({type:'command_execution',input:'curl -H "Authorization: Bearer secret123456"'},'命令执行'),'执行：curl -H "Authorization: Bearer [敏感内容已省略]"');
});

test('publicToolText resists ReDoS and redacts ANSI-wrapped secrets, Basic auth, URL creds and PEM keys',()=>{
  const pathological='a-'.repeat(50_000)+'end';
  const started=Date.now();
  const out=publicToolText(pathological);
  assert.equal(out,pathological);
  assert(Date.now()-started<200,`ReDoS guard failed: took ${Date.now()-started}ms`);

  const wrapped=publicToolText(
    'curl -H "Authorization: Basic dXNlcjpwYXNz" https://alice:s3cr3t@example.com/api\n'+
    'my-\x1b[32msecret\x1b[0m-val\n'+
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ['my-secret-val'],
  );
  for(const secret of ['dXNlcjpwYXNz','s3cr3t','my-secret-val','MIIEowIBAAKCAQEA'])assert(!wrapped.includes(secret));
  assert(wrapped.includes('https://[敏感内容已省略]@example.com/api'));
  assert(wrapped.includes('Basic [敏感内容已省略]'));
});

test('clipPreview and toolPreview use tail-heavy truncation for failed outputs',()=>{
  const headNoise='LOG_HEAD_'.repeat(300);
  const tailTrace='Error: fatal crash at src/app.ts:42\n    at main (src/app.ts:10:3)';
  const combined=headNoise+'\n'+tailTrace;

  const tailClipped=clipPreview(combined,160,{tailHeavy:true});
  assert(tailClipped.endsWith(tailTrace),'tailHeavy clipPreview should preserve full trailing error trace');
  const [beforeMarker,afterMarker]=tailClipped.split('\n…（详情已省略，请在 T3 查看）\n');
  assert(beforeMarker!==undefined&&afterMarker!==undefined,'tailHeavy clipPreview should include omission marker');
  assert(Array.from(afterMarker).length>Array.from(beforeMarker).length*2,'tailHeavy should allocate roughly 3/4 budget to tail');

  const bigOutput='H'.repeat(3000)+'\n'+tailTrace;
  const failedByExit=toolPreview({type:'command_execution',input:'npm test',output:bigOutput,exitCode:1});
  assert(failedByExit.output?.endsWith(tailTrace),'non-zero exitCode should preserve trailing stack trace');
  const failedByStatus=toolPreview({type:'command_execution',input:'npm test',output:bigOutput,status:'failed'});
  assert(failedByStatus.output?.endsWith(tailTrace),'failed status should preserve trailing stack trace');
  const okOutput=toolPreview({type:'command_execution',input:'npm test',output:bigOutput,exitCode:0});
  const [okHead,okTail]=okOutput.output!.split('\n…（详情已省略，请在 T3 查看）\n');
  assert(Array.from(okHead!).length>Array.from(okTail!).length,'successful output should keep head-heavy truncation');
});
