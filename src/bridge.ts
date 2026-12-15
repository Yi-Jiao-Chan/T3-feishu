import { createHash, timingSafeEqual } from 'node:crypto';
import { relative, isAbsolute, sep, join } from 'node:path';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { readSecret, type Config } from './config.js';
import { Store, stableId, type Binding, type Inbox, type Delivery } from './store.js';
import { answeredCard, card, errorCode, errorFields, feishuSendBody, finishedSubagentStatuses, helpCard, splitText, subagentBoardCard, subagentCard, type CardImage, type FooterMetricItem, type FooterQuotaItem, type FooterTag, type FooterTagColor, type HelpTableSection, type ReplyFooterLayout } from './cards.js';
import { formatQuotaReset } from './usage-limits.js';
import { renderHtmlToPng } from './html-screenshot.js';
import { markdown, paginateBody } from './message-body.js';
import { applyNotificationCommand, DEFAULT_NOTIFICATION_TIMEZONE, defaultNotificationPolicy, notificationStatus, NOTIFY_HELP, suppressQueuedNotification } from './notifications.js';
import { CotDelivery } from './cot-delivery.js';
import { QueueFeedback, queueActions } from './queue.js';
import { FeishuRateLimitError, UncertainWriteError, type T3Port, type FeishuPort, type Incoming, type CardClick, type ThreadInfo, type ThreadSnapshot, type PendingRequest, type Question, type QueueAction, type QueueRun, type QuotaWindow, type Submission, type Subagent, type Attachment, type Target, type ChatMessage, type Json, type PlatformMessage, type SlashCommand, type TokenUsage, type TurnMetrics } from './types.js';

const BRIDGE_COMMANDS = new Set(['help', 'notify', 'sessions', 'bind', 'new', 'allow', 'paired', 'status', 'stop', 'answer', 'btw', 'side']);

const HELP_INTRO = 'T3 新建的主会话会自动建群，普通消息排队进入同一会话；本机可继续的子 Agent 拥有独立话题，可在状态卡下「回复话题」、审批和追加引导。';

const BRIDGE_HELP_ROWS: { cmd: string; desc: string }[] = [
  { cmd: '`/sessions`', desc: '列出可绑定的 T3 会话' },
  { cmd: '`/bind <会话 ID>`', desc: '将当前群或话题绑定到指定会话' },
  { cmd: '`/new [项目] [输入]`', desc: '弹出选择卡新建会话并绑定此处（私聊会自动新建群）' },
  { cmd: '`/btw <问题>`', desc: '创建侧聊话题，与主会话并行讨论（别名 `/side`）' },
  { cmd: '`/stop`', desc: '停止当前执行轮次（子 Agent 话题内停止该任务）' },
  { cmd: '`/status`', desc: '查看当前会话标题、运行状态与待处理请求数' },
  { cmd: '`/answer <ID> <回答>`', desc: '以文字或 JSON 回答挂起的问题请求' },
  { cmd: '`/notify at status`', desc: '查看你在所有会话的 @ 设置（发 `/help notify` 查看完整用法）' },
  { cmd: '`@机器人 /allow @成员`', desc: '所有者授权群成员在当前群内使用机器人' },
];

// T3 常见斜杠指令的中文功能说明，避免直接截断英文 description 导致语义不清。
const T3_SLASH_ZH: Record<string, string> = {
  goal: '长任务模式：持续推进直到目标彻底完成',
  compact: '压缩上下文：总结历史对话以释放上下文窗口',
  plan: '规划模式：先做分步方案设计，对齐后再执行',
  'grill-me': '方案拷问：通过多轮提问压测你的想法与设计',
  schedule: '定时任务：设置一次性定时器或周期性巡检任务',
  browser: '浏览器任务：调用浏览器搜索、访问或操作网页',
  teamwork: '多 Agent 协作：组织团队并行推进复杂项目',
  learn: '经验沉淀：复盘纠偏或复杂流程并固化为长期规则',
  boost: '深度模式：多视角规划、深度思考与严格验证',
  swarm: '蜂群并行：多 Agent 共享消息板并行拆分执行',
  'code-review': '代码审查：并行审查分支、PR/MR 或提交改动',
  research: '深度调研：基于一手资料调研并沉淀 Markdown 报告',
  'diagnosing-bugs': '疑难排障：系统化定位复杂 Bug 与性能回退',
  'push-mr': '推送 MR：提交代码、同步分支并创建/更新 MR',
  'fix-issue': '修复 MR 问题：排查 CI 失败、评审意见或合并冲突',
  model: '切换模型：更改当前会话使用的模型或推理档位',
  clear: '清空对话：重置当前上下文，开始全新对话',
  review: '代码评审：审查当前工作区或分支改动',
};

const T3_CORE_ORDER = ['goal', 'compact', 'plan', 'grill-me', 'schedule', 'browser', 'teamwork', 'learn', 'boost', 'swarm', 'code-review', 'research', 'diagnosing-bugs', 'push-mr', 'fix-issue'];

function cleanSlashDesc(cmd: SlashCommand): string {
  const key = cmd.name.toLowerCase();
  if (T3_SLASH_ZH[key]) return T3_SLASH_ZH[key]!;
  return (cmd.description ?? '').replace(/\s+/gu, ' ').trim() || '透传给 T3 执行';
}

function buildHelpCard(
  providers: { instanceId: string; displayName: string; slashCommands?: SlashCommand[] }[],
  activeProvider?: string,
): PlatformMessage {
  const sections: HelpTableSection[] = [
    { title: '飞书桥接指令', rows: BRIDGE_HELP_ROWS },
  ];
  const usable = (commands: SlashCommand[] | undefined) => {
    const seen = new Set<string>();
    return (commands ?? []).filter(cmd => {
      const key = cmd.name.toLowerCase();
      if (!cmd.name || BRIDGE_COMMANDS.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const orderIndex = (name: string) => {
    const idx = T3_CORE_ORDER.indexOf(name.toLowerCase());
    return idx >= 0 ? idx : T3_CORE_ORDER.length;
  };
  const isCore = (cmd: SlashCommand) => {
    const key = cmd.name.toLowerCase();
    if (key in T3_SLASH_ZH) return true;
    const descLen = (cmd.description ?? '').replace(/\s+/gu, ' ').trim().length;
    return !cmd.name.includes(':') && descLen > 0 && descLen <= 100;
  };

  let extraPanel: { title: string; content: string } | undefined;
  let note: string | undefined;

  if (activeProvider) {
    const matched = providers.find(p => p.instanceId === activeProvider);
    if (matched) {
      const commands = usable(matched.slashCommands);
      const core = commands.filter(isCore).sort((a, b) => orderIndex(a.name) - orderIndex(b.name));
      const coreNames = new Set(core.map(c => c.name.toLowerCase()));
      const extra = commands.filter(c => !coreNames.has(c.name.toLowerCase()));
      const tableCommands = core.length ? core.slice(0, 10) : commands.slice(0, 10);
      if (tableCommands.length) {
        sections.push({
          title: `T3 常用斜杠指令（${matched.displayName}）`,
          rows: tableCommands.map(cmd => ({ cmd: `\`/${cmd.name}\``, desc: cleanSlashDesc(cmd) })),
        });
      }
      const overflowCore = core.slice(10);
      const allExtra = [...overflowCore, ...extra];
      if (allExtra.length) {
        extraPanel = {
          title: `展开其他已安装技能命令（共 ${allExtra.length} 项）`,
          content: allExtra.map(cmd => `\`/${cmd.name}\``).join(' '),
        };
      }
      note = '以上 T3 斜杠指令直接在群里发送即可透传给当前会话执行。';
    }
  } else {
    const merged = new Map<string, { cmd: SlashCommand; engines: string[] }>();
    for (const provider of providers) {
      for (const cmd of usable(provider.slashCommands)) {
        if (!isCore(cmd)) continue;
        const key = cmd.name.toLowerCase();
        const existing = merged.get(key);
        if (existing) existing.engines.push(provider.displayName);
        else merged.set(key, { cmd, engines: [provider.displayName] });
      }
    }
    const sorted = [...merged.values()].sort((a, b) => orderIndex(a.cmd.name) - orderIndex(b.cmd.name)).slice(0, 10);
    if (sorted.length) {
      sections.push({
        title: 'T3 常用斜杠指令',
        rows: sorted.map(({ cmd }) => ({ cmd: `\`/${cmd.name}\``, desc: cleanSlashDesc(cmd) })),
      });
      note = '具体可用指令随会话所用引擎而定，在已绑定会话中发送 /help 可查看当前会话完整列表。';
    }
  }

  return helpCard(HELP_INTRO, sections, extraPanel, note);
}

function managedGroupName(thread:ThreadInfo):string {
  const title=thread.title.trim().replace(/^(?:(?:📌\s*)?🤖\s*)+/u,'')||'T3 会话';
  return `${thread.settled?'':'📌 '}🤖 ${title}`;
}

function formatCompactTokens(value:number):string {
  if(value<1000)return String(Math.round(value));
  if(value<100_000)return value.toLocaleString('en-US',{notation:'compact',maximumFractionDigits:1});
  if(value<1_000_000)return `${Math.round(value/1000)}K`;
  return value.toLocaleString('en-US',{notation:'compact',maximumFractionDigits:1});
}

function formatDurationMs(ms:number):string {
  const sec=Math.max(1,Math.round(ms/1000));
  if(sec<60)return `${sec}s`;
  const min=Math.floor(sec/60), remSec=sec%60;
  if(min<60)return remSec?`${min}m ${remSec}s`:`${min}m`;
  const hr=Math.floor(min/60), remMin=min%60;
  return remMin?`${hr}h ${remMin}m`:`${hr}h`;
}

function formatTtftMs(ms:number):string {
  if(ms<1000)return `${Math.max(0,Math.round(ms))}ms`;
  if(ms<60_000)return `${(ms/1000).toFixed(1)}s`;
  return formatDurationMs(ms);
}

function formatWindowLimit(value:number):string {
  if(value<1000)return String(Math.round(value));
  if(value<1_000_000)return value.toLocaleString('en-US',{notation:'compact',maximumFractionDigits:1});
  return value.toLocaleString('en-US',{notation:'compact',maximumFractionDigits:2});
}

function contextWindowText(window:ChatMessage['contextWindow']):string|undefined {
  if(!window)return;
  const {usedTokens,maxTokens}=window;
  if(usedTokens!==undefined&&maxTokens!==undefined){
    return `${formatCompactTokens(usedTokens)}/${formatWindowLimit(maxTokens)}`;
  }
  if(usedTokens!==undefined)return formatCompactTokens(usedTokens);
  if(maxTokens!==undefined)return `窗口 ${formatWindowLimit(maxTokens)}`;
}

const providerOverrideAliases: Record<string, string[]> = {
  agy: ['antigravity'],
  'claude code': ['claudeagent'],
};

function resolveContextWindowOverride(
  overrides: Record<string, number> | undefined,
  providerLabel: string | undefined,
  modelName: string | undefined,
): number | undefined {
  if (!overrides) return undefined;
  const byLower = new Map<string, number>();
  for (const [key, value] of Object.entries(overrides)) {
    byLower.set(key.trim().toLowerCase(), value);
  }
  if (!byLower.size) return undefined;
  const pLower = providerLabel?.trim().toLowerCase();
  const mLower = modelName?.trim().toLowerCase();
  const pKeys = pLower ? [pLower, ...(providerOverrideAliases[pLower] ?? [])] : [];
  if (pKeys.length && mLower) {
    for (const pKey of pKeys) {
      const hit = byLower.get(`${pKey}:${mLower}`);
      if (hit !== undefined) return hit;
    }
  }
  if (mLower) {
    const hit = byLower.get(mLower);
    if (hit !== undefined) return hit;
  }
  for (const pKey of pKeys) {
    const hit = byLower.get(pKey);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function buildFusionCFooter(
  providerLabel:string|undefined,
  modelName:string|undefined,
  effort:string|undefined,
  window:ChatMessage['contextWindow'],
  contextText:string|undefined,
  turnMetrics?:TurnMetrics,
  totals?:TokenUsage,
  usageLimits?:QuotaWindow[],
):ReplyFooterLayout {
  const identity=[providerLabel,modelName].filter(Boolean).join(' · ')||'T3';
  const perf:string[]=[];
  if(turnMetrics?.ttftMs!==undefined)perf.push(`首字 ${formatTtftMs(turnMetrics.ttftMs)}`);
  if(turnMetrics?.tokensPerSec!==undefined)perf.push(`${turnMetrics.tokensPerSec} tok/s`);
  if(turnMetrics?.durationMs!==undefined)perf.push(`耗时 ${formatDurationMs(turnMetrics.durationMs)}`);

  let context:ReplyFooterLayout['context'];
  if(contextText){
    const pct=window?.usedTokens!==undefined&&window?.maxTokens
      ?Math.max(0,Math.min(100,Math.round(100*window.usedTokens/window.maxTokens))):undefined;
    const barColor=pct===undefined?undefined:(pct>=80?'red':pct>=60?'orange':'blue');
    context={text:contextText,...(pct!==undefined&&barColor?{bar:{percent:pct,color:barColor}}:{})};
  }

  let cache:ReplyFooterLayout['cache'];
  const turn=turnMetrics?.turnUsage;
  const cacheSource=turn&&turn.inputTokens>0&&((turn.cachedInputTokens??0)>0||(turn.cacheCreationTokens??0)>0)
    ?turn
    :(totals&&totals.inputTokens>0&&((totals.cachedInputTokens??0)>0||(totals.cacheCreationTokens??0)>0)?totals:undefined);
  if(cacheSource){
    const pct=Math.min(100,Math.floor((cacheSource.cachedInputTokens??0)*100/cacheSource.inputTokens));
    cache={percent:pct,...(pct<50?{color:'red' as const}:pct<80?{color:'orange' as const}:{})};
  }

  const quotas:NonNullable<ReplyFooterLayout['quotas']>=[];
  const quotaBarColor=(pct:number):'green'|'orange'|'red'=>pct>=50?'green':pct>=20?'orange':'red';
  for(const q of usageLimits??[]){
    const reset=formatQuotaReset(q.resetsAt);
    quotas.push({
      label:q.label,
      percent:q.remainingPercent,
      bar:{percent:q.remainingPercent,color:quotaBarColor(q.remainingPercent)},
      ...(reset?{reset}:{}),
    });
  }

  return {
    identity,
    ...(effort?{effort}:{}),
    perf,
    ...(context?{context}:{}),
    ...(cache?{cache}:{}),
    ...(quotas.length?{quotas}:{}),
  };
}

type ReplyMetadata = {
  providerLabel?:string; model?:string; effort?:string; context?:string;
  footerTags?:FooterTag[]; footerMetrics?:FooterMetricItem[]; footerQuotas?:FooterQuotaItem[]; footerLayout?:ReplyFooterLayout; metrics?:string;
  mention?:string; mentionMessageId?:string;
  steerMentions?:{inputId:string;messageId:string;recipient?:string}[];
};
type SteeredReply = { input:ChatMessage; reply?:ChatMessage };

function steeredReplies(
  snapshot:ThreadSnapshot,runs:Map<string,QueueRun>,commentary:Set<string>,cutoff:string,
):Map<string,SteeredReply>{
  const promoted=new Map(snapshot.promotedSteers?.filter(steer=>steer.status==='completed')
    .map(steer=>[steer.userMessageId,steer.runId]));
  const replies=new Map<string,SteeredReply>();
  if(!promoted.size)return replies;
  for(const input of snapshot.messages){
    const runId=promoted.get(input.id);
    if(input.role!=='user'||!runId||runs.get(runId)?.status!=='completed')continue;
    const prior=replies.get(runId);
    if(!prior||input.createdAt>prior.input.createdAt)replies.set(runId,{input});
  }
  // Active steering can reopen a completed run under the same run ID.
  // Only its latest visible reply after the steering input gets the mention.
  for(const message of snapshot.messages){
    const entry=message.runId?replies.get(message.runId):undefined;
    if(!entry||message.role!=='assistant'||!message.complete||message.replyPlacement==='pending'||message.replyPlacement==='progress'||message.createdAt<cutoff||
        message.createdAt<entry.input.createdAt||commentary.has(message.id))continue;
    if(!entry.reply||message.createdAt>=entry.reply.createdAt)entry.reply=message;
  }
  return replies;
}
type ReplyNotification = { since:number; suppressed?:true };
const notificationKey=(outboxKey:string)=>`notification:${outboxKey}`;
const replyMentionTag=/( · <\/font>| )<at id="(ou_[\w-]+)"><\/at>$/;
type Log = (event:string,detail?:Record<string,unknown>)=>void;
type TopicRoute = {threadId:string;parentId:string;title:string;cutoff:string;rootInputId?:string};
type NewSessionDraft = {
  projects:{id:string;name:string}[];
  models:{instanceId:string;slug:string;label:string}[];
  efforts:string[]; fields:string[]; rootId:string; draftId:string;
  // A private chat cannot host a session; creation opens a managed group instead.
  group?:true;
};
const desktopSideKey=(threadId:string)=>`desktop-side:${threadId}`;
const managedTopicKey=(key:string)=>key.startsWith('subagent:')||key.startsWith('desktop-side:');
// 只读子任务的看板批次：同一轮并行派发的子任务聚合在主群的一张卡片里，
// 最多保留最近 20 个批次，已全部结束的批次不再吸收新派发的子任务。
type SubagentBoard={boardId:string;agentIds:string[];active:boolean};
const parseSubagentBoards=(raw:string|undefined):SubagentBoard[]=>{
  if(!raw)return[];
  try{
    const parsed:unknown=JSON.parse(raw);
    return Array.isArray(parsed)?parsed.filter((entry):entry is SubagentBoard=>
      !!entry&&typeof entry==='object'&&typeof (entry as Json).boardId==='string'&&
      Array.isArray((entry as Json).agentIds)&&typeof (entry as Json).active==='boolean'):[];
  }catch{return[]}
};
function heldQueueNote(snapshot?: ThreadSnapshot): string {
  const count = snapshot?.heldQueueCount ?? 0;
  return count ? `\n还有 ${count} 条任务暂停在队列中。` : '';
}

export class Bridge {
  private readonly cot: CotDelivery;
  private readonly queue: QueueFeedback;
  private readonly topicGroups=new Map<string,boolean>();
  private running = false;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private stopped = false;
  // 事件驱动的增量调度状态：唤醒来源先记入标记，再由 drain 合并消费，
  // 避免 T3 事件或飞书输入白等下一次轮询。
  private readonly dirtyThreads = new Set<string>();
  private readonly activeBindings = new Set<string>();
  private readonly bodyStageCache = new Map<string, string>();
  private readonly lastSnapshots = new Map<string, ThreadSnapshot>();
  private fullSyncNeeded = false;
  private shellWake = false;
  private inboxWake = false;
  private pendingWorkWake = false;
  private lastFullSyncAt = 0;
  private lastShellSyncAt = 0;
  private lastThreadRunAt = 0;
  private lastPruneAt = 0;
  private flushScheduled = false;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private shellTimer?: ReturnType<typeof setTimeout>;
  private activeLoop?: Promise<void>;
  constructor(
    readonly config:Config,readonly store:Store,readonly t3:T3Port,readonly feishu:FeishuPort,
    private log:Log=()=>{},
  ) {
    this.cot=new CotDelivery(store,feishu,(event,fields)=>this.log(event,fields));
    this.queue=new QueueFeedback(store,feishu,log);
    const app=this.store.meta('appId');if(app&&app!==config.feishu.appId)throw new Error('State belongs to another Feishu application');
    this.store.setMeta('appId',config.feishu.appId);
    const owner=this.store.meta('ownerId');
    if(config.feishu.ownerId)this.store.setMeta('ownerId',config.feishu.ownerId);
    else if(owner){this.config.feishu.ownerId=owner;if(!this.config.feishu.allowedUsers.includes(owner))this.config.feishu.allowedUsers.push(owner);}
  }
  private async notifyStartupAlert(fingerprint: string, title: string, detail: string): Promise<void> {
    const ownerId = this.config.feishu.ownerId;
    if (!ownerId || !this.feishu.sendDirect) return;
    if (this.store.meta('startupAlertFingerprint') === fingerprint) return;
    try {
      await this.feishu.sendDirect(ownerId, card(title, detail), stableId('startup-alert', fingerprint));
      this.store.setMeta('startupAlertFingerprint', fingerprint);
      this.log('startup.alert.sent', { fingerprint });
    } catch (e) {
      this.log('startup.alert.failed', errorFields(e));
    }
  }
  private async clearStartupAlert(info: { version: string; environmentId: string }): Promise<void> {
    const prev = this.store.meta('startupAlertFingerprint');
    if (!prev) return;
    this.store.setMeta('startupAlertFingerprint', '');
    const ownerId = this.config.feishu.ownerId;
    if (!ownerId || !this.feishu.sendDirect) return;
    try {
      await this.feishu.sendDirect(
        ownerId,
        card('T3 连接已恢复', `t3-feishu 已重新连接到本地 T3（版本 \`${info.version}\`），消息与会话同步已恢复。`),
        stableId('startup-recovered', prev, String(Date.now())),
      );
      this.log('startup.alert.recovered');
    } catch (e) {
      this.log('startup.alert.recovery_failed', errorFields(e));
    }
  }
  async start(): Promise<void> {
    let info: { version: string; environmentId: string };
    try {
      info = await this.t3.info();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/expected orchestration protocol/i.test(msg)) {
        await this.notifyStartupAlert(
          `protocol:${msg}`,
          'T3 连接异常',
          `本地 T3 编排协议版本与当前 t3-feishu 不兼容，服务已暂停同步。\n\n- 原因：\`${msg}\`\n- 处理建议：请升级 t3-feishu 以适配新版 T3 协议（同一故障仅通知一次）。`,
        );
      }
      throw e;
    }
    const environment=this.store.meta('environmentId');
    if(environment && environment!==info.environmentId){
      await this.notifyStartupAlert(
        `env:${info.environmentId}`,
        'T3 连接异常',
        `本地 T3 环境标识与历史状态库不一致，服务已拒绝启动以防串群。\n\n- 历史环境：\`${environment}\`\n- 当前环境：\`${info.environmentId}\``,
      );
      throw new Error('State belongs to another T3 environment');
    }
    this.store.setMeta('environmentId',info.environmentId);
    await this.t3.connect();
    await this.clearStartupAlert(info);
    await this.feishu.start(m=>this.accept(m),c=>this.acceptClick(c));
    // 保留 threadId：单个会话的 T3 变更只增量同步该会话，整体变更才触发全量。
    this.unsubscribe=this.t3.onChange((threadId)=>{this.scheduleTick(threadId?'thread':'shell',threadId)});
    this.timer=setInterval(()=>{this.scheduleTick('poll')},this.config.pollMs);
    await this.tick();
  }
  async stop(): Promise<void> {
    this.stopped=true;
    if(this.timer)clearInterval(this.timer);
    if(this.debounceTimer)clearTimeout(this.debounceTimer);
    if(this.shellTimer)clearTimeout(this.shellTimer);
    this.unsubscribe?.();
    // Do not close SQLite while an in-flight effect still records its receipt.
    while(this.running) await new Promise(r=>setTimeout(r,25));
    await this.feishu.close();await this.t3.close();
  }
  async accept(message:Incoming): Promise<void> {
    if(message.senderType!=='bot'&&message.appId===this.config.feishu.appId && !this.config.feishu.ownerId && message.isPrivate && this.config.feishu.pairingTokenFile){
      const match=/^\/pair\s+(\S+)\s*$/.exec(message.text);
      if(match){
        const digest=(text:string)=>createHash('sha256').update(text).digest();
        if(timingSafeEqual(digest(match[1]!),digest(readSecret(this.config.feishu.pairingTokenFile)))){
          this.store.setMeta('ownerId',message.senderId);this.config.feishu.ownerId=message.senderId;this.config.feishu.allowedUsers.push(message.senderId);
          // Do not persist the one-time pairing token in the inbox or a reply.
          message={...message,text:'/paired'};
        }
      }
    }
    if(!this.authorized(message)){this.log('input.ignored',{messageId:message.id,reason:'unauthorized'});return;}
    if(!message.id || message.text.length>48000 || message.resources.length>8){this.log('input.ignored',{messageId:message.id,reason:'invalid-or-oversized'});return;}
    const accepted=this.store.accept('message',stableId('in',message.appId,message.id),message);
    this.log('input.received',{messageId:message.id,chatId:message.chatId,accepted,mentioned:message.mentioned});
    // Only durable intake here. Platform ACK must not wait for T3 or Feishu I/O.
    // 运行态下新入站消息立即唤醒消费，不再等下一次轮询。
    if(accepted&&this.timer)this.scheduleTick('inbox');
  }
  async acceptClick(click:CardClick): Promise<boolean> {
    if(!this.authorized(click)) {this.log('card.ignored',{reason:'unauthorized'});return false;}
    const accepted=this.store.accept('action',stableId('click',click.appId,click.id),click);
    this.log('card.received',{accepted,messageId:click.messageId});
    if(accepted&&this.timer)this.scheduleTick('inbox');
    return true;
  }
  private authorized(event:Incoming|CardClick):boolean{
    if(event.appId!==this.config.feishu.appId)return false;
    if('senderType' in event&&event.senderType==='bot'){
      const m=event as Incoming;
      return !m.isPrivate&&m.mentioned&&!!this.config.feishu.allowedBots?.some(b=>b.openId===m.senderId&&b.chatId===m.chatId&&Date.parse(b.expiresAt)>Date.now());
    }
    if(this.config.feishu.allowedUsers.includes(event.senderId))return true;
    if('resources' in event){
      const text=event.text.trim();
      const permitted=!text.startsWith('/')||/^\/notify(?:\s|$)/.test(text)||/^\/help(?:\s+\/?notify)?$/.test(text);
      return !event.isPrivate&&event.mentioned&&permitted&&this.store.isAllowedGroupMember(event.chatId,event.senderId);
    }
    const action=this.store.getAction(event.token);
    return !!action&&action.chat_id===event.chatId&&this.store.isAllowedGroupMember(event.chatId,event.senderId)&&
      (JSON.parse(action.payload) as {queue?:QueueAction}).queue?.kind==='steer';
  }
  // 向后兼容的公开入口：直接调用仍执行完整一轮（消费 inbox + discover +
  // 全部未归档 bindings + flush），并刷新全量对账时钟。
  async tick(): Promise<void> {
    // 事件驱动的 drain 可能正在执行；先等它收尾（含其后续增量轮），
    // 再跑本轮，保证显式调用 await tick() 返回时 pending 工作全部完成。
    while(this.running&&!this.stopped){
      await this.activeLoop?.catch(()=>{});
      if(this.running)await new Promise(resolve=>setImmediate(resolve));
    }
    await this.round(true);
    if(this.hasPendingSchedule())this.wake(this.inboxWake||this.fullSyncNeeded);
  }
  private hasPendingSchedule():boolean{
    return this.inboxWake||this.shellWake||this.fullSyncNeeded||this.pendingWorkWake||this.dirtyThreads.size>0;
  }
  // 运行中或已排队的唤醒只更新标记；空闲时用微任务合并触发一次 drain，
  // 保证同一时刻最多只有一个轮次在执行。
  private wake(immediate = true):void{
    if(this.stopped||this.running||this.flushScheduled)return;
    if(!immediate&&!this.inboxWake&&!this.fullSyncNeeded){
      const wait=200-(Date.now()-this.lastThreadRunAt);
      if(wait>0){
        if(!this.debounceTimer){
          this.debounceTimer=setTimeout(()=>{this.debounceTimer=undefined;this.wake(true)},wait);
          this.debounceTimer.unref();
        }
        return;
      }
    }
    if(this.debounceTimer){clearTimeout(this.debounceTimer);this.debounceTimer=undefined;}
    this.flushScheduled=true;
    const loop=(async()=>{this.flushScheduled=false;await this.drain()})();
    this.activeLoop=loop;
    loop.catch(()=>{}).then(()=>{if(this.activeLoop===loop)this.activeLoop=undefined});
  }
  private scheduleTick(kind:'inbox'|'thread'|'shell'|'poll',threadId?:string):void{
    if(kind==='inbox')this.inboxWake=true;
    else if(kind==='thread'&&threadId)this.dirtyThreads.add(threadId);
    else if(kind==='shell'){
      // Shell 事件覆盖新会话发现与侧聊发现；采用 leading+trailing 节流，
      // 既不把高频推送放大成全量扫描，也不丢弃 2s 窗口内的新建会话通知。
      const elapsed=Date.now()-this.lastShellSyncAt;
      if(elapsed>=2000){
        this.shellWake=true;
      }else if(!this.shellTimer){
        this.shellTimer=setTimeout(()=>{
          this.shellTimer=undefined;
          if(this.stopped)return;
          this.shellWake=true;
          this.wake(true);
        },2000-elapsed);
        this.shellTimer.unref();
        return;
      }else{
        return;
      }
    }
    else if(kind==='poll'){
      // 定时器只做保底：距上次全量对账满两分钟才升级为全量，否则只同步
      // 仍活跃的会话或到期的重试/待发工作，避免限流/失败任务在空闲期冻结 2 分钟。
      const now=Date.now();
      if(now-this.lastFullSyncAt>=120_000)this.fullSyncNeeded=true;
      else{
        for(const id of this.activeBindings)this.dirtyThreads.add(id);
        if(this.store.hasPendingWork(now)||this.queue.hasPendingReactions())this.pendingWorkWake=true;
      }
    }
    // 飞书入站与全量对账立刻唤醒；高频流式 thread 变更做 200ms leading+trailing 合并，
    // 兼顾首帧零延迟与流式期 CPU 控制。
    this.wake(kind!=='thread');
  }
  private async drain():Promise<void>{
    for(let rounds=0;rounds<8;rounds++){
      if(this.stopped||this.running)break;
      if(!this.hasPendingSchedule())break;
      await this.round(this.fullSyncNeeded,this.lastFullSyncAt>0);
    }
    if(!this.stopped&&this.hasPendingSchedule()){
      this.wake(this.inboxWake||this.fullSyncNeeded);
    }
  }
  private async round(full:boolean,skipSettled = false):Promise<void>{
    if(this.running||this.stopped)return;
    this.running=true;
    try{
      if(full){
        this.inboxWake=false;this.shellWake=false;this.fullSyncNeeded=false;this.pendingWorkWake=false;this.dirtyThreads.clear();
        await this.fullRound(skipSettled);
        const now=Date.now();
        this.lastFullSyncAt=now;
        this.lastShellSyncAt=now;
        if(now-this.lastPruneAt>=3_600_000){
          this.store.pruneExpired(now);
          this.lastPruneAt=now;
        }
      }else{
        const doShell=this.shellWake;
        this.inboxWake=false;this.shellWake=false;this.pendingWorkWake=false;
        await this.incrementalRound(doShell);
        this.lastThreadRunAt=Date.now();
      }
    }catch(e){this.log('poll.deferred',{kind:errorCode(e)})}
    finally{this.running=false;}
  }
  private async processInboxRow(row:Inbox,threads:ThreadInfo[]):Promise<void>{
    const event=JSON.parse(row.payload) as Incoming|CardClick;
    if(!this.authorized(event)){this.store.state(row.id,'ignored');return;}
    try {
      if(row.kind==='message') await this.handleMessage(row,threads); else await this.handleClick(row);
      const resolved=this.store.db.prepare('SELECT state FROM inbox WHERE id=?').get(row.id)?.state;
      if(row.kind==='message'&&resolved==='done'&&this.store.hasOutbox(`error:${row.id}`)){
        const m=event as Incoming;
        const rootId=m.rootId||(!m.isPrivate&&this.topicGroups.get(m.chatId)?m.id:undefined);
        this.store.stage(`error:${row.id}`,{chatId:m.chatId,rootId},card('输入已确认','已恢复连接并确认处理，请继续在此会话中查看回复。'));
      }
    }
    catch(e){
      this.log('input.deferred',{kind:errorCode(e)});
      if(row.kind==='message'){
        const m=JSON.parse(row.payload) as Incoming;
        const rootId=m.rootId||(!m.isPrivate&&this.topicGroups.get(m.chatId)?m.id:undefined);
        const failed=this.store.db.prepare('SELECT state FROM inbox WHERE id=?').get(row.id)?.state==='failed';
        this.store.stage(`error:${row.id}`,{chatId:m.chatId,rootId},failed?card('输入未被接受','T3 或飞书拒绝了这次操作，桥已停止自动重试。请在 T3 核对会话和配置后再提交。'):card('输入尚未确认','这条输入暂未完成。桥会核对持久收据；请勿重复发送同一任务。可在 T3 查看当前状态。'));
      }
    }
  }
  private async fullRound(skipSettled = false):Promise<void>{
    const threads=await this.t3.threads();
    if(this.config.discovery.enabled&&this.config.feishu.ownerId){try{await this.discover(threads)}catch(e){this.log('discovery.deferred',{kind:errorCode(e)})}}
    for(const row of this.store.pending())await this.processInboxRow(row,threads);
    await this.discoverDesktopSides(threads);
    // 已归档会话不会再变化：连同以其为父会话的子任务绑定一起跳过；
    // 定时兜底对账同时跳过已 settled 且当前非活跃的旧会话，若重新活跃仍由 onChange(threadId) 唤醒。
    const archivedIds=new Set(threads.filter(value=>value.archived).map(value=>value.id));
    const settledIds=skipSettled?new Set(threads.filter(value=>value.settled).map(value=>value.id)):undefined;
    const bindings=this.store.bindings().filter(binding=>{
      if(archivedIds.has(binding.thread_id)||(binding.subagent_parent_id&&archivedIds.has(binding.subagent_parent_id)))return false;
      if(settledIds&&!this.activeBindings.has(binding.thread_id)&&
        (settledIds.has(binding.thread_id)||(binding.subagent_parent_id&&settledIds.has(binding.subagent_parent_id))))return false;
      return true;
    });
    await this.syncBindings(bindings);
    await this.flush();
    this.store.setMeta('lastSuccessfulPoll',new Date().toISOString());
  }
  private async incrementalRound(doShell = false):Promise<void>{
    const dirty=new Set(this.dirtyThreads);this.dirtyThreads.clear();
    const pending=this.store.pending();
    let threads:ThreadInfo[]|undefined;
    if(pending.length||doShell){
      threads=await this.t3.threads();
      if(doShell){
        this.lastShellSyncAt=Date.now();
        if(this.config.discovery.enabled&&this.config.feishu.ownerId){
          try{await this.discover(threads)}catch(e){this.log('discovery.deferred',{kind:errorCode(e)})}
        }
        await this.discoverDesktopSides(threads);
      }
      for(const row of pending){
        await this.processInboxRow(row,threads);
        const handled=this.store.db.prepare('SELECT thread_id FROM inbox WHERE id=?').get(row.id) as {thread_id:string|null}|undefined;
        if(handled?.thread_id)dirty.add(handled.thread_id);
      }
    }
    for(const threadId of dirty){
      const binding=this.store.binding(threadId);
      if(!binding){this.activeBindings.delete(threadId);continue;}
      try{await this.sync(binding)}catch(e){this.log('sync.deferred',{kind:errorCode(e),thread:threadId,detail:String((e as Error)?.message??'').slice(0,160)})}
    }
    await this.flush();
    this.store.setMeta('lastSuccessfulPoll',new Date().toISOString());
  }
  // 有界并发的全量对账：并发度 6 的简单 worker pool 替代完全串行扫描。
  private async syncBindings(bindings:Binding[]):Promise<void>{
    let cursor=0;
    const worker=async():Promise<void>=>{
      while(cursor<bindings.length){
        const binding=bindings[cursor++]!;
        try{await this.sync(binding)}catch(e){this.log('sync.deferred',{kind:errorCode(e),thread:binding.thread_id,detail:String((e as Error)?.message??'').slice(0,160)})}
      }
    };
    await Promise.all(Array.from({length:Math.min(6,bindings.length)},()=>worker()));
  }
  private allowed(thread:ThreadInfo):boolean {
    const d=this.config.discovery;
    if(thread.archived)return false;
    if(d.projectIds.length && !d.projectIds.includes(thread.projectId))return false;
    if(d.providers.length && !d.providers.some(p=>thread.provider===p || thread.provider.startsWith(`${p}:`)))return false;
    if(d.roots.length){
      try{const cwd=realpathSync(thread.cwd);if(!d.roots.some(root=>{const r=relative(realpathSync(root),cwd);return r===''||(!r.startsWith(`..${sep}`)&&r!=='..'&&!isAbsolute(r))}))return false}catch{return false}
    }
    return true;
  }
  private allowedBinding(binding:Binding,thread:ThreadInfo):boolean {
    if(!this.allowed(thread))return false;
    const subagentParent=binding.subagent_parent_id;
    if(subagentParent)return thread.subagentParentId===subagentParent&&this.store.binding(subagentParent)?.chat_id===binding.chat_id;
    const side=binding.root_id?this.topicRoute(desktopSideKey(binding.thread_id)):undefined;
    return !side||thread.sideChat&&thread.parentId===side.parentId&&this.store.binding(side.parentId)?.chat_id===binding.chat_id;
  }
  private topicRoute(key:string):TopicRoute|undefined{
    const raw=this.store.meta(`route:${key}`);
    return raw?JSON.parse(raw) as TopicRoute:undefined;
  }
  private activateTopic(key:string,chatId:string,rootId:string):Binding|undefined{
    const route=this.topicRoute(key);
    if(!route||this.store.binding(route.parentId)?.chat_id!==chatId)return;
    const subagentParent=key.startsWith('subagent:')?route.parentId:null;
    const prior=this.store.binding(route.threadId);
    if(prior)return prior.chat_id===chatId&&prior.root_id===rootId&&prior.subagent_parent_id===subagentParent?prior:undefined;
    if(this.store.target(chatId,rootId))return;
    this.store.bind(route.threadId,{chatId,rootId},route.title,route.cutoff,subagentParent??undefined);
    // 新激活的子 Agent / 侧聊话题立刻加入脏队列并唤醒同步，避免干等下一次定时全量轮询才推 CoT。
    this.activeBindings.add(route.threadId);
    this.dirtyThreads.add(route.threadId);
    if(this.timer)this.wake(true);
    return this.store.binding(route.threadId);
  }
  private async discoverDesktopSides(threads:ThreadInfo[]):Promise<void>{
    const since=this.store.meta('desktopSideTopicsSince')!;
    for(const child of threads){
      if(!child.sideChat||!child.parentId||child.parentId===child.id||child.createdAt<since||
        this.store.binding(child.id)||this.store.meta(`feishuSideOrigin:${child.id}`))continue;
      const parent=this.store.binding(child.parentId);
      if(!parent||child.createdAt<parent.cutoff||!this.allowed(child))continue;
      const key=desktopSideKey(child.id);
      const delivered=this.store.deliveredId(key);
      if(delivered){this.activateTopic(key,parent.chat_id,delivered);continue;}
      if(this.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(key))continue;
      try{
        const snap=await this.t3.snapshot(child.id);
        if(!snap.thread.sideChat||snap.thread.parentId!==parent.thread_id||!this.allowed(snap.thread))continue;
        const input=snap.messages.find(message=>message.role==='user'&&message.createdAt>=child.createdAt);
        if(!input)continue;
        const body=input.text.trim();
        const inRoot=Boolean(body&&body.length<=1200);
        this.store.setMeta(`route:${key}`,JSON.stringify({
          threadId:child.id,parentId:parent.thread_id,title:child.title,cutoff:child.createdAt,
          rootInputId:inRoot?input.id:undefined,
        } satisfies TopicRoute));
        this.store.stage(key,{chatId:parent.chat_id},card('T3 侧聊',inRoot?body:child.title.slice(0,200)||'在此话题继续侧聊。'));
      }catch(e){this.log('side.discovery.deferred',{kind:errorCode(e)});}
    }
  }
  private async discover(threads:ThreadInfo[]):Promise<void> {
    const since=this.store.meta('discoverySince')!;
    for(const thread of threads){
      if(!this.allowed(thread)||thread.parentId||thread.sideChat||thread.createdAt<since||this.store.binding(thread.id))continue;
      if(Number(this.store.meta(`discoverRetry:${thread.id}`)??0)>Date.now())continue;
      try{
      const snap=await this.t3.snapshot(thread.id);
      if(!snap.messages.some(m=>m.role==='user')&&!snap.cotRuns?.length)continue;
      const group=this.store.group(thread.id);
      // Platform group creation has a bounded idempotency window. Never blindly recreate an old unknown group.
      if(group.state==='needs-review')continue;
      if(group.state==='unknown' && Date.now()-Date.parse(group.created_at)>50*60000){this.store.groupState(thread.id,'needs-review');continue;}
      const name=managedGroupName(snap.thread);
      let chatId=group.chat_id;
      if(!chatId){
        this.store.groupState(thread.id,'creating');
        try{chatId=await this.feishu.createGroup(this.config.feishu.ownerId,name,group.nonce);this.store.groupState(thread.id,'created',chatId)}
        catch(e){this.store.groupState(thread.id,'unknown');throw e}
      }
      this.store.bind(thread.id,{chatId},group.chat_id||group.state==='unknown' ? snap.thread.title : name,thread.createdAt);
      }catch(e){this.store.setMeta(`discoverRetry:${thread.id}`,String(Date.now()+30000));this.log('discovery.thread.deferred',errorFields(e));}
    }
  }
  private reply(row:Inbox,target:Target,text:string):void {this.store.stage(`reply:${row.id}`,target,card('T3 飞书',text));}
  private async helpMessage(binding:Binding|undefined,threads:ThreadInfo[]):Promise<PlatformMessage>{
    try{
      const choices=await this.t3.sessionCreationChoices();
      const activeProvider=binding?threads.find(t=>t.id===binding.thread_id)?.provider:undefined;
      return buildHelpCard(choices.providers,activeProvider);
    }catch{
      return helpCard(HELP_INTRO,[{title:'飞书桥接指令',rows:BRIDGE_HELP_ROWS}]);
    }
  }
  private async handleMessage(row:Inbox,threads:ThreadInfo[]):Promise<void> {
    const m=JSON.parse(row.payload) as Incoming;
    // A message on a topic group's timeline opens its own topic and arrives
    // without a root; the message itself is that topic's root, so route and
    // bind by it just like an explicit topic reply.
    if(!m.rootId&&!m.isPrivate&&await this.isTopicGroup(m.chatId))m.rootId=m.id;
    const target={chatId:m.chatId,rootId:m.rootId};
    let binding=this.store.target(m.chatId,m.rootId);
    if(!binding&&m.rootId){
      const topic=this.store.managedTopic(m.chatId,m.rootId);
      if(topic){
        if(topic.message_id)binding=this.activateTopic(topic.key,m.chatId,m.rootId);
        else if(topic.state!=='needs-review')return;
        if(!binding){
          if(topic.key.startsWith('subagent-board:')){
            this.reply(row,target,'子任务看板仅同步进度。如需输入或提问，请直接在主会话中发送消息。');
            this.store.state(row.id,'done');return;
          }
          const readOnly=topic.message_id&&topic.key.startsWith('subagent:');
          this.reply(row,target,readOnly?'此子 Agent 的话题仅同步状态，请在 T3 中操作。':'暂时无法确认该话题的归属，请在 T3 中操作。');
          this.store.state(row.id,'done');return;
        }
      }
      // Ordinary replies outside bridge-managed topics continue the main conversation.
      binding??=this.store.target(m.chatId);
    }
    if(!m.isPrivate&&!m.mentioned){
      if(!binding||!await this.feishu.isOwnerOnlyGroup(m.chatId,m.senderId)){this.log('input.ignored',{messageId:m.id,reason:binding?'group-not-owner-only':'group-not-bound'});this.store.state(row.id,'ignored');return;}
    }
    const text=m.text.trim(),[command,...args]=text.split(/\s+/);
    // Delegated bots can submit plain prompts in one explicitly allowed group;
    // pairing, commands, binding management and approval callbacks remain human-only.
    if(m.senderType==='bot'&&(!binding||command?.startsWith('/'))){this.store.state(row.id,'ignored');return;}
    if(command==='/allow'){
      if(m.senderType==='bot'||m.senderId!==this.config.feishu.ownerId||m.isPrivate){this.store.state(row.id,'ignored');return;}
      if(text==='/allow'&&m.mentioned&&m.allowTarget&&/^ou_[\w-]+$/.test(m.allowTarget)&&m.allowTarget!==m.senderId&&!m.resources.length){
        this.store.allowGroupMember(m.chatId,m.allowTarget);
        this.reply(row,target,'已授权该成员在本群及其话题中 @ 机器人提交任务，并为自己的排队消息追加引导。');
      }else{
        this.reply(row,target,'请在群里发送 `@机器人 /allow @成员`，每次授权一人。');
      }
      this.store.state(row.id,'done');return;
    }
    if(command==='/paired'){this.reply(row,target,'已绑定为 T3-feishu 所有者。之后在 Mac 新建的 T3 主会话会自动创建群。发送 /help 查看用法。');this.store.state(row.id,'done');return;}
    if(row.submission){
      const saved=this.store.meta(`operation:${row.id}`),op=saved?JSON.parse(saved) as Mutation:undefined;
      const side=op?.kind==='side'&&op.id===row.thread_id&&binding?.thread_id===op.threadId&&this.store.binding(op.id)?.root_id===op.target.rootId;
      if(!row.thread_id||!binding||(!side&&binding.thread_id!==row.thread_id)){this.store.state(row.id,'ignored');return;}
      if(side&&!this.allowed((await this.t3.snapshot(binding.thread_id)).thread)){this.store.state(row.id,'ignored');return;}
      await this.dispatch(row,JSON.parse(row.submission) as Submission);return;
    }
    const pendingOperation=this.store.meta(`operation:${row.id}`);
    if(pendingOperation){await this.operation(row,JSON.parse(pendingOperation));return;}
    if(command==='/help'){
      const notify=args.length===1&&args[0]!.replace(/^\//,'')==='notify';
      if(notify)this.reply(row,target,NOTIFY_HELP);
      else this.store.stage(`reply:${row.id}`,target,await this.helpMessage(binding,threads));
      this.store.state(row.id,'done');return;
    }
    if(command==='/notify'){
      this.handleNotification(row,target,m,args);
      return;
    }
    if(command==='/sessions'){
      const list=threads.filter(t=>this.allowed(t)&&!t.sideChat&&!t.parentId).slice(-25);
      this.reply(row,target,list.map(t=>`${t.title}\n\`${t.id}\``).join('\n\n')||'没有可绑定的会话。');this.store.state(row.id,'done');return;
    }
    if(command==='/bind'){
      if(m.senderId!==this.config.feishu.ownerId) {this.store.state(row.id,'ignored');return;}
      const thread=threads.find(t=>t.id===args[0]&&this.allowed(t));
      if(!thread||this.store.binding(thread.id)||this.store.target(m.chatId,m.rootId)){this.reply(row,target,'会话不存在、不在允许范围或已绑定。');this.store.state(row.id,'done');return;}
      this.store.bind(thread.id,target,thread.title,new Date().toISOString());
      this.reply(row,target,'已绑定。此后输入和回复会双向同步，旧历史不会批量重发。');this.store.state(row.id,'done');return;
    }
    if(command==='/new'){
      if(m.senderId!==this.config.feishu.ownerId){this.store.state(row.id,'ignored');return;}
      if(this.store.target(m.chatId,m.rootId)){this.reply(row,target,'当前位置已绑定会话，一个群或话题只绑定一个会话。');this.store.state(row.id,'done');return;}
      await this.newSessionCard(row,target,m,args);
      this.store.state(row.id,'done');
      return;
    }
    if(!binding){
      if(this.config.feishu.allowedUsers.includes(m.senderId))this.reply(row,target,
        '此处还未绑定 T3 会话。发送 /new [首轮输入] 新建会话并绑定此处，或用 /sessions 查看后 /bind <ID> 绑定已有会话。');
      this.store.state(row.id,'done');return;
    }
    const snap=await this.t3.snapshot(binding.thread_id);
    if(!this.allowedBinding(binding,snap.thread)){this.store.state(row.id,'ignored');return;}
    if(command==='/status'){this.reply(row,target,`${snap.thread.title}\n${snap.activeRunId?'执行中':'空闲'} · 待处理请求 ${snap.requests.length}${heldQueueNote(snap)}`);this.store.state(row.id,'done');return;}
    if(command==='/stop'){
      if(binding.subagent_parent_id){
        await this.operation(row,{kind:'stop-subagent',threadId:binding.thread_id});return;
      }
      if(!snap.activeRunId){this.reply(row,target,'当前没有执行中的轮次。'+heldQueueNote(snap));this.store.state(row.id,'done');return;}
      await this.operation(row,{kind:'stop',threadId:binding.thread_id,runId:snap.activeRunId});return;
    }
    if(command==='/answer'){
      const req=snap.requests.find(r=>r.id===args[0]&&r.kind==='question');
      if(!req){this.reply(row,target,'问题已结束，或请求 ID 不存在。');this.store.state(row.id,'done');return;}
      const body=args.slice(1).join(' ');let answers:Record<string,string[]>;
      try{answers=body.startsWith('{')?JSON.parse(body):{[req.questions[0]?.id??'answer']:[body]};
        if(!body||!req.questions.every(q=>Array.isArray(answers[q.id])&&answers[q.id]!.every(v=>typeof v==='string')))throw new Error('Invalid answers');}
      catch{this.reply(row,target,'请填写全部问题的回答。多个问题使用 JSON，例如 {"问题ID":["回答"]}。');this.store.state(row.id,'done');return;}
      await this.performResponse(row,binding.thread_id,req,{answers});return;
    }
    if(command==='/btw'||command==='/side'){
      if(!args.length||m.resources.length){this.reply(row,target,'用法 /btw <问题>，这一入口只接收文字。');this.store.state(row.id,'done');return;}
      await this.sideChat(row,binding,args.join(' '));return;
    }
    const attachments:Attachment[]=[];
    for(let i=0;i<m.resources.length;i++){
      const resource=m.resources[i]!,key=stableId('upload',row.id,String(i));
      const cached=this.store.attachment(key);
      if(cached){attachments.push(JSON.parse(cached) as Attachment);continue;}
      const bytes=await this.feishu.download(m.id,resource,this.config.maxAttachmentBytes);
      const mime=detectMime(bytes,resource.name);
      const attachment=await this.t3.upload(binding.thread_id,bytes,resource.name,mime);
      this.store.cacheAttachment(key,attachment);attachments.push(attachment);
    }
    const submission:Submission={commandId:stableId('command',row.id),messageId:stableId('message',row.id),text:text||'请查看附件。',attachments};
    this.store.prepare(row.id,binding.thread_id,submission);
    await this.dispatch({...row,thread_id:binding.thread_id},submission);
  }
  private async isTopicGroup(chatId:string):Promise<boolean>{
    if(!this.topicGroups.has(chatId)){
      try{this.topicGroups.set(chatId,await this.feishu.isTopicGroup(chatId));}
      catch(e){this.log('topic-group.deferred',errorFields(e));return false;}
    }
    return this.topicGroups.get(chatId)!;
  }
  private async newSessionCard(row:Inbox,target:Target,m:Incoming,args:string[]):Promise<void>{
    const choices=await this.t3.sessionCreationChoices();
    const allowed=this.config.discovery.projectIds;
    const projects=allowed.length?choices.projects.filter(p=>allowed.includes(p.id)):choices.projects;
    if(!projects.length){this.reply(row,target,'没有可用的 T3 项目。');return;}
    // Offer favorites first; fall back to each provider's default model.
    const providerById=new Map(choices.providers.map(provider=>[provider.instanceId,provider]));
    const wantedModels=choices.favorites.length?choices.favorites:
      choices.providers.flatMap(provider=>provider.models.filter(model=>model.isDefault)
        .map(model=>({provider:provider.instanceId,model:model.slug})));
    const seen=new Set<string>();
    const models=wantedModels.flatMap(favorite=>{
      const provider=providerById.get(favorite.provider),model=provider?.models.find(m=>m.slug===favorite.model);
      const key=`${favorite.provider}/${favorite.model}`;
      if(!provider||!model||seen.has(key))return[];
      seen.add(key);
      return [{instanceId:provider.instanceId,slug:model.slug,label:`${provider.displayName} · ${model.name||model.slug}`,
        effort:model.effort}];
    });
    // Reasoning levels differ per harness and model; offer the union with a
    // neutral default, then let the chosen model reject unsupported levels.
    const rank=['low','medium','high','xhigh','max','ultrathink'];
    const union=[...new Set(models.flatMap(model=>model.effort?.choices.map(choice=>choice.id)??[]))];
    const efforts=[...rank.filter(id=>union.includes(id)),...union.filter(id=>!rank.includes(id))];
    const explicit=projects.findIndex(p=>p.id===args[0]);
    const projectPick=explicit>=0?explicit:projects.length===1?0:
      projects.findIndex(p=>p.id===this.config.defaults.projectId);
    const modelPick=models.findIndex(model=>choices.defaultSelection&&
      model.instanceId===choices.defaultSelection.instanceId&&model.slug===choices.defaultSelection.model);
    const defaultLevel=modelPick>=0?models[modelPick]?.effort?.choices.find(choice=>choice.isDefault)?.id:undefined;
    const effortPick=defaultLevel?efforts.indexOf(defaultLevel)+1:0;
    const firstInput=(explicit>=0?args.slice(1):args).join(' ').trim();
    const questions:Question[]=[
      {id:'project',text:'**项目**',options:projects.map(p=>p.name||p.id.slice(0,8)),multiple:false,
        ...(projectPick>=0?{initialIndex:projectPick}:{})},
      ...models.length?[{id:'model',text:'**模型**',options:models.map(model=>model.label),multiple:false,
        ...(modelPick>=0?{initialIndex:modelPick}:{})} as Question]:[],
      ...efforts.length?[{id:'effort',text:'**思考强度**',options:['默认',...efforts],multiple:false,
        initialIndex:effortPick} as Question]:[],
      {id:'firstInput',text:'**首轮输入**',options:[],multiple:false,
        ...(firstInput?{defaultValue:firstInput}:{}),placeholder:'发送给新会话的首轮任务'},
    ];
    const draftId=stableId('new-draft',row.id);
    const draft:NewSessionDraft={projects,models,efforts,
      fields:['project',...models.length?['model']:[],...efforts.length?['effort']:[],'firstInput'],
      rootId:m.rootId??'',draftId,...(m.isPrivate?{group:true as const}:{})};
    const token=this.store.action('',m.chatId,draftId,{new:draft});
    this.store.stage(`new-draft:${draftId}`,target,card('新建 T3 会话',
      m.isPrivate?'将创建新的 T3 会话，并新建一个飞书群承载它；回复会同步到新群。':
        `将创建新的 T3 会话并绑定当前${m.rootId?'话题':'群'}。`,
      [{label:'创建会话',token}],questions));
  }
  private notificationDefaults(){
    return defaultNotificationPolicy(this.config.notifications?.timezone??DEFAULT_NOTIFICATION_TIMEZONE);
  }
  private handleNotification(row:Inbox,target:Target,message:Incoming,args:string[]):void{
    const now=Date.now();
    const policy=this.store.notificationHistory(message.senderId,now,now).at(-1)?.policy??this.notificationDefaults();
    const next=message.resources.length?undefined:applyNotificationCommand(policy,args,now);
    const body=next?notificationStatus(next,now):args.length||message.resources.length?
      `通知指令无效。请检查参数、未来日期和时区（${policy.timezone}）。\n\n${NOTIFY_HELP}`:NOTIFY_HELP;
    this.store.finishNotification(row.id,target,card('T3 飞书',body),message.senderId,now,next===policy?undefined:next);
  }
  private async dispatch(row:Inbox,submission:Submission):Promise<void>{
    if(!row.thread_id)throw new Error('Missing submission target');
    const binding=this.store.binding(row.thread_id);
    const snapshot=await this.t3.snapshot(row.thread_id);
    if(!binding||!this.allowedBinding(binding,snapshot.thread)){this.store.state(row.id,'ignored');return;}
    if(row.state==='unknown'){
      if(snapshot.messages.some(m=>m.id===submission.messageId)){this.store.state(row.id,'done');return;}
      // T3's durable command receipt makes retrying this exact ID safe.
    }
    this.store.state(row.id,'dispatching');
    try{await this.t3.send(row.thread_id,submission);this.store.state(row.id,'done')}
    catch(e){this.store.state(row.id,e instanceof UncertainWriteError?'unknown':'failed');throw e}
  }
  private async sideChat(row:Inbox,binding:Binding,question:string):Promise<void>{
    const child=stableId('side',row.id),key=`side:${row.id}`;
    // Publish the topic first, so both the branch and its reply have one durable destination.
    this.store.stage(key,{chatId:binding.chat_id},card('T3 侧聊',question));
    await this.flush();const root=this.store.deliveredId(key);if(!root)return;
    await this.operation(row,{kind:'side',threadId:binding.thread_id,id:child,question,target:{chatId:binding.chat_id,rootId:root},createdAt:new Date().toISOString()});
  }
  private async operation(row:Inbox,op:Mutation):Promise<void>{
    this.store.setMeta(`operation:${row.id}`,JSON.stringify(op));
    if(op.kind==='side')this.store.setMeta(`feishuSideOrigin:${op.id}`,row.id);
    const snapshot=op.kind==='create'?undefined:await this.t3.snapshot(op.threadId);
    if(snapshot&&!this.allowed(snapshot.thread)){this.store.state(row.id,'ignored');return;}
    const stopping=op.kind==='stop'||op.kind==='stop-subagent';
    if(op.kind==='stop-subagent'){
      const binding=this.store.binding(op.threadId);
      if(!binding?.subagent_parent_id||!snapshot||!this.allowedBinding(binding,snapshot.thread)){
        this.store.state(row.id,'ignored');return;
      }
    }
    if(op.kind==='create'&&this.config.discovery.projectIds.length&&!this.config.discovery.projectIds.includes(op.project)){this.store.state(row.id,'ignored');return;}
    // Read failures leave the durable intent retryable; only the mutation can have an uncertain receipt.
    const exists=stopping?false:(await this.t3.threads()).some(t=>t.id===op.id);
    this.store.state(row.id,'dispatching');
    try{
      if(op.kind==='stop-subagent'){
        await this.t3.stopSubagent(op.threadId,stableId('stop-subagent',row.id));
        const incoming=JSON.parse(row.payload) as Incoming;
        this.reply(row,{chatId:incoming.chatId,rootId:incoming.rootId},'已提交停止请求，任务状态会在子 Agent 卡片更新。');
      }else if(op.kind==='stop'){
        const requested=snapshot?.activeRunId===op.runId;
        let latest=snapshot;
        if(requested){
          await this.t3.stop(op.threadId,op.runId,stableId('stop',row.id));
          // A successful dispatch receipt can precede the actual interruption.
          latest=await this.t3.snapshot(op.threadId).catch(()=>undefined);
        }
        const interrupted=latest?.cotRuns?.some(run=>run.runId===op.runId&&run.status==='interrupted');
        const text=interrupted?'当前轮已停止。':requested?'停止请求已提交。':'该轮已不在执行中。';
        const incoming=JSON.parse(row.payload) as Incoming;
        this.reply(row,{chatId:incoming.chatId,rootId:incoming.rootId},text+heldQueueNote(latest));
      }else{
        if(!exists){
          if(op.kind==='create')await this.t3.create(op.project,op.id,sessionTitle(op.firstInput),op.provider??this.config.defaults.provider,stableId('create',op.id),op.model,op.effort);
          else await this.t3.fork(op.threadId,op.id,stableId('fork',row.id));
        }
        const title=op.kind==='create'?sessionTitle(op.firstInput):`侧聊：${op.question.slice(0,30)}`;
        let bound=op.target;
        if(op.kind==='create'&&op.group&&!this.store.binding(op.id)){
          // A private chat cannot host a session; open a managed group for it.
          const group=this.store.group(op.id);
          if(!group.chat_id){
            if(group.state==='needs-review')throw new Error('group creation needs review');
            if(group.state==='unknown'&&Date.now()-Date.parse(group.created_at)>50*60000){
              this.store.groupState(op.id,'needs-review');
              throw new Error('group creation needs review');
            }
            this.store.groupState(op.id,'creating');
            try{const chatId=await this.feishu.createGroup(this.config.feishu.ownerId,`📌 🤖 ${title}`,group.nonce);this.store.groupState(op.id,'created',chatId)}
            catch(e){
              this.store.groupState(op.id,'unknown');
              if(e instanceof FeishuRateLimitError)throw new UncertainWriteError(e.message);
              throw e;
            }
            bound={chatId:this.store.group(op.id).chat_id!};
          }else bound={chatId:group.chat_id};
        }
        if(!this.store.binding(op.id))this.store.bind(op.id,bound,title,op.createdAt);
        if(op.kind==='create'&&op.draftId){
          // Retire the picker form so it cannot be submitted again.
          this.store.stage(`new-draft:${op.draftId}`,op.target,card('会话已创建',
            op.group?`${title}\n\n已在新群「📌 🤖 ${title}」中继续，回复会同步到该群。`:
            `${title}\n\n首轮输入已提交，回复会继续同步到${op.target.rootId?'本话题':'本群'}。`));
        }
        const submission=op.kind==='create'
          ?{commandId:stableId('create-send',op.id),messageId:stableId('create-message',op.id),text:op.firstInput,attachments:[]}
          :{commandId:stableId('side-send',row.id),messageId:stableId('side-message',row.id),text:op.question,attachments:[]};
        this.store.prepare(row.id,op.id,submission);this.store.state(row.id,'pending');
        // Sending has its own journal and read reconciliation; do not classify a failed read as a failed write.
        await this.dispatch({...row,thread_id:op.id},submission);return;
      }
      this.store.state(row.id,'done');
    }catch(e){if(!this.store.db.prepare('SELECT submission FROM inbox WHERE id=?').get(row.id)?.submission)this.store.state(row.id,e instanceof UncertainWriteError?'unknown':'failed');throw e}
  }
  private async performResponse(row:Inbox,threadId:string,req:PendingRequest,response:{decision?:string;answers?:Record<string,string[]>}):Promise<void>{
    this.store.state(row.id,'dispatching');
    try{await this.t3.respond(threadId,req,response,stableId('respond',row.id));this.store.state(row.id,'done')}
    catch(e){this.store.state(row.id,e instanceof UncertainWriteError?'unknown':'failed');throw e}
  }
  private async createNewSession(row:Inbox,click:CardClick,draft:NewSessionDraft):Promise<void>{
    // Card-driven creation stays owner-only, matching the /new command.
    if(click.senderId!==this.config.feishu.ownerId){this.store.state(row.id,'ignored');return;}
    const option=(name:string)=>{
      const value=click.form?.[`q${draft.fields.indexOf(name)}`];
      return typeof value==='string'&&/^option_\d+$/.test(value)?Number(value.slice('option_'.length)):undefined;
    };
    const project=draft.projects[option('project')??-1];
    const model=draft.models[option('model')??-1];
    const effortIndex=option('effort');
    const effort=effortIndex&&effortIndex>0?draft.efforts[effortIndex-1]:undefined;
    const rawInput=click.form?.[`q${draft.fields.indexOf('firstInput')}`];
    const firstInput=(typeof rawInput==='string'?rawInput:'').trim();
    if(this.store.target(click.chatId,draft.rootId)){
      // Another card already claimed this group or topic; say so instead of failing silently.
      this.reply(row,{chatId:click.chatId,rootId:draft.rootId||undefined},'当前位置已绑定会话，这张卡片已失效。');
      this.store.state(row.id,'done');return;
    }
    if(!project||!firstInput){this.store.state(row.id,'ignored');return;}
    // The draft ID keeps every submission of the same card on one thread ID, so
    // resubmitting or retrying a click reconciles instead of duplicating.
    await this.operation(row,{kind:'create',project:project.id,id:stableId('new',draft.draftId),firstInput,
      provider:model?.instanceId,model:model?.slug,effort,draftId:draft.draftId,...(draft.group?{group:true as const}:{}),
      target:{chatId:click.chatId,rootId:draft.rootId||undefined},createdAt:new Date().toISOString()});
  }
  private async handleClick(row:Inbox):Promise<void>{
    // A card-driven create that already bound its thread retries only the send.
    if(row.submission){await this.dispatch(row,JSON.parse(row.submission) as Submission);return;}
    const click=JSON.parse(row.payload) as CardClick,a=this.store.getAction(click.token);
    if(!a||a.chat_id!==click.chatId||Date.parse(a.expires_at)<Date.now()){this.store.state(row.id,'ignored');return;}
    const action=JSON.parse(a.payload) as {decision?:string;question?:boolean;queue?:QueueAction;new?:NewSessionDraft};
    if(action.new){await this.createNewSession(row,click,action.new);return;}
    if(!action.queue&&this.store.deliveredId(`request:${a.thread_id}:${a.request_id}`)!==click.messageId){
      this.store.state(row.id,'ignored');return;
    }
    const snap=await this.t3.snapshot(a.thread_id),req=snap.requests.find(r=>r.id===a.request_id);
    const binding=this.store.binding(a.thread_id);
    if(!binding||binding.chat_id!==click.chatId||!this.allowedBinding(binding,snap.thread)){this.store.state(row.id,'ignored');return;}
    if(action.queue){
      const run=snap.queueRuns?.find(value=>value.id===a.request_id);
      const origin=run&&this.queue.origin(binding,run.userMessageId);
      if(!run||!origin||this.queue.deliveredCardId(a.thread_id,run)!==click.messageId||
        (click.senderId!==origin.senderId&&click.senderId!==this.config.feishu.ownerId)){
        this.store.state(row.id,'ignored');return;
      }
      const wanted=action.queue;
      const available=queueActions(snap,run,origin).some(({action})=>
        action.kind===wanted.kind&&(action.kind!=='steer'||wanted.kind==='steer'&&action.targetRunId===wanted.targetRunId));
      if(!available){this.store.state(row.id,'done');return;}
      this.store.state(row.id,'dispatching');
      try{
        await this.t3.queueAction(a.thread_id,run.id,wanted,stableId('queue-action',row.id));
        this.store.state(row.id,'done');
      }catch(error){this.store.state(row.id,error instanceof UncertainWriteError?'unknown':'failed');throw error;}
      return;
    }
    if(!req){this.store.state(row.id,'done');return;}
    if(action.decision){if(!req.decisions.includes(action.decision)){this.store.state(row.id,'ignored');return;}await this.performResponse(row,a.thread_id,req,{decision:action.decision});}
    else if(action.question){
      const answers:Record<string,string[]>={};
      for(let i=0;i<req.questions.length;i++){
        const q=req.questions[i]!,value=click.form?.[`q${i}`];
        if(q.options.length){
          const selected=q.multiple?value:[value];
          if(!Array.isArray(selected)||!selected.length||!selected.every(v=>typeof v==='string')){this.store.state(row.id,'ignored');return;}
          const labels=selected.map(v=>q.options.find((_,index)=>v===`option_${index}`));
          if(labels.some(label=>label===undefined)){this.store.state(row.id,'ignored');return;}
          // Keep option labels intact, including commas; T3 maps them to native option values.
          answers[q.id]=[...new Set(labels as string[])];
        }else{
          if(typeof value!=='string'||!value.trim()){this.store.state(row.id,'ignored');return;}
          answers[q.id]=[value];
        }
      }
      await this.performResponse(row,a.thread_id,req,{answers});
    }
  }
  private async sync(binding:Binding):Promise<ThreadSnapshot>{
    const snapshot=await this.t3.snapshot(binding.thread_id);
    if(!this.allowedBinding(binding,snapshot.thread)){this.activeBindings.delete(binding.thread_id);return snapshot;}
    for(const entry of snapshot.completedTurnUsages??[]){
      this.store.recordTurnUsage(binding.thread_id,entry.turnId,entry.usage);
    }
    const target={chatId:binding.chat_id,rootId:binding.root_id||undefined};
    this.queue.sync(binding,snapshot);
    const missingQueueRuns=this.queue.missingRunIds(binding,snapshot);
    if(missingQueueRuns.length){
      try{
        const removed=await this.t3.removedQueueRuns(binding.thread_id,missingQueueRuns);
        if(removed.length)this.queue.sync(binding,{...snapshot,queueRuns:[...(snapshot.queueRuns??[]),...removed]});
      }catch(e){this.log('queue.reconciliation.deferred',{kind:errorCode(e)});}
    }
    const cotKeys=new Map<string,string>();
    const commentary=new Set<string>();
    const existingMirror=this.store.db.prepare('SELECT created_at FROM outbox WHERE key=?');
    const bodyLayoutSince=this.store.meta('bodyLayoutSince')!;
    const handoffs=new Map<string,string>();
    for(const message of snapshot.messages){
      if(message.sideChatHandoff&&message.runId&&message.createdAt>=binding.cutoff&&!handoffs.has(message.runId)){
        handoffs.set(message.runId,message.id);
      }
    }
    // The newest completed steer input opens the next CoT segment right under
    // its Feishu message; entries missing from the bounded snapshot fall back
    // to promotion order.
    const latestSteer=new Map<string,{id:string;createdAt?:string}>();
    for(const steer of snapshot.promotedSteers??[]){
      if(steer.status!=='completed')continue;
      const candidate={id:steer.userMessageId,createdAt:snapshot.messages.find(message=>message.id===steer.userMessageId)?.createdAt};
      const prior=latestSteer.get(steer.runId);
      if(!prior||
          (candidate.createdAt!==undefined&&(prior.createdAt===undefined||candidate.createdAt>=prior.createdAt))||
          (candidate.createdAt===undefined&&prior.createdAt===undefined)){
        latestSteer.set(steer.runId,candidate);
      }
    }
    const placementsById=new Map(snapshot.messages.map(message=>[message.id,message.replyPlacement]));
    for(const run of snapshot.cotRuns??[]){
      if(run.createdAt<binding.cutoff)continue;
      const items=run.items.filter(item=>!item.messageId||!existingMirror.get(`message:${binding.thread_id}:${item.messageId}:0`));
      const staged=this.cot.stage({...run,items,handoffMessageId:handoffs.get(run.runId),steerMessageId:latestSteer.get(run.runId)?.id},target);
      if(staged){
        cotKeys.set(run.runId,staged.key);
        const stagedIds=new Set(staged.messageIds);
        for(const item of items){
          if(!item.messageId||!stagedIds.has(item.messageId))continue;
          // A pending message mirrored into CoT keeps its mirror slot free:
          // once the timeline promotes it to an answer it must still post as
          // a regular reply instead of staying trapped in the progress stream.
          const placement=placementsById.get(item.messageId);
          if(placement!=='answer'&&placement!=='pending')commentary.add(item.messageId);
        }
      }
    }
    const pastProgress=new Map<string,Set<string>>();
    for(const message of snapshot.messages){
      if(message.role!=='assistant'||message.createdAt<binding.cutoff)continue;
      if(message.replyPlacement==='progress'){
        commentary.add(message.id);
      }else if(message.replyPlacement!=='answer'&&message.replyPlacement!=='pending'&&message.runId&&!commentary.has(message.id)){
        // A steering boundary can infer an answer from prior progress. Keep
        // the recorded CoT placement unless T3 confirms an actual answer.
        let ids=pastProgress.get(message.runId);
        if(!ids){
          ids=this.cot.progressMessageIds(binding.thread_id,message.runId);
          pastProgress.set(message.runId,ids);
        }
        if(ids.has(message.id))commentary.add(message.id);
      }
    }
    const group=this.store.db.prepare('SELECT chat_id FROM groups WHERE thread_id=?').get(binding.thread_id);
    const managedGroup=!binding.root_id&&group?.chat_id===binding.chat_id;
    const groupName=managedGroupName(snapshot.thread);
    if(managedGroup&&groupName!==binding.title){
      try{await this.feishu.renameGroup(binding.chat_id,groupName);this.store.title(binding.thread_id,groupName)}catch(e){this.log('rename.deferred',errorFields(e))}
    }
    for(const thought of snapshot.reasoning??[]){
      if(thought.createdAt<binding.cutoff)continue;
      if(thought.runId&&(cotKeys.has(thought.runId)||this.cot.hasRun(binding.thread_id,thought.runId)))continue;
      const key=`reasoning:${binding.thread_id}:${thought.id}`;
      // History can still contain reasoning after its run leaves the bounded
      // projection. Only a current turn can start a standalone fallback.
      const current=Boolean(thought.runId&&thought.runId===snapshot.activeRunId);
      if(!current&&!existingMirror.get(`${key}:0`))continue;
      const parts=splitText(thought.text);
      for(const [index,text] of parts.entries()){
        const pageKey=`${key}:${index}`;
        if(current||existingMirror.get(pageKey))this.store.stage(pageKey,target,card('思考过程',text,[],undefined,{complete:thought.complete}));
      }
    }
    const replyRuns=new Map(snapshot.queueRuns?.map(run=>[run.id,run]));
    const steered=steeredReplies(snapshot,replyRuns,commentary,binding.cutoff);
    const rootInputId=target.rootId?this.topicRoute(desktopSideKey(binding.thread_id))?.rootInputId:undefined;
    for(const message of snapshot.messages){
      if(message.createdAt<binding.cutoff||this.store.isOrigin(message.id))continue;
      const key=`message:${binding.thread_id}:${message.id}`;
      const old=existingMirror.get(`${key}:0`)?.created_at;
      const willStageBody=message.id!==rootInputId&&!commentary.has(message.id)&&!(message.replyPlacement==='pending'&&!old);
      const legacyLayout=typeof old==='string'&&old<bodyLayoutSince;
      const embedInCard=willStageBody&&!legacyLayout;
      const topImages:CardImage[]=[];
      const cardImages:CardImage[]=[];
      const cardFiles:string[]=[];
      const deferredOutbox:{key:string;record:PlatformMessage;replyInCardThread:boolean}[]=[];
      for(const visual of message.renderedVisuals??[]){
        const attKey=stableId('out-visual',binding.thread_id,visual.id);
        const outboxKey=`attachment:${attKey}`;
        let cached=this.store.attachment(attKey);
        if(!cached&&Number(this.store.meta(`attachmentRetry:${attKey}`)??0)<=Date.now()){
          const maxImgBytes=Math.min(this.config.maxAttachmentBytes,10*1024*1024);
          let uploaded:PlatformMessage|undefined;
          let lastErr:unknown;
          if(visual.pngPath&&isAbsolute(visual.pngPath)&&/\.(?:png|jpe?g|webp)$/i.test(visual.pngPath)){
            try{
              const st=statSync(visual.pngPath);
              if(st.isFile()&&st.size>0&&st.size<=maxImgBytes){
                const bytes=new Uint8Array(readFileSync(visual.pngPath));
                const resourceKey=await this.feishu.upload('image',bytes,`${visual.title.slice(0,80)}.png`);
                uploaded={type:'image',content:JSON.stringify({image_key:resourceKey})};
              }
            }catch(e){lastErr=e;}
          }
          if(!uploaded&&visual.imageBase64){
            try{
              const bytes=new Uint8Array(Buffer.from(visual.imageBase64,'base64'));
              if(bytes.byteLength>0&&bytes.byteLength<=maxImgBytes){
                const ext=visual.imageMimeType==='image/jpeg'?'jpg':visual.imageMimeType==='image/webp'?'webp':'png';
                const resourceKey=await this.feishu.upload('image',bytes,`${visual.title.slice(0,80)}.${ext}`);
                uploaded={type:'image',content:JSON.stringify({image_key:resourceKey})};
              }
            }catch(e){lastErr=e;}
          }
          if(!uploaded&&visual.htmlAttachmentId&&/^[a-zA-Z0-9_-]+$/.test(visual.htmlAttachmentId)){
            try{
              const htmlPath=join(homedir(),'.t3','userdata','attachments',`${visual.htmlAttachmentId}.html`);
              const st=statSync(htmlPath);
              if(st.isFile()&&st.size>0&&st.size<=this.config.maxAttachmentBytes){
                const renderedPng=await renderHtmlToPng(htmlPath,{width:visual.width,height:visual.height});
                if(renderedPng&&renderedPng.byteLength>0&&renderedPng.byteLength<=maxImgBytes){
                  const resourceKey=await this.feishu.upload('image',renderedPng,`${visual.title.slice(0,80)}.png`);
                  uploaded={type:'image',content:JSON.stringify({image_key:resourceKey})};
                }else{
                  const bytes=new Uint8Array(readFileSync(htmlPath));
                  const resourceKey=await this.feishu.upload('file',bytes,`${visual.title.slice(0,80)}.html`);
                  uploaded={type:'file',content:JSON.stringify({file_key:resourceKey})};
                }
              }
            }catch(e){lastErr=e;}
          }
          if(uploaded){
            this.store.cacheAttachment(attKey,uploaded);
            cached=JSON.stringify(uploaded);
          }else{
            this.store.setMeta(`attachmentRetry:${attKey}`,String(Date.now()+300000));
            if(lastErr)this.log('attachment.deferred',errorFields(lastErr));
            continue;
          }
        }
        if(!cached)continue;
        const record=JSON.parse(cached) as PlatformMessage;
        if(record.type==='image'&&embedInCard){
          const imageKey=(JSON.parse(record.content) as {image_key?:string}).image_key;
          if(imageKey){
            topImages.push({key:imageKey,name:visual.title});
            continue;
          }
        }
        if(record.type==='file'&&embedInCard){
          cardFiles.push(`${visual.title}.html`);
          deferredOutbox.push({key:outboxKey,record,replyInCardThread:!target.rootId});
          continue;
        }
        deferredOutbox.push({key:outboxKey,record,replyInCardThread:false});
      }
      for(const attachment of message.attachments){
        const attKey=stableId('out-file',binding.thread_id,message.id,attachment.id);
        const outboxKey=`attachment:${attKey}`;
        const standalone=Boolean(this.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(outboxKey));
        let cached=this.store.attachment(attKey);
        if(!cached&&Number(this.store.meta(`attachmentRetry:${attKey}`)??0)<=Date.now()){
          try{
            const bytes=await this.t3.download(binding.thread_id,attachment,this.config.maxAttachmentBytes);
            const kind=attachment.mimeType.startsWith('image/')&&bytes.byteLength<=10*1024*1024?'image':'file';
            const resourceKey=await this.feishu.upload(kind,bytes,attachment.name);
            const record={type:kind,content:JSON.stringify(kind==='image'?{image_key:resourceKey}:{file_key:resourceKey})};
            this.store.cacheAttachment(attKey,record);cached=JSON.stringify(record);
          }catch(e){
            this.store.setMeta(`attachmentRetry:${attKey}`,String(Date.now()+300000));
            const tooLarge=e instanceof Error&&/size limit|exceeds/i.test(e.message);
            const limitMb=Math.round((this.config.maxAttachmentBytes/(1024*1024))*10)/10;
            const detail=tooLarge
              ?`附件「${attachment.name.slice(0,200)}」超过同步大小限制（当前上限 ${limitMb} MB）。请在 T3 打开原附件；其他消息会继续同步。`
              :`附件「${attachment.name.slice(0,200)}」暂时无法读取或上传，稍后会自动重试。请在 T3 打开原附件；其他消息会继续同步。`;
            deferredOutbox.push({key:`attachment-error:${attKey}`,record:card('附件暂未同步',detail),replyInCardThread:embedInCard&&!target.rootId});
            this.log('attachment.deferred',errorFields(e));
            continue;
          }
        }
        if(!cached)continue;
        const record=JSON.parse(cached) as PlatformMessage;
        if(record.type==='image'&&embedInCard&&!standalone){
          const imageKey=(JSON.parse(record.content) as {image_key?:string}).image_key;
          if(imageKey){
            cardImages.push({key:imageKey,name:attachment.name});
            continue;
          }
        }
        if(record.type==='file'&&embedInCard){
          cardFiles.push(attachment.name);
          deferredOutbox.push({key:outboxKey,record,replyInCardThread:!target.rootId});
          continue;
        }
        deferredOutbox.push({key:outboxKey,record,replyInCardThread:false});
      }
      if(willStageBody){
        const input=message.role==='user';
        const run=message.runId?replyRuns.get(message.runId):undefined;
        const footer=input?{source:message.sideChatHandoff?'侧聊回传':'用户消息',mention:undefined}:this.replyFooter(binding,message,run,managedGroup,run&&steered.get(run.id));
        if(footer.mention)footer.mention=this.pendingReplyMention(`${key}:0`,footer.mention,run?.completedAt);
        const label=input?'用户消息':message.complete?'T3 回复':'T3 正在回复';
        const cotKey=!input&&message.runId?cotKeys.get(message.runId):undefined;
        if(legacyLayout){
          // Existing outbox indices keep their original 6,000-character boundaries.
          const parts=splitText(message.text);
          for(let i=0;i<parts.length;i++)this.store.stage(`${key}:${i}`,target,
            card(label,parts[i]!,[],undefined,{...footer,mention:i===0?footer.mention:undefined}),cotKey);
        }else{
          // 已完成且已投递过的正文，内容、附件和 footer 未变时跳过重复的分页、
          // Markdown AST 解析与字节测量；有变化则重算并刷新签名缓存。
          const bodyAttachments=topImages.length||cardImages.length||cardFiles.length
            ?{topImages,images:cardImages,files:cardFiles,filesInThread:!target.rootId}:undefined;
          const stable=Boolean(input||message.complete)&&Boolean(existingMirror.get(`${key}:0`));
          const sig=stable?stableId('body-stage',JSON.stringify([message.text,label,footer,cotKey??'',bodyAttachments??null])):undefined;
          if(sig===undefined||this.bodyStageCache.get(key)!==sig){
            await this.stageBody(key,target,message.text,Boolean(input||message.complete),label,footer,cotKey,bodyAttachments);
            if(sig!==undefined)this.rememberBodyStage(key,sig);
          }
        }
      }
      for(const item of deferredOutbox){
        const afterKey=willStageBody?`${key}:0`:undefined;
        this.store.stage(item.key,target,item.record,undefined,afterKey,item.replyInCardThread);
      }
    }
    const priorRun=this.store.meta(`activeRun:${binding.thread_id}`);
    if(priorRun&&priorRun!==snapshot.activeRunId&&this.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(`progress:${binding.thread_id}:${priorRun}`))this.store.stage(`progress:${binding.thread_id}:${priorRun}`,target,card('执行进度',this.store.meta(`progressBody:${binding.thread_id}:${priorRun}`)||'本轮已结束。',[],undefined,{complete:true}));
    if(snapshot.activeRunId&&snapshot.progress.length&&!cotKeys.has(snapshot.activeRunId)){
      const progress=snapshot.progress.slice(-12).join('\n').slice(-6000);
      this.store.setMeta(`progressBody:${binding.thread_id}:${snapshot.activeRunId}`,progress);
      this.store.stage(`progress:${binding.thread_id}:${snapshot.activeRunId}`,target,card('执行进度',progress,[],undefined,{complete:false}));
    }
    this.store.setMeta(`activeRun:${binding.thread_id}`,snapshot.activeRunId??'');
    const pendingIds=snapshot.requests.map(r=>r.id);
    const old=JSON.parse(this.store.meta(`requests:${binding.thread_id}`)??'[]') as string[];
    for(const request of snapshot.requests){
      const buttons=request.kind==='approval'?request.decisions.map(decision=>({label:decisionLabel(decision),token:this.store.action(binding.thread_id,binding.chat_id,request.id,{decision})})):
        [{label:'提交回答',token:this.store.action(binding.thread_id,binding.chat_id,request.id,{question:true})}];
      this.store.stage(`request:${binding.thread_id}:${request.id}`,target,card(request.kind==='approval'?'需要审批':'需要回答',request.title,buttons,request.kind==='question'?request.questions:undefined,{details:`请求 ID：\`${request.id}\``}));
    }
    const answeredIds=new Set<string>();
    for(const request of snapshot.answeredRequests??[]){
      if(pendingIds.includes(request.id))continue;
      const key=`request:${binding.thread_id}:${request.id}`;
      // Only update cards this bridge already created; never broadcast old questions.
      if(!this.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(key))continue;
      this.store.stage(key,target,answeredCard(request));answeredIds.add(request.id);
    }
    for(const request of snapshot.resolvedApprovals??[]){
      if(pendingIds.includes(request.id))continue;
      const key=`request:${binding.thread_id}:${request.id}`;
      if(!this.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(key))continue;
      this.store.stage(key,target,card('审批已处理',`${request.title}\n\n你的选择：${decisionLabel(request.decision)}`));answeredIds.add(request.id);
    }
    for(const id of old.filter(id=>!pendingIds.includes(id)&&!answeredIds.has(id)))this.store.stage(`request:${binding.thread_id}:${id}`,target,card('请求已结束','该请求已由飞书或 T3 处理，旧按钮已失效。'));
    this.store.setMeta(`requests:${binding.thread_id}`,JSON.stringify(pendingIds));
    this.rememberSnapshot(binding.thread_id,snapshot);
    this.syncSubagents(binding,snapshot);
    this.trackActivity(binding.thread_id,snapshot);
    return snapshot;
  }
  private rememberSnapshot(threadId:string,snapshot:ThreadSnapshot):void{
    this.lastSnapshots.delete(threadId);
    this.lastSnapshots.set(threadId,snapshot);
    if(this.lastSnapshots.size>64){
      const oldest=this.lastSnapshots.keys().next().value;
      if(oldest!==undefined)this.lastSnapshots.delete(oldest);
    }
  }
  // 轻量轮询只复查活跃会话：执行中的轮次、待处理请求、未完成的流式或
  // 待分类消息、排队任务和未结束的子任务都算活跃，其余会话退出热路径。
  private trackActivity(threadId:string,snapshot:ThreadSnapshot):void{
    const live=Boolean(snapshot.activeRunId||snapshot.requests.length||
      snapshot.messages.some(m=>!m.complete||m.replyPlacement==='pending')||
      snapshot.queueRuns?.some(r=>r.status==='queued')||
      snapshot.subagents?.some(a=>a.status==='pending'||a.status==='running'||a.status==='waiting'));
    if(live)this.activeBindings.add(threadId);else this.activeBindings.delete(threadId);
  }
  private rememberBodyStage(key:string,sig:string):void{
    if(this.bodyStageCache.size>4000){
      let evicted=0;
      for(const cached of this.bodyStageCache.keys()){
        this.bodyStageCache.delete(cached);
        if(++evicted>=1000)break;
      }
    }
    this.bodyStageCache.set(key,sig);
  }
  private syncSubagents(binding:Binding,snapshot:ThreadSnapshot):void{
    const since=this.store.meta('subagentTopicsSince')!;
    const rawBoards=this.store.meta(`subagentBoards:${binding.thread_id}`);
    const boards=parseSubagentBoards(rawBoards);
    const agents=new Map((snapshot.subagents??[]).map(agent=>[agent.id,agent]));
    const involved=new Set<string>();
    const fresh:Subagent[]=[];
    for(const agent of snapshot.subagents??[]){
      const cutoff=agent.startedAt??agent.updatedAt;
      const key=`subagent:${stableId(binding.thread_id,agent.childThreadId??agent.id)}`;
      const delivered=this.store.deliveredId(key);
      const live=agent.status==='pending'||agent.status==='running'||agent.status==='waiting';
      if(!delivered&&(cutoff<binding.cutoff||!live&&(agent.completedAt??agent.updatedAt)<since))continue;
      const child=agent.childThreadId&&this.store.binding(agent.childThreadId);
      const interactive=Boolean(agent.childThreadId&&(!child||
        child.chat_id===binding.chat_id&&child.root_id===delivered&&child.subagent_parent_id===binding.thread_id));
      if(interactive){
        this.store.setMeta(`route:${key}`,JSON.stringify({
          threadId:agent.childThreadId!,parentId:binding.thread_id,title:agent.title,cutoff,
        } satisfies TopicRoute));
        if(delivered)this.activateTopic(key,binding.chat_id,delivered);
        // A topic root must be a standalone group message, including for
        // delegated agents launched from an existing Feishu topic.
        this.store.stage(key,{chatId:binding.chat_id},subagentCard(agent,interactive));
        continue;
      }
      if(delivered){
        // 升级前已发出的独立只读卡继续原地更新，避免更换卡片位置。
        this.store.stage(key,{chatId:binding.chat_id},subagentCard(agent,false));
        continue;
      }
      const board=boards.find(entry=>entry.agentIds.includes(agent.id));
      if(board)involved.add(board.boardId);
      else fresh.push(agent);
    }
    const render=(board:SubagentBoard):Subagent[]=>board.agentIds
      .map(id=>agents.get(id)).filter((agent):agent is Subagent=>Boolean(agent));
    // 先刷新本轮匹配到的批次活跃标记，避免刚在本轮全部结束的批次吸收下一轮的新子任务。
    for(const board of boards){
      if(!involved.has(board.boardId))continue;
      const rendered=render(board);
      if(rendered.length)board.active=rendered.some(agent=>!finishedSubagentStatuses.has(agent.status));
    }
    if(fresh.length){
      const first=fresh[0]!;
      let board=boards.findLast(entry=>entry.active);
      if(!board){
        if(boards.length>=20)boards.splice(0,boards.length-19);
        board={boardId:stableId('subagent-board',binding.thread_id,snapshot.activeRunId??first.id,
          first.startedAt??first.updatedAt),agentIds:[],active:false};
        boards.push(board);
      }
      board.agentIds.push(...fresh.map(agent=>agent.id));
      involved.add(board.boardId);
    }
    for(const board of boards){
      if(!involved.has(board.boardId))continue;
      const rendered=render(board);
      if(!rendered.length)continue;
      board.active=rendered.some(agent=>!finishedSubagentStatuses.has(agent.status));
      this.store.stage(`subagent-board:${board.boardId}`,{chatId:binding.chat_id},subagentBoardCard(rendered));
    }
    const serialized=JSON.stringify(boards);
    if(serialized!==(rawBoards??'[]'))this.store.setMeta(`subagentBoards:${binding.thread_id}`,serialized);
  }
  private async stageBody(
    key:string,target:Target,text:string,complete:boolean,label:string,
    footer:Pick<ReplyMetadata,'model'|'effort'|'context'|'footerTags'|'footerMetrics'|'footerQuotas'|'footerLayout'|'metrics'|'mention'>&{source?:string},cotKey?:string,
    attachments?:{topImages:CardImage[];images:CardImage[];files:string[];filesInThread:boolean},
  ):Promise<void>{
    const build=(elements:Json[],first:boolean,last:boolean)=>card(label,'',[],undefined,{
      ...footer,mention:first?footer.mention:undefined,bodyElements:elements,
      ...(first&&attachments?.topImages.length?{topImages:attachments.topImages}:{}),
      ...(last&&attachments?.images.length?{images:attachments.images}:{}),
      ...(last&&attachments?.files.length?{files:attachments.files,filesInThread:attachments.filesInThread}:{}),
    });
    const measure=(elements:Json[],first:boolean)=>Buffer.byteLength(JSON.stringify(
      feishuSendBody(target,build(elements,first,true),'00000000-0000-4000-8000-000000000000'),
    ));
    const {pages,overflow}=paginateBody(text,measure,complete);
    const file=overflow&&complete?await this.fullBodyFile(key,text):undefined;
    if(overflow){
      const note=file?'正文预览 · 完整内容请见随后发送的 Markdown 附件。':
        complete?'正文预览 · 完整内容请在 T3 查看。':'正文预览 · 将在本轮结束后同步完整内容。';
      pages[0]!.push(markdown(note,'notation'));
    }
    for(const [index,elements] of pages.entries()){
      this.store.stage(`${key}:${index}`,target,build(elements,index===0,index===pages.length-1),cotKey,
        index>0?`${key}:${index-1}`:undefined);
    }
    if(file)this.store.stage(`${key}:full-markdown`,target,file,cotKey,`${key}:0`);
  }
  private async fullBodyFile(messageKey:string,text:string):Promise<PlatformMessage|undefined>{
    if(Buffer.byteLength(text)>Math.min(this.config.maxAttachmentBytes,30_000_000))return;
    const key=stableId('full-markdown',messageKey,text);
    const cached=this.store.attachment(key);
    if(cached)return JSON.parse(cached) as PlatformMessage;
    const retryKey=`attachmentRetry:${key}`;
    if(Number(this.store.meta(retryKey)??0)>Date.now())return;
    try{
      const file_key=await this.feishu.upload('file',Buffer.from(text),'T3-完整正文.md');
      const file={type:'file',content:JSON.stringify({file_key})} as const;
      this.store.cacheAttachment(key,file);
      return file;
    }catch(e){
      this.store.setMeta(retryKey,String(Date.now()+300000));
      this.log('reply.attachment.deferred',errorFields(e));
    }
  }
  private replyRecipient(binding:Binding,inputId:string,managedGroup:boolean):string|undefined{
    const origin=this.queue.origin(binding,inputId);
    if(origin)return origin.senderId;
    if(managedGroup&&!this.store.isOrigin(inputId))return this.config.feishu.ownerId;
  }
  private replyFooter(binding:Binding,message:ChatMessage,run:QueueRun|undefined,managedGroup:boolean,steer?:SteeredReply){
    const key=message.runId?`replyMetadata:${binding.thread_id}:${message.runId}`:undefined;
    const stored=key?this.store.meta(key):undefined;
    const saved=(stored?JSON.parse(stored):{}) as ReplyMetadata;
    const providerLabel=message.providerLabel??saved.providerLabel;
    const modelName=message.model??saved.model;
    const rawEffort=message.effort??saved.effort;
    const effort=rawEffort==='xhigh'?'Extra High':rawEffort?.replace(/^\w/,first=>first.toUpperCase());
    const legacyContext=/^上下文 ([\d,]+) \/ ([\d,]+) tokens$/.exec(saved.context??'');
    const rawWindow=message.contextWindow??(legacyContext?{
      usedTokens:Number(legacyContext[1]!.replaceAll(',','')),maxTokens:Number(legacyContext[2]!.replaceAll(',','')),
    }:undefined);
    const overrideMax=resolveContextWindowOverride(this.config.contextWindowOverrides,providerLabel,modelName);
    const window=rawWindow&&overrideMax!==undefined?{...rawWindow,maxTokens:overrideMax}:rawWindow;
    const resolvedContext=contextWindowText(window)??saved.context?.replace(/^上下文 /,'').replace(/ \(\d+%\)$/,'');
    if(message.turnMetrics?.turnId&&message.turnMetrics.turnUsage){
      this.store.recordTurnUsage(binding.thread_id,message.turnMetrics.turnId,message.turnMetrics.turnUsage);
    }
    const totals=message.complete?this.store.threadTokenTotals(binding.thread_id):undefined;
    const quotas=message.complete?message.usageLimits:undefined;
    const hasLegacyFrozen=Boolean(!saved.footerLayout&&(saved.footerTags?.length||saved.footerMetrics?.length||saved.footerQuotas?.length||saved.metrics));
    let footerLayout=saved.footerLayout;
    if(!hasLegacyFrozen){
      const freshLayout=buildFusionCFooter(
        providerLabel,modelName,effort,window,resolvedContext,
        message.complete?message.turnMetrics:undefined,totals,quotas,
      );
      if(!footerLayout){
        footerLayout=freshLayout;
      }else if(message.complete){
        // 若指标/额度比正文晚到一拍，补齐缺失字段；已有字段保持冻结。
        const perf=freshLayout.perf.length>footerLayout.perf.length?freshLayout.perf:footerLayout.perf;
        footerLayout={
          ...footerLayout,
          perf,
          context:footerLayout.context??freshLayout.context,
          cache:footerLayout.cache??freshLayout.cache,
          quotas:footerLayout.quotas?.length?footerLayout.quotas:freshLayout.quotas,
        };
      }
    }
    const metadata:ReplyMetadata={
      ...saved,
      providerLabel,
      model:modelName,
      effort:rawEffort,
      context:resolvedContext,
      footerLayout,
    };
    if(steer){
      if(steer.reply?.id===message.id&&metadata.mentionMessageId!==message.id&&
          message.createdAt>=this.store.meta('replySteerMentionsSince')!&&
          !metadata.steerMentions?.some(saved=>saved.inputId===steer.input.id)){
        metadata.steerMentions=[...(metadata.steerMentions??[]),{
          inputId:steer.input.id,messageId:message.id,recipient:this.replyRecipient(binding,steer.input.id,managedGroup),
        }];
      }
    }else if(!metadata.mentionMessageId&&!metadata.steerMentions?.length&&message.complete&&run?.status==='completed'){
      metadata.mentionMessageId=message.id;
      if(message.createdAt>=this.store.meta('replyMentionsSince')!){
        metadata.mention=this.replyRecipient(binding,run.userMessageId,managedGroup);
      }
    }
    // Keep the original footer when T3 pages this run out of its live window.
    const encoded=JSON.stringify(metadata);
    if(key&&message.complete&&encoded!==stored)this.store.setMeta(key,encoded);
    const mention=metadata.mentionMessageId===message.id?metadata.mention:
      metadata.steerMentions?.find(saved=>saved.messageId===message.id)?.recipient;
    return {
      source:metadata.providerLabel,model:metadata.model,effort,context:metadata.context,
      footerLayout:metadata.footerLayout,
      footerTags:metadata.footerLayout?undefined:metadata.footerTags,
      footerMetrics:metadata.footerLayout?undefined:metadata.footerMetrics,
      footerQuotas:metadata.footerLayout?undefined:metadata.footerQuotas,
      metrics:metadata.footerLayout||metadata.footerMetrics?.length||metadata.footerQuotas?.length?undefined:metadata.metrics,
      mention,
    };
  }
  private pendingReplyMention(key:string,recipient:string,completedAt?:string):string|undefined{
    const stored=this.store.meta(notificationKey(key));
    if(stored)return (JSON.parse(stored) as ReplyNotification).suppressed?undefined:recipient;
    const now=Date.now(), completed=Date.parse(completedAt??'');
    const since=Number.isFinite(completed)?Math.min(completed,now):now;
    this.store.setMeta(notificationKey(key),JSON.stringify({since} satisfies ReplyNotification));
    return recipient;
  }
  private applyReplyNotification(row:Delivery):Delivery{
    if(!row.key.startsWith('message:')||!row.key.endsWith(':0')||!row.payload.includes('<at id=')||
        row.attempt_payload?.includes('<at id='))return row;
    const message=JSON.parse(row.payload) as PlatformMessage;
    if(message.type!=='interactive')return row;
    const doc=JSON.parse(message.content) as {body:{elements:Json[]}};
    const footer=doc.body.elements.at(-1);
    if(typeof footer?.content!=='string')return row;
    const recipient=replyMentionTag.exec(footer.content)?.[2];
    if(!recipient)return row;
    const now=Date.now();
    const saved=this.store.meta(notificationKey(row.key));
    const intent:ReplyNotification=saved?JSON.parse(saved):{since:Math.min(Date.parse(row.created_at),now)};
    const history=this.store.notificationHistory(recipient,intent.since,now);
    if(!intent.suppressed&&!suppressQueuedNotification(history,this.notificationDefaults(),intent.since,now))return row;
    // Persist suppression before attempting the body. Future snapshots and
    // retries must not add the mention back after the quiet period ends.
    this.store.setMeta(notificationKey(row.key),JSON.stringify({...intent,suppressed:true}));
    footer.content=footer.content.replace(replyMentionTag,(_,prefix:string)=>prefix===' · </font>'?'</font>':'');
    message.content=JSON.stringify(doc);
    const target={chatId:row.chat_id,rootId:row.root_id||undefined};
    this.store.stage(row.key,target,message);
    const payload=JSON.stringify(message);
    return {...row,payload,hash:stableId(payload)};
  }
  async flush():Promise<void>{
    const delivered=await this.flushCards();
    this.recheckDeliveredReactions(delivered);
    await this.queue.flushReactions();
    await this.cot.flush();
    const moreDelivered=await this.flushCards();
    if(moreDelivered.size){
      this.recheckDeliveredReactions(moreDelivered);
      await this.queue.flushReactions();
    }
  }
  private recheckDeliveredReactions(threadIds:Set<string>):void{
    for(const threadId of threadIds){
      const snapshot=this.lastSnapshots.get(threadId);
      const binding=snapshot?this.store.binding(threadId):undefined;
      if(binding&&snapshot)this.queue.sync(binding,snapshot);
    }
  }
  private async flushCards():Promise<Set<string>>{
    const deliveredThreads=new Set<string>();
    for(let pass=0;pass<4;pass++){
      const rows=this.store.deliveries();
      if(!rows.length)break;
      let progressed=false;
      for(const pending of rows){
        const row=this.applyReplyNotification(pending);
        if(row.hash===row.sent_hash){this.store.delivered(row.key,row.message_id!,row.hash);progressed=true;continue;}
        const wirePayload=row.message_id?row.payload:(row.attempt_payload??row.payload),wireHash=row.message_id?row.hash:(row.attempt_hash??row.hash);
        this.store.delivering(row.key,wirePayload,wireHash);
        try{
          let id=row.message_id;const payload=JSON.parse(wirePayload);
          if(id)await this.feishu.update(id,payload);
          else{
            const rootId=row.root_id||(row.reply_to_after&&row.after_key?this.store.deliveredId(row.after_key):undefined)||undefined;
            id=await this.feishu.send({chatId:row.chat_id,rootId},payload,row.nonce);
          }
          this.store.delivered(row.key,id,wireHash);
          progressed=true;
          if(row.key.startsWith('message:')&&row.key.endsWith(':0')){
            const secondColon=row.key.indexOf(':',8);
            if(secondColon>8)deliveredThreads.add(row.key.slice(8,secondColon));
          }
          if(managedTopicKey(row.key))this.activateTopic(row.key,row.chat_id,id);
        }catch(e){
          // A limit on a retry cannot resolve an earlier unknown send.
          if(e instanceof FeishuRateLimitError&&row.state!=='unknown')this.store.rateLimited(row);
          else this.store.uncertain(row.key);
          this.log('delivery.deferred',errorFields(e));
        }
      }
      if(!progressed)break;
    }
    return deliveredThreads;
  }
}
type Mutation = {kind:'stop';threadId:string;runId:string} | {kind:'stop-subagent';threadId:string} | {kind:'create';project:string;id:string;firstInput:string;target:Target;createdAt:string;provider?:string;model?:string;effort?:string;draftId?:string;group?:true} | {kind:'side';threadId:string;id:string;question:string;target:Target;createdAt:string};
const sessionTitle=(firstInput:string):string=>firstInput.slice(0,80).trim()||'飞书任务';
export function decisionLabel(value:string):string{
  return ({accept:'允许一次',acceptForSession:'本会话允许',acceptAlways:'永久允许',decline:'拒绝',cancel:'取消'} as Record<string,string>)[value]??value;
}
export function detectMime(bytes:Uint8Array,name:string):string{
  if(bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47)return'image/png';
  if(bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return'image/jpeg';
  if(Buffer.from(bytes.subarray(0,4)).toString()==='RIFF'&&Buffer.from(bytes.subarray(8,12)).toString()==='WEBP')return'image/webp';
  if(Buffer.from(bytes.subarray(0,5)).toString()==='%PDF-')return'application/pdf';
  if(/\.(txt|md|csv|json|yaml|yml|log|ts|js|py|go)$/i.test(name))return'text/plain';
  return'application/octet-stream';
}
