import type { ChatMessage, Json, TokenUsage, TurnMetrics } from './types.js';

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
const optional = (value: unknown): string | undefined => string(value) || undefined;

const toolItemTypes = new Set([
  'command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool', 'subagent',
]);
const phaseBoundaryItemTypes = new Set([...toolItemTypes, 'compaction']);
export const effortOptionIds = new Set(['effort', 'reasoning_effort', 'thought_level', 'variant']);

// 实时 WebSocket 流式指标：记录每个 run 的首个模型输出时间与活跃吐字窗口（自动剔除工具与 Prefill 等待）
export interface RunStreamMetrics {
  firstOutputAt?: number;
  itemTextLengths: Map<string, number>;
  itemLastTextChangeAt: Map<string, number>;
  lastDeltaAt?: number;
  activeStreamMs: number;
  lastPhaseLastDeltaAt?: number;
  lastPhaseStreamMs: number;
  sawTool?: boolean;
}

const STREAM_GAP_MS = 3500;

function isModelOutputItem(type: string): boolean {
  return type === 'reasoning' || type === 'assistant_message' || type === 'proposed_plan' || type === 'todo_list' || toolItemTypes.has(type);
}

// 中英混排流式正文 token 估算（用于 Antigravity 多步工具回合，避免把非流式 tool_call 参数的 tokens 混入纯文本流式时长）
function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF) || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.round(cjk * 0.65 + other * 0.25);
}

function parseTokenUsage(raw: Json): TokenUsage | undefined {
  const inputTokens = number(raw.inputTokens);
  const outputTokens = number(raw.outputTokens);
  if (inputTokens <= 0 && outputTokens <= 0) return undefined;
  const cachedInputTokens = typeof raw.cachedInputTokens === 'number' && Number.isFinite(raw.cachedInputTokens) && raw.cachedInputTokens >= 0
    ? Math.trunc(raw.cachedInputTokens) : undefined;
  const cacheCreationTokens = typeof raw.cacheCreationTokens === 'number' && Number.isFinite(raw.cacheCreationTokens) && raw.cacheCreationTokens >= 0
    ? Math.trunc(raw.cacheCreationTokens) : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

function mergeIntervalsMs(intervals: [number, number][]): number {
  const valid = intervals.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0]);
  if (!valid.length) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0]!;
  for (let i = 1; i < valid.length; i++) {
    const [start, end] = valid[i]!;
    if (start <= curEnd) curEnd = Math.max(curEnd, end);
    else { total += curEnd - curStart; curStart = start; curEnd = end; }
  }
  return total + (curEnd - curStart);
}

export function completedTurnUsages(projection: Json): { turnId: string; usage: TokenUsage }[] {
  const result: { turnId: string; usage: TokenUsage }[] = [];
  for (const turn of rows(projection.providerTurns)) {
    const turnId = string(turn.id);
    if (!turnId || turn.status !== 'completed') continue;
    const usage = parseTokenUsage(record(turn.turnTokenUsage)) ?? parseTokenUsage(record(turn.tokenUsage));
    if (usage) result.push({ turnId, usage });
  }
  return result;
}

export function runReplyMetadata(
  projection: Json,
  runs: Json[],
  streamMetricsByRun?: ReadonlyMap<string, RunStreamMetrics>,
  bootedAt = 0,
): Map<string, Pick<ChatMessage, 'model' | 'effort' | 'contextWindow' | 'turnMetrics'>> {
  const turns = new Map(rows(projection.providerTurns).map(turn => [string(turn.id), turn]));
  const providerThreads = new Map(rows(projection.providerThreads).map(thread => [string(thread.id), thread]));
  const attemptsById = new Map(rows(projection.attempts).map(attempt => [string(attempt.id), attempt]));
  const turnsByRun = new Map<string, Json>();
  const attachTurn = (runId: string, turn: Json | undefined) => {
    if (!runId || !turn) return;
    const prior = turnsByRun.get(runId);
    if (!prior || number(turn.ordinal) >= number(prior.ordinal)) turnsByRun.set(runId, turn);
  };
  for (const attempt of attemptsById.values()) {
    attachTurn(string(attempt.runId), turns.get(string(attempt.providerTurnId)));
  }
  for (const turn of turns.values()) {
    const attempt = attemptsById.get(string(turn.runAttemptId));
    if (attempt) attachTurn(string(attempt.runId), turn);
  }
  const latestRunByProviderThread = new Map<string, Json>();
  for (const run of runs) {
    const providerThreadId = optional(run.providerThreadId);
    if (!providerThreadId || !run.startedAt) continue;
    const prior = latestRunByProviderThread.get(providerThreadId);
    if (!prior || number(run.ordinal) > number(prior.ordinal)) latestRunByProviderThread.set(providerThreadId, run);
  }
  const itemsByRun = new Map<string, Json[]>();
  const itemsByTurn = new Map<string, Json[]>();
  for (const entry of [...rows(projection.visibleTurnItems).map(row => record(row.item)), ...rows(projection.turnItems)]) {
    const id = string(entry.id);
    if (!id || entry.type === 'user_message') continue;
    const runId = string(entry.runId);
    if (runId) {
      const list = itemsByRun.get(runId);
      if (list) { if (!list.some(item => item.id === id)) list.push(entry); }
      else itemsByRun.set(runId, [entry]);
    }
    const turnId = string(entry.providerTurnId);
    if (turnId) {
      const list = itemsByTurn.get(turnId);
      if (list) { if (!list.some(item => item.id === id)) list.push(entry); }
      else itemsByTurn.set(turnId, [entry]);
    }
  }
  return new Map(runs.map(run => {
    const runId = string(run.id);
    const turn = turnsByRun.get(runId);
    const selection = record(run.modelSelection);
    const providerThreadId = string(run.providerThreadId);
    const stepUsage = record(turn?.tokenUsage);
    let usage = stepUsage;
    // Some providers publish only a live context window for the session. It
    // can describe the latest completed run, not earlier turns.
    if (!Object.keys(usage).length && run.status === 'completed' && latestRunByProviderThread.get(providerThreadId) === run) {
      usage = record(providerThreads.get(providerThreadId)?.contextUsage);
    }
    const usedTokens = typeof usage.usedTokens === 'number' && Number.isFinite(usage.usedTokens) && usage.usedTokens >= 0 ? usage.usedTokens : undefined;
    const maxTokens = number(usage.maxTokens) > 0 ? number(usage.maxTokens) : undefined;
    const effort = rows(selection.options).find(option => effortOptionIds.has(string(option.id)));

    const turnId = optional(turn?.id);
    const turnUsage = parseTokenUsage(record(turn?.turnTokenUsage)) ?? parseTokenUsage(stepUsage);
    const startMs = Date.parse(string(turn?.startedAt) || string(run.startedAt));
    const endMs = Date.parse(string(turn?.completedAt) || string(run.completedAt));
    const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : undefined;
    // 若该 run 在当前进程启动前就已开始，内存中的流式窗口与首字时间是半路残缺数据，不可用于整轮计算。
    const observedFromStart = Number.isFinite(startMs) && startMs >= bootedAt - 5_000;
    const stream = streamMetricsByRun?.get(runId);
    const runItems = (turnId ? itemsByTurn.get(turnId) : undefined) ?? itemsByRun.get(runId) ?? [];
    const parseStart = (item: Json) => {
      const ts = Date.parse(string(item.startedAt));
      return Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER;
    };
    const modelItems = runItems.filter(item => isModelOutputItem(string(item.type)))
      .sort((left, right) => parseStart(left) - parseStart(right));
    const genItems = runItems.filter(item => item.type === 'reasoning' || item.type === 'assistant_message')
      .sort((left, right) => parseStart(left) - parseStart(right));
    const firstStaticStart = modelItems.length ? parseStart(modelItems[0]!) : Number.MAX_SAFE_INTEGER;
    const firstOutputAt = (observedFromStart ? stream?.firstOutputAt : undefined) ?? (firstStaticStart < Number.MAX_SAFE_INTEGER ? firstStaticStart : undefined);
    let ttftMs = firstOutputAt !== undefined && Number.isFinite(startMs) && firstOutputAt >= startMs ? firstOutputAt - startMs : undefined;
    if (ttftMs !== undefined && ((durationMs !== undefined && ttftMs > durationMs) || (!observedFromStart && ttftMs > 120_000))) {
      // 仅对未从头观测且被历史 bounded 分页截断的样本置空；从头观测到的真实长首字耗时如实保留。
      ttftMs = undefined;
    }

    const hasTools = stream?.sawTool === true || runItems.some(item => toolItemTypes.has(string(item.type)));
    let tokensPerSec: number | undefined;
    const calcRate = (tokens: number, ms: number): number | undefined => {
      if (tokens <= 0 || ms < 250) return undefined;
      const rate = tokens / (ms / 1000);
      if (!Number.isFinite(rate) || rate <= 0) return undefined;
      return rate < 10 ? Math.round(rate * 10) / 10 : Math.round(rate);
    };
    if (!hasTools && turnUsage && turnUsage.outputTokens > 0) {
      // 单步直出：优先取服务端记录的生成区间与流式窗口的较大值，避免晚订阅/WS 间隔丢帧导致分母严重缩水
      const staticGenMs = mergeIntervalsMs(genItems.map(item => [Date.parse(string(item.startedAt)), Date.parse(string(item.completedAt) || string(item.updatedAt))]));
      const streamMs = observedFromStart && stream && stream.activeStreamMs >= 250 ? stream.activeStreamMs : 0;
      const fallbackMs = firstOutputAt !== undefined && Number.isFinite(endMs) && endMs > firstOutputAt ? endMs - firstOutputAt : 0;
      const ms = Math.max(staticGenMs, streamMs) >= 250 ? Math.max(staticGenMs, streamMs) : fallbackMs;
      tokensPerSec = calcRate(turnUsage.outputTokens, ms);
    } else if (hasTools) {
      const stepOut = number(stepUsage.outputTokens);
      if (stepOut > 0) {
        // 多步工具 + harness 提供最后一步独立 tokenUsage（Claude Code / OpenCode）：
        // 最后一个工具/压缩边界之后的 reasoning + assistant_message 区间本身不含工具执行与 Prefill，
        // 与 lastPhaseStreamMs 取较大值，防止子代理晚订阅、WS 节流或 >3.5s 停顿造成 tok/s 虚高。
        const lastBoundaryEnd = runItems.filter(item => phaseBoundaryItemTypes.has(string(item.type)))
          .reduce((max, item) => Math.max(max, Date.parse(string(item.completedAt) || string(item.updatedAt) || string(item.startedAt)) || 0), 0);
        const tailGen = genItems.filter(item => (Date.parse(string(item.startedAt)) || 0) >= lastBoundaryEnd - 100);
        const staticMs = mergeIntervalsMs(tailGen.map(item => [Date.parse(string(item.startedAt)), Date.parse(string(item.completedAt) || string(item.updatedAt))]));
        const streamMs = observedFromStart && stream && stream.lastPhaseStreamMs >= 250 ? stream.lastPhaseStreamMs : 0;
        const ms = Math.max(staticMs, streamMs);
        tokensPerSec = calcRate(stepOut, ms);
      } else {
        // 多步工具 + 仅整轮汇总（Antigravity）：整轮 outputTokens 含非流式 tool_call 参数，
        // 改用最终 assistant_message 正文的精确流式时长与估算 tokens，避免虚高且不怕中途重启。
        const assistantMsgs = genItems.filter(item => item.type === 'assistant_message' && string(item.text).length > 0);
        const lastMsg = assistantMsgs.at(-1);
        if (lastMsg) {
          const msgStart = Date.parse(string(lastMsg.startedAt));
          const msgEnd = Date.parse(string(lastMsg.completedAt) || string(lastMsg.updatedAt));
          const msgMs = Number.isFinite(msgStart) && Number.isFinite(msgEnd) && msgEnd > msgStart ? msgEnd - msgStart : 0;
          const estTokens = estimateTextTokens(string(lastMsg.text));
          tokensPerSec = calcRate(estTokens, msgMs);
        }
      }
    }

    const turnMetrics: TurnMetrics | undefined = turnUsage || ttftMs !== undefined || tokensPerSec !== undefined || durationMs !== undefined
      ? {
        ...(turnId ? { turnId } : {}),
        ...(turnUsage ? { turnUsage } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      } : undefined;

    return [runId, {
      model: optional(selection.model) ?? optional(turn?.model),
      effort: optional(effort?.value),
      contextWindow: usedTokens !== undefined || maxTokens !== undefined ? { usedTokens, maxTokens } : undefined,
      ...(turnMetrics ? { turnMetrics } : {}),
    }];
  }));
}

export class RunStreamTracker {
  readonly #metrics = new Map<string, RunStreamMetrics>();

  get metrics(): ReadonlyMap<string, RunStreamMetrics> {
    return this.#metrics;
  }

  record(type: string, payload: Json): void {
    const isTurnItem = type === 'turn-item.created' || type === 'turn-item.updated';
    const isMessage = type === 'message.created' || type === 'message.updated';
    if (!isTurnItem && !isMessage) return;
    const runId = string(payload.runId);
    if (!runId) return;
    let metrics = this.#metrics.get(runId);
    if (!metrics) {
      metrics = { itemTextLengths: new Map(), itemLastTextChangeAt: new Map(), activeStreamMs: 0, lastPhaseStreamMs: 0 };
      this.#metrics.set(runId, metrics);
      if (this.#metrics.size > 512) {
        const oldest = this.#metrics.keys().next().value;
        if (oldest) this.#metrics.delete(oldest);
      }
    }
    if (isTurnItem && phaseBoundaryItemTypes.has(string(payload.type))) {
      if (toolItemTypes.has(string(payload.type))) {
        const startedMs = Date.parse(string(payload.startedAt));
        const candidateStart = Number.isFinite(startedMs) ? startedMs : Date.now();
        if (metrics.firstOutputAt === undefined || candidateStart < metrics.firstOutputAt) {
          metrics.firstOutputAt = candidateStart;
        }
        metrics.sawTool = true;
      }
      metrics.lastPhaseStreamMs = 0;
      metrics.lastPhaseLastDeltaAt = undefined;
      return;
    }
    const isGenItem = isTurnItem && (payload.type === 'reasoning' || payload.type === 'assistant_message');
    const isAssistantMsg = isMessage && payload.role === 'assistant';
    if (!isGenItem && !isAssistantMsg) return;
    const now = Date.now();
    const startedMs = Date.parse(string(payload.startedAt) || string(payload.createdAt));
    const candidateStart = Number.isFinite(startedMs) ? startedMs : now;
    if (metrics.firstOutputAt === undefined || candidateStart < metrics.firstOutputAt) {
      metrics.firstOutputAt = candidateStart;
    }
    const key = `${isMessage ? 'msg' : 'item'}:${string(payload.id)}`;
    const textLen = string(payload.text).length;
    const prevLen = metrics.itemTextLengths.get(key) ?? 0;
    if (textLen > prevLen) {
      metrics.itemTextLengths.set(key, textLen);
      metrics.itemLastTextChangeAt.set(key, now);
      if (isTurnItem && payload.type === 'assistant_message') {
        const messageId = optional(payload.messageId);
        if (messageId) metrics.itemLastTextChangeAt.set(`msg:${messageId}`, now);
      }
      if (metrics.lastDeltaAt !== undefined) {
        const dt = now - metrics.lastDeltaAt;
        if (dt > 0 && dt <= STREAM_GAP_MS) metrics.activeStreamMs += dt;
      }
      metrics.lastDeltaAt = now;
      if (metrics.lastPhaseLastDeltaAt !== undefined) {
        const dt = now - metrics.lastPhaseLastDeltaAt;
        if (dt > 0 && dt <= STREAM_GAP_MS) metrics.lastPhaseStreamMs += dt;
      }
      metrics.lastPhaseLastDeltaAt = now;
    }
  }
}
