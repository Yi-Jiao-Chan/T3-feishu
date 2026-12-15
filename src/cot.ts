import { createHash } from 'node:crypto';
import type { CotDocument, CotEvent, CotItem } from './types.js';
import { toolContent } from './cot-tool-content.js';
import { clipPreview, publicToolText } from './tool-preview.js';

const batchLimit = 50;
const eventByteLimit = 4096;
const segmentSoftLimit = 900;
const segmentHardLimit = 1000;
// A reasoning notice takes five events. The wire run then takes one more to finish.
const segmentTrailer = 6;
const correctionLabel = '公开进度已更正：\n';

type ReasoningPhase = 'new' | 'reasoning' | 'message' | 'messageEnded' | 'ended';
type ToolPhase = 'started' | 'args' | 'ended';
type ToolStatus = NonNullable<CotItem['status']>;

interface ReasoningCursor {
  segment: number;
  generation: number;
  phase: ReasoningPhase;
  text: string;
  correctionPending: boolean;
}

interface ToolCursor {
  call?: { segment: number; phase: ToolPhase; title: string; input?: string };
  result?: string;
  note?: ReasoningCursor;
}

type ItemCursor =
  | { kind: 'reasoning'; reasoning: ReasoningCursor }
  | { kind: 'tool'; tool: ToolCursor };

export interface CotState {
  threadId?: string;
  runId?: string;
  started: boolean;
  finished: boolean;
  closingSegment: boolean;
  segmentFinished: boolean;
  segment: number;
  eventCount: number;
  lastTimestamp: number;
  items: Record<string, ItemCursor>;
  segmentNotice?: ReasoningCursor;
  // The steer input this segment was opened for; a different one closes it.
  lastSteerMessageId?: string;
}

export interface CotBatch {
  events: CotEvent[];
  state: CotState;
  caughtUp: boolean;
  rollover: boolean;
}

const initialState = (): CotState => ({
  started: false, finished: false, closingSegment: false, segmentFinished: false,
  segment: 0, eventCount: 0, lastTimestamp: 0, items: {},
});

function stateFor(doc: CotDocument, confirmed?: CotState): CotState {
  if ((confirmed?.threadId !== undefined && confirmed.threadId !== doc.threadId) ||
      (confirmed?.runId !== undefined && confirmed.runId !== doc.runId)) {
    throw new Error('CoT state belongs to another run');
  }
  return {
    ...(confirmed ? structuredClone(confirmed) : initialState()),
    threadId: doc.threadId, runId: doc.runId,
  };
}

function stableId(...scope: Array<string | number>): string {
  return 'cot_' + createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 32);
}

function newReasoning(segment: number): ReasoningCursor {
  return { segment, generation: 0, phase: 'new', text: '', correctionPending: false };
}

function reasoningClosure(cursor: ReasoningCursor | undefined, segment: number): number {
  if (cursor?.segment !== segment) return 0;
  if (cursor.phase === 'message') return 2;
  return cursor.phase === 'reasoning' || cursor.phase === 'messageEnded' ? 1 : 0;
}

function toolClosure(call: ToolCursor['call'], segment: number): number {
  if (call?.segment !== segment) return 0;
  return call.phase === 'started' ? 2 : call.phase === 'args' ? 1 : 0;
}

function displayTitle(title?: string): string {
  const value = title?.trim() || '工具';
  const points: string[] = [];
  for (const point of value) {
    if (points.length === 256) return points.join('') + '…';
    points.push(point);
  }
  return value;
}

const toolLabels: Record<Exclude<ToolStatus, 'inProgress'>, string> = {
  completed: '已完成',
  failed: '执行失败',
  declined: '已拒绝',
  unknown: '结束状态未确认',
};

class Planner {
  readonly events: CotEvent[] = [];
  rollover = false;
  sealing = false;
  private closeReserve: number;

  constructor(readonly doc: CotDocument, readonly state: CotState, readonly now: number) {
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(state.lastTimestamp) ||
        state.lastTimestamp < 0 || !Number.isSafeInteger(state.eventCount) ||
        state.eventCount < 0 || state.eventCount > segmentHardLimit) {
      throw new Error('Invalid CoT event clock or segment count');
    }
    this.closeReserve = Object.values(state.items).reduce((sum, item) => sum + (
      item.kind === 'reasoning' ? reasoningClosure(item.reasoning, state.segment) :
        reasoningClosure(item.tool.note, state.segment) + toolClosure(item.tool.call, state.segment)
    ), 0) + reasoningClosure(state.segmentNotice, state.segment);
  }

  batch(caughtUp = false): CotBatch {
    return { events: this.events, state: this.state, caughtUp, rollover: this.rollover };
  }

  id(kind: string, itemId: string, generation = 0): string {
    return stableId(this.doc.threadId, this.doc.runId, kind, itemId, generation, this.state.segment);
  }

  runContent(status?: 'done' | 'interrupted'): Record<string, string> {
    return {
      threadId: stableId(this.doc.threadId, 'thread'),
      runId: this.id('run', ''),
      ...(status ? { status } : {}),
    };
  }

  private ready(reserveDelta: number): boolean {
    if (this.events.length >= batchLimit) return false;
    if (this.sealing) return this.state.eventCount < segmentHardLimit;
    // Closing an already-open entity spends a reserved slot, even at the soft limit.
    const needsNewSlot = reserveDelta >= 0 && this.state.eventCount >= segmentSoftLimit;
    const needsCloseRoom = this.state.eventCount + 1 + this.closeReserve + reserveDelta + segmentTrailer >
      segmentHardLimit;
    if (needsNewSlot || needsCloseRoom) {
      this.rollover = true;
      return false;
    }
    return true;
  }

  private wire(type: string, content: object, observed: number): CotEvent {
    const time = Number.isSafeInteger(observed) && observed > 0 ? observed : this.now;
    const timestamp = Math.max(time, this.state.lastTimestamp + 1);
    if (!Number.isSafeInteger(timestamp)) throw new Error('CoT event clock overflow');
    return { event_type: type, content: JSON.stringify(content), timestamp };
  }

  emit(type: string, content: object, observed: number, reserveDelta = 0): boolean {
    if (!this.ready(reserveDelta)) return false;
    const event = this.wire(type, content, observed);
    if (Buffer.byteLength(JSON.stringify(event)) > eventByteLimit) {
      throw new Error('CoT event exceeds its wire size limit');
    }
    this.events.push(event);
    this.state.eventCount++;
    this.state.lastTimestamp = event.timestamp;
    this.closeReserve += reserveDelta;
    return true;
  }

  private textChunk(id: string, text: string, observed: number): string {
    if (!this.ready(0)) return '';
    const points: string[] = [];
    for (const point of text) {
      points.push(point);
      if (points.length === eventByteLimit) break;
    }
    const type = 'REASONING_MESSAGE_CONTENT';
    let lo = 1, hi = points.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const payload = { messageId: id, delta: points.slice(0, mid).join('') };
      const fits = Buffer.byteLength(JSON.stringify(this.wire(type, payload, observed))) <= eventByteLimit;
      if (fits) lo = mid;
      else hi = mid - 1;
    }
    const chunk = points.slice(0, lo).join('');
    this.emit(type, { messageId: id, delta: chunk }, observed);
    return chunk;
  }

  reasoning(itemId: string, kind: string, cursor: ReasoningCursor, text: string, observed: number, complete: boolean): boolean {
    const revised = !text.startsWith(cursor.text);
    const moved = cursor.segment !== this.state.segment;
    const closed = cursor.phase === 'ended' || cursor.phase === 'messageEnded';
    if ((moved || closed || cursor.phase === 'new') && text === cursor.text && !cursor.correctionPending) {
      return this.closeReasoning(itemId, kind, cursor, observed);
    }
    if (revised || moved || closed) {
      if (!this.closeReasoning(itemId, kind, cursor, observed)) return false;
      cursor.segment = this.state.segment;
      cursor.phase = 'new';
      if (revised || (closed && !moved)) cursor.generation++;
      if (revised) {
        cursor.text = '';
        cursor.correctionPending = true;
      }
    }
    const messageId = this.id(kind, itemId, cursor.generation);
    if (cursor.phase === 'new') {
      if (!this.emit('REASONING_START', { messageId }, observed, 1)) return false;
      cursor.phase = 'reasoning';
    }
    if (cursor.phase === 'reasoning') {
      if (!this.emit('REASONING_MESSAGE_START', { messageId, role: 'reasoning' }, observed, 1)) return false;
      cursor.phase = 'message';
    }
    if (cursor.correctionPending) {
      if (!this.emit('REASONING_MESSAGE_CONTENT', { messageId, delta: correctionLabel }, observed)) return false;
      cursor.correctionPending = false;
    }
    while (cursor.text.length < text.length) {
      const chunk = this.textChunk(messageId, text.slice(cursor.text.length), observed);
      if (!chunk) return false;
      cursor.text += chunk;
    }
    return !complete || this.closeReasoning(itemId, kind, cursor, observed);
  }

  closeReasoning(itemId: string, kind: string, cursor: ReasoningCursor, observed: number): boolean {
    if (cursor.segment !== this.state.segment) return true;
    const messageId = this.id(kind, itemId, cursor.generation);
    if (cursor.phase === 'message') {
      if (!this.emit('REASONING_MESSAGE_END', { messageId }, observed, -1)) return false;
      cursor.phase = 'messageEnded';
    }
    if (cursor.phase === 'reasoning' || cursor.phase === 'messageEnded') {
      if (!this.emit('REASONING_END', { messageId }, observed, -1)) return false;
      cursor.phase = 'ended';
    }
    return true;
  }

  private note(itemId: string, cursor: ToolCursor, text: string, observed: number): boolean {
    cursor.note ??= newReasoning(this.state.segment);
    return this.reasoning(itemId, 'tool-note', cursor.note, text, observed, true);
  }

  tool(item: CotItem, cursor: ToolCursor, terminal: boolean): boolean {
    const title = displayTitle(item.title);
    let status = item.status ?? 'unknown';
    if (status === 'inProgress' && cursor.result) return true;
    if (status === 'inProgress' && terminal) status = 'unknown';
    if (!cursor.call && (status === 'declined' || status === 'unknown')) {
      return this.note(item.id, cursor, [title + ' · ' + toolLabels[status], item.input ? '执行内容：\n' + item.input : '', item.output ? '结果：\n' + item.output : ''].filter(Boolean).join('\n\n'), item.timestamp);
    }

    const result = status === 'inProgress' ? undefined : createHash('sha256')
      .update(JSON.stringify([status, title, item.input ?? '', item.output ?? '', item.exitCode ?? null]))
      .digest('hex').slice(0, 32);
    const moved = cursor.call !== undefined && cursor.call.segment !== this.state.segment;
    // Live title/input updates stay silent; the terminal result event carries
    // the final title (as a prefix) together with the input and outcome once.
    if (moved && (result === undefined || cursor.result === result)) return true;
    if (cursor.note && !this.closeReasoning(item.id, 'tool-note', cursor.note, item.timestamp)) return false;
    const toolCallId = this.id('tool', item.id);
    if (!cursor.call || moved) {
      const start = { toolCallId, toolCallName: 'tool', title, icon: 'default' };
      if (!this.emit('TOOL_CALL_START', start, item.timestamp, 2)) return false;
      cursor.call = { segment: this.state.segment, phase: 'started', title, ...(item.input ? { input: item.input } : {}) };
    }
    if (!this.closeTool(item.id, cursor, item.timestamp)) return false;
    if (status === 'inProgress') return true;
    if (cursor.result === result) return true;
    const detail = {
      toolCallId, messageId: this.id('tool-result', item.id), role: 'tool',
      content: '',
      ...(status === 'completed' ? { status: 'completed', isError: false } : {}),
      ...(status === 'failed' ? { status: 'error', isError: true } : {}),
      ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode } : {}),
    };
    const prefix = [
      title === cursor.call.title ? '' : '当前动作：' + title,
      status === 'completed' && (item.input || item.output) ? '' : toolLabels[status],
      item.exitCode !== undefined && item.exitCode !== 0 ? '退出码：' + item.exitCode : '',
    ].filter(Boolean).join('\n');
    detail.content = toolContent(item, prefix, content => Buffer.byteLength(JSON.stringify(this.wire('TOOL_CALL_RESULT', { ...detail, content }, item.timestamp))) <= eventByteLimit);
    if (!this.emit('TOOL_CALL_RESULT', detail, item.timestamp)) return false;
    cursor.result = result;
    return true;
  }

  closeTool(itemId: string, cursor: ToolCursor, observed: number): boolean {
    const call = cursor.call;
    if (call?.segment !== this.state.segment) return true;
    const toolCallId = this.id('tool', itemId);
    if (call.phase === 'started') {
      let delta = '{}';
      if (call.input) {
        let budget = Array.from(call.input).length;
        do { delta = JSON.stringify({ input: clipPreview(call.input, budget) }); budget = Math.floor(budget / 2); }
        while (Buffer.byteLength(JSON.stringify(this.wire('TOOL_CALL_ARGS', { toolCallId, delta }, observed))) > eventByteLimit && budget > 0);
      }
      if (!this.emit('TOOL_CALL_ARGS', { toolCallId, delta }, observed, -1)) return false;
      delete call.input;
      call.phase = 'args';
    }
    if (call.phase === 'args') {
      if (!this.emit('TOOL_CALL_END', { toolCallId }, observed, -1)) return false;
      call.phase = 'ended';
    }
    return true;
  }

  closeItem(itemId: string, cursor: ItemCursor): boolean {
    if (cursor.kind === 'reasoning') return this.closeReasoning(itemId, 'reasoning', cursor.reasoning, this.now);
    return (!cursor.tool.note || this.closeReasoning(itemId, 'tool-note', cursor.tool.note, this.now)) &&
      this.closeTool(itemId, cursor.tool, this.now);
  }
}

function failureMessage(doc: CotDocument): string {
  const lastFailed = [...doc.items].reverse().find(item => item.kind === 'tool' && item.status === 'failed');
  const rawTitle = lastFailed?.title ? publicToolText(lastFailed.title).replace(/\s+/gu, ' ').trim() : '';
  if (!rawTitle) return '本轮执行失败，请在 T3 查看详情。';
  const chars = Array.from(rawTitle);
  const brief = chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : rawTitle;
  return `本轮执行失败（${brief}），请在 T3 查看详情。`;
}

export function planCot(doc: CotDocument, confirmed: CotState | undefined, now: number): CotBatch {
  const state = stateFor(doc, confirmed);
  const p = new Planner(doc, state, now);
  if (state.finished) return p.batch(true);
  if (state.closingSegment || state.segmentFinished) {
    p.rollover = true;
    return p.batch();
  }
  if (!state.started) {
    if (!p.emit('RUN_STARTED', p.runContent(), doc.items[0]?.timestamp ?? now)) return p.batch();
    state.started = true;
    state.lastSteerMessageId = doc.steerMessageId;
  }

  const terminal = doc.status !== 'inProgress';
  for (const item of doc.items) {
    // Scope record keys so even "__proto__" is an ordinary item ID after loading JSON.
    const key = 'item:' + item.id;
    const cursor = state.items[key] ??= item.kind === 'reasoning'
      ? { kind: 'reasoning', reasoning: newReasoning(state.segment) }
      : { kind: 'tool', tool: {} };
    if (item.kind !== cursor.kind) throw new Error('CoT item changed kind');
    const ready = cursor.kind === 'reasoning'
      ? p.reasoning(item.id, 'reasoning', cursor.reasoning, item.text ?? '', item.timestamp, terminal || item.complete === true)
      : p.tool(item, cursor.tool, terminal);
    if (!ready) return p.batch();
  }
  if (!terminal) return p.batch(true);

  p.sealing = true;
  for (const [key, cursor] of Object.entries(state.items)) {
    if (!p.closeItem(key.slice('item:'.length), cursor)) return p.batch();
  }
  const failed = doc.status === 'failed';
  const content = failed
    ? { message: failureMessage(doc), code: 'NATIVE_TURN_FAILED' }
    : p.runContent(doc.status === 'interrupted' ? 'interrupted' : 'done');
  if (!p.emit(failed ? 'RUN_ERROR' : 'RUN_FINISHED', content, now)) return p.batch();
  state.finished = true;
  state.segmentFinished = true;
  return p.batch(true);
}

export function closeCotSegment(doc: CotDocument, confirmed: CotState, now: number): CotBatch {
  const state = stateFor(doc, confirmed);
  const p = new Planner(doc, state, now);
  if (state.segmentFinished || state.finished) return p.batch(true);
  if (!state.started) throw new Error('Cannot close a CoT segment that has not started');
  state.closingSegment = true;
  p.sealing = true;
  for (const [key, cursor] of Object.entries(state.items)) {
    if (!p.closeItem(key.slice('item:'.length), cursor)) return p.batch();
  }
  state.segmentNotice ??= newReasoning(state.segment);
  if (!p.reasoning('', 'segment-notice', state.segmentNotice, '本段进度已结束，后续进展见下一条。', now, true) ||
      !p.emit('RUN_FINISHED', p.runContent('done'), now)) return p.batch();
  state.segmentFinished = true;
  return p.batch(true);
}

export function nextCotSegment(doc: CotDocument, confirmed: CotState, recoveredDetail = false): CotState {
  if (!confirmed.segmentFinished || confirmed.finished !== recoveredDetail) {
    throw new Error('Cannot advance a CoT segment before its rollover closes');
  }
  const state = stateFor(doc, confirmed);
  state.segment++;
  state.eventCount = 0;
  state.started = state.finished = state.closingSegment = state.segmentFinished = false;
  delete state.segmentNotice;
  return state;
}
