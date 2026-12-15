import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { Config } from './config.js';
import { Store, stableId, type Binding } from './store.js';
import { card, errorCode, errorFields, finishedSubagentStatuses, subagentBoardCard, subagentCard } from './cards.js';
import { FeishuRateLimitError, UncertainWriteError, type FeishuPort, type Json, type Subagent, type T3Port, type ThreadInfo, type ThreadSnapshot } from './types.js';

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

// 只读子任务的看板批次：同一轮并行派发的子任务聚合在主群的一张卡片里，
// 最多保留最近 20 个批次，已全部结束的批次不再吸收新派发的子任务。
type SubagentBoard = { boardId: string; agentIds: string[]; active: boolean };

const parseSubagentBoards = (raw: string | undefined): SubagentBoard[] => {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is SubagentBoard =>
      !!entry && typeof entry === 'object' && typeof (entry as Json).boardId === 'string' &&
      Array.isArray((entry as Json).agentIds) && typeof (entry as Json).active === 'boolean') : [];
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
  if (group.state === 'needs-review') return undefined;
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
    if (ctx.store.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(key)) continue;
    try {
      const snap = await ctx.t3.snapshot(child.id);
      if (!snap.thread.sideChat || snap.thread.parentId !== parent.thread_id || !allowed(ctx.config, snap.thread)) continue;
      const input = snap.messages.find(message => message.role === 'user' && message.createdAt >= child.createdAt);
      if (!input) continue;
      const body = input.text.trim();
      const inRoot = Boolean(body && body.length <= 1200);
      ctx.store.setMeta(`route:${key}`, JSON.stringify({
        threadId: child.id, parentId: parent.thread_id, title: child.title, cutoff: child.createdAt,
        rootInputId: inRoot ? input.id : undefined,
      } satisfies TopicRoute));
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
      ctx.store.bind(thread.id, { chatId: ensured.chatId }, ensured.reusedOrUncertain ? snap.thread.title : name, thread.createdAt);
    } catch (e) {
      ctx.store.setMeta(`discoverRetry:${thread.id}`, String(Date.now() + 30000));
      ctx.log('discovery.thread.deferred', errorFields(e));
    }
  }
}

export function syncSubagents(
  ctx: Pick<SessionRoutingContext, 'store' | 'onTopicActivated'>,
  binding: Binding,
  snapshot: ThreadSnapshot,
): void {
  const since = ctx.store.meta('subagentTopicsSince')!;
  const rawBoards = ctx.store.meta(`subagentBoards:${binding.thread_id}`);
  const boards = parseSubagentBoards(rawBoards);
  const agents = new Map((snapshot.subagents ?? []).map(agent => [agent.id, agent]));
  const involved = new Set<string>();
  const fresh: Subagent[] = [];
  for (const agent of snapshot.subagents ?? []) {
    const cutoff = agent.startedAt ?? agent.updatedAt;
    const key = `subagent:${stableId(binding.thread_id, agent.childThreadId ?? agent.id)}`;
    const delivered = ctx.store.deliveredId(key);
    const live = agent.status === 'pending' || agent.status === 'running' || agent.status === 'waiting';
    if (!delivered && (cutoff < binding.cutoff || !live && (agent.completedAt ?? agent.updatedAt) < since)) continue;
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
      ctx.store.stage(key, { chatId: binding.chat_id }, subagentCard(agent, interactive));
      continue;
    }
    if (delivered) {
      // 升级前已发出的独立只读卡继续原地更新，避免更换卡片位置。
      ctx.store.stage(key, { chatId: binding.chat_id }, subagentCard(agent, false));
      continue;
    }
    const board = boards.find(entry => entry.agentIds.includes(agent.id));
    if (board) involved.add(board.boardId);
    else fresh.push(agent);
  }
  const render = (board: SubagentBoard): Subagent[] => board.agentIds
    .map(id => agents.get(id)).filter((agent): agent is Subagent => Boolean(agent));
  // 先刷新本轮匹配到的批次活跃标记，避免刚在本轮全部结束的批次吸收下一轮的新子任务。
  for (const board of boards) {
    if (!involved.has(board.boardId)) continue;
    const rendered = render(board);
    if (rendered.length) board.active = rendered.some(agent => !finishedSubagentStatuses.has(agent.status));
  }
  if (fresh.length) {
    const first = fresh[0]!;
    let board = boards.findLast(entry => entry.active);
    if (!board) {
      if (boards.length >= 20) boards.splice(0, boards.length - 19);
      board = {
        boardId: stableId('subagent-board', binding.thread_id, snapshot.activeRunId ?? first.id,
          first.startedAt ?? first.updatedAt),
        agentIds: [],
        active: false,
      };
      boards.push(board);
    }
    board.agentIds.push(...fresh.map(agent => agent.id));
    involved.add(board.boardId);
  }
  for (const board of boards) {
    if (!involved.has(board.boardId)) continue;
    const rendered = render(board);
    if (!rendered.length) continue;
    board.active = rendered.some(agent => !finishedSubagentStatuses.has(agent.status));
    ctx.store.stage(`subagent-board:${board.boardId}`, { chatId: binding.chat_id }, subagentBoardCard(rendered));
  }
  const serialized = JSON.stringify(boards);
  if (serialized !== (rawBoards ?? '[]')) ctx.store.setMeta(`subagentBoards:${binding.thread_id}`, serialized);
}
