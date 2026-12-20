import { fromMarkdown } from 'mdast-util-from-markdown';
import { isSubstantiveUpdate, replyPlacements } from './reply-timeline.js';
import { clipPreview, publicToolText, toolPreview, toolSummaryTitle } from './tool-preview.js';
import { selectProviderQuotaWindows, type ProviderUsageLimits } from './usage-limits.js';
import { completedTurnUsages, effortOptionIds, runReplyMetadata, type RunStreamMetrics } from './t3-metrics.js';
import type {
  AnsweredRequest,
  Attachment,
  ChatMessage,
  CotDocument,
  CotItem,
  Json,
  PendingRequest,
  QueueRun,
  Reasoning,
  RenderedVisual,
  Subagent,
  SubagentActivity,
  ThreadInfo,
  ThreadSnapshot,
} from './types.js';

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
const optional = (value: unknown): string | undefined => string(value) || undefined;

export const approvedDecisions = new Set(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel']);
const activeRunStatuses = new Set(['preparing', 'starting', 'running', 'waiting']);
const toolLabels = new Map([
  ['command_execution', '命令执行'], ['file_change', '文件修改'], ['file_search', '文件搜索'],
  ['web_search', '网页搜索'], ['dynamic_tool', '工具调用'], ['subagent', '子任务'],
]);
const htmlPreviewTool = /(?:^|[._:/-])html_preview$/i;
const htmlRenderTool = /(?:^|[._:/-])html_render$/i;
const offloadedImagePattern = /\[Resource offloaded to file:\/\/([^\]]+\.(?:png|jpe?g|webp))\]/i;
// Pure housekeeping tools carry no user-visible progress; keep them out of CoT.
const housekeepingTool = /(?:^|[._:/\s-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize|toolsearch|todowrite|tasklist|taskget|taskoutput)$/i;
const liveWaitTool = /(?:^|[._:/\s-])(?:schedule|t3_background_wait)$/i;
const QUIESCENT_MS = 5_000;
const LIVE_WAIT_QUIESCENT_MS = 2_000;

export const providerNames: Record<string, string> = { antigravity: 'Agy', claudeAgent: 'Claude Code', codex: 'Codex' };
const subagentStatuses = new Set<unknown>(['idle', 'pending', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted']);

type PreviewImage = { pngPath?: string; imageBase64?: string; imageMimeType?: string; width?: number; height?: number };

function extractOffloadedImagePath(raw: string): string | undefined {
  const match = offloadedImagePattern.exec(raw);
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function extractPreviewImage(output: unknown): PreviewImage | undefined {
  if (typeof output === 'string') {
    const pngPath = extractOffloadedImagePath(output);
    if (pngPath) return { pngPath };
    const trimmed = output.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      output = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  const obj = record(output);
  const sc = record(obj.structuredContent);
  const width = positiveInt(sc.width);
  const height = positiveInt(sc.contentHeight) ?? positiveInt(sc.capturedHeight);
  const dims = {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
  for (const entry of rows(obj.content)) {
    if (entry.type === 'image') {
      const data = optional(entry.data);
      const mimeType = optional(entry.mimeType) || 'image/png';
      if (data && /^image\/(?:png|jpe?g|webp)$/i.test(mimeType)) {
        return { imageBase64: data, imageMimeType: mimeType.toLowerCase(), ...dims };
      }
    }
    if (entry.type === 'text') {
      const pngPath = extractOffloadedImagePath(string(entry.text));
      if (pngPath) return { pngPath, ...dims };
    }
  }
  return width !== undefined || height !== undefined ? dims : undefined;
}

function extractHtmlRender(output: unknown): { attachmentId?: string; title: string; width?: number; height?: number } | undefined {
  let parsed: Json | undefined;
  if (typeof output === 'string') {
    const raw = output.trim();
    if (!raw) return undefined;
    try {
      parsed = record(JSON.parse(raw));
    } catch {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try { parsed = record(JSON.parse(raw.slice(start, end + 1))); } catch { return undefined; }
      }
    }
  } else if (output && typeof output === 'object') {
    parsed = record(output);
  }
  const render = record(parsed?.htmlRender);
  const attachmentId = optional(render.attachmentId);
  const title = optional(render.title) || '可视化预览';
  let width: number | undefined;
  let height = positiveInt(render.height);
  if (Array.isArray(render.heights)) {
    const pair728 = render.heights.find(
      (p): p is [number, number] => Array.isArray(p) && p.length >= 2 && Number(p[0]) === 728 && Number.isFinite(Number(p[1])) && Number(p[1]) > 0,
    );
    if (pair728) {
      width = 728;
      height = Math.max(height ?? 0, Math.round(Number(pair728[1])));
    }
  }
  return attachmentId || optional(render.title)
    ? { attachmentId, title, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) }
    : undefined;
}

export function effortDescriptor(model: Json): { id: string; choices: { id: string; isDefault: boolean }[] } | undefined {
  const descriptor = rows(record(model.capabilities).optionDescriptors)
    .find(entry => string(entry.type) === 'select' && effortOptionIds.has(string(entry.id)));
  if (!descriptor) return;
  const choices = rows(descriptor.options)
    .map(option => ({ id: string(option.id), isDefault: option.isDefault === true }))
    .filter(choice => choice.id);
  return choices.length ? { id: string(descriptor.id), choices } : undefined;
}

function toAttachment(value: Json): Attachment | undefined {
  const id = string(value.id);
  const name = string(value.name);
  const mimeType = string(value.mimeType);
  if (!id || !name || !mimeType || typeof value.sizeBytes !== 'number') return;
  return { id, name, mimeType, sizeBytes: value.sizeBytes, reference: value };
}

export function toThread(value: Json, project: Json): ThreadInfo {
  const lineage = record(value.lineage);
  const parentId = optional(lineage.parentThreadId);
  return {
    id: string(value.id),
    projectId: string(value.projectId),
    title: string(value.title),
    createdAt: string(value.createdAt),
    cwd: string(value.worktreePath) || string(project.workspaceRoot),
    provider: string(value.providerInstanceId),
    parentId,
    ...(lineage.relationshipToParent === 'subagent' && parentId ? { subagentParentId: parentId } : {}),
    sideChat: lineage.sideChat === true,
    archived: typeof value.archivedAt === 'string' || typeof value.deletedAt === 'string',
    settled: value.settledOverride === 'settled',
  };
}

export function toQueueRuns(runs: Json[]): QueueRun[] {
  return runs.map(run => ({
    id: string(run.id), userMessageId: string(run.userMessageId), status: string(run.status),
    position: number(run.queuePosition), completedAt: optional(run.completedAt), held: run.queueHeld === true,
    steerPending: !!run.steerWhenReadyRunId, freshContext: run.freshContext === true,
  })).filter(run => run.id && run.userMessageId);
}

const SCHEDULED_SOURCE_RE = /^(?:scheduled_task|schedule|scheduled|cron|scheduler)$/i;

function toMessage(
  value: Json,
  threadId: string,
  sideChatParents: ReadonlyMap<string, string>,
  run?: Json,
  rawThread?: Json,
): ChatMessage | undefined {
  if (value.threadId !== undefined && value.threadId !== threadId) return;
  if (value.workflowScript === true || value.notification !== undefined) return;
  const id = string(value.id);
  if (!id || (value.role !== 'user' && value.role !== 'assistant')) return;
  // A side chat can explicitly send a user-facing input to its parent via
  // MCP, t3_thread_launch seeds a new top-level thread with an initial MCP
  // prompt, and scheduled/webhook tasks seed runs with non-user actors.
  // Keep other internal agent inputs hidden.
  const sideChatHandoff = value.role === 'user' && value.createdBy === 'agent' && value.creationSource === 'mcp' &&
    sideChatParents.get(string(value.senderThreadId)) === threadId;
  const mcpLaunchInput = value.role === 'user' && value.createdBy === 'agent' && value.creationSource === 'mcp' &&
    id === threadId && (threadId.startsWith('mcp:') || value.senderThreadId === undefined);
  const scheduledInput = value.role === 'user' && Boolean(
    optional(value.scheduledTaskId) ||
    optional(run?.scheduledTaskId) ||
    optional(rawThread?.scheduledTaskId) ||
    SCHEDULED_SOURCE_RE.test(string(value.creationSource)) ||
    SCHEDULED_SOURCE_RE.test(string(value.createdBy)) ||
    SCHEDULED_SOURCE_RE.test(string(run?.creationSource)),
  );
  const webhookInput = value.role === 'user' && Boolean(
    /^webhook$/i.test(string(value.creationSource)) ||
    /^webhook$/i.test(string(value.createdBy)) ||
    /^webhook$/i.test(string(run?.creationSource)),
  );
  if (value.role === 'user' && value.createdBy !== undefined && value.createdBy !== 'user' &&
      !sideChatHandoff && !mcpLaunchInput && !scheduledInput && !webhookInput) return;
  const inputSource = webhookInput ? 'webhook' as const : scheduledInput ? 'scheduled' as const : undefined;
  return {
    id,
    role: value.role,
    text: string(value.text),
    createdAt: string(value.createdAt),
    runId: optional(value.runId),
    complete: value.streaming !== true,
    ...(sideChatHandoff ? { sideChatHandoff: true as const } : {}),
    ...(inputSource ? { inputSource } : {}),
    attachments: rows(value.attachments).flatMap(attachment => toAttachment(attachment) ?? []),
  };
}

export function localMessageRows(items: Json[], threadId: string): Json[] {
  return items.flatMap(row => {
    if (row.sourceThreadId !== threadId || row.visibility !== 'local') return [];
    const item = record(row.item);
    const role = item.type === 'user_message' ? 'user' : item.type === 'assistant_message' ? 'assistant' : undefined;
    if (!role || !item.messageId) return [];
    return [{ ...item, id: item.messageId, role, createdAt: item.startedAt ?? item.updatedAt, threadId }];
  });
}

export function localTurnItems(items: Json[], threadId: string): Json[] {
  return items.filter(row => row.sourceThreadId === threadId && row.visibility === 'local')
    .map(row => record(row.item));
}

function isCotItem(item: Json): boolean {
  return item.type === 'reasoning' || toolLabels.has(string(item.type)) ||
    item.type === 'proposed_plan' || item.type === 'todo_list';
}

function isPromotedSteer(item: Json): boolean {
  return item.type === 'user_message' &&
    (item.inputIntent === 'promoted_queued_to_steer' || item.inputIntent === 'steer');
}

export function bodyOmitted(item: Json): boolean {
  return item.textOmitted === true || item.outputOmitted === true ||
    item.promptOmitted === true || item.resultOmitted === true;
}

function publicProgress(item: Json, message: ChatMessage | undefined, credentials: string[]): string {
  if (item.type === 'assistant_message') {
    return publicToolText(item.textOmitted === true ? message?.text ?? '' : string(item.text) || message?.text || '', credentials);
  }
  if (item.type === 'proposed_plan') return publicToolText(string(item.markdown), credentials);
  const steps = rows(item.steps).map(step => {
    const text = string(step.text);
    return text ? `- [${step.status === 'completed' ? 'x' : ' '}] ${text}${step.status === 'running' ? '（进行中）' : ''}` : '';
  });
  return publicToolText([string(item.explanation), ...steps].filter(Boolean).join('\n'), credentials);
}

// Agy reasoning 压缩是对同一批已完成历史条目的重复纯函数计算；有界缓存
// 让后续轮次不再反复执行 Markdown AST 解析。
const agyReasoningCache = new Map<string, string>();
function compactAgyReasoning(text: string): string {
  const cached = agyReasoningCache.get(text);
  if (cached !== undefined) return cached;
  const blocks = fromMarkdown(text).children;
  const blockText = (block: typeof blocks[number]) =>
    text.slice(block.position?.start.offset, block.position?.end.offset);
  const visible = blocks.filter(block => {
    if (block.type !== 'paragraph') return true;
    const prose = block.children.flatMap(node => node.type === 'text' ? [node.value] : []).join(' ');
    // Filter long plain ASCII prose conservatively. Keep mixed-language text
    // and structured blocks, including standalone commands and code.
    return /\p{L}/u.test(blockText(block).replace(/[a-z]/gi, '')) ||
      (prose.match(/\b[A-Za-z]{2,}\b/g)?.length ?? 0) < 16;
  });
  const result = visible.length === blocks.length ? text : visible.map(blockText).join('\n\n');
  if (text.length <= 32_768) {
    if (agyReasoningCache.size >= 1024) agyReasoningCache.delete(agyReasoningCache.keys().next().value!);
    agyReasoningCache.set(text, result);
  }
  return result;
}

function questionsFor(item: Json): PendingRequest['questions'] {
  return rows(item.questions).flatMap(question => {
    const questionId = string(question.id);
    return questionId ? [{
      id: questionId, text: string(question.question), multiple: question.multiSelect === true,
      options: rows(question.options).map(option => string(option.label)).filter(Boolean),
    }] : [];
  });
}

function answeredRequest(item: Json): AnsweredRequest | undefined {
  if (item.type !== 'user_input_request' || item.status !== 'completed') return;
  const id = string(item.requestId), answer = record(item.questionAnswer);
  if (!id || answer.requestId !== id) return;
  const questions = questionsFor(item), rawAnswers = record(answer.answers);
  const answers: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const question of questions) {
    const supplied = rawAnswers[question.id];
    const values = typeof supplied === 'string' ? [supplied] : Array.isArray(supplied) ? supplied : [];
    const raw = rows(item.questions).find(row => row.id === question.id);
    const options = rows(raw?.options);
    answers[question.id] = values.filter((value): value is string => typeof value === 'string').map(value => {
      const option = options.find(row => row.value === value) ?? options.find(row => row.label === value);
      return string(option?.label) || value;
    });
  }
  return questions.length ? { id, questions, answers } : undefined;
}

function approvalTitle(item: Json, items: Json[]): string {
  const title = string(item.prompt) || string(item.title) || 'T3 需要你的审批';
  const ref = record(item.nativeItemRef);
  if (!string(ref.nativeId) || !string(ref.driver) || !string(item.runId)) return title;
  const commands = items.filter(candidate => {
    const other = record(candidate.nativeItemRef);
    return candidate.type === 'command_execution' && candidate.runId === item.runId &&
      other.driver === ref.driver && other.nativeId === ref.nativeId;
  });
  const input = commands.length === 1 ? string(commands[0]?.input) : '';
  return input ? `${title}\n\n命令：${input}` : title;
}

function toRequest(request: Json, item: Json, items: Json[]): PendingRequest | undefined {
  const id = string(request.id);
  if (!id || request.status !== 'pending' || record(request.responseCapability).type === 'not_resumable') return;
  const runId = optional(item.runId);
  if (item.type === 'user_input_request') {
    return {
      id, runId, kind: 'question', title: 'T3 需要你回答',
      decisions: [],
      questions: questionsFor(item),
      raw: item,
    };
  }
  if (item.type === 'approval_request') {
    const decisions = rows(item.options).map(option => string(option.decision))
      .filter(decision => approvedDecisions.has(decision));
    return {
      id, runId, kind: 'approval', title: approvalTitle(item, items),
      questions: [], decisions: decisions.length ? [...new Set(decisions)] : ['accept', 'decline'],
      raw: item,
    };
  }
}

function progressFor(items: Json[], runId: string | undefined): string[] {
  if (!runId) return [];
  const latest = items.filter(item => item.runId === runId &&
    (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'file_search'))
    .slice(-6);
  return latest.map(item => {
    const label = item.type === 'command_execution' ? '命令' : item.type === 'file_change' ? '文件修改' : '文件搜索';
    switch (item.status) {
      case 'completed': return `${label}已完成`;
      case 'failed': return `${label}失败`;
      case 'interrupted':
      case 'cancelled': return `${label}已停止`;
      default: return `${label}进行中`;
    }
  });
}

const subagentEffortSuffix = /-(xhigh|high|medium|low|minimal)$/i;
const knownModelSlug = /^(?:gemini|claude|gpt|codex)(?:-[a-z0-9.]+)+$/i;

function formatSubagentModel(model: string, instance: string, modelLabels: ReadonlyMap<string, string>): string {
  const direct = modelLabels.get(JSON.stringify([instance, model]));
  if (direct) return direct;
  const match = subagentEffortSuffix.exec(model);
  const effortRaw = match?.[1]?.toLowerCase();
  const effortLabel = effortRaw === 'xhigh'
    ? 'Extra High'
    : effortRaw ? effortRaw.replace(/^\w/, c => c.toUpperCase()) : undefined;
  const baseSlug = match ? model.slice(0, match.index) : model;
  if (effortLabel) {
    const baseLabel = modelLabels.get(JSON.stringify([instance, baseSlug]));
    if (baseLabel) return `${baseLabel} (${effortLabel})`;
  }
  if (knownModelSlug.test(baseSlug)) {
    const pretty = baseSlug.split('-').map(part =>
      part.toLowerCase() === 'gpt' ? 'GPT' : part.replace(/^[a-z]/, c => c.toUpperCase())).join(' ');
    return effortLabel ? `${pretty} (${effortLabel})` : pretty;
  }
  return model;
}

const activeToolStatuses = new Set(['running', 'pending', 'waiting']);

function clipChars(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}

export function extractSubagentActivity(projection: Json, credentials: string[]): SubagentActivity | undefined {
  const rawVisible = rows(projection.visibleTurnItems).flatMap(row => {
    if (row.visibility !== undefined && row.visibility !== 'local') return [];
    return [row.item && typeof row.item === 'object' && !Array.isArray(row.item) ? record(row.item) : row];
  });
  const items = rawVisible.length ? rawVisible : rows(projection.turnItems);
  const messages = rows(projection.messages);
  const messageById = new Map(messages.map(msg => [string(msg.id), msg]));
  const assistantItemText = (item: Json): string => {
    const msgId = optional(item.messageId);
    const msg = msgId ? messageById.get(msgId) : undefined;
    return item.textOmitted === true ? string(msg?.text) : (string(item.text) || string(msg?.text));
  };
  const itemTimestamp = (item: Json): number =>
    Date.parse(string(item.updatedAt) || string(item.startedAt)) || 0;
  const isTool = (item: Json): boolean => {
    const type = string(item.type);
    if (!toolLabels.has(type)) return false;
    return !(type === 'dynamic_tool' && housekeepingTool.test(string(item.toolName)));
  };

  let stepCount = 0;
  let lastActiveTool: Json | undefined;
  let lastTool: { item: Json; index: number; ts: number } | undefined;
  let lastAssistantItem: { text: string; index: number; ts: number } | undefined;
  let lastSendMessage: { text: string; index: number; ts: number } | undefined;

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (isTool(item)) {
      stepCount++;
      if (activeToolStatuses.has(string(item.status))) lastActiveTool = item;
      const ts = itemTimestamp(item);
      lastTool = { item, index, ts };
      if (item.type === 'dynamic_tool' && /^send_message$/i.test(string(item.toolName))) {
        const input = record(item.input);
        const rawMsg = string(input.Message) || string(input.message);
        if (rawMsg) {
          const clean = publicToolText(clipChars(rawMsg, 2000), credentials);
          if (clean) lastSendMessage = { text: clean, index, ts };
        }
      }
    } else if (item.type === 'assistant_message') {
      const rawText = assistantItemText(item);
      if (rawText) {
        const clean = publicToolText(clipChars(rawText, 2000), credentials);
        if (clean) lastAssistantItem = { text: clean, index, ts: itemTimestamp(item) };
      }
    }
  }

  let lastAssistantMessage: { text: string; ts: number } | undefined;
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    const rawText = string(msg.text);
    if (!rawText) continue;
    const clean = publicToolText(clipChars(rawText, 2000), credentials);
    if (clean) lastAssistantMessage = { text: clean, ts: Date.parse(string(msg.updatedAt) || string(msg.createdAt)) || 0 };
  }

  let currentAction: string | undefined;
  const toolTitle = (item: Json): string =>
    toolSummaryTitle(item, toolLabels.get(string(item.type)) ?? '工具调用', credentials);
  const briefAction = (clean: string): string =>
    clipChars(clean.replace(/\s+/gu, ' ').trim(), 120);

  if (lastActiveTool) {
    currentAction = toolTitle(lastActiveTool);
  } else if (lastTool && lastAssistantItem) {
    const pickAssistant = lastTool.ts > 0 && lastAssistantItem.ts > 0 && lastTool.ts !== lastAssistantItem.ts
      ? lastAssistantItem.ts > lastTool.ts
      : lastAssistantItem.index > lastTool.index;
    currentAction = pickAssistant ? briefAction(lastAssistantItem.text) : toolTitle(lastTool.item);
  } else if (lastTool) {
    if (lastAssistantMessage && lastTool.ts > 0 && lastAssistantMessage.ts > lastTool.ts) {
      currentAction = briefAction(lastAssistantMessage.text);
    } else {
      currentAction = toolTitle(lastTool.item);
    }
  } else if (lastAssistantItem) {
    currentAction = briefAction(lastAssistantItem.text);
  } else if (lastAssistantMessage) {
    currentAction = briefAction(lastAssistantMessage.text);
  }

  // 优先采用更晚产生的最终答复；若子代理通过 send_message 回传结果而之后无正文，采用 send_message 载荷避免抓到前期开场白。
  let bestAssistant = lastAssistantMessage && lastAssistantItem
    ? (lastAssistantItem.ts > lastAssistantMessage.ts && lastAssistantItem.ts > 0
        ? { text: lastAssistantItem.text, ts: lastAssistantItem.ts, index: lastAssistantItem.index }
        : { text: lastAssistantMessage.text, ts: lastAssistantMessage.ts, index: -1 })
    : lastAssistantMessage
      ? { text: lastAssistantMessage.text, ts: lastAssistantMessage.ts, index: -1 }
      : lastAssistantItem
        ? { text: lastAssistantItem.text, ts: lastAssistantItem.ts, index: lastAssistantItem.index }
        : undefined;
  if (lastSendMessage) {
    const sendIsNewer = !bestAssistant
      || (bestAssistant.index >= 0 && lastSendMessage.index > bestAssistant.index)
      || (lastSendMessage.ts > 0 && (bestAssistant.ts <= 0 || lastSendMessage.ts >= bestAssistant.ts));
    if (sendIsNewer) bestAssistant = lastSendMessage;
  }
  const latestReply = bestAssistant?.text ? clipChars(bestAssistant.text, 800) : undefined;

  if (stepCount === 0 && !currentAction && !latestReply) return undefined;
  return {
    stepCount,
    ...(currentAction ? { currentAction } : {}),
    ...(latestReply ? { latestReply } : {}),
  };
}

function projectSubagents(
  threadId: string,
  records: Json[],
  credentials: string[],
  providerLabels: ReadonlyMap<string, string>,
  modelLabels: ReadonlyMap<string, string>,
): Subagent[] {
  const mapped = new Map<string, Subagent>();
  const preview = (value: unknown, limit: number) =>
    clipPreview(publicToolText(string(value), credentials).replace(/\s+/gu, ' '), limit);
  for (const value of records) {
    const id = string(value.id), updatedAt = string(value.updatedAt);
    if (value.threadId !== threadId || !id || !updatedAt || !subagentStatuses.has(value.status)) continue;
    const rawStatus = value.status as Subagent['status'];
    const status: Subagent['status'] = rawStatus === 'idle' && value.parked === true ? 'waiting' : rawStatus;
    const child = optional(value.childThreadId);
    // Linked environments and provider-native agents may expose a record
    // without an independently addressable local conversation.
    const childThreadId = value.origin === 'app_owned' && !value.remoteChild && child !== threadId ? child : undefined;
    const readonlyThreadId = value.origin !== 'app_owned' && !value.remoteChild && child && child !== threadId ? child : undefined;
    const key = childThreadId ?? id;
    if ((mapped.get(key)?.updatedAt ?? '') > updatedAt) continue;
    const live = status === 'pending' || status === 'running' || status === 'waiting';
    const instance = string(value.providerInstanceId) || string(record(value.modelSelection).instanceId);
    const driver = string(value.driver);
    const model = optional(value.executedModel) ?? optional(record(value.modelSelection).model) ?? optional(value.model);
    const runId = optional(value.runId);
    mapped.set(key, {
      id, childThreadId,
      ...(readonlyThreadId ? { readonlyThreadId } : {}),
      ...(runId ? { runId } : {}),
      status, updatedAt,
      title: preview(value.title, 160) || '子 Agent',
      harness: providerLabels.get(instance) || providerNames[driver] || driver || undefined,
      model: model ? formatSubagentModel(model, instance, modelLabels) : undefined,
      detail: preview(live ? value.progress : (readonlyThreadId ? value.result : value.result || value.progress), 480) || undefined,
      startedAt: optional(value.startedAt), completedAt: optional(value.completedAt),
    });
  }
  return [...mapped.values()];
}

export interface BuildThreadSnapshotInput {
  threadId: string;
  thread: ThreadInfo;
  sequence: number;
  projection: Json;
  history: { messages: Json[]; items: Json[]; subagents: Json[] };
  sideChatParents: ReadonlyMap<string, string>;
  providerLabels: ReadonlyMap<string, string>;
  modelLabels: ReadonlyMap<string, string>;
  providerUsageLimits: ReadonlyMap<string, ProviderUsageLimits>;
  streamMetricsByRun: ReadonlyMap<string, RunStreamMetrics>;
  bootedAt: number;
  credentials: string[];
  resolveItemBody: (item: Json) => Promise<Json>;
}

export async function buildThreadSnapshot(input: BuildThreadSnapshotInput): Promise<ThreadSnapshot> {
  const {
    threadId, thread, sequence, projection, history, sideChatParents,
    providerLabels, modelLabels, providerUsageLimits, streamMetricsByRun,
    bootedAt, credentials, resolveItemBody,
  } = input;
  const projectedRuns = rows(projection.runs);
  const rawThread = record(projection.thread);
  const runsById = new Map(projectedRuns.map(run => [string(run.id), run]));
  const runProviders = new Map(projectedRuns.map(run => [string(run.id), string(record(run.modelSelection).instanceId) || string(run.providerInstanceId)]));
  const runProviderThreads = new Map(projectedRuns.map(run => [string(run.id), run.providerThreadId]));
  const replyMetadata = runReplyMetadata(projection, projectedRuns, streamMetricsByRun, bootedAt);
  const messages = new Map<string, ChatMessage>();
  for (const row of [
    ...history.messages,
    ...localMessageRows(rows(projection.visibleTurnItems), threadId),
    ...rows(projection.messages),
  ]) {
    const run = optional(row.runId) ? runsById.get(string(row.runId)) : undefined;
    const message = toMessage(row, threadId, sideChatParents, run, rawThread);
    if (message) {
      const instance = message.runId ? runProviders.get(message.runId) : undefined;
      if (instance) message.providerLabel = providerLabels.get(instance) || instance;
      if (message.role === 'assistant' && message.runId) {
        Object.assign(message, replyMetadata.get(message.runId));
        const rawModelSlug = message.model;
        if (instance && message.model) message.model = modelLabels.get(JSON.stringify([instance, message.model])) ?? message.model;
        if (message.complete && instance) {
          const quotas = selectProviderQuotaWindows(providerUsageLimits.get(instance), rawModelSlug, message.model);
          if (quotas.length) message.usageLimits = quotas;
        }
      }
      messages.set(message.id, message);
    }
  }
  const providerThreads = rows(projection.providerThreads);
  const providerDrivers = new Map(providerThreads.map(value => [value.id, value.driver]));
  const completedGoalRuns = new Set(projectedRuns.filter(run => {
    if (run.status !== 'completed' || providerDrivers.get(run.providerThreadId) !== 'antigravity') return false;
    const inputMsg = messages.get(string(run.userMessageId));
    return inputMsg?.role === 'user' && inputMsg.attachments.length === 0 && /^\/goal\s+\S/u.test(inputMsg.text.trim());
  }).map(run => string(run.id)));
  for (const message of messages.values()) {
    if (message.role === 'assistant' && message.complete && message.runId && completedGoalRuns.has(message.runId)) {
      // Agy appends this completion marker as a trailing HTML comment. Feishu card
      // markdown escapes it, so omit it from the display projection before splitting.
      const visible = message.text.replace(/(?:^|\r?\n)<!-- GOAL_COMPLETE -->[ \t\r\n]*$/u, '');
      if (visible !== message.text) message.text = visible.trimEnd() || '目标已完成';
    }
  }
  const runs = projectedRuns
    .filter(run => activeRunStatuses.has(string(run.status)))
    .sort((left, right) => number(right.ordinal) - number(left.ordinal));
  const activeRunId = optional(runs[0]?.id);
  const heldQueueCount = projectedRuns.filter(run => run.status === 'queued' && run.queueHeld === true).length;
  const turnItems = rows(projection.turnItems);
  const localItems = localTurnItems(rows(projection.visibleTurnItems), threadId);
  const localRequestItems = [...localItems, ...turnItems].filter(item => item.threadId === undefined || item.threadId === threadId);
  const active = runs[0];
  const providerThread = providerThreads.find(value => value.id === active?.providerThreadId);
  const session = rows(projection.providerSessions).find(value => value.id === providerThread?.providerSessionId);
  const turns = record(record(session?.capabilities).turns);
  const hasProviderTurn = active?.status === 'running' && !!active.activeAttemptId &&
    rows(projection.providerTurns).some(turn => turn.runAttemptId === active.activeAttemptId && turn.status === 'running');
  const isStopping = localRequestItems.some(item =>
    item.runId === activeRunId && item.type === 'run_interrupt_request' && item.status !== 'cancelled');
  const supportsSteer = turns.supportsActiveSteering === true ||
    (turns.supportsInterrupt === true && turns.supportsSteeringByInterruptRestart === true);
  const steerTargetRunId = hasProviderTurn && !isStopping && supportsSteer ? activeRunId : undefined;
  const queueRuns = toQueueRuns(projectedRuns);
  const projectedItems = new Map<string, Json>();
  for (const item of [...history.items, ...localRequestItems]) {
    const id = string(item.id);
    if (id && (item.threadId === undefined || item.threadId === threadId)) projectedItems.set(id, item);
  }
  const promotedSteers = [...projectedItems.values()].filter(isPromotedSteer).flatMap(item => {
    const userMessageId = optional(item.messageId), runId = optional(item.runId);
    return userMessageId && runId ? [{ userMessageId, runId, status: string(item.status) }] : [];
  });
  const orderedItems = [...projectedItems.values()].sort((a, b) => number(a.ordinal) - number(b.ordinal));
  const driverForItem = (item: Json) => providerDrivers.get(item.providerThreadId) ?? providerDrivers.get(runProviderThreads.get(string(item.runId)));
  // Agy also tags running commentary with final_answer. Use the actual
  // turn and timeline boundaries before publishing it as a separate reply.
  const placements = replyPlacements(orderedItems, messages, projectedRuns, item => driverForItem(item) === 'antigravity');
  for (const [id, placement] of placements) messages.get(id)!.replyPlacement = placement;
  const subagents = projectSubagents(threadId, [...history.subagents, ...rows(projection.subagents)], credentials, providerLabels, modelLabels);
  const hasLiveSubagent = subagents.some(agent =>
    agent.status === 'pending' || agent.status === 'running' || agent.status === 'waiting');
  const liveWaitRuns = new Set<string>();
  for (const item of orderedItems) {
    const runId = optional(item.runId);
    if (runId && item.type === 'dynamic_tool' && activeToolStatuses.has(string(item.status)) && liveWaitTool.test(string(item.toolName))) {
      liveWaitRuns.add(runId);
    }
  }
  const nowMs = Date.now();
  const messageActivityAt = (projected: Json, message: ChatMessage): number => {
    const runMetrics = message.runId ? streamMetricsByRun.get(message.runId) : undefined;
    const tracked = runMetrics?.itemLastTextChangeAt.get(`msg:${message.id}`)
      ?? runMetrics?.itemLastTextChangeAt.get(`item:${string(projected.id)}`);
    if (tracked !== undefined) return tracked;
    const timestamps = [
      Date.parse(message.createdAt),
      Date.parse(string(projected.updatedAt)),
      Date.parse(string(projected.startedAt)),
    ].filter(Number.isFinite);
    return timestamps.length ? Math.max(...timestamps) : nowMs;
  };
  const pendingWaitThreshold = (projected: Json): number => {
    const runId = optional(projected.runId);
    return hasLiveSubagent || (runId !== undefined && liveWaitRuns.has(runId))
      ? LIVE_WAIT_QUIESCENT_MS
      : QUIESCENT_MS;
  };
  const pendingSettled = (projected: Json, message: ChatMessage): boolean =>
    (hasLiveSubagent && message.complete) ||
    nowMs - messageActivityAt(projected, message) >= pendingWaitThreshold(projected);
  // T3 的 Agy 适配层在进入定时/子代理等待期时不会主动关闭 assistant_message 的
  // streaming 标志；按文本静止超时判定已说完的停顿期实质性汇报，直推阶段卡片。
  for (const projected of orderedItems) {
    if (projected.type !== 'assistant_message') continue;
    const msgId = optional(projected.messageId);
    if (!msgId || placements.get(msgId) !== 'pending') continue;
    const message = messages.get(msgId);
    if (!message || message.role !== 'assistant' || !message.text.trim()) continue;
    if (isSubstantiveUpdate(message.text) && pendingSettled(projected, message)) {
      message.interimCard = true;
    }
  }
  // A pending message that is not promoted to an interim card escapes into CoT
  // once its text stays quiescent (even if T3 keeps streaming=true during a wait)
  // or immediately when already settled alongside a live delegated agent.
  const pendingAsProgress = (projected: Json): boolean => {
    const msgId = string(projected.messageId);
    if (placements.get(msgId) !== 'pending') return false;
    const message = messages.get(msgId);
    if (message?.role !== 'assistant' || message.interimCard || !message.text.trim()) return false;
    return pendingSettled(projected, message);
  };
  const reasoning: Reasoning[] = [];
  const itemsByRun = new Map<string, CotItem[]>();
  const latestPreviewByRun = new Map<string, PreviewImage>();
  const pendingVisualsByRun = new Map<string, RenderedVisual[]>();
  const lastAnswerByRun = new Map<string, ChatMessage>();
  const isVisualHost = (msg: ChatMessage | undefined): msg is ChatMessage =>
    Boolean(msg && msg.role === 'assistant' &&
      ((msg.replyPlacement !== 'progress' && msg.replyPlacement !== 'pending') || msg.interimCard === true));
  for (const projected of orderedItems) {
    if (projected.type === 'assistant_message') {
      const msgId = optional(projected.messageId);
      const msgRunId = optional(projected.runId);
      const msg = msgId ? messages.get(msgId) : undefined;
      if (msgRunId && isVisualHost(msg)) {
        lastAnswerByRun.set(msgRunId, msg);
        const pending = pendingVisualsByRun.get(msgRunId);
        if (pending?.length) {
          msg.renderedVisuals = [...(msg.renderedVisuals ?? []), ...pending];
          pendingVisualsByRun.delete(msgRunId);
        }
      }
    }
    if (!isCotItem(projected) && !(projected.type === 'assistant_message' &&
        (placements.get(string(projected.messageId)) === 'progress' || pendingAsProgress(projected)))) continue;
    const runId = optional(projected.runId);
    const label = toolLabels.get(string(projected.type));
    if (projected.type !== 'reasoning' && (!runId || !runProviders.has(runId))) continue;
    if (projected.type === 'dynamic_tool' && housekeepingTool.test(string(projected.toolName))) continue;
    const driver = driverForItem(projected);
    // Claude Code 的 extended thinking 草稿动辄数千字且频繁分段，跳过内部
    // reasoning，仅保留执行进展（commentary）、计划与实质性工具调用。
    if (projected.type === 'reasoning' && driver === 'claudeAgent') continue;
    const compact = projected.type === 'reasoning' && (driver === 'antigravity' || driver === 'opencode');
    // Decide on the completed reasoning entry so the leading words of a
    // long paragraph never reach Feishu as a streaming preview.
    if (compact && projected.streaming === true) continue;
    const item = projected.type === 'reasoning' || label ? await resolveItemBody(projected) : projected;
    const id = string(item.id), createdAt = string(item.startedAt) || string(item.updatedAt) || thread.createdAt;
    const timestamp = Date.parse(createdAt) || Date.now();
    const detail = bodyOmitted(item) ? { detailOmitted: true as const } : {};
    let cot: CotItem;
    if (item.type === 'reasoning') {
      const sourceText = publicToolText(string(item.text), credentials);
      const visibleText = compact ? compactAgyReasoning(sourceText) : sourceText;
      if (compact && (!visibleText || item.streaming === true)) continue;
      const text = [visibleText, detail.detailOmitted ? '（完整思考暂未加载）' : ''].filter(Boolean).join('\n\n');
      if (!text) continue;
      const complete = item.streaming !== true;
      reasoning.push({ id, runId, text, createdAt, complete, ...detail });
      cot = { id, kind: 'reasoning', text, complete, timestamp, ...detail };
    } else if (label) {
      if (item.type === 'dynamic_tool' && housekeepingTool.test(string(item.toolName))) continue;
      if (item.type === 'dynamic_tool' && runId && item.status === 'completed') {
        const toolName = string(item.toolName);
        if (htmlPreviewTool.test(toolName)) {
          const preview = extractPreviewImage(item.output);
          if (preview) latestPreviewByRun.set(runId, preview);
        } else if (htmlRenderTool.test(toolName)) {
          const info = extractHtmlRender(item.output);
          if (info) {
            const preview = latestPreviewByRun.get(runId);
            if (preview) latestPreviewByRun.delete(runId);
            const width = info.width ?? preview?.width;
            const height = info.height ?? preview?.height;
            const list = pendingVisualsByRun.get(runId) ?? [];
            list.push({
              id,
              title: info.title,
              ...(preview?.pngPath ? { pngPath: preview.pngPath } : {}),
              ...(preview?.imageBase64 ? { imageBase64: preview.imageBase64, imageMimeType: preview.imageMimeType } : {}),
              ...(info.attachmentId ? { htmlAttachmentId: info.attachmentId } : {}),
              ...(width !== undefined ? { width } : {}),
              ...(height !== undefined ? { height } : {}),
            });
            pendingVisualsByRun.set(runId, list);
          }
        }
      }
      const title = toolSummaryTitle(item, label, credentials).slice(0, 256);
      const status: CotItem['status'] = item.status === 'completed' ? 'completed' : item.status === 'failed' ? 'failed'
        : item.status === 'declined' ? 'declined' : item.status === 'running' || item.status === 'pending' ? 'inProgress' : 'unknown';
      cot = { id, kind: 'tool', title, status, ...toolPreview(item, credentials), timestamp, ...detail };
    } else {
      const messageId = item.type === 'assistant_message' ? optional(item.messageId) : undefined;
      const message = messageId ? messages.get(messageId) : undefined;
      if (item.type === 'assistant_message' && (!messageId || message?.role !== 'assistant')) continue;
      const text = publicProgress(item, message, credentials).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      if (!text) continue;
      const title = messageId ? '执行进展' : item.type === 'todo_list' ? '待办清单' : '计划';
      cot = {
        id, kind: 'reasoning', text: `**${title}**\n${text}`, complete: message?.complete ?? item.streaming !== true, timestamp,
        ...(messageId ? { messageId } : {}),
      };
    }
    if (!runId) continue;
    const items = itemsByRun.get(runId);
    if (items) items.push(cot);
    else itemsByRun.set(runId, [cot]);
  }
  for (const [runId, pending] of pendingVisualsByRun) {
    if (!pending.length) continue;
    const targetMsg = lastAnswerByRun.get(runId)
      ?? [...messages.values()].reverse().find(m => m.runId === runId && isVisualHost(m));
    if (targetMsg) targetMsg.renderedVisuals = [...(targetMsg.renderedVisuals ?? []), ...pending];
  }
  const promotedSteerMessages = new Set(promotedSteers.map(steer => steer.userMessageId));
  const cotRuns: CotDocument[] = projectedRuns.filter(run => string(run.id) && run.status !== 'queued' && run.status !== 'rolled_back').flatMap(run => {
    const runId = string(run.id), createdAt = string(run.requestedAt) || string(run.startedAt) || thread.createdAt;
    const userMessageId = optional(run.userMessageId);
    // Keep the ordinal order from orderedItems; only nudge timestamps so
    // they stay strictly monotonic for the CoT wire clock.
    const items = itemsByRun.get(runId) ?? [];
    // 排队消息被 promote 成 steer 注入其他轮次后，原占位 run 会被立刻标为 cancelled/interrupted 且无任何 items；
    // 过滤掉这类空占位 run，避免在飞书额外弹出一条「任务中断」的幽灵 CoT。
    if (!items.length && (run.status === 'cancelled' || (run.status === 'interrupted' && userMessageId && promotedSteerMessages.has(userMessageId)))) return [];
    let previous = 0;
    for (const item of items) {
      if (item.timestamp <= previous) item.timestamp = previous + 1;
      previous = item.timestamp;
    }
    const status: CotDocument['status'] = run.status === 'completed' ? 'completed' : run.status === 'failed' ? 'failed' : run.status === 'interrupted' || run.status === 'cancelled' ? 'interrupted' : 'inProgress';
    return [{ threadId, runId, userMessageId, createdAt, status, items }];
  });
  // A tool can appear in both visibleTurnItems and turnItems. Use the
  // ID-deduplicated projection when matching an approval to its command.
  const requestTools = [...projectedItems.values()].filter(item => item.type === 'command_execution');
  const requestItems = new Map(localRequestItems.filter(item => string(item.requestId)).map(item => [item.requestId, item]));
  const requests = rows(projection.runtimeRequests).flatMap(request =>
    toRequest(request, requestItems.get(request.id) ?? {}, requestTools) ?? []);
  const answeredRequests = [...requestItems.values()].flatMap(item => answeredRequest(item) ?? []);
  const resolvedApprovals = rows(projection.runtimeRequests).flatMap(request => {
    const item = requestItems.get(request.id), decision = string(request.decision);
    // A completed tool or a received click does not prove an approval decision.
    if (request.status !== 'resolved' || !approvedDecisions.has(decision) || item?.type !== 'approval_request') return [];
    return [{ id: string(request.id), title: approvalTitle(item, requestTools), decision }];
  });
  return {
    thread, sequence, activeRunId, heldQueueCount, queueRuns, promotedSteers, steerTargetRunId, requests, reasoning, cotRuns, answeredRequests, resolvedApprovals,
    messages: [...messages.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    progress: progressFor(turnItems, activeRunId),
    subagents,
    completedTurnUsages: completedTurnUsages(projection),
  };
}
