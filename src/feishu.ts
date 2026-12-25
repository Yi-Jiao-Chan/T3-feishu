import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import * as lark from '@larksuiteoapi/node-sdk';
import { enableCardFrames, type Diagnostic } from './feishu-ws.js';
import { feishuSendBody, normalizeCardContent } from './cards.js';
import {
  CotRejectedError, FeishuRateLimitError, RetryableCotError, type CardClick, type CotEvent, type CotMessage, type FeishuPort,
  type Incoming, type Json, type PlatformMessage, type QuotedMessage,
  type Resource, type Target, UncertainWriteError,
} from './types.js';

const IM = '/open-apis/im/v1';
const COT_PATH = `${IM}/message_cot`;
const BOT_INFO = '/open-apis/bot/v3/info';
const API_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 30_000;
const MAX_EVENT_CONTENT = 1024 * 1024;
const MAX_ERROR_BODY = 64 * 1024;
const MAX_COT_EVENTS = 50;
const MAX_COT_EVENT_BYTES = 4096;

// The SDK's error and trace arguments can contain credentials and message bodies.
const discard = () => {};
const quiet = {
  logger: { error: discard, warn: discard, info: discard, debug: discard, trace: discard },
  loggerLevel: lark.LoggerLevel.error,
};

interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain?: 'feishu' | 'lark';
  allowBotMessages?: boolean;
}

type ApiRequest = Parameters<lark.Client['request']>[0];

interface GatewayDependencies {
  diagnostic?: Diagnostic;
  onFatalError?: () => void;
  api?: { request(request: ApiRequest): Promise<unknown> };
  createSocket?: (callbacks: {
    onReady: () => void;
    onError: () => void;
  }) => Pick<lark.WSClient, 'start' | 'close'>;
  timeoutMs?: number;
  startupTimeoutMs?: number;
}

function object(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function identifier(value: unknown): string {
  const id = string(value);
  return id.length <= 256 && /^[a-zA-Z0-9_-]+$/.test(id) ? id : '';
}

function pathSegment(value: string): string {
  if (!identifier(value)) throw new Error('Feishu identifier is invalid');
  return value;
}

function reactionId(value: unknown): string {
  const id=string(value);
  // Feishu returns opaque base64-style IDs, including padding.
  return id.length<=256 && /^[a-zA-Z0-9_+/=-]+$/.test(id) ? id : '';
}

function parseObject(value: unknown): Json | undefined {
  if (typeof value !== 'string' || value.length > MAX_EVENT_CONTENT) return undefined;
  try {
    return object(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function eventParts(payload: unknown, appId: string) {
  const raw = object(payload);
  if (!raw) return undefined;
  const header = object(raw.header);
  const event = object(raw.event) ?? raw;
  for (const suppliedApp of [raw.app_id, header?.app_id, event.app_id]) {
    if (suppliedApp !== undefined && suppliedApp !== appId) return undefined;
  }
  return { event, eventId: identifier(header?.event_id ?? raw.event_id) };
}

function fileName(value: unknown, fallback: string): string {
  const name = string(value).split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  return name && name !== '.' && name !== '..' ? name : fallback;
}

function postBody(content: Json): Json | undefined {
  const hasBody = (body: Json) =>
    ('title' in body || Array.isArray(body.content) || Array.isArray(body.content_v2));
  if (hasBody(content)) return content;
  for (const locale of ['zh_cn', 'en_us', 'ja_jp', ...Object.keys(content)]) {
    if (!/^[a-z]{2,3}[_-][a-z]{2,4}$/i.test(locale)) continue;
    const body = object(content[locale]);
    if (body && (hasBody(body) || Array.isArray(body.files))) return body;
  }
  return Array.isArray(content.files) ? content : undefined;
}

export function decodeMessage(payload: unknown, appId: string, botId: string, allowBotMessages=false): Incoming | undefined {
  const { event } = eventParts(payload, appId) ?? {};
  const sender = object(event?.sender);
  const senderId = identifier(object(sender?.sender_id)?.open_id);
  const message = object(event?.message);
  const id = identifier(message?.message_id);
  const chatId = identifier(message?.chat_id);
  const fromBot=sender?.sender_type==='bot';
  if (!senderId || senderId===botId || (sender?.sender_type !== 'user' && !(fromBot&&allowBotMessages)) || !id || !chatId ||
      (message?.chat_type !== 'p2p' && message?.chat_type !== 'group')) return undefined;
  const content = parseObject(message.content);
  if (!content) return undefined;

  let mentioned = false;
  const mentions = new Map<string, string>();
  const namesById = new Map<string, string>();
  const usersByKey = new Map<string, string>();
  for (const raw of Array.isArray(message.mentions) ? message.mentions : []) {
    const mention = object(raw);
    const key = string(mention?.key);
    if (!/^@(?:_user_\d+|_all)$/.test(key)) continue;
    const actorId = identifier(object(mention?.id)?.open_id);
    if (actorId && actorId === botId) {
      mentions.set(key, '');
      mentioned = true;
    } else {
      const name = string(mention?.name);
      const label = name ? `@${name}` : key;
      mentions.set(key, label);
      if (actorId) namesById.set(actorId, label);
      if (/^ou_[\w-]+$/.test(actorId)) usersByKey.set(key,actorId);
    }
  }

  const resources = new Map<string, Resource>();
  const addResource = (kind: Resource['kind'], value: unknown, rawName?: unknown) => {
    const key = identifier(value);
    if (!key) return;
    const name = fileName(rawName, '');
    const index = `${kind}:${key}`;
    const previous = resources.get(index);
    if (!previous || (previous.name === kind && name)) {
      resources.set(index, { kind, key, name: name || kind });
    }
  };

  let text = '';
  let allowTarget: string | undefined;
  const slashCommandAfterMention = /^\/(?!allow(?:\s|$))[a-zA-Z][\w:-]*(?:\s|$)/i;
  switch (message.message_type) {
    case 'text': {
      const raw = string(content.text);
      const command = raw.replace(/@_user_\d+\b/g,key=>mentions.get(key)===''?'':key).trim();
      const grant = /^\/allow\s+(@_user_\d+)$/.exec(command);
      if (mentioned && command!==raw.trim() && grant) allowTarget=usersByKey.get(grant[1]!);
      if (allowTarget) {
        text = '/allow';
      } else {
        // 群聊点「回复」引用他人/机器人消息时，飞书默认在输入最前自动插入 @原作者；
        // 当用户同时 @ 了本机器人并紧跟斜杠命令（如 `@报警机器人 @机器人 /new`），剥离前置 @提及以免吞掉命令。
        const normalized = mentioned
          ? command.replace(/^(?:@_user_\d+\s*)+(?=\/(?!allow(?:\s|$))[a-zA-Z][\w:-]*(?:\s|$))/i, '')
          : raw;
        // Match whole placeholders, so @_user_1 never strips part of @_user_10.
        text = normalized.replace(/@(?:_user_\d+|_all)\b/g, key => mentions.get(key) ?? key);
      }
      break;
    }
    case 'image':
      addResource('image', content.image_key, content.file_name);
      break;
    case 'file':
      if (content.is_folder !== true) addResource('file', content.file_key, content.file_name);
      break;
    case 'post': {
      const body = postBody(content);
      if (!body) return undefined;
      const title = string(body.title);
      const lines = [title].filter(Boolean);
      let firstLineLeadingAtEnd = 0;
      const rows = Array.isArray(body.content) ? body.content : body.content_v2;
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!Array.isArray(row)) continue;
        const trackLeadingAt = !title && lines.length === 0;
        let leadingAtOnly = trackLeadingAt;
        let line = '';
        for (const raw of row) {
          const element = object(raw);
          switch (element?.tag) {
            case 'text':
            case 'md':
            case 'code_block': {
              const piece = string(element.text);
              line += piece;
              if (leadingAtOnly) {
                if (piece.trim()) leadingAtOnly = false;
                else firstLineLeadingAtEnd = line.length;
              }
              break;
            }
            case 'a':
              leadingAtOnly = false;
              line += string(element.text) || string(element.href);
              break;
            case 'at': {
              const actor = string(element.user_id);
              if (actor && actor === botId) {
                mentioned = true;
              } else if (actor || string(element.user_name)) {
                const label = string(element.user_name) || actor;
                line += mentions.get(actor) ?? namesById.get(actor) ?? (label.startsWith('@') ? label : `@${label}`);
                if (leadingAtOnly) firstLineLeadingAtEnd = line.length;
              }
              break;
            }
            case 'img':
              leadingAtOnly = false;
              addResource('image', element.image_key, element.file_name);
              break;
            case 'file':
            case 'media':
              leadingAtOnly = false;
              if (element.is_folder !== true) addResource('file', element.file_key, element.file_name);
              break;
          }
        }
        lines.push(line);
      }
      if (mentioned && !title && firstLineLeadingAtEnd > 0 && lines.length > 0) {
        const afterLeadingAt = lines[0]!.slice(firstLineLeadingAtEnd).trimStart();
        if (slashCommandAfterMention.test(afterLeadingAt)) lines[0] = afterLeadingAt;
      }
      // The rich-text editor may store file attachments alongside the paragraphs.
      for (const files of new Set([body.files, content.files])) {
        for (const raw of Array.isArray(files) ? files : []) {
          const file = object(raw);
          if (file && file.is_folder !== true) addResource('file', file.file_key??file.key, file.file_name??file.name);
        }
      }
      text = lines.join('\n');
      break;
    }
    default:
      return undefined;
  }

  text = text.trim();
  if (!text && !resources.size && !mentioned) return undefined;
  const parentId = identifier(message.parent_id) || undefined;
  const threadId = identifier(message.thread_id) || undefined;
  return {
    id, appId, senderId, chatId,
    rootId: identifier(message.root_id) || undefined,
    ...(parentId ? { parentId } : {}),
    ...(threadId ? { threadId } : {}),
    isPrivate: message.chat_type === 'p2p', mentioned, text, resources: [...resources.values()],
    ...(allowTarget?{allowTarget}:{}),
    ...(fromBot?{senderType:'bot' as const}:{}),
  };
}

const MAX_QUOTED_TEXT_CHARS = 4000;
const CARD_SKIP_TAGS = new Set(['button', 'select_static', 'multi_select_static', 'input', 'action', 'overflow', 'date_picker', 'picker_time', 'picker_datetime']);

function clipQuotedText(text: string): string {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const chars = Array.from(cleaned);
  return chars.length > MAX_QUOTED_TEXT_CHARS ? `${chars.slice(0, MAX_QUOTED_TEXT_CHARS).join('')}…（已截断）` : cleaned;
}

function collectCardText(node: unknown, lines: string[], depth = 0): void {
  if (depth > 16 || !node) return;
  if (Array.isArray(node)) {
    for (const item of node) collectCardText(item, lines, depth + 1);
    return;
  }
  const obj = object(node);
  if (!obj) return;
  const tag = string(obj.tag);
  if (tag && CARD_SKIP_TAGS.has(tag)) return;
  if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
    const text = string(obj.content).trim();
    if (text) lines.push(text);
    return;
  }
  if (tag === 'a') {
    const text = string(obj.text).trim() || string(obj.href).trim();
    if (text) lines.push(text);
    return;
  }
  if (tag === 'table' && Array.isArray(obj.rows)) {
    for (const rawRow of obj.rows) {
      const row = object(rawRow);
      if (!row) continue;
      const cells = Object.values(row).map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean);
      if (cells.length) lines.push(cells.join(' | '));
    }
    return;
  }
  const headerTitle = object(object(obj.header)?.title);
  if (headerTitle) collectCardText(headerTitle, lines, depth + 1);
  if (typeof obj.title === 'string' && obj.title.trim()) lines.push(obj.title.trim());
  if (obj.text) collectCardText(obj.text, lines, depth + 1);
  if (obj.fields) collectCardText(obj.fields, lines, depth + 1);
  if (obj.elements) collectCardText(obj.elements, lines, depth + 1);
  if (obj.columns) collectCardText(obj.columns, lines, depth + 1);
  const body = object(obj.body);
  if (body?.elements) collectCardText(body.elements, lines, depth + 1);
}

export function decodeQuotedMessage(item: unknown, expectedChatId: string): QuotedMessage | undefined {
  const raw = object(item);
  const messageId = identifier(raw?.message_id);
  const chatId = identifier(raw?.chat_id);
  const msgType = string(raw?.msg_type);
  if (!raw || !messageId || !msgType || chatId !== expectedChatId || raw.deleted === true) return undefined;
  const rawContent = string(object(raw.body)?.content);
  const content = parseObject(rawContent);
  const resources = new Map<string, Resource>();
  const addResource = (kind: Resource['kind'], value: unknown, rawName?: unknown) => {
    const key = identifier(value);
    if (!key) return;
    const name = fileName(rawName, '');
    const index = `${kind}:${key}`;
    const previous = resources.get(index);
    if (!previous || (previous.name === kind && name)) {
      resources.set(index, { kind, key, name: name || kind });
    }
  };

  let text = '';
  switch (msgType) {
    case 'text':
      text = string(content?.text);
      break;
    case 'post': {
      const body = content ? postBody(content) : undefined;
      if (body) {
        const lines = [string(body.title)].filter(Boolean);
        const rows = Array.isArray(body.content) ? body.content : body.content_v2;
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!Array.isArray(row)) continue;
          let line = '';
          for (const rawEl of row) {
            const el = object(rawEl);
            switch (el?.tag) {
              case 'text':
              case 'md':
              case 'code_block':
                line += string(el.text);
                break;
              case 'a':
                line += string(el.text) || string(el.href);
                break;
              case 'at': {
                const label = string(el.user_name) || string(el.user_id);
                if (label) line += label.startsWith('@') ? label : `@${label}`;
                break;
              }
              case 'img':
                addResource('image', el.image_key, el.file_name);
                break;
              case 'file':
              case 'media':
                if (el.is_folder !== true) addResource('file', el.file_key, el.file_name);
                break;
            }
          }
          if (line.trim()) lines.push(line);
        }
        for (const files of new Set([body.files, content?.files])) {
          for (const rawFile of Array.isArray(files) ? files : []) {
            const file = object(rawFile);
            if (file && file.is_folder !== true) addResource('file', file.file_key ?? file.key, file.file_name ?? file.name);
          }
        }
        text = lines.join('\n');
      }
      break;
    }
    case 'interactive': {
      const lines: string[] = [];
      collectCardText(content, lines);
      text = lines.join('\n');
      break;
    }
    case 'image':
      addResource('image', content?.image_key, content?.file_name);
      break;
    case 'file':
    case 'media':
      if (content?.is_folder !== true) addResource('file', content?.file_key, content?.file_name);
      break;
    case 'merge_forward':
      text = '（合并转发消息）';
      break;
    default:
      text = string(content?.text);
      break;
  }

  const clipped = clipQuotedText(text);
  const resourceList = [...resources.values()];
  if (!clipped && !resourceList.length) return undefined;
  return { messageId, msgType, text: clipped, resources: resourceList };
}

export function decodeCardClick(payload: unknown, appId: string): CardClick | undefined {
  const { event, eventId } = eventParts(payload, appId) ?? {};
  const context = object(event?.context);
  const action = object(event?.action);
  const senderId = identifier(object(event?.operator)?.open_id);
  const chatId = identifier(context?.open_chat_id ?? event?.open_chat_id);
  const messageId = identifier(context?.open_message_id ?? event?.open_message_id);
  const form = object(action?.form_value);
  const rawOption = string(action?.option);
  const option = rawOption && rawOption.length <= 256 ? rawOption : undefined;
  const valueToken = identifier(object(action?.value)?.token);
  const buttonName = string(action?.name);
  const nameToken = action?.tag === 'button' && form && buttonName.startsWith('submit_')
    ? identifier(buttonName.slice('submit_'.length)) : '';
  if (valueToken && nameToken && valueToken !== nameToken) return undefined;
  const token = valueToken || nameToken;
  if (!senderId || !chatId || !messageId || !token) return undefined;
  const dedupe = eventId || createHash('sha256')
    .update(JSON.stringify([appId, string(event?.token) || token, senderId, messageId, option ?? ''])).digest('hex');
  return { id: `card:${dedupe}`, appId, senderId, chatId, messageId, token, form, ...(option !== undefined ? { option } : {}) };
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

class FeishuApiError extends Error {
  constructor(operation: string, readonly status?: number, readonly code?: number) {
    const details = [
      status === undefined ? '' : `HTTP ${status}`,
      code === undefined ? '' : `platform code ${code}`,
    ].filter(Boolean).join(', ');
    super(details ? `Feishu ${operation} failed (${details})` : `Feishu ${operation} failed`);
  }
}

function isRateLimitError(error: unknown, includeCot = false): error is FeishuApiError {
  if (!(error instanceof FeishuApiError)) return false;
  if (error.status === 429) return true;
  const statusOk = error.status === undefined || (error.status < 500 && error.status !== 408);
  return statusOk && (error.code === 99991400 || error.code === 230020 || (includeCot && error.code === 230049));
}

function createHttpClient(timeoutMs: number) {
  const http = lark.defaultHttpInstance.create({
    timeout: timeoutMs,
    maxRedirects: 0,
    maxContentLength: MAX_EVENT_CONTENT,
  });
  http.interceptors.response.use(response => {
    // The SDK otherwise turns token endpoint business errors into strings with
    // the server's unsanitized message and no structured platform code.
    if (response.config.url?.endsWith('/auth/v3/tenant_access_token/internal')) {
      const code = integer(object(response.data)?.code);
      if (code) throw new FeishuApiError('authorize', response.status, code);
    }
    return response.config.responseType === 'stream' ? response : response.data;
  });
  // Singleflight tenant_access_token requests so concurrent startup/refresh calls
  // do not stampede the Feishu auth endpoint.
  const rawRequest = http.request.bind(http);
  let inflightToken: Promise<unknown> | undefined;
  http.request = ((config: Parameters<typeof rawRequest>[0]) => {
    if (typeof config?.url === 'string' && config.url.endsWith('/auth/v3/tenant_access_token/internal')) {
      if (!inflightToken) {
        inflightToken = rawRequest(config).finally(() => { inflightToken = undefined; });
      }
      return inflightToken;
    }
    return rawRequest(config);
  }) as typeof http.request;
  // The interceptor supplies the response body expected by the SDK's HTTP interface.
  return http as unknown as lark.HttpInstance;
}

export class FeishuGateway implements FeishuPort {
  private readonly api: NonNullable<GatewayDependencies['api']>;
  private readonly createSocket: NonNullable<GatewayDependencies['createSocket']>;
  private readonly timeoutMs: number;
  private readonly mediaTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly appId: string;
  private readonly allowBotMessages: boolean;
  private botIdentity?: Promise<string>;
  private stopConnection?: () => void;
  private readonly diagnostic: Diagnostic;
  private readonly onFatalError?: () => void;

  constructor(config: FeishuConfig, deps: GatewayDependencies = {}) {
    this.appId = config.appId;
    this.diagnostic = deps.diagnostic ?? discard;
    this.onFatalError = deps.onFatalError;
    this.allowBotMessages = config.allowBotMessages === true;
    this.timeoutMs = deps.timeoutMs ?? API_TIMEOUT_MS;
    this.mediaTimeoutMs = deps.timeoutMs ?? 120_000;
    this.startupTimeoutMs = deps.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    const settings = {
      ...quiet, appId: config.appId, appSecret: config.appSecret,
      domain: config.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      httpInstance: createHttpClient(this.timeoutMs),
    };
    this.api = deps.api ?? new lark.Client(settings);
    this.createSocket = deps.createSocket ?? (callbacks => enableCardFrames(new lark.WSClient({
      ...settings, ...callbacks, handshakeTimeoutMs: this.timeoutMs, wsConfig: { pingTimeout: 10 },
    }), this.diagnostic));
  }

  async start(onMessage: (message: Incoming) => Promise<void>, onClick: (click: CardClick) => Promise<boolean | void>) {
    if (this.stopConnection) throw new Error('Feishu long connection already started');
    const lifetime = new AbortController();
    let socket: ReturnType<typeof this.createSocket> | undefined;
    const stop = () => {
      lifetime.abort();
      socket?.close({ force: true });
    };
    this.stopConnection = stop;

    try {
      const botId = await this.botId();
      if (lifetime.signal.aborted) throw new Error('Feishu long connection closed');
      const dispatcher = new lark.EventDispatcher(quiet).register({
        'im.message.receive_v1': async (payload: unknown) => {
          const message = decodeMessage(payload, this.appId, botId, this.allowBotMessages);
          const event = eventParts(payload, this.appId)?.event;
          const rawMessage = object(event?.message);
          this.diagnostic('feishu.message_event', {
            decoded: !!message, appMatches: !!event,
            messageId: identifier(rawMessage?.message_id), chatId: identifier(rawMessage?.chat_id),
            messageType: identifier(rawMessage?.message_type), chatType: identifier(rawMessage?.chat_type),
            senderType: identifier(object(event?.sender)?.sender_type), mentioned: message?.mentioned,
          });
          if (message && !lifetime.signal.aborted) await onMessage(message);
        },
        'card.action.trigger': async (payload: unknown) => {
          const click = decodeCardClick(payload, this.appId);
          const event = eventParts(payload, this.appId)?.event;
          this.diagnostic('feishu.card_callback', {
            decoded: !!click, actionTag: string(object(event?.action)?.tag),
            hasOperator: !!object(event?.operator), hasContext: !!object(event?.context),
            hasValue: !!object(object(event?.action)?.value), hasForm: !!object(object(event?.action)?.form_value),
            hasName: !!string(object(event?.action)?.name),
          });
          // The bridge resolves this promise after persistence. The SDK then
          // acknowledges the callback while the queued work runs separately.
          if (!click || lifetime.signal.aborted) return {toast:{type:'error',content:'未能接收提交，请等待卡片更新后重试。'}};
          const accepted = await onClick(click);
          return {toast:accepted === false
            ? {type:'error',content:'未能接收提交：你没有操作权限。'}
            : {type:'info',content:'已收到提交，正在处理。'}};
        },
      });
      await new Promise<void>((resolve, reject) => {
        let ready = false;
        const clear = () => {
          clearTimeout(timer);
          lifetime.signal.removeEventListener('abort', fail);
        };
        const fail = () => {
          clear();
          reject(new Error('Feishu long connection failed'));
        };
        const timer = setTimeout(fail, this.startupTimeoutMs);
        lifetime.signal.addEventListener('abort', fail, { once: true });
        try {
          socket = this.createSocket({
            onReady: () => {
              ready = true;
              clear();
              resolve();
            },
            onError: () => {
              if (ready) {
                if (!lifetime.signal.aborted) {
                  this.diagnostic('feishu.ws_fatal');
                  console.error('Feishu long connection could not reconnect');
                  this.onFatalError?.();
                }
              } else {
                fail();
              }
            },
          });
          void socket.start({ eventDispatcher: dispatcher }).catch(fail);
        } catch {
          fail();
        }
      });
    } catch (error) {
      if (this.stopConnection === stop) {
        this.stopConnection = undefined;
        stop();
      }
      throw error;
    }
  }

  async close() {
    const stop = this.stopConnection;
    this.stopConnection = undefined;
    stop?.();
  }

  botId(): Promise<string> {
    this.botIdentity ??= this.json('read bot info', { method: 'GET', url: BOT_INFO }).then(result => {
      const id = identifier(object(result.bot)?.open_id);
      if (!id) throw new FeishuApiError('read bot info');
      return id;
    }).catch(error => {
      this.botIdentity = undefined;
      throw error;
    });
    return this.botIdentity;
  }

  async createGroup(ownerId: string, title: string, uuid: string): Promise<string> {
    const operation = 'create group';
    const result = await this.messageWrite(operation, {
      method: 'POST', url: `${IM}/chats`,
      params: { user_id_type: 'open_id', uuid, set_bot_manager: true },
      data: {
        name: title, owner_id: ownerId, user_id_list: [ownerId],
        chat_mode: 'group', chat_type: 'private',
      },
    });
    return this.outputId(operation, result, 'chat_id');
  }

  async renameGroup(chatId: string, title: string): Promise<void> {
    await this.json('rename group', {
      method: 'PUT', url: `${IM}/chats/${pathSegment(chatId)}`, data: { name: title },
    });
  }

  async send(target: Target, message: PlatformMessage, uuid: string): Promise<string> {
    const operation = target.rootId ? 'reply to message' : 'send message';
    // Also normalize frozen attempts persisted by older bridge versions, keeping
    // their original UUID so recovery cannot create a duplicate message.
    const data = feishuSendBody(target,message,uuid);
    const result = await this.messageWrite(operation, target.rootId ? {
      method: 'POST', url: `${IM}/messages/${pathSegment(target.rootId)}/reply`,
      data,
    } : {
      method: 'POST', url: `${IM}/messages`, params: { receive_id_type: 'chat_id' },
      data,
    });
    return this.outputId(operation, result, 'message_id');
  }

  async sendDirect(openId: string, message: PlatformMessage, uuid: string): Promise<string> {
    const operation = 'send direct message';
    const content = message.type === 'interactive' ? normalizeCardContent(message.content) : message.content;
    const result = await this.messageWrite(operation, {
      method: 'POST', url: `${IM}/messages`, params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: message.type, content, uuid },
    });
    return this.outputId(operation, result, 'message_id');
  }

  async update(messageId: string, message: PlatformMessage): Promise<void> {
    if (message.type !== 'interactive') throw new Error('Feishu card update requires an interactive message');
    await this.messageWrite('update card', {
      method: 'PATCH', url: `${IM}/messages/${pathSegment(messageId)}`, data: { content: normalizeCardContent(message.content) },
    });
  }

  async addReaction(messageId: string, emoji: string): Promise<string> {
    const operation = 'add message reaction';
    const result = await this.json(operation,{
      method:'POST',url:`${IM}/messages/${pathSegment(messageId)}/reactions`,
      data:{reaction_type:{emoji_type:emoji}},signal:AbortSignal.timeout(2000),
    });
    const id=reactionId(object(result.data)?.reaction_id);
    if(!id)throw new UncertainWriteError(`Feishu ${operation}`);
    return id;
  }

  async deleteReaction(messageId: string, id: string): Promise<void> {
    if(!reactionId(id))throw new Error('Feishu reaction identifier is invalid');
    await this.json('delete message reaction',{
      method:'DELETE',url:`${IM}/messages/${pathSegment(messageId)}/reactions/${encodeURIComponent(id)}`,
      signal:AbortSignal.timeout(2000),
    });
  }

  async findReaction(messageId: string, emoji: string): Promise<string | undefined> {
    let pageToken: string | undefined;
    const signal=AbortSignal.timeout(2000);
    do{
      const result=await this.json('read message reactions',{
        method:'GET',url:`${IM}/messages/${pathSegment(messageId)}/reactions`,signal,
        params:{reaction_type:emoji,page_size:50,page_token:pageToken},
      });
      const data=object(result.data);
      for(const raw of Array.isArray(data?.items)?data.items:[]){
        const item=object(raw), operator=object(item?.operator);
        if(operator?.operator_type==='app'&&operator.operator_id===this.appId){
          const id=reactionId(item?.reaction_id);
          if(id)return id;
        }
      }
      const next=data?.has_more===true?string(data.page_token):'';
      if(!next||next===pageToken)return;
      pageToken=next;
    }while(!signal.aborted);
    throw new FeishuApiError('read message reactions');
  }

  async createCot(target: Target, origin?: string): Promise<CotMessage> {
    const operation = 'create native CoT';
    const receiveId = pathSegment(target.chatId);
    const source = target.rootId || origin;
    if (source) {
      let result: Json;
      try {
        result = await this.json('verify native CoT origin', {
          method: 'GET', url: `${IM}/messages/${pathSegment(source)}`,
        });
      } catch (error) {
        if (isRateLimitError(error)) throw new FeishuRateLimitError('Feishu verify native CoT origin was rate limited');
        if (error instanceof FeishuApiError && (error.status === 408 || (error.status !== undefined && error.status >= 500) || (error.status === undefined && !error.code))) {
          throw new RetryableCotError(error.message);
        }
        throw error;
      }
      const items = object(result.data)?.items;
      const matched = Array.isArray(items) && items.some(raw => {
        const item = object(raw);
        return item?.message_id === source && item.chat_id === receiveId &&
          (item.deleted === false || item.deleted === undefined);
      });
      if (!matched) throw new Error('Feishu native CoT origin is unavailable in the bound chat');
    }

    const result = await this.cotJson(operation, {
      method: 'POST', url: COT_PATH,
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: receiveId,
        ...(source ? { origin_message_id: source } : {}),
        ...(target.rootId ? { reply_in_thread: true } : {}),
      },
    });
    return {
      messageId: this.outputId(operation, result, 'message_id'),
      cotId: this.outputId(operation, result, 'cot_id'),
    };
  }

  async appendCot(message: CotMessage, events: CotEvent[]): Promise<void> {
    const messageId = pathSegment(message.messageId);
    const cotId = pathSegment(message.cotId);
    if (!events.length || events.length > MAX_COT_EVENTS) throw new Error('Invalid Feishu native CoT batch size');
    const wireEvents: CotEvent[] = [];
    let previous = 0;
    for (const event of events) {
      if (!event || !identifier(event.event_type) || !Number.isSafeInteger(event.timestamp) || event.timestamp <= previous ||
          typeof event.content !== 'string') throw new Error('Invalid Feishu native CoT event');
      const wire = { event_type: event.event_type, content: event.content, timestamp: event.timestamp };
      if (Buffer.byteLength(JSON.stringify(wire)) > MAX_COT_EVENT_BYTES || !parseObject(wire.content)) {
        throw new Error('Invalid Feishu native CoT event');
      }
      wireEvents.push(wire);
      previous = wire.timestamp;
    }
    await this.cotJson('append native CoT', {
      method: 'PUT', url: COT_PATH,
      data: { message_id: messageId, cot_id: cotId, events: wireEvents },
    });
  }

  async completeCot(message: CotMessage, reason: 'done' | 'error'): Promise<void> {
    const messageId = pathSegment(message.messageId);
    const cotId = pathSegment(message.cotId);
    if (reason !== 'done' && reason !== 'error') throw new Error('Invalid Feishu native CoT completion reason');
    await this.cotJson('complete native CoT', {
      method: 'POST', url: `${COT_PATH}/complete/${cotId}`,
      params: { message_id: messageId, reason },
      // The SDK supplies an empty object for POST requests with no data.
      transformRequest: [() => undefined],
    });
  }

  async readMessage(messageId: string, chatId: string): Promise<QuotedMessage | undefined> {
    const targetChat = pathSegment(chatId);
    const id = pathSegment(messageId);
    try {
      const result = await this.json('read quoted message', {
        method: 'GET',
        url: `${IM}/messages/${id}`,
        signal: AbortSignal.timeout(5_000),
      });
      const items = object(result.data)?.items;
      const matched = Array.isArray(items)
        ? items.find(raw => identifier(object(raw)?.message_id) === id)
        : undefined;
      return decodeQuotedMessage(matched, targetChat);
    } catch {
      return undefined;
    }
  }

  async download(messageId: string, resource: Resource, maxBytes: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Feishu resource size limit is invalid');
    const operation = 'download resource';
    const signal = AbortSignal.timeout(this.mediaTimeoutMs);
    const response = object(await this.request(operation, {
      method: 'GET', url: `${IM}/messages/${pathSegment(messageId)}/resources/${pathSegment(resource.key)}`,
      params: { type: resource.kind }, responseType: 'stream', signal,
      timeout: this.mediaTimeoutMs,
      // 覆盖全局 1MB maxContentLength，由下方流式计数按 maxBytes 严格校验上限。
      maxContentLength: -1,
    } as ApiRequest));
    const stream = response?.data;
    const status = integer(response?.status);
    if (!(stream instanceof Readable)) throw new FeishuApiError(operation, status);
    const headers = object(response?.headers);
    const size = Number(headers?.['content-length']);
    try {
      if (status !== undefined && status !== 200) throw new FeishuApiError(operation, status);
      if (size > maxBytes) throw new Error('Feishu resource exceeds the size limit');
      let total = 0;
      const chunks: Buffer[] = [];
      addAbortSignal(signal, stream);
      try {
        for await (const chunk of stream) {
          if (!(chunk instanceof Uint8Array)) throw new FeishuApiError(operation, status);
          total += chunk.byteLength;
          if (total > maxBytes) break;
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } catch {
        throw new FeishuApiError(operation, status);
      }
      if (total > maxBytes) throw new Error('Feishu resource exceeds the size limit');
      const bytes = Buffer.concat(chunks, total);
      const mediaType = string(headers?.['content-type']).split(';')[0]?.trim().toLowerCase();
      if (mediaType === 'application/json' && !headers?.['content-disposition'] && total <= MAX_ERROR_BODY) {
        const code = integer(parseObject(bytes.toString('utf8'))?.code);
        if (code) throw new FeishuApiError(operation, status, code);
      }
      return bytes;
    } finally {
      stream.destroy();
    }
  }

  async upload(kind: 'image' | 'file', bytes: Uint8Array, name: string): Promise<string> {
    const operation = `upload ${kind}`;
    const partName = fileName(name, kind);
    const form = new FormData();
    if (kind === 'image') {
      form.append('image_type', 'message');
    } else {
      form.append('file_type', 'stream');
      form.append('file_name', partName);
    }
    const blobPart = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(bytes);
    form.append(kind, new Blob([blobPart]), partName);
    const result = await this.json(operation, {
      method: 'POST', url: `${IM}/${kind}s`,
      timeout: this.mediaTimeoutMs,
      signal: AbortSignal.timeout(this.mediaTimeoutMs),
      // Client.request spreads its data into a plain object. The transform
      // passes the actual FormData to Axios so it can generate the boundary.
      transformRequest: [() => form],
    });
    return this.outputId(operation, result, `${kind}_key`);
  }

  async isTopicGroup(chatId: string): Promise<boolean> {
    const group = (await this.json('read group', {
      method: 'GET', url: `${IM}/chats/${pathSegment(chatId)}`, params: { user_id_type: 'open_id' },
    })).data;
    // A topic group binds sessions per topic; its main timeline has no root id.
    return object(group)?.chat_mode === 'topic';
  }

  async readGroupUserCount(chatId: string): Promise<number | undefined> {
    const group = (await this.json('read group', {
      method: 'GET', url: `${IM}/chats/${pathSegment(chatId)}`, params: { user_id_type: 'open_id' },
    })).data;
    const raw = object(group)?.user_count;
    const count = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }

  async isOwnerOnlyGroup(chatId: string, senderId: string): Promise<boolean> {
    if (!identifier(senderId)) return false;
    const path = `${IM}/chats/${pathSegment(chatId)}`;
    const group = (await this.json('read group', {
      method: 'GET', url: path, params: { user_id_type: 'open_id' },
    })).data;
    const chat = object(group);
    if (chat?.owner_id !== senderId || (chat.owner_id_type !== undefined && chat.owner_id_type !== 'open_id') ||
        (chat.user_count !== '1' && chat.user_count !== 1) ||
        (chat.bot_count !== '1' && chat.bot_count !== 1)) return false;
    const [bot, users] = await Promise.all([
      this.json('read bot membership', { method: 'GET', url: `${path}/members/is_in_chat` }),
      this.json('read group members', {
        method: 'GET', url: `${path}/members`, params: { member_id_type: 'open_id', page_size: 100 },
      }),
    ]);
    const members = object(users.data);
    const items = members?.items;
    const member = Array.isArray(items) && items.length === 1 ? object(items[0]) : undefined;
    return object(bot.data)?.is_in_chat === true && members?.has_more === false &&
      members.trigger_security_conf_limit !== true && member?.member_id === senderId &&
      (member.member_id_type === undefined || member.member_id_type === 'open_id');
  }

  private async request(operation: string, request: ApiRequest): Promise<unknown> {
    const signal = request.signal ?? AbortSignal.timeout(this.timeoutMs);
    try {
      return await this.api.request({ timeout: this.timeoutMs, ...request, signal });
    } catch (error) {
      if (error instanceof FeishuApiError) throw error;
      const response = object(object(error)?.response);
      const status = integer(response?.status);
      const data = response?.data;
      if (data instanceof Readable) data.destroy();
      const code = integer(object(data)?.code);
      const reqUrl = string(object(object(error)?.config)?.url);
      if (reqUrl.endsWith('/auth/v3/tenant_access_token/internal')) {
        throw new FeishuApiError('authorize', status, code);
      }
      if (request.method !== 'GET' && !code && (status === undefined || status === 408 || status >= 500)) {
        throw new UncertainWriteError(`Feishu ${operation}`);
      }
      throw new FeishuApiError(operation, status, code);
    }
  }

  private async json(operation: string, request: ApiRequest): Promise<Json> {
    const result = object(await this.request(operation, request));
    const code = integer(result?.code);
    if (result && code === 0) return result;
    if (code === undefined && request.method !== 'GET') throw new UncertainWriteError(`Feishu ${operation}`);
    throw new FeishuApiError(operation, undefined, code);
  }

  private async messageWrite(operation:string,request:ApiRequest):Promise<Json>{
    try{
      return await this.json(operation,request);
    }catch(error){
      if(isRateLimitError(error)){
        throw new FeishuRateLimitError(`Feishu ${operation} was rate limited`);
      }
      throw error;
    }
  }

  private async cotJson(operation: string, request: ApiRequest): Promise<Json> {
    try {
      return await this.json(operation, request);
    } catch (error) {
      if (isRateLimitError(error, true)) {
        throw new FeishuRateLimitError(`Feishu ${operation} was rate limited`);
      }
      if (error instanceof FeishuApiError && error.code &&
          error.status !== 408 && (error.status === undefined || error.status < 500)) {
        throw new CotRejectedError(error.message);
      }
      throw error;
    }
  }

  private outputId(operation: string, result: Json, key: string): string {
    const id = identifier(object(result.data)?.[key]);
    if (!id) throw new UncertainWriteError(`Feishu ${operation}`);
    return id;
  }
}
