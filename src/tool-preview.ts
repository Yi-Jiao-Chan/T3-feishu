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
  if (item.outputOmitted === true || item.promptOmitted === true || item.resultOmitted === true) output += '\n（工具详情暂未完整加载，稍后重试）';
  input = clipPreview(publicToolText(input, credentials), 1200);
  output = clipPreview(publicToolText(output, credentials), 2400);
  return {
    ...(input ? { input } : {}), ...(output ? { output } : {}),
    ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode as number } : {}),
  };
}
