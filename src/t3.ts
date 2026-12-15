import { replyPlacements } from './reply-timeline.js';
import { fromMarkdown } from 'mdast-util-from-markdown';
import WebSocket, { type RawData } from 'ws';
import { readSecret } from './config.js';
import { clipPreview, publicToolText, toolPreview, toolSummaryTitle } from './tool-preview.js';
import {
  parseProviderUsageLimits,
  selectProviderQuotaWindows,
  type ProviderUsageLimits,
} from './usage-limits.js';
import {
  UncertainWriteError,
  type AnsweredRequest,
  type Attachment,
  type ChatMessage,
  type CotDocument,
  type CotItem,
  type Json,
  type PendingRequest,
  type QueueAction,
  type QueueRun,
  type Reasoning,
  type RenderedVisual,
  type SessionChoices,
  type Subagent,
  type Submission,
  type T3Port,
  type ThreadInfo,
  type ThreadSnapshot,
  type TokenUsage,
  type TurnMetrics,
} from './types.js';

const protocol = '2';
const approvedDecisions = new Set(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel']);
const activeRunStatuses = new Set(['preparing', 'starting', 'running', 'waiting']);
const nativeImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const toolLabels = new Map([
  ['command_execution', '命令执行'], ['file_change', '文件修改'], ['file_search', '文件搜索'],
  ['web_search', '网页搜索'], ['dynamic_tool', '工具调用'], ['subagent', '子任务'],
]);
const htmlPreviewTool = /(?:^|[._:/-])html_preview$/i;
const htmlRenderTool = /(?:^|[._:/-])html_render$/i;
const offloadedImagePattern = /\[Resource offloaded to file:\/\/([^\]]+\.(?:png|jpe?g|webp))\]/i;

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

// Pure housekeeping tools carry no user-visible progress; keep them out of CoT.
const housekeepingTool = /(?:^|[._:/\s-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize|toolsearch|todowrite|tasklist|taskget|taskoutput)$/i;
const MiB = 1024 * 1024;

interface Options {
  origin: string;
  tokenFile?: string;
  token?: string;
  timeoutMs?: number;
}

type SessionInfo = { version: string; environmentId: string };
type PendingRpc = {
  tag: string;
  write: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Subscription = { threadId?: string };

class T3Error extends Error {
  constructor(operation: string, detail: string) {
    super(`T3 ${operation}: ${detail}`);
  }
}

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
const optional = (value: unknown): string | undefined => string(value) || undefined;
const source = { createdBy: 'user', creationSource: 'web' };
const providerNames: Record<string,string> = {antigravity:'Agy',claudeAgent:'Claude Code',codex:'Codex'};
const subagentStatuses = new Set<unknown>(['idle','pending','running','waiting','completed','failed','cancelled','interrupted']);
// Harnesses name the reasoning-level descriptor differently; all are selects.
const effortDescriptorIds = new Set(['effort', 'thought_level', 'variant']);
function effortDescriptor(model: Json): { id: string; choices: { id: string; isDefault: boolean }[] } | undefined {
  const descriptor = rows(record(model.capabilities).optionDescriptors)
    .find(entry => string(entry.type) === 'select' && effortDescriptorIds.has(string(entry.id)));
  if (!descriptor) return;
  const choices = rows(descriptor.options)
    .map(option => ({ id: string(option.id), isDefault: option.isDefault === true }))
    .filter(choice => choice.id);
  return choices.length ? { id: string(descriptor.id), choices } : undefined;
}
type ThreadHistory = {messages: Json[]; items: Json[]; subagents: Json[]};
type CachedProjection = { sequence: number; projection: Json; historyCursor?: string; hasMoreHistory: boolean };
// 实时 WebSocket 流式指标：记录每个 run 的首个模型输出时间与活跃吐字窗口（自动剔除工具与 Prefill 等待）
interface RunStreamMetrics {
  firstOutputAt?: number;
  itemTextLengths: Map<string, number>;
  lastDeltaAt?: number;
  activeStreamMs: number;
  lastPhaseLastDeltaAt?: number;
  lastPhaseStreamMs: number;
  sawTool?: boolean;
}
const STREAM_GAP_MS = 3500;

function isModelOutputItem(type: string): boolean {
  return type === 'reasoning' || type === 'assistant_message' || type === 'proposed_plan' || type === 'todo_list' || toolLabels.has(type);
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

function completedTurnUsages(projection: Json): { turnId: string; usage: TokenUsage }[] {
  const result: { turnId: string; usage: TokenUsage }[] = [];
  for (const turn of rows(projection.providerTurns)) {
    const turnId = string(turn.id);
    if (!turnId || turn.status !== 'completed') continue;
    const usage = parseTokenUsage(record(turn.turnTokenUsage)) ?? parseTokenUsage(record(turn.tokenUsage));
    if (usage) result.push({ turnId, usage });
  }
  return result;
}

// Housekeeping events never touch the conversation projection; acknowledging
// them in place must not wake the whole synchronization pipeline for nothing.
const projectionNoise = new Set([
  'node.created', 'node.updated', 'checkpoint.captured', 'checkpoint-scope.created',
  'checkpoint-scope.updated', 'thread.visit-recorded', 'context-handoff.created', 'context-transfer.created',
]);
// Entity events that can be merged into the in-memory projection directly.
const projectionCollections: Record<string, string> = {
  'message.created': 'messages', 'message.updated': 'messages',
  'turn-item.created': 'turnItems', 'turn-item.updated': 'turnItems',
  'run.created': 'runs', 'run.updated': 'runs',
  'run-attempt.created': 'attempts', 'run-attempt.updated': 'attempts',
  'provider-thread.created': 'providerThreads', 'provider-thread.updated': 'providerThreads',
  'provider-turn.created': 'providerTurns', 'provider-turn.updated': 'providerTurns',
  'provider-session.created': 'providerSessions', 'provider-session.updated': 'providerSessions',
  'subagent.created': 'subagents', 'subagent.updated': 'subagents',
  'runtime-request.created': 'runtimeRequests', 'runtime-request.updated': 'runtimeRequests',
  'runtime-request.resolved': 'runtimeRequests',
};

function toAttachment(value: Json): Attachment | undefined {
  const id = string(value.id);
  const name = string(value.name);
  const mimeType = string(value.mimeType);
  if (!id || !name || !mimeType || typeof value.sizeBytes !== 'number') return;
  return { id, name, mimeType, sizeBytes: value.sizeBytes, reference: value };
}

function toThread(value: Json, project: Json): ThreadInfo {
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
    ...(lineage.relationshipToParent === 'subagent' && parentId ? {subagentParentId: parentId} : {}),
    sideChat: lineage.sideChat === true,
    archived: typeof value.archivedAt === 'string' || typeof value.deletedAt === 'string',
    settled: value.settledOverride === 'settled',
  };
}

function toQueueRuns(runs: Json[]): QueueRun[] {
  return runs.map(run => ({
    id: string(run.id), userMessageId: string(run.userMessageId), status: string(run.status),
    position: number(run.queuePosition), completedAt:optional(run.completedAt), held: run.queueHeld === true,
    steerPending: !!run.steerWhenReadyRunId, freshContext: run.freshContext === true,
  })).filter(run => run.id && run.userMessageId);
}

function runReplyMetadata(
  projection:Json,
  runs:Json[],
  streamMetricsByRun?: ReadonlyMap<string, RunStreamMetrics>,
  bootedAt = 0,
):Map<string,Pick<ChatMessage,'model'|'effort'|'contextWindow'|'turnMetrics'>> {
  const turns=new Map(rows(projection.providerTurns).map(turn=>[string(turn.id),turn]));
  const providerThreads=new Map(rows(projection.providerThreads).map(thread=>[string(thread.id),thread]));
  const attemptsById=new Map(rows(projection.attempts).map(attempt=>[string(attempt.id),attempt]));
  const turnsByRun=new Map<string,Json>();
  const attachTurn=(runId:string,turn:Json|undefined)=>{
    if(!runId||!turn)return;
    const prior=turnsByRun.get(runId);
    if(!prior||number(turn.ordinal)>=number(prior.ordinal))turnsByRun.set(runId,turn);
  };
  for(const attempt of attemptsById.values()){
    attachTurn(string(attempt.runId),turns.get(string(attempt.providerTurnId)));
  }
  for(const turn of turns.values()){
    const attempt=attemptsById.get(string(turn.runAttemptId));
    if(attempt)attachTurn(string(attempt.runId),turn);
  }
  const latestRunByProviderThread=new Map<string,Json>();
  for(const run of runs){
    const providerThreadId=optional(run.providerThreadId);
    if(!providerThreadId||!run.startedAt)continue;
    const prior=latestRunByProviderThread.get(providerThreadId);
    if(!prior||number(run.ordinal)>number(prior.ordinal))latestRunByProviderThread.set(providerThreadId,run);
  }
  const itemsByRun=new Map<string,Json[]>();
  const itemsByTurn=new Map<string,Json[]>();
  for(const entry of [...rows(projection.visibleTurnItems).map(row=>record(row.item)),...rows(projection.turnItems)]){
    const id=string(entry.id);
    if(!id||entry.type==='user_message')continue;
    const runId=string(entry.runId);
    if(runId){
      const list=itemsByRun.get(runId);
      if(list){ if(!list.some(item=>item.id===id))list.push(entry); }
      else itemsByRun.set(runId,[entry]);
    }
    const turnId=string(entry.providerTurnId);
    if(turnId){
      const list=itemsByTurn.get(turnId);
      if(list){ if(!list.some(item=>item.id===id))list.push(entry); }
      else itemsByTurn.set(turnId,[entry]);
    }
  }
  return new Map(runs.map(run=>{
    const runId=string(run.id);
    const turn=turnsByRun.get(runId);
    const selection=record(run.modelSelection);
    const providerThreadId=string(run.providerThreadId);
    const stepUsage=record(turn?.tokenUsage);
    let usage=stepUsage;
    // Some providers publish only a live context window for the session. It
    // can describe the latest completed run, not earlier turns.
    if(!Object.keys(usage).length&&run.status==='completed'&&latestRunByProviderThread.get(providerThreadId)===run){
      usage=record(providerThreads.get(providerThreadId)?.contextUsage);
    }
    const usedTokens=typeof usage.usedTokens==='number'&&Number.isFinite(usage.usedTokens)&&usage.usedTokens>=0?usage.usedTokens:undefined;
    const maxTokens=number(usage.maxTokens)>0?number(usage.maxTokens):undefined;
    const effort=rows(selection.options).find(option=>effortDescriptorIds.has(string(option.id)));

    const turnId=optional(turn?.id);
    const turnUsage=parseTokenUsage(record(turn?.turnTokenUsage))??parseTokenUsage(stepUsage);
    const startMs=Date.parse(string(turn?.startedAt)||string(run.startedAt));
    const endMs=Date.parse(string(turn?.completedAt)||string(run.completedAt));
    const durationMs=Number.isFinite(startMs)&&Number.isFinite(endMs)&&endMs>startMs?endMs-startMs:undefined;
    // 若该 run 在当前进程启动前就已开始，内存中的流式窗口与首字时间是半路残缺数据，不可用于整轮计算。
    const observedFromStart=Number.isFinite(startMs)&&startMs>=bootedAt-5_000;
    const stream=streamMetricsByRun?.get(runId);
    const runItems=(turnId?itemsByTurn.get(turnId):undefined)??itemsByRun.get(runId)??[];
    const parseStart=(item:Json)=>{
      const ts=Date.parse(string(item.startedAt));
      return Number.isFinite(ts)?ts:Number.MAX_SAFE_INTEGER;
    };
    const modelItems=runItems.filter(item=>isModelOutputItem(string(item.type)))
      .sort((left,right)=>parseStart(left)-parseStart(right));
    const genItems=runItems.filter(item=>item.type==='reasoning'||item.type==='assistant_message')
      .sort((left,right)=>parseStart(left)-parseStart(right));
    const firstStaticStart=modelItems.length?parseStart(modelItems[0]!):Number.MAX_SAFE_INTEGER;
    const firstOutputAt=(observedFromStart?stream?.firstOutputAt:undefined)??(firstStaticStart<Number.MAX_SAFE_INTEGER?firstStaticStart:undefined);
    let ttftMs=firstOutputAt!==undefined&&Number.isFinite(startMs)&&firstOutputAt>=startMs?firstOutputAt-startMs:undefined;
    if(ttftMs!==undefined&&((durationMs!==undefined&&ttftMs>durationMs)||(!observedFromStart&&ttftMs>120_000))){
      // 仅对未从头观测且被历史 bounded 分页截断的样本置空；从头观测到的真实长首字耗时如实保留。
      ttftMs=undefined;
    }

    const hasTools=stream?.sawTool===true||runItems.some(item=>toolLabels.has(string(item.type)));
    let tokensPerSec:number|undefined;
    const calcRate=(tokens:number,ms:number):number|undefined=>{
      if(tokens<=0||ms<250)return undefined;
      const rate=tokens/(ms/1000);
      if(!Number.isFinite(rate)||rate<=0)return undefined;
      return rate<10?Math.round(rate*10)/10:Math.round(rate);
    };
    if(!hasTools&&turnUsage&&turnUsage.outputTokens>0){
      // 单步直出：仅当从头观测到该 run 才使用内存活跃窗口，否则使用首字到结束的静态耗时
      const ms=observedFromStart&&stream&&stream.activeStreamMs>=250?stream.activeStreamMs
        :(firstOutputAt!==undefined&&Number.isFinite(endMs)&&endMs>firstOutputAt?endMs-firstOutputAt:0);
      tokensPerSec=calcRate(turnUsage.outputTokens,ms);
    }else if(hasTools){
      const stepOut=number(stepUsage.outputTokens);
      if(stepOut>0){
        // 多步工具 + harness 提供最后一步独立 tokenUsage（Claude Code / OpenCode）
        let ms=observedFromStart&&stream&&stream.lastPhaseStreamMs>=250?stream.lastPhaseStreamMs:0;
        if(ms<250){
          const lastToolEnd=runItems.filter(item=>toolLabels.has(string(item.type)))
            .reduce((max,item)=>Math.max(max,Date.parse(string(item.completedAt)||string(item.updatedAt)||string(item.startedAt))||0),0);
          const tailGen=genItems.filter(item=>(Date.parse(string(item.startedAt))||0)>=lastToolEnd-100);
          ms=mergeIntervalsMs(tailGen.map(item=>[Date.parse(string(item.startedAt)),Date.parse(string(item.completedAt)||string(item.updatedAt))]));
        }
        tokensPerSec=calcRate(stepOut,ms);
      }else{
        // 多步工具 + 仅整轮汇总（Antigravity）：整轮 outputTokens 含非流式 tool_call 参数，
        // 改用最终 assistant_message 正文的精确流式时长与估算 tokens，避免虚高且不怕中途重启。
        const assistantMsgs=genItems.filter(item=>item.type==='assistant_message'&&string(item.text).length>0);
        const lastMsg=assistantMsgs.at(-1);
        if(lastMsg){
          const msgStart=Date.parse(string(lastMsg.startedAt));
          const msgEnd=Date.parse(string(lastMsg.completedAt)||string(lastMsg.updatedAt));
          const msgMs=Number.isFinite(msgStart)&&Number.isFinite(msgEnd)&&msgEnd>msgStart?msgEnd-msgStart:0;
          const estTokens=estimateTextTokens(string(lastMsg.text));
          tokensPerSec=calcRate(estTokens,msgMs);
        }
      }
    }

    const turnMetrics:TurnMetrics|undefined=turnUsage||ttftMs!==undefined||tokensPerSec!==undefined||durationMs!==undefined
      ?{
        ...(turnId?{turnId}:{}),
        ...(turnUsage?{turnUsage}:{}),
        ...(ttftMs!==undefined?{ttftMs}:{}),
        ...(tokensPerSec!==undefined?{tokensPerSec}:{}),
        ...(durationMs!==undefined?{durationMs}:{}),
      }:undefined;

    return [runId,{
      model:optional(selection.model)??optional(turn?.model),
      effort:optional(effort?.value),
      contextWindow:usedTokens!==undefined||maxTokens!==undefined?{usedTokens,maxTokens}:undefined,
      ...(turnMetrics?{turnMetrics}:{}),
    }];
  }));
}

function toMessage(value:Json,threadId:string,sideChatParents:ReadonlyMap<string,string>):ChatMessage|undefined {
  if (value.threadId !== undefined && value.threadId !== threadId) return;
  if (value.workflowScript === true || value.notification !== undefined) return;
  const id = string(value.id);
  if (!id || (value.role !== 'user' && value.role !== 'assistant')) return;
  // A side chat can explicitly send a user-facing input to its parent via
  // MCP, and t3_thread_launch seeds a new top-level thread with an initial
  // MCP prompt whose ID matches the thread ID. Keep other internal agent inputs hidden.
  const sideChatHandoff=value.role==='user'&&value.createdBy==='agent'&&value.creationSource==='mcp'&&
    sideChatParents.get(string(value.senderThreadId))===threadId;
  const mcpLaunchInput=value.role==='user'&&value.createdBy==='agent'&&value.creationSource==='mcp'&&
    threadId.startsWith('mcp:launch:')&&id===threadId;
  if (value.role === 'user' && value.createdBy !== undefined && value.createdBy !== 'user' && !sideChatHandoff && !mcpLaunchInput) return;
  return {
    id,
    role: value.role,
    text: string(value.text),
    createdAt: string(value.createdAt),
    runId: optional(value.runId),
    complete: value.streaming !== true,
    ...(sideChatHandoff?{sideChatHandoff:true as const}:{}),
    attachments: rows(value.attachments).flatMap(attachment => toAttachment(attachment) ?? []),
  };
}

function localMessageRows(items: Json[], threadId: string): Json[] {
  return items.flatMap(row => {
    if (row.sourceThreadId !== threadId || row.visibility !== 'local') return [];
    const item = record(row.item);
    const role = item.type === 'user_message' ? 'user' : item.type === 'assistant_message' ? 'assistant' : undefined;
    if (!role || !item.messageId) return [];
    return [{ ...item, id: item.messageId, role, createdAt: item.startedAt ?? item.updatedAt, threadId }];
  });
}

function localTurnItems(items: Json[], threadId: string): Json[] {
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

function bodyOmitted(item: Json): boolean {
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
  return questions.length ? {id, questions, answers} : undefined;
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

export class T3Client implements T3Port {
  readonly #origin: string;
  readonly #timeout: number;
  readonly #options: Options;
  #closed = false;
  #socket?: WebSocket;
  #opening?: Promise<void>;
  #identity?: SessionInfo;
  #nextId = 0;
  #retryTimer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #lastFrame = 0;
  #retryDelay = 500;
  #pending = new Map<string, PendingRpc>();
  #subscriptions = new Map<string, Subscription>();
  #listeners = new Set<(threadId?: string) => void>();
  #shellSequence?: number;
  #watchedThreads = new Map<string, number>();
  #projects = new Map<string, Json>();
  #sideChatParents = new Map<string,string>();
  #history = new Map<string, {cursor: string} & ThreadHistory>();
  #projections = new Map<string, CachedProjection>();
  #itemBodies = new Map<string, { revision: string; item: Json }>();
  #providerLabels = new Map<string, string>();
  #modelLabels = new Map<string, string>();
  #providerUsageLimits = new Map<string, ProviderUsageLimits>();
  #runStreamMetrics = new Map<string, RunStreamMetrics>();
  readonly #bootedAt = Date.now();
  #catalogReadAt = 0;
  #catalogLoading?: Promise<void>;
  #limitsRefreshAt = 0;
  #limitsRefreshing = false;

  constructor(options: Options) {
    this.#options = options;
    let url: URL;
    try { url = new URL(options.origin); }
    catch { throw new T3Error('configuration', 'invalid server origin'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
      throw new T3Error('configuration', 'origin must be an HTTP(S) origin without credentials');
    }
    this.#origin = url.origin;
    this.#timeout = options.timeoutMs ?? 10_000;
  }

  #token(): string {
    try {
      const value = this.#options.tokenFile ? readSecret(this.#options.tokenFile) : this.#options.token?.trim();
      if (!value || !/^[!-~]+$/.test(value)) throw new Error();
      return value;
    } catch {
      throw new T3Error('authentication', 'cannot read the configured bearer credential');
    }
  }

  async #fetch(path: string, label: string, options: RequestInit = {}, authenticated = true): Promise<Response> {
    const headers = new Headers(options.headers);
    if (authenticated) {
      headers.set('Authorization', `Bearer ${this.#token()}`);
      headers.set('x-t3-orchestration-protocol', protocol);
    }
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#origin), {
        ...options,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new T3Error(label, 'HTTP request failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new T3Error(label, `HTTP ${response.status}`);
    }
    return response;
  }

  async #json(path: string, label: string, options?: RequestInit, authenticated?: boolean): Promise<Json> {
    const response = await this.#fetch(path, label, options, authenticated);
    try {
      return record(await response.json());
    } catch {
      throw new T3Error(label, 'invalid JSON response');
    }
  }

  async info(): Promise<SessionInfo> {
    const data = await this.#json('/.well-known/t3/environment', 'environment', undefined, false);
    const environmentId = string(data.environmentId);
    const serverVersion = string(data.serverVersion) || 'unknown';
    const actualProtocol = data.orchestrationProtocolVersion === undefined ? 'unknown' : String(data.orchestrationProtocolVersion);
    if (actualProtocol !== protocol || !environmentId) {
      throw new T3Error('environment', `expected orchestration protocol ${protocol} (got protocol ${actualProtocol}, server ${serverVersion})`);
    }
    if (this.#identity && this.#identity.environmentId !== environmentId) {
      throw new T3Error('environment', 'server identity changed');
    }
    this.#identity = { version: serverVersion, environmentId };
    return this.#identity;
  }

  connect(): Promise<void> {
    if (this.#closed) return Promise.reject(new T3Error('connection', 'client closed'));
    if (this.#socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (!this.#opening) {
      this.#opening = this.#open().finally(() => { this.#opening = undefined; });
    }
    return this.#opening;
  }

  async #open(): Promise<void> {
    await this.info();
    const data = await this.#json('/api/auth/websocket-ticket/rpc', 'authentication', { method: 'POST' });
    const ticket = string(data.ticket);
    if (!ticket) throw new T3Error('authentication', 'missing RPC ticket');
    if (this.#closed) throw new T3Error('connection', 'client closed');
    if (this.#socket) this.#teardownSocket(this.#socket, false);
    const url = new URL('/ws', this.#origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('orchestrationProtocol', protocol);
    url.searchParams.set('wsTicket', ticket);
    const socket = new WebSocket(url, { handshakeTimeout: this.#timeout, perMessageDeflate: false });
    this.#socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.on('error', () => reject(new T3Error('connection', 'WebSocket disconnected')));
      socket.once('close', () => reject(new T3Error('connection', 'WebSocket closed')));
      socket.on('message', data => this.#receive(socket, data));
      socket.once('close', () => this.#disconnected(socket));
    });
    if (socket !== this.#socket || this.#closed) throw new T3Error('connection', 'WebSocket closed');
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryDelay = 500;
    this.#lastFrame = Date.now();
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = setInterval(() => {
      if (Date.now() - this.#lastFrame > 45_000) {
        socket.terminate();
      } else {
        this.#sendFrame(socket, { _tag: 'Ping' });
      }
    }, 15_000);
    this.#heartbeat.unref();
    this.#subscribe();
    for (const threadId of this.#watchedThreads.keys()) this.#subscribe(threadId);
    this.#notify();
  }

  #sendFrame(socket: WebSocket, value: Json) {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(value), error => {
        if (error) socket.terminate();
      });
    } catch {
      socket.terminate();
    }
  }

  #teardownSocket(socket: WebSocket, reconnect: boolean) {
    if (this.#socket === socket) this.#socket = undefined;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#subscriptions.clear();
    this.#projections.clear();
    this.#history.clear();
    this.#rejectPending();
    try { socket.terminate(); } catch { /* ignore */ }
    if (reconnect && !this.#closed) this.#scheduleReconnect();
  }

  #disconnected(socket: WebSocket) {
    if (this.#socket !== socket) return;
    this.#teardownSocket(socket, true);
  }

  #rejectPending() {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(pending.write
        ? new UncertainWriteError(pending.tag)
        : new T3Error(pending.tag, 'WebSocket disconnected'));
    }
    this.#pending.clear();
  }

  #scheduleReconnect() {
    if (this.#retryTimer || this.#closed) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.#retryDelay = Math.min(this.#retryDelay * 2, 15_000);
      void this.connect().catch(() => this.#scheduleReconnect());
    }, this.#retryDelay);
    this.#retryTimer.unref();
  }

  #notify(threadId?: string) {
    for (const listener of this.#listeners) listener(threadId);
  }

  #hasThreadSubscription(threadId: string): boolean {
    return this.#socket?.readyState === WebSocket.OPEN &&
      [...this.#subscriptions.values()].some(subscription => subscription.threadId === threadId);
  }

  #recordStreamEvent(type: string, payload: Json): void {
    const isTurnItem = type === 'turn-item.created' || type === 'turn-item.updated';
    const isMessage = type === 'message.created' || type === 'message.updated';
    if (!isTurnItem && !isMessage) return;
    const runId = string(payload.runId);
    if (!runId) return;
    let metrics = this.#runStreamMetrics.get(runId);
    if (!metrics) {
      metrics = { itemTextLengths: new Map(), activeStreamMs: 0, lastPhaseStreamMs: 0 };
      this.#runStreamMetrics.set(runId, metrics);
      if (this.#runStreamMetrics.size > 512) {
        const oldest = this.#runStreamMetrics.keys().next().value;
        if (oldest) this.#runStreamMetrics.delete(oldest);
      }
    }
    if (isTurnItem && toolLabels.has(string(payload.type))) {
      const startedMs = Date.parse(string(payload.startedAt));
      const candidateStart = Number.isFinite(startedMs) ? startedMs : Date.now();
      if (metrics.firstOutputAt === undefined || candidateStart < metrics.firstOutputAt) {
        metrics.firstOutputAt = candidateStart;
      }
      metrics.sawTool = true;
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

  #upsertProjectionRow(entry: CachedProjection, collection: string, payload: Json): void {
    const list = rows(entry.projection[collection]);
    const id = string(payload.id);
    const index = list.findIndex(row => string(row.id) === id);
    if (index >= 0) list[index] = payload;
    else list.push(payload);
    entry.projection[collection] = list;
  }

  // Merge one thread event into the cached projection. 'ignored' keeps the
  // cached snapshot untouched and must not wake the synchronization loop;
  // 'invalidate' drops the cache so the next snapshot() refetches from HTTP.
  #applyThreadEvent(threadId: string, event: Json, sequence?: number): 'applied' | 'ignored' | 'invalidate' {
    const type = string(event.type);
    const entry = this.#projections.get(threadId);
    if (projectionNoise.has(type)) {
      if (entry && sequence !== undefined) entry.sequence = Math.max(entry.sequence, sequence);
      return 'ignored';
    }
    const payload = record(event.payload);
    this.#recordStreamEvent(type, payload);
    if (type === 'checkpoint.rollback-requested') return 'invalidate';
    if (!entry) return 'invalidate';
    if (sequence !== undefined && sequence < entry.sequence) return 'invalidate';
    if (type === 'thread.updated') {
      entry.projection.thread = {...record(entry.projection.thread), ...payload};
    } else {
      const collection = projectionCollections[type];
      if (!collection || !string(payload.id)) return 'invalidate';
      this.#upsertProjectionRow(entry, collection, payload);
      if (collection === 'turnItems') {
        const visible = rows(entry.projection.visibleTurnItems);
        const index = visible.findIndex(row => row.sourceThreadId === threadId && row.visibility === 'local' &&
          string(record(row.item).id) === string(payload.id));
        const existing = index >= 0 ? visible[index] : undefined;
        if (existing) existing.item = payload;
        else if (payload.threadId === threadId) {
          visible.push({sourceThreadId: threadId, visibility: 'local', item: payload});
        }
        entry.projection.visibleTurnItems = visible;
      }
    }
    if (sequence !== undefined) entry.sequence = Math.max(entry.sequence, sequence);
    return 'applied';
  }

  #subscribe(threadId?: string) {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if ([...this.#subscriptions.values()].some(subscription => subscription.threadId === threadId)) return;
    const id = String(++this.#nextId);
    const cursor = threadId === undefined ? this.#shellSequence : this.#watchedThreads.get(threadId);
    const payload = {
      ...(threadId === undefined ? {} : { threadId, acceptBoundedSnapshot: true }),
      ...(cursor === undefined ? {} : { afterSequence: cursor }),
      requestCompletionMarker: true,
    };
    this.#subscriptions.set(id, { threadId });
    this.#sendFrame(socket, {
      _tag: 'Request', id,
      tag: threadId === undefined ? 'orchestration.subscribeShell' : 'orchestration.subscribeThread',
      payload, headers: [],
    });
  }

  #receive(socket: WebSocket, data: RawData) {
    if (socket !== this.#socket) return;
    this.#lastFrame = Date.now();
    let frame: Json;
    try {
      const body = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      frame = record(JSON.parse(body.toString('utf8')));
    } catch {
      socket.terminate();
      return;
    }
    const requestId = String(frame.requestId ?? '');
    if (frame._tag === 'Chunk') {
      const subscription = this.#subscriptions.get(requestId);
      if (subscription) {
        let invalidated = false;
        for (const value of rows(frame.values)) {
          const sequence = value.kind === 'snapshot'
            ? (subscription.threadId === undefined ? record(value.snapshot).snapshotSequence : value.snapshotSequence)
            : value.sequence ?? value.throughSequence;
          if (typeof sequence === 'number') {
            const prior = subscription.threadId === undefined
              ? this.#shellSequence : this.#watchedThreads.get(subscription.threadId);
            const cursor = value.kind === 'snapshot' ? sequence : Math.max(prior ?? 0, sequence);
            if (subscription.threadId === undefined) this.#shellSequence = cursor;
            else this.#watchedThreads.set(subscription.threadId, cursor);
          }
          if (subscription.threadId === undefined) {
            if (value.kind !== 'synchronized' && value.kind !== 'cursor') invalidated = true;
            continue;
          }
          const threadId = subscription.threadId;
          if (value.kind === 'snapshot') {
            this.#history.delete(threadId);
            const incoming = record(value.projection);
            if (record(incoming.thread).id === threadId) {
              this.#projections.set(threadId, {
                sequence: typeof sequence === 'number' ? sequence : 0,
                projection: incoming,
                historyCursor: optional(value.historyCursor),
                hasMoreHistory: value.hasMoreHistory === true,
              });
            }
            invalidated = true;
          } else if (value.kind === 'event') {
            const event = record(value.event);
            if (string(event.type) === 'checkpoint.rollback-requested') this.#history.delete(threadId);
            const outcome = this.#applyThreadEvent(threadId, event, typeof sequence === 'number' ? sequence : undefined);
            if (outcome === 'invalidate') this.#projections.delete(threadId);
            if (outcome !== 'ignored') invalidated = true;
          } else if (value.kind !== 'synchronized' && value.kind !== 'cursor') {
            invalidated = true;
          }
        }
        if (invalidated) this.#notify(subscription.threadId);
      }
      this.#sendFrame(socket, { _tag: 'Ack', requestId });
    } else if (frame._tag === 'Exit') {
      const subscription = this.#subscriptions.get(requestId);
      if (subscription) {
        this.#subscriptions.delete(requestId);
        if (subscription.threadId !== undefined) this.#projections.delete(subscription.threadId);
        this.#notify(subscription.threadId);
        if (subscription.threadId === undefined) socket.terminate();
      }
      const pending = this.#pending.get(requestId);
      if (!pending) return;
      this.#pending.delete(requestId);
      clearTimeout(pending.timer);
      const exit = record(frame.exit);
      if (exit._tag === 'Success') pending.resolve(exit.value);
      else if (exit._tag === 'Failure' && rows(exit.cause).some(reason => reason._tag === 'Fail')) {
        pending.reject(new T3Error(pending.tag, 'command rejected by server'));
      } else {
        pending.reject(pending.write
          ? new UncertainWriteError(pending.tag)
          : new T3Error(pending.tag, 'RPC failed'));
      }
    } else if (frame._tag === 'Defect' || frame._tag === 'ClientProtocolError') {
      socket.terminate();
    }
  }

  async #rpc(tag: string, payload: Json, write = false): Promise<Json> {
    try {
      await this.connect();
    } catch (error) {
      // Preserve the durable write for retry when the connection failed before dispatch.
      if (write) throw new UncertainWriteError(tag);
      throw error;
    }
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw write ? new UncertainWriteError(tag) : new T3Error(tag, 'WebSocket unavailable');
    }
    const id = String(++this.#nextId);
    return await new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        if (!write) this.#sendFrame(socket, { _tag: 'Interrupt', requestId: id, interruptors: [] });
        reject(write ? new UncertainWriteError(tag) : new T3Error(tag, 'RPC timed out'));
      }, this.#timeout);
      this.#pending.set(id, {
        tag, write, timer, resolve: value => resolve(record(value)), reject,
      });
      this.#sendFrame(socket, { _tag: 'Request', id, tag, payload, headers: [] });
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#rejectPending();
    this.#socket?.terminate();
  }

  onChange(listener: (threadId?: string) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async #shell(): Promise<Json> {
    const data = await this.#json('/api/orchestration/shell', 'threads');
    this.#projects = new Map(rows(data.projects).map(project => [string(project.id), project]));
    this.#sideChatParents=new Map([...rows(data.threads),...rows(data.archivedThreads)].flatMap(thread=>{
      const lineage=record(thread.lineage), id=optional(thread.id), parent=optional(lineage.parentThreadId);
      return id&&parent&&id!==parent&&!thread.deletedAt&&lineage.sideChat===true&&lineage.relationshipToParent!=='subagent'&&lineage.workflowStep!==true?[[id,parent] as const]:[];
    }));
    if (this.#shellSequence === undefined) this.#shellSequence = number(data.snapshotSequence);
    return data;
  }

  async threads(): Promise<ThreadInfo[]> {
    const data = await this.#shell();
    return [...rows(data.threads), ...rows(data.archivedThreads)].flatMap(value => {
      const lineage = record(value.lineage);
      if (lineage.relationshipToParent === 'subagent' || lineage.workflowStep === true || value.deletedAt) return [];
      const thread = toThread(value, this.#projects.get(string(value.projectId)) ?? {});
      return thread.id ? [thread] : [];
    });
  }

  async sessionCreationChoices(): Promise<SessionChoices> {
    await this.#shell();
    const config = await this.#rpc('server.getConfig', {});
    const providers = rows(config.providers).filter(entry => entry.enabled === true).map(entry => ({
      instanceId: string(entry.instanceId),
      displayName: string(entry.displayName) || string(entry.instanceId),
      models: rows(entry.models).map(model => ({
        slug: string(model.slug), name: string(model.name), isDefault: model.isDefault === true,
        effort: effortDescriptor(model),
      })).filter(model => model.slug),
      slashCommands: rows(entry.slashCommands).map(cmd => {
        const name = string(cmd.name).replace(/^\/+/, '');
        const description = optional(cmd.description);
        const hint = optional(record(cmd.input).hint);
        return {
          name,
          ...(description ? { description } : {}),
          ...(hint ? { hint } : {}),
        };
      }).filter(cmd => cmd.name),
    })).filter(provider => provider.instanceId && provider.models.length);
    const settings = record(config.settings);
    const defaults = record(settings.defaultModelSelection);
    return {
      projects: [...this.#projects.values()].map(project => ({
        id: string(project.id),
        name: string(project.title) || string(record(project.repositoryIdentity).displayName),
      })).filter(project => project.id),
      providers,
      favorites: rows(settings.favorites).map(favorite => ({
        provider: string(favorite.provider), model: string(favorite.model),
      })).filter(favorite => favorite.provider && favorite.model),
      defaultSelection: string(defaults.instanceId) && string(defaults.model)
        ? { instanceId: string(defaults.instanceId), model: string(defaults.model) } : undefined,
    };
  }

  async #historyProjection(path: string, threadId: string, snapshot: Json): Promise<ThreadHistory> {
    const first = optional(snapshot.historyCursor);
    if (snapshot.hasMoreHistory !== true || !first) {
      this.#history.delete(threadId);
      return {messages: [], items: [], subagents: []};
    }
    const cached = this.#history.get(threadId);
    if (cached?.cursor === first) return cached;
    const messages = new Map<string, Json>();
    const items = new Map<string, Json>();
    const subagents = new Map<string, Json>();
    const seen = new Set<string>();
    let cursor: string | undefined = first;
    while (cursor) {
      if (seen.has(cursor)) throw new T3Error('history', 'server repeated a history cursor');
      seen.add(cursor);
      const page = await this.#json(`${path}/history?cursor=${encodeURIComponent(cursor)}`, 'history');
      for (const message of [...localMessageRows(rows(page.items), threadId), ...rows(page.messages)]) {
        if (string(message.id)) messages.set(string(message.id), message);
      }
      for (const item of localTurnItems(rows(page.items), threadId)) {
        const id = string(item.id);
        if (id) items.set(id,item);
      }
      for (const agent of rows(page.subagents)) if (agent.threadId === threadId && string(agent.id)) subagents.set(string(agent.id), agent);
      cursor = page.hasMoreHistory === true ? optional(page.nextCursor) : undefined;
      if (page.hasMoreHistory === true && !cursor) throw new T3Error('history', 'missing next history cursor');
    }
    const result = {messages:[...messages.values()],items:[...items.values()],subagents:[...subagents.values()]};
    this.#history.delete(threadId);
    this.#history.set(threadId, { cursor: first, ...result });
    if (this.#history.size > 64) {
      const oldest = this.#history.keys().next().value;
      if (oldest !== undefined) this.#history.delete(oldest);
    }
    return result;
  }

  async #loadProviderLabels(): Promise<void> {
    const now=Date.now();
    if(now-this.#catalogReadAt<60000)return;
    if(this.#catalogLoading)return this.#catalogLoading;
    this.#catalogLoading=(async()=>{
      try{
        const config=await this.#rpc('server.getConfig',{});
        const providers=rows(config.providers);
        this.#providerLabels=new Map(providers.map(p=>[string(p.instanceId),providerNames[string(p.driver)]||string(p.displayName)||string(p.name)||string(p.driver)||string(p.instanceId)]));
        this.#modelLabels=new Map(providers.flatMap(provider=>rows(provider.models).flatMap(model=>
          string(model.name)&&string(model.slug)?[[JSON.stringify([provider.instanceId,model.slug]),string(model.name)] as const]:[])));
        const limits=new Map<string,ProviderUsageLimits>();
        for(const provider of providers){
          const id=string(provider.instanceId);
          const parsed=id?parseProviderUsageLimits(provider):undefined;
          if(id&&parsed)limits.set(id,parsed);
        }
        this.#providerUsageLimits=limits;
        this.#catalogReadAt=Date.now();
        if(!this.#limitsRefreshing&&this.#catalogReadAt-this.#limitsRefreshAt>=120000){
          this.#limitsRefreshAt=this.#catalogReadAt;
          this.#limitsRefreshing=true;
          void this.#rpc('server.refreshProviders',{limitsOnly:true,fresh:false})
            .catch(()=>{/* Background quota refresh is best-effort. */})
            .finally(()=>{this.#limitsRefreshing=false;});
        }
      }catch{
        // Short 15s backoff on catalog failure to avoid hammering server.getConfig on every snapshot.
        this.#catalogReadAt=Date.now()-45000;
      }
    })().finally(()=>{this.#catalogLoading=undefined;});
    return this.#catalogLoading;
  }

  #subagents(threadId: string, records: Json[]): Subagent[] {
    const mapped = new Map<string, Subagent>();
    const credentials = [this.#token()];
    const preview = (value: unknown, limit: number) =>
      clipPreview(publicToolText(string(value), credentials).replace(/\s+/gu, ' '), limit);
    for (const value of records) {
      const id = string(value.id), updatedAt = string(value.updatedAt);
      if (value.threadId !== threadId || !id || !updatedAt || !subagentStatuses.has(value.status)) continue;
      const status = value.status as Subagent['status'];
      const child = optional(value.childThreadId);
      // Linked environments and provider-native agents may expose a record
      // without an independently addressable local conversation.
      const childThreadId = value.origin === 'app_owned' && !value.remoteChild && child !== threadId ? child : undefined;
      const key = childThreadId ?? id;
      if ((mapped.get(key)?.updatedAt ?? '') > updatedAt) continue;
      const live = status === 'pending' || status === 'running' || status === 'waiting';
      const instance = string(value.providerInstanceId), driver = string(value.driver);
      const model = optional(value.executedModel) ?? optional(record(value.modelSelection).model) ?? optional(value.model);
      mapped.set(key, {
        id, childThreadId, status, updatedAt,
        title: preview(value.title, 160) || '子 Agent',
        harness: this.#providerLabels.get(instance) || providerNames[driver] || driver || undefined,
        model: model && (this.#modelLabels.get(JSON.stringify([instance, model])) ?? model),
        detail: preview(live ? value.progress : value.result || value.progress, 480) || undefined,
        startedAt: optional(value.startedAt), completedAt: optional(value.completedAt),
      });
    }
    return [...mapped.values()];
  }

  async #turnItemBody(threadId: string, item: Json): Promise<Json> {
    if (!bodyOmitted(item)) return item;
    const key = JSON.stringify([threadId, item.id]), revision = JSON.stringify([item.runId, item.updatedAt, item.status]);
    const cached = this.#itemBodies.get(key);
    if (cached?.revision === revision) return cached.item;
    try {
      const full = record((await this.#rpc('orchestration.getTurnItem', { threadId, itemId: item.id })).item);
      if (full.id === item.id && full.threadId === threadId && full.runId === item.runId && full.type === item.type &&
          !bodyOmitted(full) && !(Date.parse(string(full.updatedAt)) < Date.parse(string(item.updatedAt))) &&
          (item.type !== 'reasoning' || typeof full.text === 'string')) {
        if (item.type === 'reasoning' ? full.streaming === false :
            ['completed', 'failed', 'declined', 'cancelled'].includes(string(full.status))) {
          this.#itemBodies.set(key, { revision, item: full });
          if (this.#itemBodies.size > 4096) this.#itemBodies.delete(this.#itemBodies.keys().next().value!);
        }
        return full;
      }
    } catch { /* Keep the preview, disclose missing detail and retry next poll. */ }
    return item;
  }

  async snapshot(threadId: string): Promise<ThreadSnapshot> {
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}`;
    // A live WebSocket subscription keeps an incrementally patched projection;
    // reuse it instead of refetching the near-1MB bounded JSON every poll.
    const cached = this.#hasThreadSubscription(threadId) ? this.#projections.get(threadId) : undefined;
    const data = cached ? {
      snapshotSequence: cached.sequence,
      projection: cached.projection,
      ...(cached.historyCursor === undefined ? {} : {historyCursor: cached.historyCursor}),
      ...(cached.hasMoreHistory ? {hasMoreHistory: true} : {}),
    } : await this.#json(`${path}/bounded`, 'thread snapshot');
    const sequence = number(data.snapshotSequence);
    const projection = record(data.projection);
    const rawThread = record(projection.thread);
    if (rawThread.id !== threadId) throw new T3Error('thread snapshot', 'missing thread');
    if (!cached) {
      const watched = this.#watchedThreads.get(threadId);
      if (watched === undefined || sequence >= watched) {
        this.#projections.delete(threadId);
        this.#projections.set(threadId, {
          sequence, projection,
          historyCursor: optional(data.historyCursor),
          hasMoreHistory: data.hasMoreHistory === true,
        });
        if (this.#projections.size > 64) {
          const oldest = this.#projections.keys().next().value;
          if (oldest !== undefined) this.#projections.delete(oldest);
        }
      } else {
        this.#notify(threadId);
      }
    }
    const prevWatched = this.#watchedThreads.get(threadId);
    this.#watchedThreads.delete(threadId);
    this.#watchedThreads.set(threadId, prevWatched === undefined ? sequence : Math.max(prevWatched, sequence));
    if (this.#watchedThreads.size > 64) {
      const oldest = this.#watchedThreads.keys().next().value;
      if (oldest !== undefined) {
        this.#watchedThreads.delete(oldest);
        this.#projections.delete(oldest);
        this.#history.delete(oldest);
      }
    }
    this.#subscribe(threadId);

    const projectId = string(rawThread.projectId);
    if (!this.#projects.has(projectId)) await this.#shell();
    const thread = toThread(rawThread, this.#projects.get(projectId) ?? {});
    const history = await this.#historyProjection(path, threadId, data);
    await this.#loadProviderLabels();
    const projectedRuns = rows(projection.runs);
    const runProviders=new Map(projectedRuns.map(run=>[string(run.id),string(record(run.modelSelection).instanceId)||string(run.providerInstanceId)]));
    const runProviderThreads=new Map(projectedRuns.map(run=>[string(run.id),run.providerThreadId]));
    const replyMetadata=runReplyMetadata(projection,projectedRuns,this.#runStreamMetrics,this.#bootedAt);
    const messages = new Map<string, ChatMessage>();
    for (const row of [
      ...history.messages,
      ...localMessageRows(rows(projection.visibleTurnItems), threadId),
      ...rows(projection.messages),
    ]) {
      const message = toMessage(row,threadId,this.#sideChatParents);
      if (message) {
        const instance=message.runId?runProviders.get(message.runId):undefined;
        if(instance)message.providerLabel=this.#providerLabels.get(instance)||instance;
        if(message.role==='assistant'&&message.runId){
          Object.assign(message,replyMetadata.get(message.runId));
          const rawModelSlug=message.model;
          if(instance&&message.model)message.model=this.#modelLabels.get(JSON.stringify([instance,message.model]))??message.model;
          if(message.complete&&instance){
            const quotas=selectProviderQuotaWindows(this.#providerUsageLimits.get(instance),rawModelSlug,message.model);
            if(quotas.length)message.usageLimits=quotas;
          }
        }
        messages.set(message.id, message);
      }
    }
    const providerThreads = rows(projection.providerThreads);
    const providerDrivers = new Map(providerThreads.map(value => [value.id, value.driver]));
    const completedGoalRuns = new Set(projectedRuns.filter(run => {
      if (run.status !== 'completed' || providerDrivers.get(run.providerThreadId) !== 'antigravity') return false;
      const input = messages.get(string(run.userMessageId));
      return input?.role === 'user' && input.attachments.length === 0 && /^\/goal\s+\S/u.test(input.text.trim());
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
      const userMessageId=optional(item.messageId), runId=optional(item.runId);
      return userMessageId&&runId?[{userMessageId,runId,status:string(item.status)}]:[];
    });
    const orderedItems=[...projectedItems.values()].sort((a,b)=>number(a.ordinal)-number(b.ordinal));
    const driverForItem=(item:Json)=>providerDrivers.get(item.providerThreadId)??providerDrivers.get(runProviderThreads.get(string(item.runId)));
    // Agy also tags running commentary with final_answer. Use the actual
    // turn and timeline boundaries before publishing it as a separate reply.
    const placements=replyPlacements(orderedItems,messages,projectedRuns,item=>driverForItem(item)==='antigravity');
    for(const [id,placement] of placements)messages.get(id)!.replyPlacement=placement;
    const subagents = this.#subagents(threadId, [...history.subagents, ...rows(projection.subagents)]);
    const hasLiveSubagent = subagents.some(agent =>
      agent.status === 'pending' || agent.status === 'running' || agent.status === 'waiting');
    // A finished message still waiting for placement must not swallow its
    // mirror slot: with a live delegated agent, or once the message has stayed
    // silent long enough, it belongs in the run's progress stream until the
    // timeline reclassifies it as an answer.
    const pendingAsProgress=(projected:Json):boolean=>{
      if(placements.get(string(projected.messageId))!=='pending')return false;
      const message=messages.get(string(projected.messageId));
      if(message?.role!=='assistant'||!message.complete)return false;
      if(hasLiveSubagent)return true;
      const silentSince=Date.parse(message.createdAt)||Date.parse(string(projected.updatedAt)||string(projected.startedAt));
      return Date.now()-silentSince>=5000;
    };
    const reasoning: Reasoning[] = [];
    const itemsByRun = new Map<string, CotItem[]>();
    const latestPreviewByRun = new Map<string, PreviewImage>();
    const pendingVisualsByRun = new Map<string, RenderedVisual[]>();
    const lastAnswerByRun = new Map<string, ChatMessage>();
    const credentials = [this.#token()];
    const isVisualHost = (msg: ChatMessage | undefined): msg is ChatMessage =>
      Boolean(msg && msg.role === 'assistant' && msg.replyPlacement !== 'progress' && msg.replyPlacement !== 'pending');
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
      if(!isCotItem(projected)&&!(projected.type==='assistant_message'&&
          (placements.get(string(projected.messageId))==='progress'||pendingAsProgress(projected))))continue;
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
      const item = projected.type === 'reasoning' || label ? await this.#turnItemBody(threadId, projected) : projected;
      const id = string(item.id), createdAt = string(item.startedAt) || string(item.updatedAt) || thread.createdAt;
      const timestamp = Date.parse(createdAt) || Date.now();
      const detail = bodyOmitted(item) ? {detailOmitted: true as const} : {};
      let cot: CotItem;
      if (item.type === 'reasoning') {
        const sourceText = string(item.text);
        const visibleText = compact ? compactAgyReasoning(sourceText.trim()) : sourceText;
        if (compact && (!visibleText || item.streaming === true)) continue;
        const text = [visibleText, detail.detailOmitted ? '（完整思考暂未加载）' : ''].filter(Boolean).join('\n\n');
        if (!text) continue;
        const complete = item.streaming !== true;
        reasoning.push({id,runId,text,createdAt,complete,...detail});
        cot = {id,kind:'reasoning',text,complete,timestamp,...detail};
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
        cot = {id,kind:'tool',title,status,...toolPreview(item,credentials),timestamp,...detail};
      } else {
        const messageId = item.type === 'assistant_message' ? optional(item.messageId) : undefined;
        const message = messageId ? messages.get(messageId) : undefined;
        if (item.type === 'assistant_message' && (!messageId || message?.role !== 'assistant')) continue;
        const text = publicProgress(item, message, credentials).replaceAll('<','&lt;').replaceAll('>','&gt;');
        if (!text) continue;
        const title = messageId ? '执行进展' : item.type === 'todo_list' ? '待办清单' : '计划';
        cot = {id,kind:'reasoning',text:`**${title}**\n${text}`,complete:message?.complete ?? item.streaming !== true,timestamp,
          ...(messageId ? {messageId} : {})};
      }
      if (!runId) continue;
      const items = itemsByRun.get(runId);
      if (items) items.push(cot);
      else itemsByRun.set(runId,[cot]);
    }
    for (const [runId, pending] of pendingVisualsByRun) {
      if (!pending.length) continue;
      const targetMsg = lastAnswerByRun.get(runId)
        ?? [...messages.values()].reverse().find(m => m.runId === runId && isVisualHost(m));
      if (targetMsg) targetMsg.renderedVisuals = [...(targetMsg.renderedVisuals ?? []), ...pending];
    }
    const promotedSteerMessages=new Set(promotedSteers.map(steer=>steer.userMessageId));
    const cotRuns:CotDocument[]=projectedRuns.filter(run=>string(run.id)&&run.status!=='queued'&&run.status!=='rolled_back').flatMap(run=>{
      const runId=string(run.id),createdAt=string(run.requestedAt)||string(run.startedAt)||thread.createdAt;
      const userMessageId=optional(run.userMessageId);
      // Keep the ordinal order from orderedItems; only nudge timestamps so
      // they stay strictly monotonic for the CoT wire clock.
      const items=itemsByRun.get(runId)??[];
      // 排队消息被 promote 成 steer 注入其他轮次后，原占位 run 会被立刻标为 cancelled/interrupted 且无任何 items；
      // 过滤掉这类空占位 run，避免在飞书额外弹出一条「任务中断」的幽灵 CoT。
      if(!items.length&&(run.status==='cancelled'||(run.status==='interrupted'&&userMessageId&&promotedSteerMessages.has(userMessageId))))return [];
      let previous=0;
      for(const item of items){
        if(item.timestamp<=previous)item.timestamp=previous+1;
        previous=item.timestamp;
      }
      const status:CotDocument['status']=run.status==='completed'?'completed':run.status==='failed'?'failed':run.status==='interrupted'||run.status==='cancelled'?'interrupted':'inProgress';
      return [{threadId,runId,userMessageId,createdAt,status,items}];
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
      return [{id: string(request.id), title: approvalTitle(item, requestTools), decision}];
    });
    return {
      thread, sequence, activeRunId, heldQueueCount, queueRuns, promotedSteers, steerTargetRunId, requests, reasoning, cotRuns, answeredRequests, resolvedApprovals,
      messages: [...messages.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
      progress: progressFor(turnItems, activeRunId),
      subagents,
      completedTurnUsages: completedTurnUsages(projection),
    };
  }

  async #dispatch(payload: Json): Promise<void> {
    await this.#rpc('orchestration.dispatchCommand', payload, true);
  }

  async send(threadId: string, submission: Submission): Promise<void> {
    await this.#dispatch({
      ...source, type: 'message.dispatch',
      threadId, commandId: submission.commandId, messageId: submission.messageId,
      text: submission.text,
      attachments: submission.attachments.map(attachment => attachment.reference),
      dispatchMode: { type: 'queue_after_active' },
      explicitQueue: true,
    });
  }

  #assetPath(path: unknown, prefix: string): string {
    if (typeof path !== 'string' || !path.startsWith(prefix)) {
      throw new T3Error('attachment', 'invalid signed asset path');
    }
    const url = new URL(path, this.#origin);
    if (url.origin !== this.#origin || !url.pathname.startsWith(prefix) || url.search || url.hash) {
      throw new T3Error('attachment', 'invalid signed asset path');
    }
    return url.pathname;
  }

  async upload(_threadId: string, bytes: Uint8Array, name: string, mimeType: string): Promise<Attachment> {
    const normalizedMime = mimeType.toLowerCase().split(';')[0]?.trim() || 'application/octet-stream';
    const type = nativeImageTypes.has(normalizedMime) ? 'image' : 'file';
    if (!bytes.byteLength || bytes.byteLength > (type === 'image' ? 10 : 50) * MiB) {
      throw new T3Error('attachment', 'file exceeds the supported size or is empty');
    }
    const metadata = { type, name, mimeType: normalizedMime, sizeBytes: bytes.byteLength };
    const slot = await this.#rpc('attachments.createUploadUrl', metadata);
    const id = string(slot.attachmentId);
    const path = this.#assetPath(slot.relativeUrl, '/api/attachments/upload/');
    if (!id) throw new T3Error('attachment', 'missing upload identifier');
    await this.#fetch(path, 'upload', {
      method: 'POST', headers: { 'Content-Type': normalizedMime }, body: Buffer.from(bytes),
    }, false);
    return { ...metadata, id, reference: { ...metadata, id } };
  }

  async download(_threadId: string, attachment: Attachment, maxBytes: number): Promise<Uint8Array> {
    if (attachment.sizeBytes > maxBytes) throw new T3Error('attachment', 'file exceeds the configured size limit');
    const result = await this.#rpc('assets.createUrl', { resource: {
      _tag: 'attachment', attachmentId: attachment.id,
      fileName: attachment.name, mimeType: attachment.mimeType, disposition: 'attachment',
    } });
    const response = await this.#fetch(this.#assetPath(result.relativeUrl, '/api/assets/'), 'download', {}, false);
    const reader = response.body?.getReader();
    if (!reader) throw new T3Error('attachment', 'missing download body');
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) throw new T3Error('attachment', 'file exceeds the configured size limit');
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof T3Error) throw error;
      throw new T3Error('attachment', 'download failed');
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, length);
  }

  async stop(threadId: string, runId: string, commandId: string): Promise<void> {
    await this.#dispatch({ type: 'run.interrupt', threadId, runId, commandId, holdQueue: true });
  }

  async stopSubagent(threadId: string, commandId: string): Promise<void> {
    // T3's own Stop uses this for detached work even with no active run.
    await this.#dispatch({type: 'thread.stop', threadId, commandId});
  }

  async queueAction(threadId: string, runId: string, action: QueueAction, commandId: string): Promise<void> {
    const command = action.kind === 'steer'
      ? {type:'queued-message.promote-to-steer',queuedRunId:runId,targetRunId:action.targetRunId}
      : {type:action.kind==='start'?'queued-run.start':'queued-run.cancel',runId};
    await this.#dispatch({...command,threadId,commandId});
  }

  async removedQueueRuns(threadId: string, runIds: string[]): Promise<QueueRun[]> {
    // Bounded snapshots omit runs cancelled before they ever executed.
    const data = await this.#json(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, 'queue reconciliation');
    const projection = record(data.projection);
    if (record(projection.thread).id !== threadId) throw new T3Error('queue reconciliation', 'missing thread');
    const requested = new Set(runIds);
    return toQueueRuns(rows(projection.runs).filter(run => requested.has(string(run.id)) &&
      (run.status === 'cancelled' || run.status === 'rolled_back')));
  }

  async respond(threadId: string, request: PendingRequest, response: {
    decision?: string; answers?: Record<string, string[]>;
  }, commandId: string): Promise<void> {
    const common = { type: 'runtime-request.respond', threadId, requestId: request.id, commandId };
    if (request.kind === 'approval') {
      const decision = response.decision;
      if (!decision || !request.decisions.includes(decision) || !approvedDecisions.has(decision)) {
        throw new T3Error('approval', 'decision is not available');
      }
      await this.#dispatch({ ...common, decision });
      return;
    }
    if (!response.answers) throw new T3Error('question', 'missing answers');
    const answers: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
    for (const question of request.questions) {
      const supplied = response.answers[question.id];
      if (!supplied?.length) continue;
      const raw = rows(request.raw.questions).find(candidate => candidate.id === question.id);
      const values = supplied.map(value => {
        const option = rows(raw?.options).find(candidate => candidate.label === value);
        return optional(option?.value) ?? value;
      });
      const first = values[0];
      if (first !== undefined) answers[question.id] = question.multiple ? values : first;
    }
    await this.#dispatch({ ...common, answers });
  }

  async fork(threadId: string, newThreadId: string, commandId: string): Promise<void> {
    await this.#dispatch({
      ...source, type: 'thread.fork', commandId, sourceThreadId: threadId,
      targetThreadId: newThreadId, sourcePoint: { type: 'latest_stable' }, sideChat: true, title: 'Side chat',
    });
  }

  async create(projectId: string, threadId: string, title: string, provider: string, commandId: string, model?: string, effort?: string): Promise<void> {
    if (!this.#projects.has(projectId)) await this.#shell();
    const project = this.#projects.get(projectId);
    if (!project) throw new T3Error('thread creation', 'unknown project');
    const config = await this.#rpc('server.getConfig', {});
    const providers = rows(config.providers).filter(entry => entry.enabled === true);
    const wanted = provider.toLowerCase() === 'agy' ? 'antigravity' : provider.toLowerCase();
    const selection = record(project.defaultModelSelection);
    const picked = providers.find(entry => entry.instanceId === provider) ??
      providers.find(entry => entry.driver === wanted && entry.instanceId === selection.instanceId) ??
      providers.find(entry => entry.driver === wanted || entry.instanceId === wanted);
    const instanceId = string(picked?.instanceId);
    if (!instanceId) throw new T3Error('thread creation', 'requested provider is not enabled');
    const models = rows(picked?.models);
    if (!model || !models.some(entry => string(entry.slug) === model)) {
      model = (selection.instanceId === instanceId ? string(selection.model) : '') ||
        string(models.find(entry => entry.isDefault === true)?.slug) || string(models[0]?.slug);
    }
    if (!model) throw new T3Error('thread creation', 'requested provider has no available model');
    // Apply the requested reasoning level only when the chosen model offers it.
    const descriptor = effort ? effortDescriptor(models.find(entry => string(entry.slug) === model) ?? {}) : undefined;
    const level = descriptor?.choices.some(choice => choice.id === effort) ? { id: descriptor.id, value: effort } : undefined;
    const base = selection.instanceId === instanceId && selection.model === model ? selection : { instanceId, model };
    await this.#rpc('orchestration.launchThread', {
      commandId, threadId, projectId, title, creationSource: 'web',
      modelSelection: level ? { ...base, options: [level] } : base,
      runtimeMode: 'approval-required', interactionMode: 'default', workspaceStrategy: { type: 'root' },
    }, true);
  }
}
