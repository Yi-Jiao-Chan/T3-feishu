import type { CotItem, Json } from './types.js';

const text = (value: unknown): string => typeof value === 'string' ? value : '';
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];
const json = (value: unknown): string => value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);

export function clipPreview(value: string, limit: number): string {
  const points = Array.from(value);
  if (points.length <= limit) return value;
  const marker = '\n…（详情已省略，请在 T3 查看）\n';
  const budget = Math.max(0, limit - Array.from(marker).length), head = Math.ceil(budget * 2 / 3);
  return points.slice(0, head).join('') + marker + (budget > head ? points.slice(-(budget - head)).join('') : '');
}

export function publicToolText(value: string, credentials: string[] = []): string {
  for (const secret of credentials) if (secret) value = value.replaceAll(secret, '[敏感内容已省略]');
  return value.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' || c === '\t' ? c : '')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [敏感内容已省略]')
    .replace(/(\b[\w.-]*(?:secret|token|password|api[_-]?key)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[敏感内容已省略]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[敏感内容已省略]')
    .trim();
}

// Project the same public, typed fields T3 uses in its tool timeline. Never
// serialize the whole turn item, native metadata, provider settings or requests.
export function toolPreview(item: Json, credentials: string[] = []): Pick<CotItem, 'input' | 'output' | 'exitCode'> {
  let input = '', output = '';
  switch (item.type) {
    case 'command_execution': input = text(item.input); output = text(item.output); break;
    case 'dynamic_tool': input = json(item.input); output = json(item.output); break;
    case 'file_change':
      input = [text(item.fileName), ...rows(item.changes).map(c => `${text(c.operation)} ${text(c.path)}`)].filter(Boolean).join('\n');
      output = text(item.diffStr) || [typeof item.oldStr === 'string' ? '原内容：\n' + item.oldStr : '', typeof item.newStr === 'string' ? '新内容：\n' + item.newStr : ''].filter(Boolean).join('\n\n');
      break;
    case 'file_search':
      input = text(item.pattern);
      output = rows(item.results).map(r => `${text(r.fileName)}${typeof r.line === 'number' ? ':' + r.line : ''}${text(r.preview) ? '\n' + text(r.preview) : ''}`).join('\n\n');
      break;
    case 'web_search':
      input = Array.isArray(item.patterns) ? item.patterns.map(text).join('\n') : '';
      output = rows(item.results).map(r => [text(r.title), text(r.url), text(r.snippet)].filter(Boolean).join('\n')).join('\n\n');
      break;
    case 'subagent': input = text(item.prompt); output = text(item.result) || text(item.progress); break;
  }
  if (item.outputOmitted === true || item.promptOmitted === true || item.resultOmitted === true) output += '\n（工具详情暂未完整加载）';
  input = clipPreview(publicToolText(input, credentials), 1200);
  output = clipPreview(publicToolText(output, credentials), 2400);
  return {
    ...(input ? { input } : {}), ...(output ? { output } : {}),
    ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode as number } : {}),
  };
}

function shortLine(value: string, limit: number): string {
  const flat = value.replace(/\s+/gu, ' ').trim();
  if (!flat) return '';
  const chars = Array.from(flat);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : flat;
}

function shortPath(raw: string): string {
  const clean = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (!clean) return '';
  const parts = clean.split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : (parts[0] ?? clean);
}

// 为飞书 CoT 折叠条生成可读的短标题（覆盖全部 harness），避免只显示泛泛的「命令执行」「Read」。
export function toolSummaryTitle(item: Json, fallbackLabel: string, credentials: string[] = []): string {
  const clean = (value: string, limit = 44) => shortLine(publicToolText(value, credentials), limit);
  switch (item.type) {
    case 'command_execution': {
      const firstLine = text(item.input).split('\n').map(l => l.trim()).find(Boolean) ?? '';
      const cmd = clean(firstLine, 46);
      return cmd ? `执行：${cmd}` : fallbackLabel;
    }
    case 'file_change': {
      const paths = [text(item.fileName), ...rows(item.changes).map(c => text(c.path))].filter(Boolean);
      const unique = [...new Set(paths.map(p => shortPath(publicToolText(p, credentials))).filter(Boolean))];
      if (!unique.length) return fallbackLabel;
      const head = shortLine(unique[0]!, 38);
      return unique.length > 1 ? `修改 ${head} 等 ${unique.length} 个文件` : `修改 ${head}`;
    }
    case 'file_search': {
      const pattern = clean(text(item.pattern), 40);
      return pattern ? `搜索：${pattern}` : fallbackLabel;
    }
    case 'web_search': {
      const query = Array.isArray(item.patterns) ? clean(item.patterns.map(text).filter(Boolean)[0] ?? '', 40) : '';
      return query ? `网页搜索：${query}` : fallbackLabel;
    }
    case 'subagent': {
      const brief = clean(text(item.title) || text(item.prompt).split('\n')[0] || '', 40);
      return brief ? `子任务：${brief}` : fallbackLabel;
    }
    case 'dynamic_tool': {
      const name = publicToolText(text(item.toolName), credentials).slice(0, 64);
      const args = object(item.input);
      if (/^(?:read|read_file)$/i.test(name)) {
        const target = shortPath(publicToolText(text(args.Path) || text(args.path) || text(args.file_path), credentials));
        return target ? `读取 ${shortLine(target, 42)}` : '读取文件';
      }
      if (/^(?:edit|edit_file|write|write_file)$/i.test(name)) {
        const target = shortPath(publicToolText(text(args.Path) || text(args.path) || text(args.file_path), credentials));
        return target ? `修改 ${shortLine(target, 42)}` : '文件修改';
      }
      if (/^(?:grep|glob|find_by_name|grep_search)$/i.test(name)) {
        const pattern = clean(text(args.pattern) || text(args.Pattern) || text(args.Query), 40);
        return pattern ? `搜索：${pattern}` : '文件搜索';
      }
      return name || fallbackLabel;
    }
    default:
      return fallbackLabel;
  }
}
