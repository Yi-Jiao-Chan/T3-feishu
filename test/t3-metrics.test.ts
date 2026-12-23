import assert from 'node:assert/strict';
import test from 'node:test';
import { RunStreamTracker, runReplyMetadata } from '../src/t3-metrics.js';

test('RunStreamTracker evicts oldest entry past 512 runs and excludes gaps > STREAM_GAP_MS', t => {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: base });

  const tracker = new RunStreamTracker();
  for (let i = 0; i < 513; i++) {
    tracker.record('turn-item.created', {
      runId: `run-${i}`,
      id: `item-${i}`,
      type: 'assistant_message',
      text: 'a',
      startedAt: new Date(base).toISOString(),
    });
  }
  assert.equal(tracker.metrics.size, 512, 'tracker must cap retained runs at 512');
  assert.equal(tracker.metrics.has('run-0'), false, 'oldest run should be evicted when exceeding 512');
  assert.equal(tracker.metrics.has('run-512'), true, 'newest run should be retained');

  // Verify STREAM_GAP_MS (3500ms) exclusion
  const gapRun = 'run-gap';
  tracker.record('turn-item.updated', {
    runId: gapRun,
    id: 'msg-1',
    type: 'assistant_message',
    text: 'hello',
    startedAt: new Date(Date.now()).toISOString(),
  });
  t.mock.timers.tick(1000);
  tracker.record('turn-item.updated', {
    runId: gapRun,
    id: 'msg-1',
    type: 'assistant_message',
    text: 'hello world',
  });
  // Gap of 4000ms (> 3500ms) must be excluded from activeStreamMs and lastPhaseStreamMs
  t.mock.timers.tick(4000);
  tracker.record('turn-item.updated', {
    runId: gapRun,
    id: 'msg-1',
    type: 'assistant_message',
    text: 'hello world again',
  });
  t.mock.timers.tick(500);
  tracker.record('turn-item.updated', {
    runId: gapRun,
    id: 'msg-1',
    type: 'assistant_message',
    text: 'hello world again!',
  });

  const m = tracker.metrics.get(gapRun);
  assert.ok(m, 'gap run metrics should exist');
  assert.equal(m.activeStreamMs, 1500, 'activeStreamMs should include 1000ms + 500ms and exclude 4000ms gap');
  assert.equal(m.lastPhaseStreamMs, 1500, 'lastPhaseStreamMs should match activeStreamMs when no tool occurred');
});

test('runReplyMetadata applies bootedAt restart guard on long TTFT', () => {
  const startMs = Date.parse('2026-01-01T00:00:00.000Z');
  const firstOutMs = startMs + 150_000; // 150s (> 120s)
  const endMs = startMs + 160_000;

  const runs = [{
    id: 'run-1',
    ordinal: 1,
    status: 'completed',
    providerThreadId: 'pt-1',
    startedAt: new Date(startMs).toISOString(),
    completedAt: new Date(endMs).toISOString(),
  }];
  const projection = {
    attempts: [{ id: 'att-1', runId: 'run-1', providerTurnId: 'turn-1' }],
    providerTurns: [{
      id: 'turn-1',
      runAttemptId: 'att-1',
      ordinal: 1,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      completedAt: new Date(endMs).toISOString(),
      turnTokenUsage: { inputTokens: 100, outputTokens: 200 },
    }],
    turnItems: [{
      id: 'item-1',
      runId: 'run-1',
      providerTurnId: 'turn-1',
      type: 'assistant_message',
      text: 'done',
      startedAt: new Date(firstOutMs).toISOString(),
      completedAt: new Date(endMs).toISOString(),
    }],
  };

  // Process booted after run started -> !observedFromStart && ttftMs > 120_000 => discarded
  const afterRestart = runReplyMetadata(projection, runs, undefined, startMs + 60_000).get('run-1');
  assert.equal(afterRestart?.turnMetrics?.ttftMs, undefined, 'unobserved run with >120s static TTFT must discard ttftMs');

  // Process booted before run started -> observedFromStart => keep real long TTFT
  const observed = runReplyMetadata(projection, runs, undefined, startMs - 10_000).get('run-1');
  assert.equal(observed?.turnMetrics?.ttftMs, 150_000, 'observed run must preserve real >120s TTFT');
});

test('runReplyMetadata falls back to estimated assistant text tokens/s for multi-step tool runs without step usage', () => {
  const startMs = Date.parse('2026-01-01T00:00:00.000Z');
  const msgStartMs = startMs + 5_000;
  const msgEndMs = startMs + 7_000; // 2s
  const text = '这是一段用于测试多步工具回退速率估算的中文回复内容，长度足够产生稳定的吞吐率。';

  const runs = [{
    id: 'run-tool',
    ordinal: 1,
    status: 'completed',
    providerThreadId: 'pt-1',
    startedAt: new Date(startMs).toISOString(),
    completedAt: new Date(msgEndMs).toISOString(),
  }];
  const projection = {
    attempts: [{ id: 'att-tool', runId: 'run-tool', providerTurnId: 'turn-tool' }],
    providerTurns: [{
      id: 'turn-tool',
      runAttemptId: 'att-tool',
      ordinal: 1,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      completedAt: new Date(msgEndMs).toISOString(),
      // Only turn-level aggregate usage, no step-level tokenUsage.outputTokens
      turnTokenUsage: { inputTokens: 5000, outputTokens: 9000 },
    }],
    turnItems: [
      {
        id: 'tool-1',
        runId: 'run-tool',
        providerTurnId: 'turn-tool',
        type: 'command_execution',
        startedAt: new Date(startMs + 1_000).toISOString(),
        completedAt: new Date(startMs + 4_000).toISOString(),
      },
      {
        id: 'msg-final',
        runId: 'run-tool',
        providerTurnId: 'turn-tool',
        type: 'assistant_message',
        text,
        startedAt: new Date(msgStartMs).toISOString(),
        completedAt: new Date(msgEndMs).toISOString(),
      },
    ],
  };

  const meta = runReplyMetadata(projection, runs, undefined, startMs - 1_000).get('run-tool');
  assert.ok(meta?.turnMetrics?.tokensPerSec !== undefined, 'multi-step tool run should fall back to estimated tokensPerSec');
  // 39 CJK chars * 0.65 ~= 25 tokens over 2s ~= 13 tok/s (far lower than 9000 / 2s = 4500)
  assert.ok(meta.turnMetrics.tokensPerSec > 5 && meta.turnMetrics.tokensPerSec < 50,
    `estimated tokensPerSec (${meta.turnMetrics.tokensPerSec}) should reflect final text rather than aggregate tool output tokens`);
});

test('RunStreamTracker records itemLastTextChangeAt only when text length grows', t => {
  const t0 = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: t0 });
  const tracker = new RunStreamTracker();
  tracker.record('turn-item.updated', {
    id: 'item-1',
    runId: 'run-1',
    type: 'assistant_message',
    messageId: 'msg-1',
    text: '第一阶段',
    streaming: true,
  });
  const first = tracker.metrics.get('run-1');
  assert.equal(first?.itemLastTextChangeAt.get('item:item-1'), t0);
  assert.equal(first?.itemLastTextChangeAt.get('msg:msg-1'), t0);

  // 相同长度的重复事件不得刷新静止计时起点
  t.mock.timers.tick(4_000);
  tracker.record('turn-item.updated', {
    id: 'item-1',
    runId: 'run-1',
    type: 'assistant_message',
    messageId: 'msg-1',
    text: '第一阶段',
    streaming: true,
  });
  assert.equal(first?.itemLastTextChangeAt.get('msg:msg-1'), t0);

  // 文本继续增长时刷新时间戳
  t.mock.timers.tick(2_000);
  tracker.record('message.updated', {
    id: 'msg-1',
    runId: 'run-1',
    role: 'assistant',
    text: '第一阶段已完成，继续推进',
    streaming: true,
  });
  assert.equal(first?.itemLastTextChangeAt.get('msg:msg-1'), t0 + 6_000);
});

test('runReplyMetadata does not inflate tok/s when lastPhaseStreamMs is truncated (late watch / WS gaps / compaction)', () => {
  const startMs = Date.parse('2026-12-23T07:47:41.628Z');
  const toolEndMs = Date.parse('2026-12-23T07:50:22.813Z');
  const compactStartMs = Date.parse('2026-12-23T07:50:22.822Z');
  const compactEndMs = Date.parse('2026-12-23T07:53:06.891Z');
  const reasonStartMs = Date.parse('2026-12-23T07:53:08.060Z');
  const reasonEndMs = Date.parse('2026-12-23T07:53:37.075Z');
  const msgStartMs = Date.parse('2026-12-23T07:53:37.076Z');
  const msgEndMs = Date.parse('2026-12-23T07:54:37.438Z');

  const runs = [{
    id: 'run-cc',
    ordinal: 1,
    status: 'completed',
    providerThreadId: 'pt-cc',
    startedAt: new Date(startMs).toISOString(),
    completedAt: new Date(msgEndMs).toISOString(),
  }];
  const projection = {
    attempts: [{ id: 'att-cc', runId: 'run-cc', providerTurnId: 'turn-cc' }],
    providerTurns: [{
      id: 'turn-cc',
      runAttemptId: 'att-cc',
      ordinal: 1,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      completedAt: new Date(msgEndMs).toISOString(),
      tokenUsage: { usedTokens: 110_054, maxTokens: 512_000, inputTokens: 87_121, cachedInputTokens: 44_928, outputTokens: 22_933 },
      turnTokenUsage: { inputTokens: 9_356_300, cachedInputTokens: 8_877_696, outputTokens: 48_127 },
    }],
    turnItems: [
      {
        id: 'cmd-last',
        runId: 'run-cc',
        providerTurnId: 'turn-cc',
        type: 'command_execution',
        startedAt: new Date(toolEndMs - 50).toISOString(),
        completedAt: new Date(toolEndMs).toISOString(),
      },
      {
        id: 'compact-1',
        runId: 'run-cc',
        providerTurnId: 'turn-cc',
        type: 'compaction',
        startedAt: new Date(compactStartMs).toISOString(),
        completedAt: new Date(compactEndMs).toISOString(),
      },
      {
        id: 'reason-final',
        runId: 'run-cc',
        providerTurnId: 'turn-cc',
        type: 'reasoning',
        text: 'reasoning...',
        startedAt: new Date(reasonStartMs).toISOString(),
        completedAt: new Date(reasonEndMs).toISOString(),
      },
      {
        id: 'msg-final',
        runId: 'run-cc',
        providerTurnId: 'turn-cc',
        type: 'assistant_message',
        text: 'final answer',
        startedAt: new Date(msgStartMs).toISOString(),
        completedAt: new Date(msgEndMs).toISOString(),
      },
    ],
  };

  // Simulate partial WS observation (only 30.8s recorded out of 89.377s real generation)
  const streamMetrics = new Map([['run-cc', {
    firstOutputAt: startMs + 2700,
    itemTextLengths: new Map<string, number>(),
    itemLastTextChangeAt: new Map<string, number>(),
    activeStreamMs: 30_820,
    lastPhaseStreamMs: 30_820,
    sawTool: true,
  }]]);

  const meta = runReplyMetadata(projection, runs, streamMetrics, startMs - 10_000).get('run-cc');
  assert.equal(meta?.turnMetrics?.tokensPerSec, 257, 'should use full tail generation interval (89.377s) instead of truncated 30.8s stream window');
});

test('runReplyMetadata prevents single-step tok/s inflation when activeStreamMs undercounts real generation span', () => {
  const startMs = Date.parse('2026-12-23T08:00:00.000Z');
  const genStartMs = startMs + 2_000;
  const genEndMs = startMs + 12_000; // 10s real generation

  const runs = [{
    id: 'run-single',
    ordinal: 1,
    status: 'completed',
    providerThreadId: 'pt-1',
    startedAt: new Date(startMs).toISOString(),
    completedAt: new Date(genEndMs).toISOString(),
  }];
  const projection = {
    attempts: [{ id: 'att-1', runId: 'run-single', providerTurnId: 'turn-1' }],
    providerTurns: [{
      id: 'turn-1',
      runAttemptId: 'att-1',
      ordinal: 1,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      completedAt: new Date(genEndMs).toISOString(),
      turnTokenUsage: { inputTokens: 1000, outputTokens: 2000 },
    }],
    turnItems: [{
      id: 'msg-1',
      runId: 'run-single',
      providerTurnId: 'turn-1',
      type: 'assistant_message',
      text: 'single step answer',
      startedAt: new Date(genStartMs).toISOString(),
      completedAt: new Date(genEndMs).toISOString(),
    }],
  };

  const streamMetrics = new Map([['run-single', {
    firstOutputAt: genStartMs,
    itemTextLengths: new Map<string, number>(),
    itemLastTextChangeAt: new Map<string, number>(),
    activeStreamMs: 1_000,
    lastPhaseStreamMs: 1_000,
  }]]);

  const meta = runReplyMetadata(projection, runs, streamMetrics, startMs - 10_000).get('run-single');
  assert.equal(meta?.turnMetrics?.tokensPerSec, 200, 'should compute 2000 / 10s = 200 tok/s instead of 2000 / 1s = 2000 tok/s');
});
