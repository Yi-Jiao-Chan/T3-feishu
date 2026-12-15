import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Config } from './config.js';
import { Store, stableId, type Binding, type Inbox } from './store.js';
import { card, errorFields, type CardImage } from './cards.js';
import { renderHtmlToPng } from './html-screenshot.js';
import type { Attachment, ChatMessage, FeishuPort, Incoming, PlatformMessage, T3Port, Target } from './types.js';

export interface MediaSyncContext {
  config: Config;
  store: Store;
  t3: T3Port;
  feishu: FeishuPort;
  log: (event: string, detail?: Record<string, unknown>) => void;
}

export type DeferredOutboxItem = {
  key: string;
  record: PlatformMessage;
  replyInCardThread: boolean;
};

export type SyncedMessageMedia = {
  topImages: CardImage[];
  cardImages: CardImage[];
  cardFiles: string[];
  failedVisuals: string[];
  deferredOutbox: DeferredOutboxItem[];
};

function detectMime(bytes: Uint8Array, name: string): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (Buffer.from(bytes.subarray(0, 4)).toString() === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString() === 'WEBP') return 'image/webp';
  if (Buffer.from(bytes.subarray(0, 5)).toString() === '%PDF-') return 'application/pdf';
  if (/\.(txt|md|csv|json|yaml|yml|log|ts|js|py|go)$/i.test(name)) return 'text/plain';
  return 'application/octet-stream';
}

export async function uploadIncomingResources(
  ctx: Pick<MediaSyncContext, 'config' | 'store' | 't3' | 'feishu'>,
  row: Inbox,
  m: Incoming,
  threadId: string,
): Promise<Attachment[]> {
  const attachments: Attachment[] = [];
  for (let i = 0; i < m.resources.length; i++) {
    const resource = m.resources[i]!, key = stableId('upload', row.id, String(i));
    const cached = ctx.store.attachment(key);
    if (cached) { attachments.push(JSON.parse(cached) as Attachment); continue; }
    const bytes = await ctx.feishu.download(m.id, resource, ctx.config.maxAttachmentBytes);
    const mime = detectMime(bytes, resource.name);
    const attachment = await ctx.t3.upload(threadId, bytes, resource.name, mime);
    ctx.store.cacheAttachment(key, attachment);
    attachments.push(attachment);
  }
  return attachments;
}

function resolveAllowedVisualPath(filePath: string): string | undefined {
  if (!isAbsolute(filePath) || !/\.(?:png|jpe?g|webp)$/i.test(filePath)) return undefined;
  let resolved: string;
  try { resolved = realpathSync(filePath); } catch { return undefined; }
  const roots = [join(homedir(), '.t3'), tmpdir()];
  for (const root of roots) {
    let realRoot: string;
    try { realRoot = realpathSync(root); } catch { continue; }
    const rel = relative(realRoot, resolved);
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return resolved;
  }
  return undefined;
}

export async function syncMessageMedia(
  ctx: MediaSyncContext,
  binding: Binding,
  target: Target,
  message: ChatMessage,
  embedInCard: boolean,
): Promise<SyncedMessageMedia> {
  const topImages: CardImage[] = [];
  const cardImages: CardImage[] = [];
  const cardFiles: string[] = [];
  const failedVisuals: string[] = [];
  const deferredOutbox: DeferredOutboxItem[] = [];

  for (const visual of message.renderedVisuals ?? []) {
    const attKey = stableId('out-visual', binding.thread_id, visual.id);
    const outboxKey = `attachment:${attKey}`;
    let cached = ctx.store.attachment(attKey);
    if (!cached && Number(ctx.store.meta(`attachmentRetry:${attKey}`) ?? 0) <= Date.now()) {
      const maxImgBytes = Math.min(ctx.config.maxAttachmentBytes, 10 * 1024 * 1024);
      let uploaded: PlatformMessage | undefined;
      let lastErr: unknown;
      const safePngPath = visual.pngPath ? resolveAllowedVisualPath(visual.pngPath) : undefined;
      if (safePngPath) {
        try {
          const st = statSync(safePngPath);
          if (st.isFile() && st.size > 0 && st.size <= maxImgBytes) {
            const bytes = new Uint8Array(readFileSync(safePngPath));
            const resourceKey = await ctx.feishu.upload('image', bytes, `${visual.title.slice(0, 80)}.png`);
            uploaded = { type: 'image', content: JSON.stringify({ image_key: resourceKey }) };
          }
        } catch (e) { lastErr = e; }
      }
      if (!uploaded && visual.imageBase64) {
        try {
          const bytes = new Uint8Array(Buffer.from(visual.imageBase64, 'base64'));
          if (bytes.byteLength > 0 && bytes.byteLength <= maxImgBytes) {
            const ext = visual.imageMimeType === 'image/jpeg' ? 'jpg' : visual.imageMimeType === 'image/webp' ? 'webp' : 'png';
            const resourceKey = await ctx.feishu.upload('image', bytes, `${visual.title.slice(0, 80)}.${ext}`);
            uploaded = { type: 'image', content: JSON.stringify({ image_key: resourceKey }) };
          }
        } catch (e) { lastErr = e; }
      }
      if (!uploaded && visual.htmlAttachmentId && /^[a-zA-Z0-9_-]+$/.test(visual.htmlAttachmentId)) {
        try {
          const htmlPath = join(homedir(), '.t3', 'userdata', 'attachments', `${visual.htmlAttachmentId}.html`);
          const st = statSync(htmlPath);
          if (st.isFile() && st.size > 0 && st.size <= ctx.config.maxAttachmentBytes) {
            const renderedPng = await renderHtmlToPng(htmlPath, { width: visual.width, height: visual.height });
            if (renderedPng && renderedPng.byteLength > 0 && renderedPng.byteLength <= maxImgBytes) {
              const resourceKey = await ctx.feishu.upload('image', renderedPng, `${visual.title.slice(0, 80)}.png`);
              uploaded = { type: 'image', content: JSON.stringify({ image_key: resourceKey }) };
            } else {
              const bytes = new Uint8Array(readFileSync(htmlPath));
              const resourceKey = await ctx.feishu.upload('file', bytes, `${visual.title.slice(0, 80)}.html`);
              uploaded = { type: 'file', content: JSON.stringify({ file_key: resourceKey }) };
            }
          }
        } catch (e) { lastErr = e; }
      }
      if (uploaded) {
        ctx.store.cacheAttachment(attKey, uploaded);
        cached = JSON.stringify(uploaded);
      } else {
        ctx.store.setMeta(`attachmentRetry:${attKey}`, String(Date.now() + 300000));
        if (lastErr) ctx.log('attachment.deferred', errorFields(lastErr));
      }
    }
    if (!cached) {
      failedVisuals.push((visual.title || '未命名可视化').slice(0, 80));
      continue;
    }
    const record = JSON.parse(cached) as PlatformMessage;
    if (record.type === 'image' && embedInCard) {
      const imageKey = (JSON.parse(record.content) as { image_key?: string }).image_key;
      if (imageKey) {
        topImages.push({ key: imageKey, name: visual.title });
        continue;
      }
    }
    if (record.type === 'file' && embedInCard) {
      cardFiles.push(`${visual.title}.html`);
      deferredOutbox.push({ key: outboxKey, record, replyInCardThread: !target.rootId });
      continue;
    }
    deferredOutbox.push({ key: outboxKey, record, replyInCardThread: false });
  }

  for (const attachment of message.attachments) {
    const attKey = stableId('out-file', binding.thread_id, message.id, attachment.id);
    const outboxKey = `attachment:${attKey}`;
    const standalone = ctx.store.hasOutbox(outboxKey);
    let cached = ctx.store.attachment(attKey);
    if (!cached && Number(ctx.store.meta(`attachmentRetry:${attKey}`) ?? 0) <= Date.now()) {
      try {
        const bytes = await ctx.t3.download(binding.thread_id, attachment, ctx.config.maxAttachmentBytes);
        const kind = attachment.mimeType.startsWith('image/') && bytes.byteLength <= 10 * 1024 * 1024 ? 'image' : 'file';
        const resourceKey = await ctx.feishu.upload(kind, bytes, attachment.name);
        const record = { type: kind, content: JSON.stringify(kind === 'image' ? { image_key: resourceKey } : { file_key: resourceKey }) };
        ctx.store.cacheAttachment(attKey, record);
        cached = JSON.stringify(record);
      } catch (e) {
        ctx.store.setMeta(`attachmentRetry:${attKey}`, String(Date.now() + 300000));
        const tooLarge = e instanceof Error && /size limit|exceeds/i.test(e.message);
        const limitMb = Math.round((ctx.config.maxAttachmentBytes / (1024 * 1024)) * 10) / 10;
        const detail = tooLarge
          ? `附件「${attachment.name.slice(0, 200)}」超过同步大小限制（当前上限 ${limitMb} MB）。请在 T3 打开原附件；其他消息会继续同步。`
          : `附件「${attachment.name.slice(0, 200)}」暂时无法读取或上传，稍后会自动重试。请在 T3 打开原附件；其他消息会继续同步。`;
        deferredOutbox.push({ key: `attachment-error:${attKey}`, record: card('附件暂未同步', detail), replyInCardThread: embedInCard && !target.rootId });
        ctx.log('attachment.deferred', errorFields(e));
        continue;
      }
    }
    if (!cached) continue;
    const record = JSON.parse(cached) as PlatformMessage;
    if (record.type === 'image' && embedInCard && !standalone) {
      const imageKey = (JSON.parse(record.content) as { image_key?: string }).image_key;
      if (imageKey) {
        cardImages.push({ key: imageKey, name: attachment.name });
        continue;
      }
    }
    if (record.type === 'file' && embedInCard) {
      cardFiles.push(attachment.name);
      deferredOutbox.push({ key: outboxKey, record, replyInCardThread: !target.rootId });
      continue;
    }
    deferredOutbox.push({ key: outboxKey, record, replyInCardThread: false });
  }

  return { topImages, cardImages, cardFiles, failedVisuals, deferredOutbox };
}

export async function fullBodyFile(
  ctx: Pick<MediaSyncContext, 'config' | 'store' | 'feishu' | 'log'>,
  messageKey: string,
  text: string,
): Promise<PlatformMessage | undefined> {
  if (Buffer.byteLength(text) > Math.min(ctx.config.maxAttachmentBytes, 30_000_000)) return;
  const key = stableId('full-markdown', messageKey, text);
  const cached = ctx.store.attachment(key);
  if (cached) return JSON.parse(cached) as PlatformMessage;
  const retryKey = `attachmentRetry:${key}`;
  if (Number(ctx.store.meta(retryKey) ?? 0) > Date.now()) return;
  try {
    const file_key = await ctx.feishu.upload('file', Buffer.from(text), 'T3-完整正文.md');
    const file = { type: 'file', content: JSON.stringify({ file_key }) } as const;
    ctx.store.cacheAttachment(key, file);
    return file;
  } catch (e) {
    ctx.store.setMeta(retryKey, String(Date.now() + 300000));
    ctx.log('reply.attachment.deferred', errorFields(e));
  }
}
