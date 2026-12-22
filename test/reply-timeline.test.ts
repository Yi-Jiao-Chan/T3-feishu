import assert from 'node:assert/strict';
import test from 'node:test';
import { replyPlacements } from '../src/reply-timeline.js';
import type { ChatMessage, Json } from '../src/types.js';

function feed(){
  const items:Json[]=[], messages=new Map<string,ChatMessage>();
  const add=(id:string,role:ChatMessage['role'],text:string,fields:Json={})=>{
    messages.set(id,{id,role,text,createdAt:'2026-12-09T06:20:00Z',runId:'run',complete:true,attachments:[]});
    items.push({runId:'run',type:role==='assistant'?'assistant_message':'user_message',messageId:id,...fields});
  };
  const work=(type='command_execution',fields:Json={})=>items.push({type,runId:'run',...fields});
  const place=(status:string,deferFinal=false)=>Object.fromEntries(replyPlacements(items,messages,[{id:'run',status}],()=>deferFinal));
  return {add,work,place};
}

test('keeps explicit answers and steering order while folding interim narration',()=>{
  const f=feed();
  f.add('status-1','assistant','Checking current status');
  f.work();
  f.add('answer-1','assistant','The deployment started.',{phase:'final_answer'});
  f.add('steer-1','user','Change the input',{inputIntent:'steer'});
  f.add('status-2','assistant','Checking the new input');
  f.work();
  f.add('answer-2','assistant','The image is ready.',{phase:'final_answer'});
  f.add('steer-2','user','Run each test',{inputIntent:'promoted_queued_to_steer'});
  f.add('status-3','assistant','More status');
  f.work();
  f.add('answer-3','assistant','The final report');
  assert.deepEqual(f.place('running'),{
    'status-1':'progress','answer-1':'answer','status-2':'progress','answer-2':'answer',
    'status-3':'progress','answer-3':'pending',
  });
  assert.equal(f.place('completed')['answer-3'],'answer');
});

test('preserves async messages and the substantive reply before an interactive pause or thin sign-off',()=>{
  const f=feed();
  f.add('approach','assistant','The work is ready for your review.');
  f.work('user_input_request',{questionAnswer:{selections:['Alpha']}});
  f.add('async','assistant','A background result',{delivery:'async',phase:'commentary'});
  f.add('report','assistant',('Here are the confirmed details. ').repeat(9));
  f.work('dynamic_tool',{toolName:'t3_background_wait'});
  f.add('signoff','assistant','Done.');
  assert.deepEqual(f.place('completed'),{
    approach:'boundary-answer',async:'answer',report:'answer',signoff:'answer',
  });
});

test('waits for evidence before promoting an unclassified provider message',()=>{
  const f=feed();
  f.add('unclassified','assistant','I will check the details.');
  assert.deepEqual(f.place('running'),{unclassified:'pending'});
  f.work();
  f.add('steer','user','Go on',{inputIntent:'steer'});
  assert.deepEqual(f.place('running'),{unclassified:'progress'});
  f.add('final','assistant','Here is the result.');
  assert.deepEqual(f.place('completed'),{unclassified:'progress',final:'answer'});
});

test('treats Agy final tags during continuing work as progress and preserves true reply boundaries',()=>{
  const f=feed();
  const final={phase:'final_answer'};
  f.add('setup','assistant','The app is created. I am waiting for the results.',final);
  assert.equal(f.place('running',true).setup,'pending');
  f.work('notification');
  f.work('dynamic_tool',{toolName:'t3_background_wait'});
  assert.equal(f.place('running',true).setup,'pending');
  f.work('command_execution');
  assert.equal(f.place('running',true).setup,'progress');
  assert.equal(f.place('interrupted',true).setup,'progress');
  f.add('before-steer','assistant','The tests completed.',final);
  f.add('steer','user','Check one more thing',{inputIntent:'steer'});
  f.add('background-notice','assistant','The watch task completed.',{...final,delivery:'async'});
  f.work('file_search');
  f.add('final','assistant','Here is the final report.',final);
  assert.deepEqual(f.place('running',true),{
    setup:'progress','before-steer':'boundary-answer','background-notice':'answer',final:'pending',
  });
  assert.deepEqual(f.place('completed',true),{
    setup:'progress','before-steer':'boundary-answer','background-notice':'answer',final:'answer',
  });
});

test('classes Chinese interim narration as progress and keeps structured Chinese answers at boundaries',()=>{
  const f=feed();
  // Long enough that only shortNarration can keep it out of boundary answers.
  const narration='好的，我先梳理这两个模块的依赖关系，逐个确认它们的调用链路、共享状态和事件订阅，再检查最近一次发布引入的配置变更是否影响了它们的初始化顺序，同时排查上一轮遗留的定时任务是否存在重复触发或资源竞争的问题，避免遗漏任何隐藏的边界情况，稍等片刻，我马上回来汇报初步结论。';
  const structured='排查已完成，结论如下：\n\n- 部署队列整体正常，未发现消息积压、重复消费或长时间卡在执行中的迹象。\n- 失败集中在对象存储配额不足，扩容请求已经提交，等待平台审批通过后再观察一轮。\n- 通知服务的投递延迟已经回到正常水位，历史积压的告警也全部补发完成。';
  assert(narration.length>=120&&structured.length>=120);
  f.add('zh-narration','assistant',narration);
  f.add('steer-1','user','优先看第一个模块',{inputIntent:'steer'});
  f.add('zh-structured','assistant',structured);
  f.add('steer-2','user','顺便补发历史告警',{inputIntent:'steer'});
  f.add('zh-final','assistant','两个问题都已处理完成。');
  assert.deepEqual(f.place('running'),{
    'zh-narration':'progress','zh-structured':'boundary-answer','zh-final':'pending',
  });
  assert.deepEqual(f.place('completed'),{
    'zh-narration':'progress','zh-structured':'boundary-answer','zh-final':'answer',
  });
});

test('demotes unclassified Agy messages after real tools but keeps schedule waits pending', () => {
  const f = feed();
  f.add('step-1', 'assistant', '我先查一下当前日志。');
  assert.equal(f.place('running', true)['step-1'], 'pending', '无后续工具时保持 pending');
  f.work('dynamic_tool', { toolName: 'Run schedule' });
  assert.equal(f.place('running', true)['step-1'], 'pending', 'schedule 定时等待不算继续干活');
  f.work('command_execution');
  assert.equal(f.place('running', true)['step-1'], 'progress', '即便 phase 为 undefined，出现实质工具后应立即转为 progress');
});

test('demotes unclassified Claude/Codex messages once real tools follow and ignores TodoWrite housekeeping', () => {
  const f = feed();
  f.add('mid-claude', 'assistant', '### 排查思路\n\n- 先检查配置初始化顺序\n- 再运行全量单测定位失败用例');
  assert.equal(f.place('running', false)['mid-claude'], 'pending', '无后续工具时保持 pending');
  f.work('dynamic_tool', { toolName: 'TodoWrite' });
  assert.equal(f.place('running', false)['mid-claude'], 'pending', 'TodoWrite 属于 housekeeping，不算新工作');
  f.work('command_execution');
  assert.equal(f.place('running', false)['mid-claude'], 'progress', '即使 deferFinal=false，phase 未定义且后跟实质工具也应立刻归入 progress');

  // 整轮结束时：实质结论后紧跟 TodoWrite + 简短收尾，前置实质结论仍保留为 answer
  const g = feed();
  g.add('report', 'assistant', '排查已完成，两处配置冲突已全部修正并验证通过。'.repeat(9));
  g.work('dynamic_tool', { toolName: 'TodoWrite' });
  g.add('done', 'assistant', '已完成。');
  assert.deepEqual(g.place('completed', false), { report: 'answer', done: 'answer' });
});

test('marks active-run assistant messages without a turn item yet as pending', () => {
  const messages = new Map<string, ChatMessage>([
    ['u1', { id: 'u1', role: 'user', text: '测试额度', createdAt: '2026-12-22T04:24:16Z', runId: 'run', complete: true, attachments: [] }],
    ['orphan-active', { id: 'orphan-active', role: 'assistant', text: '我先加载 skill 看看。', createdAt: '2026-12-22T04:24:24Z', runId: 'run', complete: true, attachments: [] }],
    ['orphan-settled', { id: 'orphan-settled', role: 'assistant', text: '已完成。', createdAt: '2026-12-22T04:25:59Z', runId: 'done-run', complete: true, attachments: [] }],
    ['orphan-pruned', { id: 'orphan-pruned', role: 'assistant', text: '历史回复。', createdAt: '2026-12-22T03:00:00Z', runId: 'old-run', complete: true, attachments: [] }],
  ]);
  const placements = replyPlacements(
    [],
    messages,
    [{ id: 'run', status: 'running' }, { id: 'done-run', status: 'completed' }],
  );
  assert.equal(placements.get('orphan-active'), 'pending', '活跃轮次中尚未拿到 turn-item 的 assistant 消息必须挂起为 pending');
  assert.equal(placements.get('orphan-settled'), undefined, '已结束轮次的无 item 消息不应卡死在 pending');
  assert.equal(placements.get('orphan-pruned'), undefined, '超出 runs 窗口的历史消息保持未分类以兼容展示');
  assert.equal(placements.get('u1'), undefined, '用户消息不参与 replyPlacement');
});
