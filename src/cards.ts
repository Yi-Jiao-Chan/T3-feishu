import { MAX_CARD_REQUEST_BYTES, markdown, markdownBody, safe, safeMarkdown, rewriteReferences } from './message-body.js';
import type { AnsweredRequest, Json, PlatformMessage, PendingRequest, Subagent, Target } from './types.js';

export interface HelpTableSection {
  title: string;
  rows: { cmd: string; desc: string }[];
}

export function helpCard(
  intro: string,
  sections: HelpTableSection[],
  extraPanel?: { title: string; content: string },
  note?: string,
): PlatformMessage {
  const elements: Json[] = [];
  if (intro.trim()) elements.push(markdown(intro));
  for (const section of sections) {
    if (!section.rows.length) continue;
    elements.push({ tag: 'markdown', content: `**${safe(section.title)}**`, text_size: 'normal_v2', margin: '0px' });
    elements.push({
      tag: 'table',
      page_size: Math.min(10, section.rows.length),
      row_height: 'auto',
      row_max_height: '300px',
      header_style: { background_style: 'grey', text_align: 'left', bold: true, lines: 1 },
      columns: [
        { name: 'cmd', display_name: '指令', data_type: 'lark_md', width: 'auto' },
        { name: 'desc', display_name: '功能说明', data_type: 'lark_md', width: 'auto' },
      ],
      rows: section.rows.map(row => ({
        cmd: safeMarkdown(row.cmd),
        desc: safeMarkdown(row.desc),
      })),
    });
  }
  if (extraPanel?.content.trim()) {
    elements.push(panel(extraPanel.title, extraPanel.content, false));
  }
  if (note?.trim()) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${safe(note)}</font>`, text_size: 'notation', margin: '0px' });
  }
  return {
    type: 'interactive',
    content: normalizeCardContent(JSON.stringify({
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      body: { padding: '12px 12px', vertical_spacing: '8px', elements },
    })),
  };
}

export type CardImage = { key: string; name: string };
export type FooterTagColor = 'neutral' | 'wathet' | 'turquoise' | 'blue' | 'indigo' | 'green' | 'orange' | 'red';
export type FooterTag = { text: string; color: FooterTagColor };
export type FooterMetricItem = { label: string; value: string };
export type FooterQuotaItem = { tag: string; color: FooterTagColor; reset?: string };
export interface FooterProgressBar {
  percent: number;
  color: 'blue' | 'green' | 'orange' | 'red';
}
export interface ReplyFooterLayout {
  identity: string;
  effort?: string;
  perf: string[];
  context?: { text: string; bar?: FooterProgressBar };
  cache?: { percent: number; color?: 'grey' | 'orange' | 'red'; label?: string };
  quotas?: { label: string; percent: number; bar: FooterProgressBar; reset?: string }[];
}
type CardOptions = {
  details?: string; source?: string; complete?: boolean; statusOnly?: boolean;
  model?: string; effort?: string; context?: string; footerTags?: FooterTag[]; footerMetrics?: FooterMetricItem[]; footerQuotas?: FooterQuotaItem[]; footerLayout?: ReplyFooterLayout; metrics?: string; mention?: string;
  bodyElements?: Json[];
  pageNote?: string;
  topImages?: CardImage[];
  images?: CardImage[];
  files?: string[];
  filesInThread?: boolean;
  failedVisuals?: string[];
};
export type CardButton = { label: string; token?: string; url?: string };

const footerText = (text:string):string => safe(text).replace(/[\\`*_\[\]~]/g,'\\$&');
function renderMiniBar(bar: FooterProgressBar): string {
  const clamped = Math.max(0, Math.min(100, bar.percent));
  let filled = Math.round(clamped / 20);
  if (clamped > 0 && filled === 0) filled = 1;
  const empty = 5 - filled;
  const filledPart = filled ? `<font color='${bar.color}'>${'▰'.repeat(filled)}</font>` : '';
  const emptyPart = empty ? `<font color='grey'>${'▱'.repeat(empty)}</font>` : '';
  return `${filledPart}${emptyPart}`;
}
function appendMentionToFooter(line: string, mentionId: string): string {
  return line.endsWith('</font>')
    ? `${line.slice(0, -7)} · </font><at id="${mentionId}"></at>`
    : `${line} <at id="${mentionId}"></at>`;
}
const subagentStatus: Record<Subagent['status'], string> = {
  idle: '已待命', pending: '排队中', running: '运行中', waiting: '等待中',
  completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已停止',
};
const subagentStatusColor: Record<Subagent['status'], string> = {
  idle: 'turquoise', pending: 'orange', running: 'blue', waiting: 'orange',
  completed: 'green', failed: 'red', cancelled: 'neutral', interrupted: 'neutral',
};
// 结束态之外的子任务让看板批次保持活跃；Antigravity 原生子代理完成后进入 idle，归入结束态。
export const finishedSubagentStatuses = new Set<Subagent['status']>(['idle', 'completed', 'failed', 'cancelled', 'interrupted']);

function formatCompactDuration(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60), remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60), remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}

function formatSubagentDuration(agent: Subagent): string | undefined {
  const start = Date.parse(agent.startedAt ?? '');
  if (!Number.isFinite(start)) return undefined;
  if (finishedSubagentStatuses.has(agent.status)) {
    const end = Date.parse(agent.completedAt ?? '');
    if (!Number.isFinite(end) || end < start) return undefined;
    return formatCompactDuration(end - start);
  }
  const mins = Math.floor((Date.now() - start) / 60_000);
  if (mins < 1) return undefined;
  const hr = Math.floor(mins / 60), remMin = mins % 60;
  return `已跑 ${hr ? (remMin ? `${hr}h ${remMin}m` : `${hr}h`) : `${mins}m`}`;
}

function subagentStatusTag(agent: Subagent): string {
  if (agent.status === 'idle') {
    return agent.completedAt || agent.detail
      ? "<text_tag color='green'>已完成</text_tag>"
      : "<text_tag color='turquoise'>已待命</text_tag>";
  }
  return `<text_tag color='${subagentStatusColor[agent.status]}'>${subagentStatus[agent.status]}</text_tag>`;
}

// 清洗子 Agent 摘要：去掉模型回退提示、硬截断尾巴以及压扁后的 Markdown 符号噪声，
// 让主群状态卡只展示干净易读的一两行摘要。
function cleanSubagentDetail(raw?: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/^Requested model\b[^\n]*?the provider reported running\s+\S+?\.(?:\s+|$)/i, '')
    .replace(/(?:\.\.\.|…)\s*（详情已省略，请在 T3 查看）[\s\S]*$/u, '')
    .replace(/```[\w-]*\s*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/`+/g, '')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/(?:^|\s)#{1,6}\s+/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return '';
  return text;
}

function truncateText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}

const compactCard = (elements: Json[]): PlatformMessage => ({
  type: 'interactive',
  content: normalizeCardContent(JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'compact' },
    body: { padding: '12px 12px', vertical_spacing: '6px', elements },
  })),
});

export function compactProviderLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  if (!trimmed) return undefined;
  return /^claude\s+code$/i.test(trimmed) ? 'Claude' : trimmed;
}

export function compactModelName(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

export function subagentCard(agent: Subagent, interactive: boolean, origin?: string): PlatformMessage {
  const finished = finishedSubagentStatuses.has(agent.status);
  const titleLine = `${subagentStatusTag(agent)} **${footerText(agent.title)}**`;
  const meta = [
    compactProviderLabel(agent.harness),
    compactModelName(agent.model),
    formatSubagentDuration(agent),
    agent.stepCount ? `${agent.stepCount} 步` : undefined,
  ].filter((value): value is string => Boolean(value)).map(footerText).join(' · ');
  const elements: Json[] = [
    { tag: 'markdown', content: meta ? `${titleLine}\n<font color='grey'>${meta}</font>` : titleLine, margin: '0px' },
  ];
  const cleaned = finished
    ? (cleanSubagentDetail(agent.detail) || cleanSubagentDetail(agent.activity))
    : (cleanSubagentDetail(agent.activity) || cleanSubagentDetail(agent.detail));
  if (cleaned) {
    const brief = truncateText(cleaned, 100);
    elements.push({ tag: 'markdown', content: `<font color='grey'>${footerText(brief)}</font>`, text_size: 'notation', margin: '0px' });
    if (brief !== cleaned) {
      elements.push(panel('展开摘要', footerText(cleaned), false));
    }
  }
  const baseHint = interactive
    ? (finished ? '回复话题查看或继续' : '回复话题继续 · /stop 停止')
    : '仅同步状态';
  const originPrefix = origin ? `来自${truncateText(origin, 36)} · ` : '';
  const hint = `${originPrefix}${baseHint}`;
  elements.push({ tag: 'hr', margin: '0px' });
  elements.push({ tag: 'markdown', content: `<font color='grey'>${footerText(hint)}</font>`, text_size: 'notation', margin: '0px' });
  return compactCard(elements);
}

// 不可交互的只读子任务聚合在所属会话的一张看板卡里，避免每派发一个子任务就单独发一张卡刷屏。
export function subagentBoardCard(
  agents: Subagent[],
  options?: { heading?: string; part?: number; totalCount?: number },
): PlatformMessage {
  const finishedCount = agents.filter(agent => finishedSubagentStatuses.has(agent.status)).length;
  const failedCount = agents.filter(agent => agent.status === 'failed').length;
  const runningCount = agents.filter(agent => agent.status === 'running').length;
  const pendingCount = agents.filter(agent => agent.status === 'pending').length;
  const waitingCount = agents.filter(agent => agent.status === 'waiting').length;
  const allDone = finishedCount === agents.length && agents.length > 0;
  const tagColor = allDone ? (failedCount ? 'red' : 'green') : 'blue';
  const baseHeading = options?.heading || '子任务进度';
  const heading = !options?.heading && options?.part && options.part > 1 ? `${baseHeading} #${options.part}` : baseHeading;
  const headerTag = `<text_tag color='${tagColor}'>${safe(heading)}</text_tag>`;
  const bar = renderMiniBar({
    percent: Math.round(finishedCount * 100 / Math.max(1, agents.length)),
    color: failedCount ? 'red' : allDone ? 'green' : 'blue',
  });
  const isOverview = options?.totalCount !== undefined;
  let totalSpan: string | undefined;
  if (allDone && !isOverview) {
    const starts = agents.map(agent => Date.parse(agent.startedAt ?? '')).filter(Number.isFinite);
    const ends = agents.map(agent => Date.parse(agent.completedAt ?? '')).filter(Number.isFinite);
    if (starts.length && ends.length) {
      const minStart = Math.min(...starts), maxEnd = Math.max(...ends);
      if (maxEnd >= minStart) totalSpan = formatCompactDuration(maxEnd - minStart);
    }
  }
  const subParts: string[] = [];
  if (failedCount) subParts.push(`失败 ${failedCount}`);
  if (runningCount) subParts.push(`运行中 ${runningCount}`);
  if (pendingCount) subParts.push(`排队中 ${pendingCount}`);
  if (waitingCount) subParts.push(`等待中 ${waitingCount}`);
  if (totalSpan) subParts.push(`总耗时 ${totalSpan}`);
  const header = `${headerTag} ${bar} **已完成 ${finishedCount} / ${agents.length}**${subParts.length ? ` <font color='grey'>· ${subParts.join(' · ')}</font>` : ''}`;
  const footerHint = isOverview
    ? (options.totalCount! > agents.length
        ? `仅展示最近 ${agents.length} / ${options.totalCount} 个子任务`
        : `共 ${agents.length} 个子任务`)
    : (allDone ? '本轮子任务已结束 · /agents 查看全部' : '发 /agents 查看本会话全部子任务');

  const measureBoard = (msg: PlatformMessage): number => Buffer.byteLength(JSON.stringify(
    feishuSendBody({ chatId: 'oc_00000000000000000000000000000000' }, msg, '00000000-0000-4000-8000-000000000000'),
  ));

  const buildBoard = (briefLimit: number, panelLimit: number): PlatformMessage => {
    const elements: Json[] = [
      { tag: 'markdown', content: header, margin: '0px' },
    ];
    const details: { title: string; failed: boolean; text: string }[] = [];
    for (const agent of agents) {
      const finished = finishedSubagentStatuses.has(agent.status);
      const title = briefLimit < 0 ? truncateText(agent.title, 60) : agent.title;
      const lines: string[] = [`${subagentStatusTag(agent)} **${footerText(title)}**`];
      const meta = [
        compactProviderLabel(agent.harness),
        compactModelName(agent.model),
        formatSubagentDuration(agent),
        agent.stepCount ? `${agent.stepCount} 步` : undefined,
      ].filter((value): value is string => Boolean(value)).map(footerText).join(' · ');
      if (meta) lines.push(`<font color='grey'>${meta}</font>`);
      const cleaned = finished
        ? (cleanSubagentDetail(agent.detail) || cleanSubagentDetail(agent.activity))
        : (cleanSubagentDetail(agent.activity) || cleanSubagentDetail(agent.detail));
      if (cleaned) {
        const brief = briefLimit > 0 ? truncateText(cleaned, briefLimit) : '';
        if (brief) lines.push(`<font color='grey'>↳ ${footerText(brief)}</font>`);
        if (panelLimit > 0 && (agent.status === 'failed' || brief !== cleaned)) {
          details.push({ title: agent.title, failed: agent.status === 'failed', text: cleaned });
        }
      }
      elements.push({ tag: 'markdown', content: lines.join('\n'), margin: '0px' });
    }
    if (panelLimit > 0 && details.length) {
      const hasFailed = details.some(entry => entry.failed);
      const panelTitle = hasFailed
        ? `查看失败与完整摘要 (${details.length})`
        : `查看完整摘要 (${details.length})`;
      const chunks: string[] = [];
      let used = 0;
      const perEntryLimit = Math.min(600, Math.max(120, Math.floor(panelLimit / Math.max(1, details.length))));
      for (const entry of details) {
        const prefix = `**${footerText(truncateText(entry.title, 80))}**\n`;
        const sepLen = chunks.length ? 2 : 0;
        const available = panelLimit - used - sepLen - prefix.length;
        if (available < 30) break;
        const clipped = truncateText(entry.text, Math.min(perEntryLimit, available));
        const body = `${prefix}${footerText(clipped)}`;
        if (used + sepLen + body.length > panelLimit) {
          const textBudget = Math.floor((panelLimit - used - sepLen - prefix.length) * 0.7);
          if (textBudget < 20) break;
          chunks.push(`${prefix}${footerText(truncateText(entry.text, textBudget))}`);
          break;
        }
        chunks.push(body);
        used += sepLen + body.length;
      }
      if (chunks.length) elements.push(panel(panelTitle, chunks.join('\n\n'), false));
    }
    elements.push({ tag: 'hr', margin: '0px' });
    elements.push({ tag: 'markdown', content: `<font color='grey'>${footerText(footerHint)}</font>`, text_size: 'notation', margin: '0px' });
    return compactCard(elements);
  };

  for (const [briefLimit, panelLimit] of [
    [110, 3200],
    [110, 1600],
    [110, 0],
    [60, 0],
    [0, 0],
    [-1, 0],
  ] as const) {
    const candidate = buildBoard(briefLimit, panelLimit);
    if (measureBoard(candidate) <= MAX_CARD_REQUEST_BYTES) return candidate;
  }
  return buildBoard(-1, 0);
}
const panel = (title: string, content: string, expanded = false): Json => ({
  tag:'collapsible_panel',expanded,padding:'0px',vertical_spacing:'4px',margin:'0px',
  header:{title:{tag:'plain_text',content:title,text_size:'notation',text_color:'grey'},padding:'0px',
    icon:{tag:'standard_icon',token:'down-small-ccm_outlined',size:'16px 16px'},icon_position:'right'},
  elements:[markdown(content,'notation')],
});

const EMAIL_RE = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

// 飞书会扫描整张卡片 JSON（含行内代码/代码块）并拦截邮箱格式（230028）；
// 使用纯 ASCII 的 (at) 替换 @，既绕过拦截又避免 <A> 触发 HTML 标签或 &lt;A&gt; 在代码区原样露出。
export function maskEmails(text: string): string {
  if (!text.includes('@')) return text;
  return text.replace(EMAIL_RE, '$1(at)$2');
}

export function normalizeCardContent(content: string): string {
  const hasRef = content.includes('t3-context://') || content.toLowerCase().includes('file://');
  const hasAt = content.includes('@');
  if (!hasRef && !hasAt) return content;
  let changed = false;
  const document = JSON.parse(content, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const element = value as Json;
      if (element.tag === 'markdown' && typeof element.content === 'string') {
        // Mac's composer embeds local attachment references in its Markdown.
        // Feishu treats image URLs as image keys and cannot open file:// links.
        let text = hasRef ? rewriteReferences(element.content, true) : element.content;
        if (hasAt) text = maskEmails(text);
        changed ||= text !== element.content;
        element.content = text;
      } else if ((element.tag === 'lark_md' || element.tag === 'plain_text') && typeof element.content === 'string' && hasAt) {
        const text = maskEmails(element.content);
        changed ||= text !== element.content;
        element.content = text;
      } else if (element.tag === 'table' && Array.isArray(element.rows) && hasAt) {
        for (const row of element.rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
          for (const [col, cell] of Object.entries(row as Json)) {
            if (typeof cell !== 'string') continue;
            const text = maskEmails(cell);
            if (text !== cell) {
              changed = true;
              (row as Json)[col] = text;
            }
          }
        }
      }
    }
    return value;
  });
  return changed ? JSON.stringify(document) : content;
}

// Share the transport shape with the size check, including the escaped card
// JSON, UUID, and the group or topic routing fields.
export function feishuSendBody(target:Target,message:PlatformMessage,uuid:string):Json {
  const content=message.type==='interactive'?normalizeCardContent(message.content):message.content;
  const data={msg_type:message.type,content,uuid};
  return target.rootId?{...data,reply_in_thread:true}:{...data,receive_id:target.chatId};
}

const titleTagColors: Record<string, string> = {
  'T3 侧聊': 'purple',
  '需要审批': 'orange',
  '需要回答': 'blue',
  '新建 T3 会话': 'blue',
  '审批已处理': 'green',
  '已回答': 'green',
  '会话已创建': 'green',
  '输入已确认': 'green',
  '请求已结束': 'neutral',
  '输入未被接受': 'red',
  '附件暂未同步': 'red',
  'T3 连接异常': 'red',
  'T3 连接已恢复': 'green',
  '输入尚未确认': 'orange',
  'T3 飞书': 'turquoise',
  '已排队': 'orange',
  '队列已暂停': 'orange',
  '正在追加引导': 'orange',
  '已追加引导': 'blue',
  '已进入会话': 'blue',
  '已完成': 'green',
  '执行失败': 'red',
  '追加引导未送达': 'red',
  '任务中断': 'neutral',
  '已移除': 'neutral',
};

function taggedTitle(title: string): string {
  const color = titleTagColors[title];
  return color ? `<text_tag color='${color}'>${safe(title)}</text_tag>` : safe(title);
}

function buttonType(label: string): 'primary' | 'danger' | 'default' {
  if (/^(?:允许一次|同意|提交回答|提交|创建会话|追加引导|继续执行|前往新群)$/.test(label)) return 'primary';
  if (/^(?:拒绝|取消|移除)$/.test(label)) return 'danger';
  return 'default';
}

function imageElements(images: CardImage[]): Json[] {
  const nodes: Json[] = [];
  let i = 0;
  while (i < images.length) {
    const remaining = images.length - i;
    if (remaining === 1) {
      const img = images[i]!;
      nodes.push({
        tag: 'img',
        img_key: img.key,
        alt: { tag: 'plain_text', content: img.name.slice(0, 100) || '图片' },
        preview: true,
        margin: '0px',
      });
      i += 1;
    } else if (remaining === 2) {
      nodes.push({
        tag: 'img_combination',
        combination_mode: 'double',
        img_list: images.slice(i, i + 2).map(img => ({ img_key: img.key })),
        margin: '0px',
      });
      i += 2;
    } else if (remaining === 4) {
      nodes.push({
        tag: 'img_combination',
        combination_mode: 'bisect',
        img_list: images.slice(i, i + 4).map(img => ({ img_key: img.key })),
        margin: '0px',
      });
      i += 4;
    } else {
      nodes.push({
        tag: 'img_combination',
        combination_mode: 'triple',
        img_list: images.slice(i, i + 3).map(img => ({ img_key: img.key })),
        margin: '0px',
      });
      i += 3;
    }
  }
  return nodes;
}

export function card(title: string, text: string, buttons: CardButton[] = [], questions?: PendingRequest['questions'], options: CardOptions = {}): PlatformMessage {
  const reply = title === 'T3 回复' || title === 'Agy / T3 回复' || title === 'T3 正在回复';
  const streaming = title === 'T3 正在回复';
  const input = title === '用户消息';
  const sideChat = title === 'T3 侧聊';
  const progress = title === '执行进度';
  const thinking = title === '思考过程';
  const interaction = title === '需要审批' || title === '需要回答' || title === '已回答' || title === '审批已处理';
  const elements: Json[] = [];
  const body = text || '（无文字内容）';
  if (options.statusOnly) {
    const line = text
      ? `${taggedTitle(title)} <font color='grey'>· ${safe(text)}</font>`
      : taggedTitle(title);
    elements.push({ tag: 'markdown', content: line, text_size: 'notation', margin: '0px' });
  } else if (thinking) {
    elements.push(panel(options.complete ? '思考过程' : '思考中', body));
  } else if (progress) {
    const complete=options.complete ?? text.includes('本轮已结束');
    const history=panel(complete?'本轮已结束':'执行中',body,!complete);
    Object.assign(history.header as Json,{width:'auto_when_fold',icon_position:'follow_text'});
    elements.push(history);
  } else {
    if (!reply && !input) {
      elements.push({ tag: 'markdown', content: taggedTitle(title), margin: '0px' });
    }
    if (input) {
      const label = options.source || '用户消息';
      const color = label.startsWith('侧聊回传') ? 'purple' : (label === '定时任务' || label === 'Webhook 触发') ? 'turquoise' : 'wathet';
      elements.push({ tag: 'markdown', content: `<text_tag color='${color}'>${safe(label)}</text_tag>`, margin: '0px' });
    }
    const hasAttachments = Boolean(options.topImages?.length || options.images?.length || options.files?.length || options.failedVisuals?.length);
    if (options.topImages?.length) elements.push(...imageElements(options.topImages));
    const bodyNodes = reply || input
      ? (options.bodyElements?.length ? options.bodyElements : (text || !hasAttachments ? markdownBody(body) : []))
      : [markdown(body)];
    elements.push(...bodyNodes);
    if (options.images?.length) elements.push(...imageElements(options.images));
    if (options.files?.length) {
      const names = options.files.map(name => footerText(name.slice(0, 80))).join('、');
      const prefix = options.filesInThread ? '附件（见回复话题）：' : '附件：';
      elements.push({ tag: 'markdown', content: `<font color='grey'>${prefix}${names}</font>`, text_size: 'notation', margin: '0px' });
    }
    if (options.failedVisuals?.length) {
      const notes = options.failedVisuals
        .map(name => `<font color='grey'>可视化「${footerText(name.slice(0, 80))}」暂未同步，请在 T3 查看</font>`)
        .join('\n');
      elements.push({ tag: 'markdown', content: notes, text_size: 'notation', margin: '0px' });
    }
    if (options.details) elements.push(panel('详情', options.details));
    if (sideChat) {
      elements.push({ tag: 'hr', margin: '0px' });
      elements.push({ tag: 'markdown', content: `<font color='grey'>在「回复话题」中继续侧聊</font>`, text_size: 'notation', margin: '0px' });
    }
    if (reply) {
      const hasMention=/^ou_[\w-]+$/.test(options.mention??'');
      elements.push({tag:'hr',margin:'0px'});
      if(options.pageNote){
        const mention=hasMention?` · </font><at id="${options.mention}"></at>`:'</font>';
        elements.push({tag:'markdown',content:`<font color='grey'>${footerText(options.pageNote)}${mention}`,text_size:'notation',margin:'0px'});
      }else if(options.footerLayout){
        const layout=options.footerLayout;
        const line1Parts:string[]=[`<text_tag color='indigo'>${safe(layout.identity)}</text_tag>`];
        const perfText=layout.perf.map(footerText).join(' · ');
        if(layout.effort&&perfText){
          line1Parts.push(`<font color='grey'>${footerText(layout.effort)} │ ${perfText}</font>`);
        }else if(layout.effort){
          line1Parts.push(`<font color='grey'>${footerText(layout.effort)}</font>`);
        }else if(perfText){
          line1Parts.push(`<font color='grey'>${perfText}</font>`);
        }
        if(streaming){
          line1Parts.push(`<font color='blue'>生成中…</font>`);
        }
        let line1=line1Parts.join(' ');

        const leftSegments:string[]=[];
        if(layout.context){
          const ctxText=`<font color='grey'>${footerText(layout.context.text)}</font>`;
          leftSegments.push(layout.context.bar?`${renderMiniBar(layout.context.bar)} ${ctxText}`:ctxText);
        }
        if(layout.cache){
          const color=layout.cache.color??'grey';
          const cacheLabel=layout.cache.label?footerText(layout.cache.label):`缓存 ${layout.cache.percent}%`;
          leftSegments.push(`<font color='${color}'>${cacheLabel}</font>`);
        }
        const rightSegments:string[]=[];
        for(const q of layout.quotas??[]){
          const suffix=`${q.percent}%${q.reset?` (${footerText(q.reset)})`:''}`;
          rightSegments.push(`<font color='grey'>${footerText(q.label)} </font>${renderMiniBar(q.bar)}<font color='grey'> ${suffix}</font>`);
        }
        const leftJoined=leftSegments.join(`<font color='grey'> · </font>`);
        const rightJoined=rightSegments.join(`<font color='grey'> · </font>`);
        let line2=[leftJoined,rightJoined].filter(Boolean).join(`<font color='grey'> │ </font>`);

        if(line2){
          if(hasMention)line2=appendMentionToFooter(line2,options.mention!);
          elements.push({tag:'markdown',content:line1,text_size:'notation',margin:'0px'});
          elements.push({tag:'markdown',content:line2,text_size:'notation',margin:'0px'});
        }else{
          if(hasMention)line1=appendMentionToFooter(line1,options.mention!);
          elements.push({tag:'markdown',content:line1,text_size:'notation',margin:'0px'});
        }
      }else{
        const runtime=options.model?`**${footerText(options.model)}**`:undefined;
        const effort=options.effort?`(${footerText(options.effort)})`:undefined;
        const source=options.source||(runtime?undefined:'T3');
        const hasTags=Boolean(options.footerTags?.length);
        const details=[source&&footerText(source),[runtime,effort].filter(Boolean).join(' '),
          !hasTags&&options.context&&footerText(options.context)].filter(Boolean).join(' · ');
        const tags=hasTags
          ?` ${options.footerTags!.map(tag=>`<text_tag color='${tag.color}'>${safe(tag.text)}</text_tag>`).join(' ')}`
          :'';
        const mention=hasMention?` · </font><at id="${options.mention}"></at>`:'</font>';
        if(options.footerMetrics?.length||options.footerQuotas?.length){
          const chunks:string[]=[];
          if(options.footerMetrics?.length){
            const metricStr=options.footerMetrics.map(item=>`**${footerText(item.label)}** ${footerText(item.value)}`).join(' · ');
            chunks.push(`<font color='grey'>${metricStr}</font>`);
          }
          if(options.footerQuotas?.length){
            const quotaStr=options.footerQuotas.map(q=>
              `<text_tag color='${q.color}'>${safe(q.tag)}</text_tag>${q.reset?` <font color='grey'>${footerText(q.reset)}</font>`:''}`,
            ).join('  ');
            chunks.push(quotaStr);
          }
          let line2=chunks.join('  ');
          if(hasMention)line2=appendMentionToFooter(line2,options.mention!);
          elements.push({tag:'markdown',content:`<font color='grey'>${details}</font>${tags}`,text_size:'notation',margin:'0px'});
          elements.push({tag:'markdown',content:line2,text_size:'notation',margin:'0px'});
        }else if(options.metrics){
          elements.push({tag:'markdown',content:`<font color='grey'>${details}</font>${tags}`,text_size:'notation',margin:'0px'});
          elements.push({tag:'markdown',content:`<font color='grey'>${footerText(options.metrics)}${mention}`,text_size:'notation',margin:'0px'});
        }else if(hasTags){
          elements.push({tag:'markdown',content:`<font color='grey'>${details}</font>${tags}${hasMention?` <at id="${options.mention}"></at>`:''}`,text_size:'notation',margin:'0px'});
        }else{
          elements.push({tag:'markdown',content:`<font color='grey'>${details}${mention}`,text_size:'notation',margin:'0px'});
        }
      }
    }
  }
  const button = (b: CardButton): Json => ({
    tag:'button',text:{tag:'plain_text',content:b.label},type:buttonType(b.label),size:'small',
    behaviors:[b.url ? {type:'open_url',default_url:b.url} : {type:'callback',value:{token:b.token}}],
  });
  if (questions?.length && buttons[0]?.token) {
    const fields: Json[] = [];
    questions.forEach((q,i) => {
      fields.push(markdown(q.text));
      if (q.options.length) {
        fields.push({tag:q.multiple?'multi_select_static':'select_static',name:`q${i}`,required:q.required !== false,width:'fill',
          placeholder:{tag:'plain_text',content:q.multiple?'请选择答案（可多选）':'请选择一个答案'},
          ...(!q.multiple&&q.initialIndex!==undefined&&q.initialIndex>=0&&q.initialIndex<q.options.length?{initial_option:`option_${q.initialIndex}`}:{}),
          options:q.options.map((label,index)=>({text:{tag:'plain_text',content:label},value:`option_${index}`}))});
      } else {
        fields.push({tag:'input',name:`q${i}`,input_type:'multiline_text',required:q.required !== false,width:'fill',
          placeholder:{tag:'plain_text',content:q.placeholder??'输入回答'},
          ...(q.defaultValue?{default_value:q.defaultValue}:{}),
          max_length:1000,rows:1,auto_resize:true,max_rows:4});
      }
    });
    // Card 2.0 drops the legacy top-level value on form buttons. Match
    // FeiRelay's callback behavior and retain the token in the form button name.
    fields.push({tag:'button',text:{tag:'plain_text',content:buttons[0].label},type:buttonType(buttons[0].label),size:'small',
      name:`submit_${buttons[0].token}`,form_action_type:'submit',
      behaviors:[{type:'callback',value:{token:buttons[0].token}}]});
    elements.push({tag:'form',name:'answers',elements:fields});
  } else if (buttons.length) {
    elements.push({tag:'column_set',flex_mode:'none',horizontal_spacing:'8px',columns:buttons.map(b => ({tag:'column',width:'auto',padding:'0px',elements:[button(b)]}))});
  }
  return {type:'interactive',content:normalizeCardContent(JSON.stringify({schema:'2.0',config:{update_multi:true,width_mode:reply || input || interaction || progress || thinking || (title === 'T3 飞书' && body.length > 260) ? 'default' : 'compact'},body:{padding:'12px 12px',vertical_spacing:'6px',elements}}))};
}

export interface NewSessionPickerSpec {
  intro: string;
  projects: string[];
  projectIndex?: number;
  projectToken: string;
  workspaceOptions: string[];
  workspaceIndex: number;
  workspaceToken: string;
  workspaceNote?: string;
  branches?: string[];
  branchIndex?: number;
  models: string[];
  modelIndex?: number;
  modelToken?: string;
  runtimeModes: string[];
  runtimeModeIndex: number;
  runtimeModeToken?: string;
  efforts: string[];
  effortIndex: number;
  effortToken?: string;
  firstInput?: string;
  firstInputRequired?: boolean;
  quotedPreview?: string;
  submitToken: string;
}

function labeledSelect(
  label: string,
  options: string[],
  opts: { name?: string; required?: boolean; initialIndex?: number; placeholder?: string; callbackToken?: string },
): Json[] {
  const select: Json = {
    tag: 'select_static',
    width: 'fill',
    placeholder: { tag: 'plain_text', content: opts.placeholder ?? '请选择' },
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.required !== undefined ? { required: opts.required } : {}),
    ...(opts.initialIndex !== undefined && opts.initialIndex >= 0 && opts.initialIndex < options.length
      ? { initial_option: `option_${opts.initialIndex}` } : {}),
    options: options.map((content, index) => ({ text: { tag: 'plain_text', content }, value: `option_${index}` })),
    ...(opts.callbackToken ? { behaviors: [{ type: 'callback', value: { token: opts.callbackToken } }] } : {}),
  };
  return [markdown(`**${label}**`), select];
}

function twoColumnRow(left: Json[], right: Json[]): Json {
  return {
    tag: 'column_set',
    flex_mode: 'bisect',
    horizontal_spacing: '8px',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '4px', elements: left },
      { tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '4px', elements: right },
    ],
  };
}

export function newSessionPickerCard(spec: NewSessionPickerSpec): PlatformMessage {
  const elements: Json[] = [
    { tag: 'markdown', content: taggedTitle('新建 T3 会话'), margin: '0px' },
    markdown(spec.intro),
    twoColumnRow(
      labeledSelect('项目', spec.projects, {
        initialIndex: spec.projectIndex,
        placeholder: '选择项目',
        callbackToken: spec.projectToken,
      }),
      labeledSelect('工作区', spec.workspaceOptions, {
        initialIndex: spec.workspaceIndex,
        placeholder: '选择工作区',
        callbackToken: spec.workspaceToken,
      }),
    ),
  ];
  if (spec.workspaceNote) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${safe(spec.workspaceNote)}</font>`, text_size: 'notation', margin: '0px' });
  }
  // 将模型、审批模式、思考强度置于表单外并挂独立回调，避免切换项目/工作区 PATCH 卡片时清空已选项。
  if (spec.models.length) {
    elements.push(...labeledSelect('模型', spec.models, {
      initialIndex: spec.modelIndex,
      placeholder: '选择模型',
      callbackToken: spec.modelToken,
    }));
  }
  const runtimeField = labeledSelect('审批模式', spec.runtimeModes, {
    initialIndex: spec.runtimeModeIndex,
    placeholder: '选择审批模式',
    callbackToken: spec.runtimeModeToken,
  });
  if (spec.efforts.length) {
    elements.push(twoColumnRow(
      runtimeField,
      labeledSelect('思考强度', spec.efforts, {
        initialIndex: spec.effortIndex,
        placeholder: '选择思考强度',
        callbackToken: spec.effortToken,
      }),
    ));
  } else {
    elements.push(...runtimeField);
  }
  elements.push({ tag: 'hr', margin: '0px' });

  const formFields: Json[] = [];
  if (spec.branches?.length) {
    formFields.push(twoColumnRow(
      labeledSelect('基线分支', spec.branches, {
        name: 'baseRef',
        required: true,
        initialIndex: spec.branchIndex ?? 0,
        placeholder: '选择基线分支',
      }),
      [
        markdown('**新分支名** <font color=\'grey\'>可选</font>'),
        {
          tag: 'input',
          name: 'branch',
          input_type: 'text',
          required: false,
          width: 'fill',
          placeholder: { tag: 'plain_text', content: '留空自动生成' },
          max_length: 120,
        },
      ],
    ));
  }
  if (spec.quotedPreview) {
    formFields.push({
      tag: 'markdown',
      content: `<font color='grey'>📎 已附带引用消息：${footerText(spec.quotedPreview)}</font>`,
      text_size: 'notation',
      margin: '0px',
    });
  }
  formFields.push(markdown('**首轮输入**'));
  formFields.push({
    tag: 'input',
    name: 'firstInput',
    input_type: 'multiline_text',
    required: spec.firstInputRequired !== false,
    width: 'fill',
    placeholder: {
      tag: 'plain_text',
      content: spec.quotedPreview ? '补充任务要求（留空则直接发送引用消息）' : '发送给新会话的首轮任务',
    },
    ...(spec.firstInput ? { default_value: spec.firstInput } : {}),
    max_length: 1000,
    rows: 1,
    auto_resize: true,
    max_rows: 4,
  });
  formFields.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '创建会话' },
    type: 'primary',
    size: 'small',
    name: `submit_${spec.submitToken}`,
    form_action_type: 'submit',
    behaviors: [{ type: 'callback', value: { token: spec.submitToken } }],
  });
  elements.push({ tag: 'form', name: 'answers', elements: formFields });

  return {
    type: 'interactive',
    content: normalizeCardContent(JSON.stringify({
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      body: { padding: '12px 12px', vertical_spacing: '6px', elements },
    })),
  };
}
export function answeredCard(request: AnsweredRequest): PlatformMessage {
  return card('已回答',request.questions.map(question=>{
    const answer=request.answers[question.id];
    return `${question.text}\n\n你的回答：${answer?.length?answer.join('、'):'未填写'}`;
  }).join('\n\n'));
}
export function splitText(text: string, limit = 6000): string[] {
  const safeLimit = Math.max(1, Math.trunc(limit));
  const value = text || '（无文字内容）';
  if (value.length <= safeLimit) return [value];
  const chars = Array.from(value), parts:string[]=[];
  for(let i=0;i<chars.length;i+=safeLimit) parts.push(chars.slice(i,i+safeLimit).join(''));
  return parts;
}
export function errorCode(error: unknown): string {
  // Errors from either platform may embed tokens, URLs or message bodies.
  return error instanceof Error ? error.constructor.name : 'UnknownError';
}

export function errorFields(error: unknown): { kind: string; status?: number; code?: number } {
  const fields: { kind: string; status?: number; code?: number } = { kind: errorCode(error) };
  if (error && typeof error === 'object') {
    const { status, code } = error as { status?: unknown; code?: unknown };
    if (typeof status === 'number' && Number.isSafeInteger(status)) fields.status = status;
    if (typeof code === 'number' && Number.isSafeInteger(code)) fields.code = code;
  }
  return fields;
}
