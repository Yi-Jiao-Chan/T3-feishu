import type { Config } from './config.js';
import { Store, stableId, type Binding, type Inbox } from './store.js';
import { card, finishedSubagentStatuses, helpCard, newSessionPickerCard, subagentBoardCard, type HelpTableSection } from './cards.js';
import {
  applyNotificationCommand,
  DEFAULT_NOTIFICATION_TIMEZONE,
  defaultNotificationPolicy,
  isNotificationResetCommand,
  notificationScopeKey,
  notificationStatus,
  NOTIFY_HELP,
  type NotificationScopeKind,
} from './notifications.js';
import { QueueFeedback, queueActions } from './queue.js';
import {
  UncertainWriteError,
  type Attachment,
  type CardClick,
  type FeishuPort,
  type Incoming,
  type PendingRequest,
  type PlatformMessage,
  type ProjectBranch,
  type QueueAction,
  type QuotedMessage,
  type RuntimeMode,
  type SlashCommand,
  type Submission,
  type T3Port,
  type Target,
  type ThreadInfo,
  type ThreadSnapshot,
  type WorkspaceMode,
  type WorkspaceStrategy,
} from './types.js';
import { uploadIncomingResources } from './media-sync.js';
import { activateTopic, allowed, allowedBinding, enrichSubagents, ensureManagedGroup, recordSideChatRoute } from './session-routing.js';

const BRIDGE_COMMANDS = new Set(['help', 'notify', 'sessions', 'bind', 'new', 'allow', 'open', 'paired', 'status', 'agents', 'stop', 'answer', 'btw', 'side']);

const HELP_INTRO = 'T3 新建的主会话会自动建群，普通消息排队进入同一会话；本机可继续的子 Agent 拥有独立话题，可在状态卡下「回复话题」、审批和追加引导。';

const BRIDGE_HELP_ROWS: { cmd: string; desc: string }[] = [
  { cmd: '`/sessions`', desc: '列出可绑定的 T3 会话' },
  { cmd: '`/bind <会话 ID>`', desc: '将当前群或话题绑定到指定会话' },
  { cmd: '`/new [项目] [输入]`', desc: '弹出选择卡新建会话并绑定此处（私聊会自动新建群）' },
  { cmd: '`/btw <问题>`', desc: '创建侧聊话题，与主会话并行讨论（别名 `/side`）' },
  { cmd: '`/stop`', desc: '停止当前执行轮次（子 Agent 话题内停止该任务）' },
  { cmd: '`/status`', desc: '查看当前会话标题、运行状态与待处理请求数' },
  { cmd: '`/agents`', desc: '查看当前会话全部子任务进度与摘要' },
  { cmd: '`/answer [ID] <回答>`', desc: '以文字或 JSON 回答挂起的问题（单问题可省 ID）' },
  { cmd: '`/notify at status`', desc: '查看当前群/话题或全局的 @ 设置（发 `/help notify` 查看用法）' },
  { cmd: '`@机器人 /allow @成员`', desc: '所有者授权群成员在当前群内使用机器人' },
  { cmd: '`/open [on|off|人数]`', desc: '私聊开关小群自动开放与全卡片放开（默认关闭，默认 8 人）' },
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

const RUNTIME_MODE_OPTIONS: readonly { value: RuntimeMode; label: string }[] = [
  { value: 'full-access', label: '全部权限（无需审批）' },
  { value: 'auto', label: '自动（Auto）' },
  { value: 'auto-accept-edits', label: '自动编辑（命令需审批）' },
  { value: 'approval-required', label: '每次审批' },
];

const WORKSPACE_MODE_LABELS: Record<WorkspaceMode, string> = {
  root: '原地干活（项目根目录）',
  worktree: '新建分支（Worktree）',
};

function runtimeModeLabel(mode: RuntimeMode): string {
  return RUNTIME_MODE_OPTIONS.find(entry => entry.value === mode)?.label ?? mode;
}

function feishuChatUrl(domain: 'feishu' | 'lark', chatId: string): string {
  const host = domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn';
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

function formatWorkspaceSummary(strategy?: WorkspaceStrategy): string {
  if (!strategy || strategy.type === 'root') return WORKSPACE_MODE_LABELS.root;
  const parts: string[] = [];
  if (strategy.branch) parts.push(strategy.branch);
  if (strategy.baseRef) parts.push(`基于 ${strategy.baseRef}`);
  return parts.length ? `新建分支 · ${parts.join(' · ')}` : WORKSPACE_MODE_LABELS.worktree;
}

const NO_PROJECT_RE = /^no\s*project$/i;

function isNoProject(project: { name: string }): boolean {
  return NO_PROJECT_RE.test(project.name.trim());
}

function projectDisplayName(project: { id: string; name: string }): string {
  if (isNoProject(project)) return '无项目（临时对话）';
  return project.name || project.id.slice(0, 8);
}

function defaultWorkspaceModeFor(
  project: { defaultThreadEnvMode?: 'local' | 'worktree' } | undefined,
  branches: ProjectBranch[],
): WorkspaceMode {
  return project?.defaultThreadEnvMode === 'worktree' && branches.length > 0 ? 'worktree' : 'root';
}

function branchLabel(branch: ProjectBranch): string {
  if (branch.isDefault) return `${branch.name}（默认）`;
  if (branch.isCurrent) return `${branch.name}（当前）`;
  return branch.name;
}

function formatQuotedPrefix(quoted: QuotedMessage): string {
  if (quoted.text) return `[引用消息]\n${quoted.text}`;
  if (quoted.resources.length) {
    const names = quoted.resources.map(r => `[${r.kind === 'image' ? '图片' : '文件'}: ${r.name}]`).join(' ');
    return `[引用消息]\n${names}`;
  }
  return '';
}

function summarizeQuotedPreview(quoted: QuotedMessage): string {
  const raw = quoted.text
    ? quoted.text.replace(/\s+/gu, ' ').trim()
    : quoted.resources.map(r => `[${r.kind === 'image' ? '图片' : '文件'}: ${r.name}]`).join(' ');
  const chars = Array.from(raw);
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : raw;
}

function combineQuotedText(text: string, quoted?: QuotedMessage): string {
  if (!quoted) return text;
  const prefix = formatQuotedPrefix(quoted);
  if (!prefix) return text;
  return text ? `${prefix}\n\n${text}` : prefix;
}

async function uploadQuotedResources(ctx: ActionContext, quoted: QuotedMessage | undefined, threadId: string): Promise<Attachment[]> {
  if (!quoted?.resources.length) return [];
  const uploaded: Attachment[] = [];
  for (const resource of quoted.resources) {
    try {
      const limit = Math.min(ctx.config.maxAttachmentBytes, resource.kind === 'image' ? 10 * 1024 * 1024 : 50 * 1024 * 1024);
      const bytes = await ctx.feishu.download(quoted.messageId, resource, limit);
      const mimeType = resource.kind === 'image' ? 'image/png' : 'application/octet-stream';
      uploaded.push(await ctx.t3.upload(threadId, bytes, resource.name, mimeType));
    } catch {
      // 引用附件下载/上传失败不阻塞主消息或会话创建。
    }
  }
  return uploaded;
}

type NewSessionDraft = {
  projects: { id: string; name: string; defaultThreadEnvMode?: 'local' | 'worktree' }[];
  projectIndex: number;
  workspaceMode: WorkspaceMode;
  branches: ProjectBranch[];
  models: { instanceId: string; slug: string; label: string }[];
  modelIndex: number;
  efforts: string[];
  effortIndex: number;
  runtimeMode: RuntimeMode;
  firstInput: string;
  quoted?: QuotedMessage;
  rootId: string;
  draftId: string;
  // A private chat cannot host a session; creation opens a managed group instead.
  group?: true;
};

type NewSessionDraftRef = {
  draftId: string;
  rootId: string;
};

type NewSessionSwitchField = 'project' | 'workspace' | 'model' | 'runtimeMode' | 'effort';

type NewSessionSwitchAction = {
  draftId?: string;
  rootId?: string;
  // 兼容升级前已发出卡片中内联保存的旧版完整草稿。
  draft?: NewSessionDraft;
  field: NewSessionSwitchField;
};

const NEW_DRAFT_META_PREFIX = 'newDraft:';

function saveNewSessionDraft(store: Store, draft: NewSessionDraft): void {
  store.setMeta(`${NEW_DRAFT_META_PREFIX}${draft.draftId}`, JSON.stringify(draft));
}

function loadNewSessionDraft(store: Store, draftId?: string, fallback?: NewSessionDraft): NewSessionDraft | undefined {
  if (draftId) {
    const raw = store.meta(`${NEW_DRAFT_META_PREFIX}${draftId}`);
    if (raw) {
      try {
        return JSON.parse(raw) as NewSessionDraft;
      } catch {
        // 草稿缓存损坏时回退到内联快照。
      }
    }
  }
  return fallback;
}

function isFullNewSessionDraft(value: NewSessionDraft | NewSessionDraftRef): value is NewSessionDraft {
  return 'projects' in value;
}

function heldQueueNote(snapshot?: ThreadSnapshot): string {
  const count = snapshot?.heldQueueCount ?? 0;
  return count ? `\n还有 ${count} 条任务暂停在队列中。` : '';
}

type Mutation =
  | { kind: 'stop'; threadId: string; runId: string }
  | { kind: 'stop-subagent'; threadId: string }
  | {
      kind: 'create';
      project: string;
      projectName?: string;
      id: string;
      title?: string;
      firstInput: string;
      quoted?: QuotedMessage;
      target: Target;
      createdAt: string;
      provider?: string;
      model?: string;
      effort?: string;
      runtimeMode?: RuntimeMode;
      workspaceStrategy?: WorkspaceStrategy;
      draftId?: string;
      group?: true;
    }
  | { kind: 'side'; threadId: string; id: string; question: string; target: Target; createdAt: string };

const sessionTitle = (firstInput: string): string => firstInput.slice(0, 80).trim() || '飞书任务';

export function decisionLabel(value: string): string {
  return ({ accept: '允许一次', acceptForSession: '本会话允许', acceptAlways: '永久允许', decline: '拒绝', cancel: '取消' } as Record<string, string>)[value] ?? value;
}

export interface ActionContext {
  config: Config;
  store: Store;
  t3: T3Port;
  feishu: FeishuPort;
  queue: QueueFeedback;
  log: (event: string, detail?: Record<string, unknown>) => void;
  isTopicGroup: (chatId: string) => Promise<boolean>;
  unauthorizedNoticeAt?: Map<string, number>;
  flush: () => Promise<void>;
  onTopicActivated: (threadId: string) => void;
}

const UNAUTHORIZED_NOTICE_COOLDOWN_MS = 10 * 60_000;
const MAX_OPEN_GROUP_MEMBERS = 500;

type GroupMemberAccess =
  | { allowed: true; openCards: boolean }
  | { allowed: false; reason: 'disabled' | 'too-large' | 'unknown-count'; count?: number; maxMembers: number };

async function resolveGroupMemberAccess(
  ctx: ActionContext,
  chatId: string,
  senderId: string,
): Promise<GroupMemberAccess> {
  const openPolicy = ctx.store.groupOpenPolicy();
  if (ctx.config.feishu.allowedUsers.includes(senderId)) {
    return { allowed: true, openCards: true };
  }
  if (ctx.store.isAllowedGroupMember(chatId, senderId)) {
    return { allowed: true, openCards: openPolicy.enabled };
  }
  if (!openPolicy.enabled) {
    return { allowed: false, reason: 'disabled', maxMembers: openPolicy.maxMembers };
  }
  let count = ctx.store.groupMemberCount(chatId);
  if (count === undefined && ctx.feishu.readGroupUserCount) {
    try {
      count = await ctx.feishu.readGroupUserCount(chatId);
      if (count !== undefined) ctx.store.setGroupMemberCount(chatId, count);
    } catch {
      count = undefined;
    }
  }
  if (count === undefined) {
    return { allowed: false, reason: 'unknown-count', maxMembers: openPolicy.maxMembers };
  }
  if (count <= openPolicy.maxMembers) {
    return { allowed: true, openCards: true };
  }
  return { allowed: false, reason: 'too-large', count, maxMembers: openPolicy.maxMembers };
}

function formatOpenPolicyReply(policy: { enabled: boolean; maxMembers: number }, updated = false): string {
  const state = policy.enabled ? `已开启（≤ ${policy.maxMembers} 人的群默认开放对话，且全群已授权成员放开全部卡片按钮）` : `已关闭（仅授权成员可用，当前阈值 ${policy.maxMembers} 人）`;
  const heading = updated ? `小群自动开放设置已更新：${state}` : `当前小群自动开放设置：${state}`;
  return `${heading}\n\n用法：\n- \`/open on\`：开启（使用当前上限 ${policy.maxMembers} 人）\n- \`/open on <人数>\` 或 \`/open <人数>\`：自定义人数上限（1–${MAX_OPEN_GROUP_MEMBERS}）并开启\n- \`/open off\`：关闭`;
}

function handleOpenCommand(ctx: ActionContext, row: Inbox, target: Target, m: Incoming, args: string[]): void {
  if (m.senderType === 'bot' || m.senderId !== ctx.config.feishu.ownerId) {
    ctx.store.state(row.id, 'ignored');
    return;
  }
  if (!m.isPrivate) {
    reply(ctx, row, target, '请在私聊中发送 `/open` 管理小群自动开放与卡片权限设置。');
    ctx.store.state(row.id, 'done');
    return;
  }
  const current = ctx.store.groupOpenPolicy();
  const parseLimit = (raw: string): number | undefined => {
    if (!/^\d+$/.test(raw)) return undefined;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 1 && n <= MAX_OPEN_GROUP_MEMBERS ? n : undefined;
  };
  const first = args[0]?.toLowerCase();
  if (!first || first === 'status') {
    reply(ctx, row, target, formatOpenPolicyReply(current, false));
    ctx.store.state(row.id, 'done');
    return;
  }
  if (first === 'off' && args.length === 1) {
    const next = { enabled: false, maxMembers: current.maxMembers };
    ctx.store.setGroupOpenPolicy(next);
    reply(ctx, row, target, formatOpenPolicyReply(next, true));
    ctx.store.state(row.id, 'done');
    return;
  }
  if (first === 'on' && args.length <= 2) {
    const limit = args[1] !== undefined ? parseLimit(args[1]) : current.maxMembers;
    if (limit === undefined) {
      reply(ctx, row, target, `人数上限需为 1–${MAX_OPEN_GROUP_MEMBERS} 的正整数。\n\n${formatOpenPolicyReply(current, false)}`);
      ctx.store.state(row.id, 'done');
      return;
    }
    const next = { enabled: true, maxMembers: limit };
    ctx.store.setGroupOpenPolicy(next);
    reply(ctx, row, target, formatOpenPolicyReply(next, true));
    ctx.store.state(row.id, 'done');
    return;
  }
  if (args.length === 1) {
    const limit = parseLimit(first);
    if (limit !== undefined) {
      const next = { enabled: true, maxMembers: limit };
      ctx.store.setGroupOpenPolicy(next);
      reply(ctx, row, target, formatOpenPolicyReply(next, true));
      ctx.store.state(row.id, 'done');
      return;
    }
  }
  reply(ctx, row, target, `参数无效。\n\n${formatOpenPolicyReply(current, false)}`);
  ctx.store.state(row.id, 'done');
}

function reply(ctx: ActionContext, row: Inbox, target: Target, text: string): void {
  ctx.store.stage(`reply:${row.id}`, target, card('T3 飞书', text));
}

async function helpMessage(ctx: ActionContext, binding: Binding | undefined, getThreads: () => Promise<ThreadInfo[]>): Promise<PlatformMessage> {
  try {
    const choices = await ctx.t3.sessionCreationChoices();
    const activeProvider = binding ? (await getThreads()).find(t => t.id === binding.thread_id)?.provider : undefined;
    return buildHelpCard(choices.providers, activeProvider);
  } catch {
    return helpCard(HELP_INTRO, [{ title: '飞书桥接指令', rows: BRIDGE_HELP_ROWS }]);
  }
}

function stageNewSessionDraft(ctx: ActionContext, target: Target, draft: NewSessionDraft): void {
  const canWorktree = draft.branches.length > 0;
  const workspaceMode: WorkspaceMode = canWorktree ? draft.workspaceMode : 'root';
  const normalized: NewSessionDraft = workspaceMode === draft.workspaceMode ? draft : { ...draft, workspaceMode };
  const ref: NewSessionDraftRef = { draftId: normalized.draftId, rootId: normalized.rootId };
  const switchToken = (field: NewSessionSwitchField) => ctx.store.action('', target.chatId, `${normalized.draftId}:${field}`, {
    newSwitch: { ...ref, field } satisfies NewSessionSwitchAction,
  });
  saveNewSessionDraft(ctx.store, normalized);
  const projectToken = switchToken('project');
  const workspaceToken = switchToken('workspace');
  const modelToken = switchToken('model');
  const runtimeModeToken = switchToken('runtimeMode');
  const effortToken = switchToken('effort');
  const submitToken = ctx.store.action('', target.chatId, normalized.draftId, { new: ref });
  const workspaceOptions = canWorktree
    ? [WORKSPACE_MODE_LABELS.root, WORKSPACE_MODE_LABELS.worktree]
    : [WORKSPACE_MODE_LABELS.root];
  const runtimeModeIndex = Math.max(0, RUNTIME_MODE_OPTIONS.findIndex(entry => entry.value === normalized.runtimeMode));
  const intro = normalized.group
    ? '将创建新的 T3 会话并新建飞书群承载；切换项目或工作区会自动刷新分支列表。'
    : `将创建新的 T3 会话并绑定当前${normalized.rootId ? '话题' : '群'}；切换项目或工作区会自动刷新分支列表。`;
  const workspaceNote = normalized.projectIndex >= 0 && !canWorktree
    ? '当前项目未检测到 Git 分支，仅支持原地干活。'
    : undefined;
  ctx.store.stage(`new-draft:${normalized.draftId}`, target, newSessionPickerCard({
    intro,
    projects: normalized.projects.map(projectDisplayName),
    ...(normalized.projectIndex >= 0 ? { projectIndex: normalized.projectIndex } : {}),
    projectToken,
    workspaceOptions,
    workspaceIndex: workspaceMode === 'worktree' ? 1 : 0,
    workspaceToken,
    ...(workspaceNote ? { workspaceNote } : {}),
    ...(workspaceMode === 'worktree' && canWorktree ? {
      branches: normalized.branches.map(branchLabel),
      branchIndex: 0,
    } : {}),
    models: normalized.models.map(model => model.label),
    ...(normalized.modelIndex >= 0 ? { modelIndex: normalized.modelIndex } : {}),
    modelToken,
    runtimeModes: RUNTIME_MODE_OPTIONS.map(entry => entry.label),
    runtimeModeIndex,
    runtimeModeToken,
    efforts: normalized.efforts.length ? ['默认', ...normalized.efforts] : [],
    effortIndex: normalized.effortIndex,
    effortToken,
    ...(normalized.firstInput ? { firstInput: normalized.firstInput } : {}),
    ...(normalized.quoted ? {
      quotedPreview: summarizeQuotedPreview(normalized.quoted),
      firstInputRequired: false,
    } : {}),
    submitToken,
  }));
}

async function loadProjectBranches(ctx: ActionContext, projectId?: string): Promise<ProjectBranch[]> {
  if (!projectId || !ctx.t3.listBranches) return [];
  try {
    return await ctx.t3.listBranches(projectId);
  } catch {
    return [];
  }
}

async function newSessionCard(ctx: ActionContext, row: Inbox, target: Target, m: Incoming, args: string[]): Promise<void> {
  const choices = await ctx.t3.sessionCreationChoices();
  const allowedProjects = ctx.config.discovery.projectIds;
  const rawProjects = allowedProjects.length ? choices.projects.filter(p => allowedProjects.includes(p.id)) : choices.projects;
  if (!rawProjects.length) { reply(ctx, row, target, '没有可用的 T3 项目。'); return; }
  // 将 T3 内置的 "No project" 置顶并展示为中文，方便发起临时对话。
  const projects = [
    ...rawProjects.filter(isNoProject),
    ...rawProjects.filter(p => !isNoProject(p)),
  ];
  // Offer favorites first; fall back to each provider's default model.
  const providerById = new Map(choices.providers.map(provider => [provider.instanceId, provider]));
  const wantedModels = choices.favorites.length ? choices.favorites :
    choices.providers.flatMap(provider => provider.models.filter(model => model.isDefault)
      .map(model => ({ provider: provider.instanceId, model: model.slug })));
  const seen = new Set<string>();
  const models = wantedModels.flatMap(favorite => {
    const provider = providerById.get(favorite.provider), model = provider?.models.find(m => m.slug === favorite.model);
    const key = `${favorite.provider}/${favorite.model}`;
    if (!provider || !model || seen.has(key)) return [];
    seen.add(key);
    return [{
      instanceId: provider.instanceId, slug: model.slug, label: `${provider.displayName} · ${model.name || model.slug}`,
      effort: model.effort,
    }];
  });
  // Reasoning levels differ per harness and model; offer the union with a
  // neutral default, then let the chosen model reject unsupported levels.
  const rank = ['low', 'medium', 'high', 'xhigh', 'max', 'ultrathink'];
  const union = [...new Set(models.flatMap(model => model.effort?.choices.map(choice => choice.id) ?? []))];
  const efforts = [...rank.filter(id => union.includes(id)), ...union.filter(id => !rank.includes(id))];
  let explicit = args[0] ? projects.findIndex(p => p.id === args[0]) : -1;
  if (explicit < 0 && args[0]) {
    const lower = args[0].toLowerCase();
    const matches = projects.reduce<number[]>((acc, p, idx) => (
      p.name.toLowerCase() === lower || projectDisplayName(p).toLowerCase() === lower || (isNoProject(p) && (lower === 'noproject' || lower === '无项目'))
        ? [...acc, idx] : acc
    ), []);
    if (matches.length === 1) explicit = matches[0]!;
  }
  const projectPick = explicit >= 0 ? explicit : projects.length === 1 ? 0 :
    projects.findIndex(p => p.id === ctx.config.defaults.projectId);
  const modelPick = models.findIndex(model => choices.defaultSelection &&
    model.instanceId === choices.defaultSelection.instanceId && model.slug === choices.defaultSelection.model);
  const defaultLevel = modelPick >= 0 ? models[modelPick]?.effort?.choices.find(choice => choice.isDefault)?.id : undefined;
  const effortPick = defaultLevel ? efforts.indexOf(defaultLevel) + 1 : 0;
  const firstInput = (explicit >= 0 ? args.slice(1) : args).join(' ').trim();
  const pickedProject = projectPick >= 0 ? projects[projectPick] : undefined;
  const [branches, quoted] = await Promise.all([
    loadProjectBranches(ctx, pickedProject?.id),
    m.parentId && ctx.feishu.readMessage ? ctx.feishu.readMessage(m.parentId, m.chatId).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const workspaceMode = defaultWorkspaceModeFor(pickedProject, branches);
  const draftId = stableId('new-draft', row.id);
  const draft: NewSessionDraft = {
    projects: projects.map(p => ({
      id: p.id, name: p.name,
      ...(p.defaultThreadEnvMode ? { defaultThreadEnvMode: p.defaultThreadEnvMode } : {}),
    })),
    projectIndex: projectPick,
    workspaceMode,
    branches,
    models: models.map(({ instanceId, slug, label }) => ({ instanceId, slug, label })),
    modelIndex: modelPick,
    efforts,
    effortIndex: effortPick,
    runtimeMode: ctx.config.defaults.runtimeMode,
    firstInput,
    ...(quoted ? { quoted } : {}),
    rootId: target.rootId ?? '',
    draftId,
    ...(m.isPrivate ? { group: true as const } : {}),
  };
  stageNewSessionDraft(ctx, target, draft);
}

function notificationDefaults(ctx: ActionContext) {
  return defaultNotificationPolicy(ctx.config.notifications?.timezone ?? DEFAULT_NOTIFICATION_TIMEZONE);
}

function handleNotification(
  ctx: ActionContext,
  row: Inbox,
  target: Target,
  message: Incoming,
  args: string[],
  scopeTarget?: Target,
): void {
  const now = Date.now();
  const defaults = notificationDefaults(ctx);
  const scopeKind: NotificationScopeKind = !scopeTarget ? 'global' : scopeTarget.rootId ? 'topic' : 'chat';
  const scopeKey = notificationScopeKey(scopeTarget);
  const current = ctx.store.currentNotification(message.senderId, scopeTarget, defaults);
  if (!message.resources.length && isNotificationResetCommand(args)) {
    const parentTarget = scopeKind === 'topic' ? { chatId: scopeTarget!.chatId } : undefined;
    const fallback = scopeKind === 'global'
      ? { policy: defaults, source: 'default' as const }
      : ctx.store.currentNotification(message.senderId, parentTarget, defaults);
    const body = notificationStatus(fallback.policy, now, {
      scope: scopeKind,
      source: fallback.source,
      resetApplied: current.hasLocalOverride,
    });
    ctx.store.finishNotification(
      row.id, target, card('T3 飞书', body), message.senderId, now,
      current.hasLocalOverride ? null : undefined, scopeKey,
    );
    return;
  }
  const next = message.resources.length ? undefined : applyNotificationCommand(current.policy, args, now);
  const changed = next !== undefined && next !== current.policy;
  const body = next
    ? notificationStatus(next, now, { scope: scopeKind, source: changed ? scopeKind : current.source })
    : args.length || message.resources.length
      ? `通知指令无效。请检查参数、未来日期和时区（${current.policy.timezone}）。\n\n${NOTIFY_HELP}`
      : NOTIFY_HELP;
  ctx.store.finishNotification(row.id, target, card('T3 飞书', body), message.senderId, now, changed ? next : undefined, scopeKey);
}

async function dispatch(ctx: ActionContext, row: Inbox, submission: Submission): Promise<void> {
  if (!row.thread_id) throw new Error('Missing submission target');
  const binding = ctx.store.binding(row.thread_id);
  const snapshot = await ctx.t3.snapshot(row.thread_id);
  if (!binding || !allowedBinding(ctx.config, ctx.store, binding, snapshot.thread)) { ctx.store.state(row.id, 'ignored'); return; }
  if (row.state === 'unknown') {
    if (snapshot.messages.some(m => m.id === submission.messageId)) { ctx.store.state(row.id, 'done'); return; }
    // T3's durable command receipt makes retrying this exact ID safe.
  }
  ctx.store.state(row.id, 'dispatching');
  try { await ctx.t3.send(row.thread_id, submission); ctx.store.state(row.id, 'done'); }
  catch (e) { ctx.store.state(row.id, e instanceof UncertainWriteError ? 'unknown' : 'failed'); throw e; }
}

async function sideChat(ctx: ActionContext, row: Inbox, binding: Binding, question: string): Promise<void> {
  const child = stableId('side', row.id), key = `side:${row.id}`;
  // Publish the topic first, so both the branch and its reply have one durable destination.
  ctx.store.stage(key, { chatId: binding.chat_id }, card('T3 侧聊', question));
  await ctx.flush(); const root = ctx.store.deliveredId(key); if (!root) return;
  await operation(ctx, row, { kind: 'side', threadId: binding.thread_id, id: child, question, target: { chatId: binding.chat_id, rootId: root }, createdAt: new Date().toISOString() });
}

async function operation(ctx: ActionContext, row: Inbox, op: Mutation): Promise<void> {
  ctx.store.setMeta(`operation:${row.id}`, JSON.stringify(op));
  if (op.kind === 'side') ctx.store.setMeta(`feishuSideOrigin:${op.id}`, row.id);
  const snapshot = op.kind === 'create' ? undefined : await ctx.t3.snapshot(op.threadId);
  if (snapshot && !allowed(ctx.config, snapshot.thread)) { ctx.store.state(row.id, 'ignored'); return; }
  const stopping = op.kind === 'stop' || op.kind === 'stop-subagent';
  if (op.kind === 'stop-subagent') {
    const binding = ctx.store.binding(op.threadId);
    if (!binding?.subagent_parent_id || !snapshot || !allowedBinding(ctx.config, ctx.store, binding, snapshot.thread)) {
      ctx.store.state(row.id, 'ignored'); return;
    }
  }
  if (op.kind === 'create' && ctx.config.discovery.projectIds.length && !ctx.config.discovery.projectIds.includes(op.project)) { ctx.store.state(row.id, 'ignored'); return; }
  // Read failures leave the durable intent retryable; only the mutation can have an uncertain receipt.
  const exists = stopping ? false : (await ctx.t3.threads()).some(t => t.id === op.id);
  ctx.store.state(row.id, 'dispatching');
  try {
    if (op.kind === 'stop-subagent') {
      await ctx.t3.stopSubagent(op.threadId, stableId('stop-subagent', row.id));
      const incoming = JSON.parse(row.payload) as Incoming;
      reply(ctx, row, { chatId: incoming.chatId, rootId: incoming.rootId }, '已提交停止请求，任务状态会在子 Agent 卡片更新。');
    } else if (op.kind === 'stop') {
      const requested = snapshot?.activeRunId === op.runId;
      let latest = snapshot;
      if (requested) {
        await ctx.t3.stop(op.threadId, op.runId, stableId('stop', row.id));
        // A successful dispatch receipt can precede the actual interruption.
        latest = await ctx.t3.snapshot(op.threadId).catch(() => undefined);
      }
      const interrupted = latest?.cotRuns?.some(run => run.runId === op.runId && run.status === 'interrupted');
      const text = interrupted ? '当前轮已停止。' : requested ? '停止请求已提交。' : '该轮已不在执行中。';
      const incoming = JSON.parse(row.payload) as Incoming;
      reply(ctx, row, { chatId: incoming.chatId, rootId: incoming.rootId }, text + heldQueueNote(latest));
    } else {
      const title = op.kind === 'create' ? (op.title || sessionTitle(op.firstInput)) : `侧聊：${op.question.slice(0, 30)}`;
      if (!exists) {
        if (op.kind === 'create') {
          await ctx.t3.create(
            op.project, op.id, title, op.provider ?? ctx.config.defaults.provider,
            stableId('create', op.id), op.model, op.effort,
            {
              runtimeMode: op.runtimeMode ?? ctx.config.defaults.runtimeMode,
              workspaceStrategy: op.workspaceStrategy ?? { type: 'root' },
            },
          );
        } else {
          await ctx.t3.fork(op.threadId, op.id, stableId('fork', row.id));
        }
      }
      let bound = op.target;
      if (op.kind === 'create' && op.group && !ctx.store.binding(op.id)) {
        // A private chat cannot host a session; open a managed group for it.
        const ensured = await ensureManagedGroup(ctx, op.id, `📌 🤖 ${title}`, { rateLimitAsUncertain: true });
        if (!ensured) throw new Error('group creation needs review');
        bound = { chatId: ensured.chatId };
      }
      const createAttachments = op.kind === 'create' ? await uploadQuotedResources(ctx, op.quoted, op.id) : [];
      const submission = op.kind === 'create'
        ? { commandId: stableId('create-send', op.id), messageId: stableId('create-message', op.id), text: op.firstInput, attachments: createAttachments }
        : { commandId: stableId('side-send', row.id), messageId: stableId('side-message', row.id), text: op.question, attachments: [] };
      ctx.store.transaction(() => {
        if (!ctx.store.binding(op.id)) ctx.store.bind(op.id, bound, title, op.createdAt);
        if (op.kind === 'create' && op.quoted) {
          ctx.store.recordContextMessage(op.id, op.quoted.messageId);
        }
        if (op.kind === 'side') {
          recordSideChatRoute(ctx.store, { threadId: op.id, parentId: op.threadId, title, cutoff: op.createdAt });
        }
        if (op.kind === 'create' && op.draftId) {
          // Retire the picker form so it cannot be submitted again.
          const summaryLines = [
            `**${title}**`,
            op.group
              ? `已在新群「📌 🤖 ${title}」中继续，回复会同步到该群。`
              : `首轮输入已提交，回复会继续同步到${op.target.rootId ? '本话题' : '本群'}。`,
            '',
            ...(op.projectName ? [`项目：${op.projectName}`] : []),
            `工作区：${formatWorkspaceSummary(op.workspaceStrategy)}`,
            `权限：${runtimeModeLabel(op.runtimeMode ?? ctx.config.defaults.runtimeMode)}`,
          ];
          const buttons = op.group
            ? [{ label: '前往新群', url: feishuChatUrl(ctx.config.feishu.domain, bound.chatId) }]
            : [];
          ctx.store.stage(`new-draft:${op.draftId}`, op.target, card('会话已创建', summaryLines.join('\n'), buttons));
        }
        ctx.store.prepare(row.id, op.id, submission);
        ctx.store.state(row.id, 'pending');
      });
      // Sending has its own journal and read reconciliation; do not classify a failed read as a failed write.
      await dispatch(ctx, { ...row, thread_id: op.id }, submission); return;
    }
    ctx.store.state(row.id, 'done');
  } catch (e) {
    if (!ctx.store.db.prepare('SELECT submission FROM inbox WHERE id=?').get(row.id)?.submission) {
      ctx.store.state(row.id, e instanceof UncertainWriteError ? 'unknown' : 'failed');
    }
    throw e;
  }
}

async function performResponse(
  ctx: ActionContext,
  row: Inbox,
  threadId: string,
  req: PendingRequest,
  response: { decision?: string; answers?: Record<string, string[]> },
): Promise<void> {
  ctx.store.state(row.id, 'dispatching');
  try { await ctx.t3.respond(threadId, req, response, stableId('respond', row.id)); ctx.store.state(row.id, 'done'); }
  catch (e) { ctx.store.state(row.id, e instanceof UncertainWriteError ? 'unknown' : 'failed'); throw e; }
}

function parseOptionIndex(value: unknown): number | undefined {
  return typeof value === 'string' && /^option_\d+$/.test(value) ? Number(value.slice('option_'.length)) : undefined;
}

async function switchNewSessionDraft(
  ctx: ActionContext,
  row: Inbox,
  click: CardClick,
  action: NewSessionSwitchAction,
  allowAllCards = false,
): Promise<void> {
  if (!allowAllCards && click.senderId !== ctx.config.feishu.ownerId) { ctx.store.state(row.id, 'ignored'); return; }
  const draft = loadNewSessionDraft(ctx.store, action.draftId ?? action.draft?.draftId, action.draft);
  const rootId = draft?.rootId ?? action.rootId ?? '';
  const target: Target = { chatId: click.chatId, rootId: rootId || undefined };
  if (!draft) {
    reply(ctx, row, target, '这张操作卡片已过期或失效，请重新触发后再提交。');
    ctx.store.state(row.id, 'ignored'); return;
  }
  if (ctx.store.target(click.chatId, draft.rootId) || ctx.store.binding(stableId('new', draft.draftId))) {
    reply(ctx, row, target, '当前位置已绑定会话，这张卡片已失效。');
    ctx.store.state(row.id, 'done'); return;
  }
  const pickedIndex = parseOptionIndex(click.option);
  if (pickedIndex === undefined) { ctx.store.state(row.id, 'ignored'); return; }
  const { field } = action;
  if (field === 'project') {
    const project = draft.projects[pickedIndex];
    if (!project) { ctx.store.state(row.id, 'ignored'); return; }
    const branches = await loadProjectBranches(ctx, project.id);
    const workspaceMode = defaultWorkspaceModeFor(project, branches);
    // 异步拉取分支后重读最新草稿，避免覆盖期间用户修改的模型、权限或思考强度。
    const latest = loadNewSessionDraft(ctx.store, draft.draftId, draft) ?? draft;
    const prevCanWorktree = latest.branches.length > 0;
    const nextCanWorktree = branches.length > 0;
    const prevWorkspaceNote = latest.projectIndex >= 0 && !prevCanWorktree;
    const nextWorkspaceNote = !nextCanWorktree;
    const nextDraft: NewSessionDraft = { ...latest, projectIndex: pickedIndex, branches, workspaceMode };
    const needsPatch =
      workspaceMode !== latest.workspaceMode ||
      workspaceMode === 'worktree' ||
      nextCanWorktree !== prevCanWorktree ||
      nextWorkspaceNote !== prevWorkspaceNote;
    if (needsPatch) {
      stageNewSessionDraft(ctx, target, nextDraft);
    } else {
      // 可见控件无变化时跳过整卡 PATCH，保留飞书客户端本地下拉状态与首轮输入文本。
      saveNewSessionDraft(ctx.store, nextDraft);
    }
  } else if (field === 'workspace') {
    const workspaceMode: WorkspaceMode = pickedIndex === 1 && draft.branches.length > 0 ? 'worktree' : 'root';
    if (workspaceMode !== draft.workspaceMode) {
      stageNewSessionDraft(ctx, target, { ...draft, workspaceMode });
    }
  } else if (field === 'model') {
    if (!draft.models[pickedIndex]) { ctx.store.state(row.id, 'ignored'); return; }
    saveNewSessionDraft(ctx.store, { ...draft, modelIndex: pickedIndex });
  } else if (field === 'runtimeMode') {
    const picked = RUNTIME_MODE_OPTIONS[pickedIndex];
    if (!picked) { ctx.store.state(row.id, 'ignored'); return; }
    saveNewSessionDraft(ctx.store, { ...draft, runtimeMode: picked.value });
  } else if (field === 'effort') {
    if (pickedIndex < 0 || pickedIndex > draft.efforts.length) { ctx.store.state(row.id, 'ignored'); return; }
    saveNewSessionDraft(ctx.store, { ...draft, effortIndex: pickedIndex });
  }
  ctx.store.state(row.id, 'done');
}

async function createNewSession(
  ctx: ActionContext,
  row: Inbox,
  click: CardClick,
  payload: NewSessionDraft | NewSessionDraftRef,
  allowAllCards = false,
): Promise<void> {
  // Card-driven creation stays owner-only unless open-card mode is enabled.
  if (!allowAllCards && click.senderId !== ctx.config.feishu.ownerId) { ctx.store.state(row.id, 'ignored'); return; }
  const draft = loadNewSessionDraft(ctx.store, payload.draftId, isFullNewSessionDraft(payload) ? payload : undefined);
  if (!draft) {
    reply(ctx, row, { chatId: click.chatId, rootId: payload.rootId || undefined }, '这张操作卡片已过期或失效，请重新触发后再提交。');
    ctx.store.state(row.id, 'ignored'); return;
  }
  const formOption = (name: string) => parseOptionIndex(click.form?.[name]);
  const project = draft.projects[draft.projectIndex];
  const model = draft.models[formOption('model') ?? draft.modelIndex];
  const effortIndex = formOption('effort') ?? draft.effortIndex;
  const effort = effortIndex > 0 ? draft.efforts[effortIndex - 1] : undefined;
  const runtimeModeIndex = formOption('runtimeMode');
  const runtimeMode = (runtimeModeIndex !== undefined ? RUNTIME_MODE_OPTIONS[runtimeModeIndex]?.value : undefined)
    ?? draft.runtimeMode ?? ctx.config.defaults.runtimeMode;
  const rawInput = click.form?.firstInput;
  const firstInput = (typeof rawInput === 'string' ? rawInput : '').trim();
  const rawBranch = click.form?.branch;
  const customBranch = typeof rawBranch === 'string' ? rawBranch.trim() : '';
  let workspaceStrategy: WorkspaceStrategy = { type: 'root' };
  if (draft.workspaceMode === 'worktree' && draft.branches.length > 0) {
    const pickedBranch = draft.branches[formOption('baseRef') ?? 0] ?? draft.branches[0];
    workspaceStrategy = {
      type: 'worktree',
      ...(pickedBranch ? { baseRef: pickedBranch.name, startFromOrigin: pickedBranch.isRemote } : {}),
      ...(customBranch ? { branch: customBranch } : {}),
    };
  }
  if (ctx.store.target(click.chatId, draft.rootId)) {
    // Another card already claimed this group or topic; say so instead of failing silently.
    reply(ctx, row, { chatId: click.chatId, rootId: draft.rootId || undefined }, '当前位置已绑定会话，这张卡片已失效。');
    ctx.store.state(row.id, 'done'); return;
  }
  if (!project || (!firstInput && !draft.quoted)) {
    reply(ctx, row, { chatId: click.chatId, rootId: draft.rootId || undefined }, '请先选择项目并填写首轮输入后再提交。');
    ctx.store.state(row.id, 'ignored'); return;
  }
  const titleSeed = firstInput || (draft.quoted?.text ? draft.quoted.text.split('\n')[0] ?? '' : '') || '引用任务';
  const combinedFirstInput = combineQuotedText(firstInput, draft.quoted);
  // The draft ID keeps every submission of the same card on one thread ID, so
  // resubmitting or retrying a click reconciles instead of duplicating.
  await operation(ctx, row, {
    kind: 'create',
    project: project.id,
    projectName: projectDisplayName(project),
    id: stableId('new', draft.draftId),
    title: sessionTitle(titleSeed),
    firstInput: combinedFirstInput,
    ...(draft.quoted ? { quoted: draft.quoted } : {}),
    provider: model?.instanceId,
    model: model?.slug,
    effort,
    runtimeMode,
    workspaceStrategy,
    draftId: draft.draftId,
    ...(draft.group ? { group: true as const } : {}),
    target: { chatId: click.chatId, rootId: draft.rootId || undefined },
    createdAt: new Date().toISOString(),
  });
}

function formatStatusReply(ctx: ActionContext, binding: Binding, snap: ThreadSnapshot): string {
  const lines: string[] = [`**${snap.thread.title}**`];
  const stateParts = [snap.activeRunId ? '运行中' : '空闲'];
  const queued = snap.queueRuns?.filter(r => r.status === 'queued').length ?? 0;
  const held = snap.heldQueueCount ?? 0;
  if (queued || held) {
    stateParts.push(held ? `排队 ${queued}（暂停 ${held}）` : `排队 ${queued}`);
  }
  const approvals = snap.requests.filter(r => r.kind === 'approval').length;
  const questions = snap.requests.filter(r => r.kind === 'question').length;
  if (approvals || questions) {
    const reqParts = [approvals ? `审批 ${approvals}` : '', questions ? `问答 ${questions}` : ''].filter(Boolean);
    stateParts.push(`待处理 ${reqParts.join(' · ')}`);
  } else {
    stateParts.push('待处理 0');
  }
  const activeSubagents = snap.subagents?.filter(a => a.status === 'pending' || a.status === 'running' || a.status === 'waiting').length ?? 0;
  if (activeSubagents) stateParts.push(`活跃子 Agent ${activeSubagents}`);
  lines.push(`状态：${stateParts.join(' · ')}`);

  const latestAssistant = [...snap.messages].reverse().find(m => m.role === 'assistant');
  const savedMetaRaw = latestAssistant?.runId ? ctx.store.meta(`replyMetadata:${binding.thread_id}:${latestAssistant.runId}`) : undefined;
  const savedMeta = savedMetaRaw ? JSON.parse(savedMetaRaw) as {
    providerLabel?: string; model?: string; effort?: string; context?: string;
    footerLayout?: { context?: { text: string; bar?: { percent: number } } };
  } : undefined;
  const providerLabel = latestAssistant?.providerLabel ?? savedMeta?.providerLabel;
  const modelName = latestAssistant?.model ?? savedMeta?.model;
  const rawEffort = latestAssistant?.effort ?? savedMeta?.effort;
  const effort = rawEffort === 'xhigh' ? 'Extra High' : rawEffort?.replace(/^\w/, c => c.toUpperCase());
  const modelLabel = [providerLabel, modelName].filter(Boolean).join(' · ') || snap.thread.provider;
  if (modelLabel) lines.push(`模型：${modelLabel}${effort ? ` (${effort})` : ''}`);

  const cw = latestAssistant?.contextWindow;
  let ctxLabel: string | undefined;
  if (savedMeta?.footerLayout?.context) {
    const fc = savedMeta.footerLayout.context;
    ctxLabel = fc.bar ? `${fc.text} (${fc.bar.percent}%)` : fc.text;
  } else if (cw?.usedTokens !== undefined && cw?.maxTokens) {
    const pct = Math.max(0, Math.min(100, Math.round(cw.usedTokens * 100 / cw.maxTokens)));
    ctxLabel = `${pct}%`;
  } else if (savedMeta?.context) {
    ctxLabel = savedMeta.context;
  }
  if (ctxLabel) lines.push(`上下文：${ctxLabel}`);
  return lines.join('\n');
}

export async function handleMessage(ctx: ActionContext, row: Inbox, getThreads: () => Promise<ThreadInfo[]>): Promise<void> {
  const m = JSON.parse(row.payload) as Incoming;
  const topicGroup = !m.isPrivate && await ctx.isTopicGroup(m.chatId);
  // A message on a topic group's timeline opens its own topic and arrives
  // without a root; the message itself is that topic's root, so route and
  // bind by it just like an explicit topic reply.
  if (!m.rootId && topicGroup) m.rootId = m.id;
  // 区分「话题内」与「普通群主流引用回复」：飞书仅在真正的话题（回复话题 / 话题群）内携带 thread_id（omt_...）；
  // 普通群主流点「回复（引用）」只带 root_id + parent_id 而无 thread_id，应留在群主流而非误入话题。
  const quoteRootId = !m.isPrivate && m.rootId ? m.rootId : undefined;
  const existingTopic = Boolean(
    quoteRootId && (ctx.store.target(m.chatId, quoteRootId) || ctx.store.managedTopic(m.chatId, quoteRootId)),
  );
  const inTopic = Boolean(quoteRootId && (topicGroup || m.threadId || !m.parentId || existingTopic));
  const effectiveRootId = inTopic ? quoteRootId : undefined;
  const target: Target = { chatId: m.chatId, rootId: effectiveRootId };
  let binding = ctx.store.target(m.chatId, effectiveRootId);
  if (!binding && effectiveRootId) {
    const topic = ctx.store.managedTopic(m.chatId, effectiveRootId);
    if (topic) {
      if (topic.message_id) binding = activateTopic(ctx.store, topic.key, m.chatId, effectiveRootId, ctx.onTopicActivated);
      else if (topic.state !== 'needs-review') { ctx.store.deferInbox(row.id, 3_000); return; }
      if (!binding) {
        if (topic.key.startsWith('subagent-board:')) {
          reply(ctx, row, target, '子任务看板仅同步进度。如需输入或提问，请直接在主会话中发送消息。');
          ctx.store.state(row.id, 'done'); return;
        }
        const readOnly = topic.message_id && topic.key.startsWith('subagent:');
        reply(ctx, row, target, readOnly ? '此子 Agent 的话题仅同步状态，请在 T3 中操作。' : '暂时无法确认该话题的归属，请在 T3 中操作。');
        ctx.store.state(row.id, 'done'); return;
      }
    }
    // Ordinary replies outside bridge-managed topics continue the main conversation.
    binding ??= ctx.store.target(m.chatId);
  }
  if (!m.isPrivate && !m.mentioned) {
    if (!binding || !await ctx.feishu.isOwnerOnlyGroup(m.chatId, m.senderId)) { ctx.log('input.ignored', { messageId: m.id, reason: binding ? 'group-not-owner-only' : 'group-not-bound' }); ctx.store.state(row.id, 'ignored'); return; }
  }
  const text = m.text.trim(), [command, ...args] = text.split(/\s+/);
  // Delegated bots can submit plain prompts in one explicitly allowed group;
  // pairing, commands, binding management and approval callbacks remain human-only.
  if (m.senderType === 'bot' && (!binding || command?.startsWith('/'))) { ctx.store.state(row.id, 'ignored'); return; }
  if (m.senderType !== 'bot' && !m.isPrivate && m.mentioned && !ctx.config.feishu.allowedUsers.includes(m.senderId)) {
    const access = await resolveGroupMemberAccess(ctx, m.chatId, m.senderId);
    if (!access.allowed) {
      if (binding) {
        const cooldownKey = `${m.chatId}:${m.senderId}`;
        const now = Date.now();
        const last = ctx.unauthorizedNoticeAt?.get(cooldownKey) ?? 0;
        if (now - last >= UNAUTHORIZED_NOTICE_COOLDOWN_MS) {
          ctx.unauthorizedNoticeAt?.set(cooldownKey, now);
          const hint = access.reason === 'too-large'
            ? `当前群聊人数（${access.count} 人）已超过自动开放上限（${access.maxMembers} 人），暂无法直接使用。\n请联系管理员在群内发送 \`@机器人 /allow @你\` 授权。`
            : '当前暂未获得本群机器人使用权限。\n请联系管理员在群内发送 `@机器人 /allow @你` 授权，或在私聊中发送 `/open` 开启小群自动开放。';
          reply(ctx, row, target, hint);
        }
      }
      ctx.log('input.ignored', { messageId: m.id, reason: `unauthorized:${access.reason}` });
      ctx.store.state(row.id, 'done');
      return;
    }
    const permitted = !text.startsWith('/') || /^\/notify(?:\s|$)/.test(text) || /^\/help(?:\s+\/?notify)?$/.test(text);
    if (!permitted) { ctx.store.state(row.id, 'ignored'); return; }
  }
  if (command === '/allow') {
    if (m.senderType === 'bot' || m.senderId !== ctx.config.feishu.ownerId || m.isPrivate) { ctx.store.state(row.id, 'ignored'); return; }
    if (text === '/allow' && m.mentioned && m.allowTarget && /^ou_[\w-]+$/.test(m.allowTarget) && m.allowTarget !== m.senderId && !m.resources.length) {
      ctx.store.allowGroupMember(m.chatId, m.allowTarget);
      reply(ctx, row, target, '已授权该成员在本群及其话题中 @ 机器人提交任务，并为自己的排队消息追加引导。');
    } else {
      reply(ctx, row, target, '请在群里发送 `@机器人 /allow @成员`，每次授权一人。');
    }
    ctx.store.state(row.id, 'done'); return;
  }
  if (command === '/open') {
    handleOpenCommand(ctx, row, target, m, args);
    return;
  }
  if (command === '/paired') { reply(ctx, row, target, '已绑定为 T3-feishu 所有者。之后在 Mac 新建的 T3 主会话会自动创建群。发送 /help 查看用法。'); ctx.store.state(row.id, 'done'); return; }
  if (row.submission) {
    const saved = ctx.store.meta(`operation:${row.id}`), op = saved ? JSON.parse(saved) as Mutation : undefined;
    const side = op?.kind === 'side' && op.id === row.thread_id && binding?.thread_id === op.threadId && ctx.store.binding(op.id)?.root_id === op.target.rootId;
    if (!row.thread_id || !binding || (!side && binding.thread_id !== row.thread_id)) { ctx.store.state(row.id, 'ignored'); return; }
    if (side && !allowed(ctx.config, (await ctx.t3.snapshot(binding.thread_id)).thread)) { ctx.store.state(row.id, 'ignored'); return; }
    await dispatch(ctx, row, JSON.parse(row.submission) as Submission); return;
  }
  const pendingOperation = ctx.store.meta(`operation:${row.id}`);
  if (pendingOperation) { await operation(ctx, row, JSON.parse(pendingOperation)); return; }
  if (command === '/help') {
    const notify = args.length === 1 && args[0]!.replace(/^\//, '') === 'notify';
    if (notify) reply(ctx, row, target, NOTIFY_HELP);
    else ctx.store.stage(`reply:${row.id}`, target, await helpMessage(ctx, binding, getThreads));
    ctx.store.state(row.id, 'done'); return;
  }
  if (command === '/notify') {
    const topicScopeRoot = !m.isPrivate
      ? (binding?.root_id || (topicGroup ? effectiveRootId : undefined))
      : undefined;
    const scopeTarget = m.isPrivate ? undefined : { chatId: m.chatId, ...(topicScopeRoot ? { rootId: topicScopeRoot } : {}) };
    handleNotification(ctx, row, target, m, args, scopeTarget);
    return;
  }
  if (command === '/sessions') {
    const list = (await getThreads()).filter(t => allowed(ctx.config, t) && !t.sideChat && !t.parentId).slice(-25);
    reply(ctx, row, target, list.map(t => `${t.title}\n\`${t.id}\``).join('\n\n') || '没有可绑定的会话。'); ctx.store.state(row.id, 'done'); return;
  }
  if (command === '/bind') {
    if (m.senderId !== ctx.config.feishu.ownerId) { ctx.store.state(row.id, 'ignored'); return; }
    const thread = (await getThreads()).find(t => t.id === args[0] && allowed(ctx.config, t));
    if (!thread || ctx.store.binding(thread.id) || ctx.store.target(m.chatId, effectiveRootId)) { reply(ctx, row, target, '会话不存在、不在允许范围或已绑定。'); ctx.store.state(row.id, 'done'); return; }
    ctx.store.bind(thread.id, target, thread.title, new Date().toISOString());
    reply(ctx, row, target, '已绑定。此后输入和回复会双向同步，旧历史不会批量重发。'); ctx.store.state(row.id, 'done'); return;
  }
  if (command === '/new') {
    if (m.senderId !== ctx.config.feishu.ownerId) { ctx.store.state(row.id, 'ignored'); return; }
    if (ctx.store.target(m.chatId, effectiveRootId)) { reply(ctx, row, target, '当前位置已绑定会话，一个群或话题只绑定一个会话。'); ctx.store.state(row.id, 'done'); return; }
    await newSessionCard(ctx, row, target, m, args);
    ctx.store.state(row.id, 'done');
    return;
  }
  if (!binding) {
    if (ctx.config.feishu.allowedUsers.includes(m.senderId)) reply(ctx, row, target,
      '此处还未绑定 T3 会话。发送 /new [首轮输入] 新建会话并绑定此处，或用 /sessions 查看后 /bind <ID> 绑定已有会话。');
    ctx.store.state(row.id, 'done'); return;
  }
  const snap = await ctx.t3.snapshot(binding.thread_id);
  if (!allowedBinding(ctx.config, ctx.store, binding, snap.thread)) { ctx.store.state(row.id, 'ignored'); return; }
  if (command === '/status') { reply(ctx, row, target, formatStatusReply(ctx, binding, snap)); ctx.store.state(row.id, 'done'); return; }
  if (command === '/agents') {
    const all = snap.subagents ?? [];
    if (!all.length) {
      reply(ctx, row, target, '当前会话暂无子任务记录。');
      ctx.store.state(row.id, 'done'); return;
    }
    const sorted = [...all].sort((a, b) => {
      const aLive = finishedSubagentStatuses.has(a.status) ? 1 : 0;
      const bLive = finishedSubagentStatuses.has(b.status) ? 1 : 0;
      if (aLive !== bLive) return aLive - bLive;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const shown = sorted.slice(0, 12);
    await enrichSubagents(ctx, binding, snap, { agents: shown, ignoreCutoff: true });
    ctx.store.stage(`reply:${row.id}`, target, subagentBoardCard(shown, {
      heading: '会话子任务总览',
      totalCount: all.length,
    }));
    ctx.store.state(row.id, 'done'); return;
  }
  if (command === '/stop') {
    if (binding.subagent_parent_id) {
      await operation(ctx, row, { kind: 'stop-subagent', threadId: binding.thread_id }); return;
    }
    if (!snap.activeRunId) { reply(ctx, row, target, '当前没有执行中的轮次。' + heldQueueNote(snap)); ctx.store.state(row.id, 'done'); return; }
    await operation(ctx, row, { kind: 'stop', threadId: binding.thread_id, runId: snap.activeRunId }); return;
  }
  if (command === '/answer') {
    const questionReqs = snap.requests.filter(r => r.kind === 'question');
    const byId = args[0] ? questionReqs.find(r => r.id === args[0]) : undefined;
    const implicit = !byId && questionReqs.length === 1 && args.length > 0 ? questionReqs[0] : undefined;
    const req = byId ?? implicit;
    if (!req) { reply(ctx, row, target, '问题已结束，或请求 ID 不存在。'); ctx.store.state(row.id, 'done'); return; }
    const body = (byId ? args.slice(1) : args).join(' '); let answers: Record<string, string[]>;
    try {
      answers = body.startsWith('{') ? JSON.parse(body) : { [req.questions[0]?.id ?? 'answer']: [body] };
      if (!body || !req.questions.every(q => Array.isArray(answers[q.id]) && answers[q.id]!.every(v => typeof v === 'string'))) throw new Error('Invalid answers');
    }
    catch { reply(ctx, row, target, '请填写全部问题的回答。多个问题使用 JSON，例如 {"问题ID":["回答"]}。'); ctx.store.state(row.id, 'done'); return; }
    await performResponse(ctx, row, binding.thread_id, req, { answers }); return;
  }
  if (command === '/btw' || command === '/side') {
    if (!args.length || m.resources.length) { reply(ctx, row, target, '用法 /btw <问题>，这一入口只接收文字。'); ctx.store.state(row.id, 'done'); return; }
    await sideChat(ctx, row, binding, args.join(' ')); return;
  }
  let attachments: Attachment[];
  try {
    attachments = await uploadIncomingResources(ctx, row, m, binding.thread_id);
  } catch (e) {
    if (e instanceof Error && /exceeds the (?:size|supported size)/i.test(e.message)) {
      const limitMb = Math.round((ctx.config.maxAttachmentBytes / (1024 * 1024)) * 10) / 10;
      reply(ctx, row, target, `附件为空或超过大小限制（单文件上限 ${limitMb} MB，图片上限 10 MB），请检查后重新发送。`);
      ctx.store.state(row.id, 'failed');
      return;
    }
    throw e;
  }
  const quoteId = m.parentId && (!binding.root_id || m.parentId !== binding.root_id) ? m.parentId : undefined;
  const quoteAlreadyInContext = Boolean(quoteId && ctx.store.hasContextMessage(binding.thread_id, quoteId));
  const shouldReadQuote = Boolean(quoteId && !quoteAlreadyInContext && ctx.feishu.readMessage);
  const quoted = shouldReadQuote ? await ctx.feishu.readMessage!(quoteId!, m.chatId).catch(() => undefined) : undefined;
  const quotedAttachments = await uploadQuotedResources(ctx, quoted, binding.thread_id);
  const combinedText = combineQuotedText(text, quoted) || '请查看附件。';
  const submission: Submission = {
    commandId: stableId('command', row.id),
    messageId: stableId('message', row.id),
    text: combinedText,
    attachments: [...quotedAttachments, ...attachments],
  };
  ctx.store.transaction(() => {
    ctx.store.prepare(row.id, binding.thread_id, submission);
    ctx.store.recordContextMessage(binding.thread_id, m.id);
    if (quoted) ctx.store.recordContextMessage(binding.thread_id, quoted.messageId);
  });
  await dispatch(ctx, { ...row, thread_id: binding.thread_id }, submission);
}

export async function handleClick(ctx: ActionContext, row: Inbox): Promise<void> {
  // A card-driven create that already bound its thread retries only the send.
  if (row.submission) { await dispatch(ctx, row, JSON.parse(row.submission) as Submission); return; }
  const pendingOperation = ctx.store.meta(`operation:${row.id}`);
  if (pendingOperation) { await operation(ctx, row, JSON.parse(pendingOperation)); return; }
  const click = JSON.parse(row.payload) as CardClick, a = ctx.store.getAction(click.token);
  if (!a || a.chat_id !== click.chatId || Date.parse(a.expires_at) < Date.now()) {
    if (!a || a.chat_id === click.chatId) {
      let rootId: string | undefined;
      if (a) {
        const binding = a.thread_id ? ctx.store.binding(a.thread_id) : undefined;
        rootId = binding?.root_id || undefined;
        if (!rootId) {
          try {
            const parsed = JSON.parse(a.payload) as {
              new?: { rootId?: string };
              newSwitch?: { rootId?: string; draft?: { rootId?: string } };
            };
            rootId = parsed.new?.rootId || parsed.newSwitch?.rootId || parsed.newSwitch?.draft?.rootId || undefined;
          } catch { /* ignore */ }
        }
      }
      ctx.store.stage(`expired-action:${click.messageId}`, { chatId: click.chatId, rootId }, card('T3 飞书', '这张操作卡片已过期或失效，请重新触发后再提交。'));
    }
    ctx.store.state(row.id, 'ignored'); return;
  }
  const action = JSON.parse(a.payload) as {
    decision?: string;
    question?: boolean;
    queue?: QueueAction;
    new?: NewSessionDraft | NewSessionDraftRef;
    newSwitch?: NewSessionSwitchAction;
  };
  const access = await resolveGroupMemberAccess(ctx, click.chatId, click.senderId);
  if (!access.allowed) { ctx.store.state(row.id, 'ignored'); return; }
  const openCardsMode = access.openCards && ctx.store.groupOpenPolicy().enabled;
  if (!access.openCards && action.queue?.kind !== 'steer') { ctx.store.state(row.id, 'ignored'); return; }
  if (action.newSwitch) { await switchNewSessionDraft(ctx, row, click, action.newSwitch, openCardsMode); return; }
  if (action.new) { await createNewSession(ctx, row, click, action.new, openCardsMode); return; }
  if (!action.queue && ctx.store.deliveredId(`request:${a.thread_id}:${a.request_id}`) !== click.messageId) {
    ctx.store.state(row.id, 'ignored'); return;
  }
  const snap = await ctx.t3.snapshot(a.thread_id), req = snap.requests.find(r => r.id === a.request_id);
  const binding = ctx.store.binding(a.thread_id);
  if (!binding || binding.chat_id !== click.chatId || !allowedBinding(ctx.config, ctx.store, binding, snap.thread)) { ctx.store.state(row.id, 'ignored'); return; }
  if (action.queue) {
    const run = snap.queueRuns?.find(value => value.id === a.request_id);
    const origin = run && ctx.queue.origin(binding, run.userMessageId);
    if (!run || !origin || ctx.queue.deliveredCardId(a.thread_id, run) !== click.messageId ||
      (!openCardsMode && click.senderId !== origin.senderId && click.senderId !== ctx.config.feishu.ownerId)) {
      ctx.store.state(row.id, 'ignored'); return;
    }
    const wanted = action.queue;
    const available = queueActions(snap, run, origin).some(({ action }) =>
      action.kind === wanted.kind && (action.kind !== 'steer' || wanted.kind === 'steer' && action.targetRunId === wanted.targetRunId));
    if (!available) { ctx.store.state(row.id, 'done'); return; }
    ctx.store.state(row.id, 'dispatching');
    try {
      await ctx.t3.queueAction(a.thread_id, run.id, wanted, stableId('queue-action', row.id));
      ctx.store.state(row.id, 'done');
    } catch (error) { ctx.store.state(row.id, error instanceof UncertainWriteError ? 'unknown' : 'failed'); throw error; }
    return;
  }
  if (!req) { ctx.store.state(row.id, 'done'); return; }
  if (action.decision) { if (!req.decisions.includes(action.decision)) { ctx.store.state(row.id, 'ignored'); return; } await performResponse(ctx, row, a.thread_id, req, { decision: action.decision }); }
  else if (action.question) {
    const invalidQuestion = () => {
      reply(ctx, row, { chatId: click.chatId, rootId: binding.root_id || undefined }, '请完整填写所有问题的有效选项或内容后再提交。');
      ctx.store.state(row.id, 'ignored');
    };
    const answers: Record<string, string[]> = {};
    for (let i = 0; i < req.questions.length; i++) {
      const q = req.questions[i]!, value = click.form?.[`q${i}`];
      if (q.options.length) {
        const selected = q.multiple ? value : [value];
        if (!Array.isArray(selected) || !selected.length || !selected.every(v => typeof v === 'string')) { invalidQuestion(); return; }
        const labels = selected.map(v => q.options.find((_, index) => v === `option_${index}`));
        if (labels.some(label => label === undefined)) { invalidQuestion(); return; }
        // Keep option labels intact, including commas; T3 maps them to native option values.
        answers[q.id] = [...new Set(labels as string[])];
      } else {
        if (typeof value !== 'string' || !value.trim()) { invalidQuestion(); return; }
        answers[q.id] = [value];
      }
    }
    await performResponse(ctx, row, a.thread_id, req, { answers });
  }
}
