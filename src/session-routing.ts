import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { Config } from './config.js';
import { Store, stableId, type Binding } from './store.js';
import { card, errorCode, errorFields, finishedSubagentStatuses, subagentBoardCard, subagentCard } from './cards.js';
import { FeishuRateLimitError, UncertainWriteError, type FeishuPort, type Json, type Subagent, type SubagentActivity, type T3Port, type Target, type ThreadInfo, type ThreadSnapshot } from './types.js';

export function managedGroupName(thread: ThreadInfo): string {
  const title = thread.title.trim().replace(/^(?:(?:📌\s*)?🤖\s*)+/u, '') || 'T3 会话';
  return `${thread.settled ? '' : '📌 '}🤖 ${title}`;
}

export type TopicRoute = {
  threadId: string;
  parentId: string;
  title: string;
  cutoff: string;
  rootInputId?: string;
};

export const desktopSideKey = (threadId: string) => `desktop-side:${threadId}`;
export const managedTopicKey = (key: string) => key.startsWith('subagent:') || key.startsWith('desktop-side:');

const MAX_BOARD_AGENTS = 8;

// 只读子任务的看板批次：按轮次（runId）和单卡上限（8 个）聚合在所属会话的看板卡里，
// 最多保留最近 30 个批次，新轮次自动开启新卡片置底展示。
type SubagentBoard = { boardId: string; agentIds: string[]; active: boolean; runId?: string; part?: number };

const parseSubagentBoards = (raw: string | undefined): SubagentBoard[] => {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is SubagentBoard =>
      !!entry && typeof entry === 'object' && typeof (entry as Json).boardId === 'string' &&
      Array.isArray((entry as Json).agentIds) && typeof (entry as Json).active === 'boolean' &&
      ((entry as Json).runId === undefined || typeof (entry as Json).runId === 'string') &&
      ((entry as Json).part === undefined || typeof (entry as Json).part === 'number')) : [];
  } catch { return []; }
};

export interface SessionRoutingContext {
  config: Config;
  store: Store;
  t3: T3Port;
  feishu: FeishuPort;
  log: (event: string, detail?: Record<string, unknown>) => void;
  onTopicActivated: (threadId: string) => void;
}

export function allowed(config: Config, thread: ThreadInfo): boolean {
  const d = config.discovery;
  if (thread.archived) return false;
  if (d.projectIds.length && !d.projectIds.includes(thread.projectId)) return false;
  if (d.providers.length && !d.providers.some(p => thread.provider === p || thread.provider.startsWith(`${p}:`))) return false;
  if (d.roots.length) {
    try {
      const cwd = realpathSync(thread.cwd);
      if (!d.roots.some(root => {
        const r = relative(realpathSync(root), cwd);
        return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r));
      })) return false;
    } catch { return false; }
  }
  return true;
}

export function topicRoute(store: Store, key: string): TopicRoute | undefined {
  const raw = store.meta(`route:${key}`);
  return raw ? JSON.parse(raw) as TopicRoute : undefined;
}

export function recordSideChatRoute(store: Store, route: TopicRoute): void {
  store.setMeta(`route:${desktopSideKey(route.threadId)}`, JSON.stringify(route));
}

export function parentBindingId(store: Store, binding: Binding): string | undefined {
  if (binding.subagent_parent_id) return binding.subagent_parent_id;
  return binding.root_id ? topicRoute(store, desktopSideKey(binding.thread_id))?.parentId : undefined;
}

export function allowedBinding(config: Config, store: Store, binding: Binding, thread: ThreadInfo): boolean {
  if (!allowed(config, thread)) return false;
  const subagentParent = binding.subagent_parent_id;
  if (subagentParent) return thread.subagentParentId === subagentParent && store.binding(subagentParent)?.chat_id === binding.chat_id;
  const side = binding.root_id ? topicRoute(store, desktopSideKey(binding.thread_id)) : undefined;
  return !side || thread.sideChat && thread.parentId === side.parentId && store.binding(side.parentId)?.chat_id === binding.chat_id;
}

export function activateTopic(
  store: Store,
  key: string,
  chatId: string,
  rootId: string,
  onTopicActivated: (threadId: string) => void,
): Binding | undefined {
  const route = topicRoute(store, key);
  if (!route || store.binding(route.parentId)?.chat_id !== chatId) return;
  const subagentParent = key.startsWith('subagent:') ? route.parentId : null;
  const prior = store.binding(route.threadId);
  if (prior) return prior.chat_id === chatId && prior.root_id === rootId && prior.subagent_parent_id === subagentParent ? prior : undefined;
  if (store.target(chatId, rootId)) return;
  store.bind(route.threadId, { chatId, rootId }, route.title, route.cutoff, subagentParent ?? undefined);
  onTopicActivated(route.threadId);
  return store.binding(route.threadId);
}

export type ManagedGroupResult = {
  chatId: string;
  reusedOrUncertain: boolean;
};

export async function ensureManagedGroup(
  ctx: Pick<SessionRoutingContext, 'config' | 'store' | 'feishu'>,
  threadId: string,
  groupName: string,
  options: { rateLimitAsUncertain?: boolean } = {},
): Promise<ManagedGroupResult | undefined> {
  const group = ctx.store.group(threadId);
  if (group.chat_id) return { chatId: group.chat_id, reusedOrUncertain: true };
  // Platform group creation has a bounded idempotency window. Never blindly recreate an old unknown group.
  if (group.state === 'needs-review' || group.state === 'dismissed') return undefined;
  if (group.state === 'unknown' && Date.now() - Date.parse(group.created_at) > 50 * 60000) {
    ctx.store.groupState(threadId, 'needs-review');
    return undefined;
  }
  const reusedOrUncertain = group.state === 'unknown';
  ctx.store.groupState(threadId, 'creating');
  try {
    const chatId = await ctx.feishu.createGroup(ctx.config.feishu.ownerId, groupName, group.nonce);
    ctx.store.groupState(threadId, 'created', chatId);
    return { chatId, reusedOrUncertain };
  } catch (e) {
    ctx.store.groupState(threadId, 'unknown');
    if (options.rateLimitAsUncertain && e instanceof FeishuRateLimitError) {
      throw new UncertainWriteError(e.message);
    }
    throw e;
  }
}

export async function discoverDesktopSides(ctx: SessionRoutingContext, threads: ThreadInfo[]): Promise<void> {
  const since = ctx.store.meta('desktopSideTopicsSince')!;
  for (const child of threads) {
    if (!child.sideChat || !child.parentId || child.parentId === child.id || child.createdAt < since ||
      ctx.store.binding(child.id) || ctx.store.meta(`feishuSideOrigin:${child.id}`)) continue;
    const parent = ctx.store.binding(child.parentId);
    if (!parent || child.createdAt < parent.cutoff || !allowed(ctx.config, child)) continue;
    const key = desktopSideKey(child.id);
    const delivered = ctx.store.deliveredId(key);
    if (delivered) { activateTopic(ctx.store, key, parent.chat_id, delivered, ctx.onTopicActivated); continue; }
    if (ctx.store.hasOutbox(key)) continue;
    try {
      const snap = await ctx.t3.snapshot(child.id);
      if (!snap.thread.sideChat || snap.thread.parentId !== parent.thread_id || !allowed(ctx.config, snap.thread)) continue;
      const input = snap.messages.find(message => message.role === 'user' && message.createdAt >= child.createdAt);
      if (!input) continue;
      const body = input.text.trim();
      const inRoot = Boolean(body && body.length <= 1200);
      recordSideChatRoute(ctx.store, {
        threadId: child.id, parentId: parent.thread_id, title: child.title, cutoff: child.createdAt,
        rootInputId: inRoot ? input.id : undefined,
      });
      ctx.store.stage(key, { chatId: parent.chat_id }, card('T3 侧聊', inRoot ? body : child.title.slice(0, 200) || '在此话题继续侧聊。'));
    } catch (e) { ctx.log('side.discovery.deferred', { kind: errorCode(e) }); }
  }
}

export async function discover(ctx: SessionRoutingContext, threads: ThreadInfo[]): Promise<void> {
  const since = ctx.store.meta('discoverySince')!;
  for (const thread of threads) {
    if (!allowed(ctx.config, thread) || thread.parentId || thread.sideChat || thread.createdAt < since || ctx.store.binding(thread.id)) continue;
    if (Number(ctx.store.meta(`discoverRetry:${thread.id}`) ?? 0) > Date.now()) continue;
    try {
      const snap = await ctx.t3.snapshot(thread.id);
      if (!snap.messages.some(m => m.role === 'user') && !snap.cotRuns?.length) continue;
      const name = managedGroupName(snap.thread);
      const ensured = await ensureManagedGroup(ctx, thread.id, name);
      if (!ensured) continue;
      const earliestMessage = snap.messages.map(m => m.createdAt).filter(Boolean).sort()[0];
      const cutoff = earliestMessage && earliestMessage < thread.createdAt ? earliestMessage : thread.createdAt;
      ctx.store.bind(thread.id, { chatId: ensured.chatId }, ensured.reusedOrUncertain ? snap.thread.title : name, cutoff);
    } catch (e) {
      ctx.store.setMeta(`discoverRetry:${thread.id}`, String(Date.now() + 30000));
      ctx.log('discovery.thread.deferred', errorFields(e));
    }
  }
}

function parseBoardCache(raw?: string): Map<string, Subagent> {
  if (!raw) return new Map();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Map();
    const map = new Map<string, Subagent>();
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof (item as Subagent).id === 'string') {
        map.set((item as Subagent).id, item as Subagent);
      }
    }
    return map;
  } catch { return new Map(); }
}

function settledActivityKey(agent: Subagent): string {
  return `subagent-act:${stableId(agent.id, agent.updatedAt)}`;
}

export async function enrichSubagents(
  ctx: Pick<SessionRoutingContext, 't3' | 'store'>,
  binding: Binding,
  snapshot: ThreadSnapshot,
  options?: { agents?: Subagent[]; ignoreCutoff?: boolean },
): Promise<void> {
  const fetchActivity = ctx.t3.subagentActivity?.bind(ctx.t3);
  const pool = options?.agents ?? snapshot.subagents;
  if (!fetchActivity || !pool?.length) return;
  const since = ctx.store.meta('subagentTopicsSince') ?? '';
  const boards = options?.agents ? [] : parseSubagentBoards(ctx.store.meta(`subagentBoards:${binding.thread_id}`));
  const boardAgentIds = new Set(boards.flatMap(board => board.agentIds));
  const targets: Subagent[] = [];

  for (const agent of pool) {
    if (!agent.readonlyThreadId) continue;
    const finished = finishedSubagentStatuses.has(agent.status);
    if (!options?.ignoreCutoff) {
      const cutoff = agent.startedAt ?? agent.updatedAt;
      const inBoard = boardAgentIds.has(agent.id);
      if (!inBoard && (cutoff < binding.cutoff || (finished && (agent.completedAt ?? agent.updatedAt) < since))) continue;
    }
    if (!finished) {
      targets.push(agent);
      continue;
    }
    // 终态子任务优先复用 SQLite 持久化缓存，彻底消除进程重启风暴与内存 LRU 抖动。
    const cacheKey = settledActivityKey(agent);
    const saved = ctx.store.attachment(cacheKey);
    if (saved) {
      try {
        const cached = JSON.parse(saved) as SubagentActivity | null;
        if (cached) {
          if (cached.stepCount > 0) agent.stepCount = cached.stepCount;
          if (cached.currentAction) agent.activity = cached.currentAction;
          if (!agent.detail && cached.latestReply) agent.detail = cached.latestReply;
        }
        continue;
      } catch { /* fall through to refresh */ }
    }
    if (!agent.detail) targets.push(agent);
  }
  if (!targets.length) return;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const agent = targets[cursor++]!;
      const settled = finishedSubagentStatuses.has(agent.status);
      const activity = await fetchActivity(agent.readonlyThreadId!, { settled, revision: agent.updatedAt }).catch(() => undefined);
      if (settled) {
        ctx.store.cacheAttachment(settledActivityKey(agent), activity ?? null);
      }
      if (!activity) continue;
      if (activity.stepCount > 0) agent.stepCount = activity.stepCount;
      if (activity.currentAction) agent.activity = activity.currentAction;
      if (settled && !agent.detail && activity.latestReply) {
        agent.detail = activity.latestReply;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()));
}

export function syncSubagents(
  ctx: Pick<SessionRoutingContext, 'store' | 'onTopicActivated'>,
  binding: Binding,
  snapshot: ThreadSnapshot,
): void {
  const since = ctx.store.meta('subagentTopicsSince')!;
  const target: Target = { chatId: binding.chat_id, rootId: binding.root_id || undefined };
  const topicOrigin = binding.root_id
    ? (() => {
        const kind = binding.subagent_parent_id ? '子任务' : parentBindingId(ctx.store, binding) ? '侧聊' : '话题';
        const label = binding.title.replace(/\s+/gu, ' ').trim();
        const chars = Array.from(label);
        const short = chars.length > 24 ? `${chars.slice(0, 23).join('')}…` : label;
        return short ? `${kind}「${short}」` : kind;
      })()
    : undefined;
  const rawBoards = ctx.store.meta(`subagentBoards:${binding.thread_id}`);
  const boards = parseSubagentBoards(rawBoards);
  const agents = new Map((snapshot.subagents ?? []).map(agent => [agent.id, agent]));
  const involved = new Set<string>();
  const fresh: Subagent[] = [];
  for (const agent of snapshot.subagents ?? []) {
    const cutoff = agent.startedAt ?? agent.updatedAt;
    const key = `subagent:${stableId(binding.thread_id, agent.childThreadId ?? agent.id)}`;
    const delivered = ctx.store.deliveredId(key);
    const live = !finishedSubagentStatuses.has(agent.status);
    const existingBoard = boards.find(entry => entry.agentIds.includes(agent.id));
    if (!delivered && !existingBoard && (cutoff < binding.cutoff || !live && (agent.completedAt ?? agent.updatedAt) < since)) continue;
    const child = agent.childThreadId && ctx.store.binding(agent.childThreadId);
    const interactive = Boolean(agent.childThreadId && (!child ||
      child.chat_id === binding.chat_id && child.root_id === delivered && child.subagent_parent_id === binding.thread_id));
    if (interactive) {
      ctx.store.setMeta(`route:${key}`, JSON.stringify({
        threadId: agent.childThreadId!, parentId: binding.thread_id, title: agent.title, cutoff,
      } satisfies TopicRoute));
      if (delivered) activateTopic(ctx.store, key, binding.chat_id, delivered, ctx.onTopicActivated);
      // A topic root must be a standalone group message, including for
      // delegated agents launched from an existing Feishu topic.
      ctx.store.stage(key, { chatId: binding.chat_id }, subagentCard(agent, interactive, topicOrigin));
      continue;
    }
    if (delivered) {
      // 升级前已发出的独立只读卡继续原地更新，避免更换卡片位置。
      ctx.store.stage(key, target, subagentCard(agent, false));
      continue;
    }
    if (existingBoard) involved.add(existingBoard.boardId);
    else fresh.push(agent);
  }
  const boardCaches = new Map<string, Map<string, Subagent>>();
  const getBoardCache = (boardId: string): Map<string, Subagent> => {
    let cache = boardCaches.get(boardId);
    if (!cache) {
      cache = parseBoardCache(ctx.store.meta(`subagentBoardItems:${boardId}`));
      boardCaches.set(boardId, cache);
    }
    return cache;
  };
  const render = (board: SubagentBoard): Subagent[] => {
    const cache = getBoardCache(board.boardId);
    return board.agentIds
      .map(id => agents.get(id) ?? cache.get(id))
      .filter((agent): agent is Subagent => Boolean(agent));
  };
  const evictOldBoards = (): void => {
    if (boards.length < 30) return;
    const removed = boards.splice(0, boards.length - 29);
    for (const old of removed) {
      ctx.store.db.prepare('DELETE FROM meta WHERE key=?').run(`subagentBoardItems:${old.boardId}`);
    }
  };
  // 先刷新本轮匹配到的批次活跃标记，避免刚在本轮全部结束的批次吸收下一轮的新子任务。
  for (const board of boards) {
    if (!involved.has(board.boardId)) continue;
    const rendered = render(board);
    if (rendered.length) board.active = rendered.some(agent => !finishedSubagentStatuses.has(agent.status));
  }
  for (const agent of fresh) {
    let board: SubagentBoard | undefined;
    if (agent.runId) {
      board = boards.findLast(entry => entry.runId === agent.runId && entry.agentIds.length < MAX_BOARD_AGENTS);
      if (!board) {
        let part = boards.reduce((max, entry) => entry.runId === agent.runId ? Math.max(max, entry.part ?? 1) : max, 0) + 1;
        let boardId = stableId('subagent-board', binding.thread_id, agent.runId, String(part));
        while (boards.some(entry => entry.boardId === boardId) || ctx.store.hasOutbox(`subagent-board:${boardId}`)) {
          part++;
          boardId = stableId('subagent-board', binding.thread_id, agent.runId, String(part));
        }
        evictOldBoards();
        board = { boardId, runId: agent.runId, part, agentIds: [], active: true };
        boards.push(board);
      }
    } else {
      board = boards.findLast(entry => entry.active && !entry.runId && entry.agentIds.length < MAX_BOARD_AGENTS);
      if (!board) {
        evictOldBoards();
        let boardId = stableId('subagent-board', binding.thread_id, snapshot.activeRunId ?? agent.id,
          agent.startedAt ?? agent.updatedAt);
        let salt = 0;
        while (boards.some(entry => entry.boardId === boardId) || ctx.store.hasOutbox(`subagent-board:${boardId}`)) {
          boardId = stableId('subagent-board', boardId, agent.id, String(++salt));
        }
        board = { boardId, agentIds: [], active: true };
        boards.push(board);
      }
    }
    board.agentIds.push(agent.id);
    involved.add(board.boardId);
  }
  for (const board of boards) {
    if (!involved.has(board.boardId)) continue;
    const rendered = render(board);
    if (!rendered.length) continue;
    board.active = rendered.some(agent => !finishedSubagentStatuses.has(agent.status));
    const encodedItems = JSON.stringify(rendered);
    if (encodedItems !== ctx.store.meta(`subagentBoardItems:${board.boardId}`)) {
      ctx.store.setMeta(`subagentBoardItems:${board.boardId}`, encodedItems);
    }
    ctx.store.stage(`subagent-board:${board.boardId}`, target, subagentBoardCard(rendered, { part: board.part }));
  }
  const serialized = JSON.stringify(boards);
  if (serialized !== (rawBoards ?? '[]')) ctx.store.setMeta(`subagentBoards:${binding.thread_id}`, serialized);
}
