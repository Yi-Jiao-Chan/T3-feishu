import assert from 'node:assert/strict';
import test from 'node:test';
import { closeCotSegment, nextCotSegment, planCot, type CotState } from '../src/cot.js';
import type { CotDocument, CotEvent, CotItem } from '../src/types.js';

const timestamp = 1_800_000_000_000;
const reason = (id: string, text: string, complete = false): CotItem => ({
  id, kind: 'reasoning', text, complete, timestamp,
});
const tool = (id: string, status: CotItem['status'], title = id): CotItem => ({
  id, kind: 'tool', title, status, timestamp,
});
const document = (items: CotItem[], status: CotDocument['status'] = 'inProgress'): CotDocument => ({
  threadId: 'remote-thread', runId: 'native-run', status, items, createdAt: new Date(timestamp).toISOString(),
});

const types = (events: CotEvent[]): string[] => events.map(e => e.event_type);
interface WirePayload {
  messageId?: string;
  toolCallId?: string;
  runId?: string;
  threadId?: string;
  delta?: string;
  content?: string;
  status?: string;
  code?: string;
  isError?: boolean;
}

const payload = (event: CotEvent): WirePayload => JSON.parse(event.content);
const bodies = (events: CotEvent[], type: string): WirePayload[] =>
  events.filter(e => e.event_type === type).map(payload);
const text = (events: CotEvent[]): string =>
  bodies(events, 'REASONING_MESSAGE_CONTENT').map(x => x.delta).join('');

function drain(doc: CotDocument, confirmed?: CotState) {
  const events: CotEvent[] = [];
  const batches: number[] = [];
  for (let i = 0; i < 100; i++) {
    const batch = planCot(doc, confirmed, timestamp);
    assert.ok(batch.events.length <= 50);
    events.push(...batch.events);
    batches.push(batch.events.length);
    if (batch.caughtUp || batch.rollover) return { ...batch, events, batches };
    assert.ok(batch.events.length > 0, 'an incomplete batch must make progress');
    // The application persists this JSON between acknowledged batches.
    confirmed = JSON.parse(JSON.stringify(batch.state)) as CotState;
  }
  assert.fail('planner did not catch up or roll over');
}

function seal(doc: CotDocument, state: CotState) {
  const events: CotEvent[] = [];
  const batches: number[] = [];
  while (!state.segmentFinished) {
    const batch = closeCotSegment(doc, state, timestamp);
    assert.ok(batch.events.length > 0 && batch.events.length <= 50);
    events.push(...batch.events);
    batches.push(batch.events.length);
    state = batch.state;
  }
  return { state, events, batches };
}

function assertClock(events: CotEvent[]): void {
  let previous = 0;
  for (const event of events) {
    assert.ok(event.timestamp > previous);
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 4096);
    previous = event.timestamp;
  }
}

test('confirmed progress stays immutable and re-reading it emits no events', () => {
  const doc = document([reason('item', '进展')]);
  const first = planCot(doc, undefined, timestamp);
  assert.deepEqual(types(first.events), [
    'RUN_STARTED', 'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
  ]);
  const saved = structuredClone(first.state);
  assert.deepEqual(planCot(doc, first.state, timestamp).events, []);

  const advanced = document([reason('item', '进展一', true)]);
  const a = planCot(advanced, first.state, timestamp);
  assert.deepEqual(a, planCot(advanced, first.state, timestamp));
  assert.deepEqual(first.state, saved);
  assert.equal(text(a.events), '一');
  assert.deepEqual(types(a.events), ['REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END', 'REASONING_END']);
  assert.equal(payload(a.events[0]!).messageId, payload(first.events[1]!).messageId);
});

test('a correction ends the previous reasoning entity and starts a new generation', () => {
  const first = planCot(document([reason('id', '甲')]), undefined, timestamp);
  const changed = planCot(document([reason('id', '乙', true)]), first.state, timestamp);
  const oldId = payload(first.events[1]!).messageId;
  const revisedId = bodies(changed.events, 'REASONING_START')[0]!.messageId;
  assert.notEqual(revisedId, oldId);
  assert.equal(payload(changed.events[0]!).messageId, oldId);
  assert.equal(text(changed.events), '公开进度已更正：\n乙');

  const extended = planCot(document([reason('id', '乙🧪', true)]), changed.state, timestamp);
  assert.equal(text(extended.events), '🧪');
  assert.notEqual(bodies(extended.events, 'REASONING_START')[0]!.messageId, revisedId);
});

test('tool completion records the observed outcome and leaves declined calls uncounted', () => {
  const running = planCot(document([tool('build', 'inProgress', '构建'), tool('skip', 'declined', '部署')]), undefined, timestamp);
  assert.equal(bodies(running.events, 'TOOL_CALL_START').length, 1);
  assert.deepEqual(bodies(running.events, 'TOOL_CALL_ARGS').map(x => x.delta), ['{}']);
  assert.equal(bodies(running.events, 'TOOL_CALL_RESULT').length, 0);
  assert.match(text(running.events), /部署 · 已拒绝/);
  const error = planCot(document([tool('build', 'failed', '构建'), tool('skip', 'declined', '部署')]), running.state, timestamp);
  const result = bodies(error.events, 'TOOL_CALL_RESULT')[0]!;
  assert.equal(result.toolCallId, bodies(running.events, 'TOOL_CALL_START')[0]!.toolCallId);
  assert.equal(result.status, 'error');
  assert.equal(result.isError, true);
  assert.match(result.content!, /执行失败/);
});

test('in-progress tool title or input changes stay silent until the terminal result', () => {
  const start = planCot(document([tool('build', 'inProgress', '构建')]), undefined, timestamp);
  assert.deepEqual(types(start.events), ['RUN_STARTED', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']);
  const renamed = planCot(document([tool('build', 'inProgress', '部署')]), start.state, timestamp);
  assert.deepEqual(renamed.events, []);
  const detailed = planCot(document([{ ...tool('build', 'inProgress', '部署'), input: 'ls' }]), renamed.state, timestamp);
  assert.deepEqual(detailed.events, []);
  const done = planCot(document([{ ...tool('build', 'completed', '部署'), input: 'ls', output: 'ok' }]), detailed.state, timestamp);
  assert.equal(text(done.events), '');
  assert.equal(bodies(done.events, 'TOOL_CALL_START').length, 0);
  const result = bodies(done.events, 'TOOL_CALL_RESULT')[0]!;
  assert.match(result.content!, /当前动作：部署/);
  assert.match(result.content!, /执行内容：/);
  assert.match(result.content!, /ls/);
  assert.match(result.content!, /ok/);
  assert.equal(planCot(document([{ ...tool('build', 'completed', '部署'), input: 'ls', output: 'ok' }]), done.state, timestamp).events.length, 0);
});

test('native tool arguments and results contain real command/output and survive persisted cursors',()=>{
  const item={...tool('cmd','inProgress','命令执行'),input:'printf hello'};
  const first=drain(document([item]));
  assert.equal(JSON.parse(bodies(first.events,'TOOL_CALL_ARGS')[0]!.delta!).input,'printf hello');
  const saved=JSON.parse(JSON.stringify(first.state)) as CotState;
  const done=drain(document([{...item,status:'completed',output:'hello',exitCode:0}],'completed'),saved);
  const result=bodies(done.events,'TOOL_CALL_RESULT')[0]!;
  assert.match(result.content!,/printf hello/);assert.match(result.content!,/hello/);assert(result.content!.includes('执行内容：'));assert(result.content!.includes('结果：'));
  assert.equal((result as any).exitCode,0);assert.equal(result.isError,false);
  assert(!result.content!.includes('已完成'));assertClock([...first.events,...done.events]);
  assert.equal(planCot(document([{...item,status:'completed',output:'hello',exitCode:0}],'completed'),done.state,timestamp).events.length,0);
  const late=drain(document([{...item,status:'completed',output:'real output'}]),saved);
  const revised=drain(document([{...item,status:'completed',output:'corrected output'}]),late.state);
  assert.match(bodies(revised.events,'TOOL_CALL_RESULT')[0]!.content!,/corrected output/);
  const declined=drain(document([{...item,status:'declined',output:'User declined tool execution.'}],'completed'));
  assert.equal(bodies(declined.events,'TOOL_CALL_START').length,0);assert.match(text(declined.events),/printf hello/);assert.match(text(declined.events),/User declined/);
});

test('tool previews share the wire budget and close code fences for long escaped Unicode results',()=>{
  const input='START '+'🧪界"\\\n```'.repeat(700)+' INPUT_END',output='OUTPUT_START '+ '界🧪"\\\n````'.repeat(1000)+' OUTPUT_END';
  const completed=drain(document([{...tool('large','failed','执行'),input,output,exitCode:2}],'completed'));
  const result=bodies(completed.events,'TOOL_CALL_RESULT')[0]!;
  assertClock(completed.events);assert.match(result.content!,/执行内容/);assert.match(result.content!,/结果/);assert.match(result.content!,/省略/);assert.match(result.content!,/OUTPUT_END/);assert.match(result.content!,/退出码：2/);
  assert.equal(result.status,'error');assert.equal((result as any).exitCode,2);
});

test('finished, failed and interrupted documents close the current lifecycle once', () => {
  for (const [status, type, terminal] of [
    ['completed', 'RUN_FINISHED', { status: 'done' }],
    ['interrupted', 'RUN_FINISHED', { status: 'interrupted' }],
    ['failed', 'RUN_ERROR', { code: 'NATIVE_TURN_FAILED' }],
  ] as const) {
    const active = planCot(document([reason('thought', 'x'), tool('task', 'inProgress')]), undefined, timestamp);
    const done = drain(document([tool('task', 'inProgress')], status), active.state);
    assert.equal(done.state.finished, true);
    assert.equal(done.events.at(-1)!.event_type, type);
    const actual = payload(done.events.at(-1)!);
    assert.deepEqual('code' in terminal ? { code: actual.code } : { status: actual.status }, terminal);
    assert.equal(bodies(done.events, 'REASONING_END').length, 1);
    assert.deepEqual(bodies(done.events, 'TOOL_CALL_RESULT').map(x => x.content), ['结束状态未确认']);
    assert.ok(bodies(done.events, 'TOOL_CALL_RESULT').every(x => x.status !== 'completed'));

    const snapshot = planCot(document([reason('late', 'late')]), done.state, timestamp);
    assert.equal(snapshot.caughtUp, true);
    assert.deepEqual(snapshot.events, []);
    assert.throws(() => nextCotSegment(document([]), done.state), /rollover/);
    assertClock([...active.events, ...done.events]);
  }
});

test('large nested-JSON UTF-8 content splits by code point and obeys both wire limits', () => {
  const message = '界🧪"\\\n\u0000'.repeat(14000);
  const result = drain(document([reason('__proto__', message, true)], 'completed'));
  assert.equal(result.batches[0], 50);
  assert.ok(result.batches.length > 1);
  assert.equal(result.caughtUp, true);
  assert.equal(text(result.events), message);
  assertClock(result.events);
  for (const part of bodies(result.events, 'REASONING_MESSAGE_CONTENT')) {
    assert.equal(part.delta, part.delta!.toWellFormed());
  }
});

test('rollover keeps acknowledged text, reports a later tool result once, and carries the clock', () => {
  const items = Array.from({ length: 223 }, (_, i) => tool(String(i), 'completed'));
  const initial = document([...items, tool('pending', 'inProgress'), reason('stream', '已发送：')]);
  const first = drain(initial);
  assert.equal(first.state.eventCount, 899);
  const growingText = '新增🧪'.repeat(2400);
  const growing = document([...items, tool('pending', 'inProgress'), reason('stream', '已发送：' + growingText)]);
  const boundary = drain(growing, first.state);
  assert.equal(boundary.state.eventCount, 900);
  assert.equal(boundary.rollover, true);

  const sealed = seal(growing, boundary.state);
  assert.equal(sealed.state.eventCount, 908);
  assert.equal(sealed.state.finished, false);
  assert.equal(bodies(sealed.events, 'TOOL_CALL_RESULT').length, 0);
  assert.match(text(sealed.events), /下一条/);

  const next = nextCotSegment(growing, sealed.state);
  const latest = document([...items, tool('pending', 'completed'), reason('stream', '已发送：' + growingText, true)]);
  const after = drain(latest, next);
  assert.equal(after.caughtUp, true);
  assert.equal(text(boundary.events) + text(after.events), growingText);
  assert.deepEqual(bodies(after.events, 'TOOL_CALL_RESULT').map(x => x.content), ['已完成']);
  assert.notEqual(bodies(first.events, 'RUN_STARTED')[0]!.runId, bodies(after.events, 'RUN_STARTED')[0]!.runId);
  assert.equal(bodies(first.events, 'RUN_STARTED')[0]!.threadId, bodies(after.events, 'RUN_STARTED')[0]!.threadId);
  assert.notEqual(bodies(first.events, 'REASONING_START')[0]!.messageId,
    bodies(after.events, 'REASONING_START')[0]!.messageId);
  assert.deepEqual(planCot(latest, after.state, timestamp).events, []);
  assertClock([...first.events, ...boundary.events, ...sealed.events, ...after.events]);
});

test('rollover reserves enough hard-budget slots for every simultaneously open entity', () => {
  const doc = document(Array.from({ length: 380 }, (_, i) => reason(String(i), '进度' + i)));
  const boundary = drain(doc);
  assert.equal(boundary.rollover, true);
  assert.ok(boundary.state.eventCount < 900);
  const finished = seal(doc, boundary.state);
  assert.ok(finished.state.eventCount <= 1000);
  assert.ok(finished.batches.length > 1);

  const all = [...boundary.events, ...finished.events];
  const reasoningIds = (type: string) => bodies(all, type).map(x => x.messageId).sort();
  assert.deepEqual(reasoningIds('REASONING_START'), reasoningIds('REASONING_END'));
  assert.deepEqual(reasoningIds('REASONING_MESSAGE_START'), reasoningIds('REASONING_MESSAGE_END'));
  assert.equal(all.at(-1)!.event_type, 'RUN_FINISHED');
  assertClock(all);
});

test('RUN_ERROR includes redacted brief title of the last failed tool when present', () => {
  const withFailedTools = drain(document([
    { ...tool('t1', 'failed'), title: '执行：npm run build' },
    { ...tool('t2', 'failed'), title: '执行：curl -H "Authorization: Bearer secret_token_12345" https://api.example.com' },
  ], 'failed'));
  const errEvent = bodies(withFailedTools.events, 'RUN_ERROR')[0];
  assert.ok(errEvent, 'RUN_ERROR event should be emitted');
  assert.equal(errEvent.code, 'NATIVE_TURN_FAILED', 'error code should stay NATIVE_TURN_FAILED');
  assert.match(String(errEvent.message), /^本轮执行失败（执行：curl -H "Authorization: Bearer \[敏感内容已省略\]"/, 'RUN_ERROR should include redacted last failed tool title');
  assert(!String(errEvent.message).includes('secret_token_12345'), 'RUN_ERROR must redact credentials in tool title');

  const withoutFailedTool = drain(document([tool('t1', 'completed')], 'failed'));
  const fallbackErr = bodies(withoutFailedTool.events, 'RUN_ERROR')[0];
  assert.equal(fallbackErr?.message, '本轮执行失败，请在 T3 查看详情。', 'RUN_ERROR without failed tool should keep default message');
});
