export type Json = Record<string, unknown>;
export interface Target { chatId: string; rootId?: string }
export interface Resource { kind: 'image' | 'file'; key: string; name: string }
export interface Incoming {
  id: string; appId: string; senderId: string; chatId: string; rootId?: string; parentId?: string; threadId?: string;
  isPrivate: boolean; mentioned: boolean; text: string; resources: Resource[];
  senderType?: 'user' | 'bot';
  allowTarget?: string;
}
export interface QuotedMessage {
  messageId: string;
  msgType: string;
  text: string;
  resources: Resource[];
}
export interface CardClick {
  id: string; appId: string; senderId: string; chatId: string; messageId: string;
  token: string; form?: Json; option?: string;
}
export interface PlatformMessage { type: 'interactive' | 'text' | 'image' | 'file'; content: string }
export interface CotMessage { messageId: string; cotId: string }
export interface CotEvent { event_type: string; content: string; timestamp: number }
export class CotRejectedError extends Error {}
export class RetryableCotError extends Error {}
export interface CotItem {
  id: string; kind: 'reasoning' | 'tool'; text?: string; title?: string;
  messageId?: string; detailOmitted?: true;
  input?: string; output?: string; exitCode?: number;
  status?: 'inProgress' | 'completed' | 'failed' | 'declined' | 'unknown';
  complete?: boolean; timestamp: number;
}
export interface CotDocument {
  threadId: string; runId: string; userMessageId?: string; handoffMessageId?:string;
  // The Feishu input that most recently steered this run; a change splits the stream.
  steerMessageId?: string; createdAt: string;
  status: 'inProgress' | 'completed' | 'failed' | 'interrupted'; items: CotItem[];
}
export interface FeishuPort {
  start(onMessage: (message: Incoming) => Promise<void>, onClick: (click: CardClick) => Promise<boolean | void>): Promise<void>;
  close(): Promise<void>;
  botId(): Promise<string>;
  createGroup(ownerId: string, title: string, uuid: string): Promise<string>;
  renameGroup(chatId: string, title: string): Promise<void>;
  send(target: Target, message: PlatformMessage, uuid: string): Promise<string>;
  sendDirect?(openId: string, message: PlatformMessage, uuid: string): Promise<string>;
  update(messageId: string, message: PlatformMessage): Promise<void>;
  addReaction(messageId: string, emoji: string): Promise<string>;
  deleteReaction(messageId: string, reactionId: string): Promise<void>;
  findReaction(messageId: string, emoji: string): Promise<string | undefined>;
  download(messageId: string, resource: Resource, maxBytes: number): Promise<Uint8Array>;
  readMessage?(messageId: string, chatId: string): Promise<QuotedMessage | undefined>;
  upload(kind: 'image' | 'file', bytes: Uint8Array, name: string): Promise<string>;
  isOwnerOnlyGroup(chatId: string, senderId: string): Promise<boolean>;
  isTopicGroup(chatId: string): Promise<boolean>;
  readGroupUserCount?(chatId: string): Promise<number | undefined>;
  createCot(target: Target, origin?: string): Promise<CotMessage>;
  appendCot(message: CotMessage, events: CotEvent[]): Promise<void>;
  completeCot(message: CotMessage, reason: 'done' | 'error'): Promise<void>;
}
export interface Attachment {
  id: string; name: string; mimeType: string; sizeBytes: number;
  // The server-authored attachment reference, passed back without inventing IDs.
  reference: Json;
}
export interface ThreadInfo {
  id: string; projectId: string; title: string; createdAt: string; cwd: string;
  provider: string; parentId?: string; sideChat: boolean; archived: boolean;
  subagentParentId?: string;
  settled?: boolean;
}
export interface RenderedVisual {
  id: string;
  title: string;
  pngPath?: string;
  imageBase64?: string;
  imageMimeType?: string;
  htmlAttachmentId?: string;
  width?: number;
  height?: number;
}
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
}
export interface TurnMetrics {
  turnId?: string;
  turnUsage?: TokenUsage;
  ttftMs?: number;
  tokensPerSec?: number;
  durationMs?: number;
}
export interface QuotaWindow {
  label: string;
  remainingPercent: number;
  resetsAt?: string;
}
export interface ChatMessage {
  id: string; role: 'user' | 'assistant'; text: string; createdAt: string;
  runId?: string; complete: boolean; attachments: Attachment[];
  renderedVisuals?: RenderedVisual[];
  sideChatHandoff?:true;
  inputSource?: 'scheduled' | 'webhook';
  replyPlacement?:'answer'|'boundary-answer'|'progress'|'pending';
  providerLabel?: string;
  model?: string;
  effort?: string;
  contextWindow?: { usedTokens?: number; maxTokens?: number };
  turnMetrics?: TurnMetrics;
  usageLimits?: QuotaWindow[];
}
export interface Reasoning { id: string; runId?: string; text: string; createdAt: string; complete: boolean; detailOmitted?: true }
export interface Question {
  id: string; text: string; options: string[]; multiple: boolean;
  placeholder?: string; initialIndex?: number; defaultValue?: string; required?: boolean;
}
export interface PendingRequest {
  id: string; runId?: string; kind: 'approval' | 'question'; title: string;
  questions: Question[]; decisions: string[]; raw: Json;
}
export interface AnsweredRequest {
  id: string; questions: Question[]; answers: Record<string, string[]>;
}
export interface ResolvedApproval {
  id: string; title: string; decision: string;
}
export interface QueueRun {
  id: string; userMessageId: string; status: string; position: number; completedAt?:string;
  held: boolean; steerPending: boolean; freshContext: boolean;
}
export interface PromotedSteer {
  userMessageId: string; runId: string; status: string;
}
export type QueueAction = {kind: 'steer'; targetRunId: string} | {kind: 'start' | 'cancel'};
export interface SubagentActivity {
  stepCount: number;
  currentAction?: string;
  latestReply?: string;
}
export interface Subagent {
  id: string; childThreadId?: string; readonlyThreadId?: string; runId?: string;
  title: string; harness?: string; model?: string;
  status: 'idle' | 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  detail?: string; activity?: string; stepCount?: number;
  startedAt?: string; completedAt?: string; updatedAt: string;
}
export interface ThreadSnapshot {
  thread: ThreadInfo; messages: ChatMessage[]; requests: PendingRequest[];
  activeRunId?: string; sequence: number; progress: string[];
  heldQueueCount?: number;
  queueRuns?: QueueRun[];
  promotedSteers?: PromotedSteer[];
  steerTargetRunId?: string;
  reasoning?: Reasoning[];
  cotRuns?: CotDocument[];
  answeredRequests?: AnsweredRequest[];
  resolvedApprovals?: ResolvedApproval[];
  subagents?: Subagent[];
  completedTurnUsages?: { turnId: string; usage: TokenUsage }[];
}
export interface Submission {
  commandId: string; messageId: string; text: string; attachments: Attachment[];
}
export interface SlashCommand {
  name: string;
  description?: string;
  hint?: string;
}
export type RuntimeMode = 'full-access' | 'auto' | 'auto-accept-edits' | 'approval-required';
export type WorkspaceMode = 'root' | 'worktree';
export type WorkspaceStrategy =
  | { type: 'root' }
  | { type: 'worktree'; baseRef?: string; branch?: string; startFromOrigin?: boolean };
export interface ProjectBranch {
  name: string;
  isRemote: boolean;
  isDefault?: boolean;
  isCurrent?: boolean;
}
export interface CreateThreadOptions {
  runtimeMode?: RuntimeMode;
  workspaceStrategy?: WorkspaceStrategy;
}
export interface SessionChoices {
  projects: { id: string; name: string; defaultThreadEnvMode?: 'local' | 'worktree'; workspaceRoot?: string }[];
  providers: {
    instanceId: string; displayName: string;
    models: { slug: string; name: string; isDefault: boolean; effort?: { id: string; choices: { id: string; isDefault: boolean }[] } }[];
    slashCommands?: SlashCommand[];
  }[];
  favorites: { provider: string; model: string }[];
  defaultSelection?: { instanceId: string; model: string };
}
export interface T3Port {
  connect(): Promise<void>;
  close(): Promise<void>;
  info(): Promise<{version: string; environmentId: string}>;
  threads(): Promise<ThreadInfo[]>;
  snapshot(threadId: string): Promise<ThreadSnapshot>;
  subagentActivity?(childThreadId: string, options?: { settled?: boolean; revision?: string }): Promise<SubagentActivity | undefined>;
  send(threadId: string, submission: Submission): Promise<void>;
  upload(threadId: string, bytes: Uint8Array, name: string, mimeType: string): Promise<Attachment>;
  download(threadId: string, attachment: Attachment, maxBytes: number): Promise<Uint8Array>;
  stop(threadId: string, runId: string, commandId: string): Promise<void>;
  stopSubagent(threadId: string, commandId: string): Promise<void>;
  queueAction(threadId: string, runId: string, action: QueueAction, commandId: string): Promise<void>;
  removedQueueRuns(threadId: string, runIds: string[]): Promise<QueueRun[]>;
  respond(threadId: string, request: PendingRequest, response: {decision?: string; answers?: Record<string, string[]>}, commandId: string): Promise<void>;
  fork(threadId: string, newThreadId: string, commandId: string): Promise<void>;
  create(projectId: string, threadId: string, title: string, provider: string, commandId: string, model?: string, effort?: string, options?: CreateThreadOptions): Promise<void>;
  listBranches?(projectId: string): Promise<ProjectBranch[]>;
  sessionCreationChoices(): Promise<SessionChoices>;
  onChange(listener: (threadId?: string) => void): () => void;
}
export class FeishuRateLimitError extends Error {}
export class UncertainWriteError extends Error {
  constructor(public readonly operation: string) { super(`${operation}: outcome unknown; reconciliation required`); }
}
