import { clipPreview } from './tool-preview.js';
import type { CotItem } from './types.js';

function code(text: string): string {
  let maxTicks = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}text\n${text}\n${fence}`;
}

// Bound the actual twice-encoded event, preserving space for both command and
// output. JSON escaping and multibyte characters count towards Feishu's limit.
export function toolContent(item: CotItem, prefix: string, fits: (content: string) => boolean): string {
  const input = item.input ?? '', output = item.output ?? '';
  const inLength = Array.from(input).length, outLength = Array.from(output).length;
  const outputClip = item.status === 'failed' || (item.exitCode !== undefined && item.exitCode !== 0) ? { tailHeavy: true } : undefined;
  const build = (budget: number) => {
    let inCount = Math.min(inLength, budget), outCount = 0;
    if (outLength) {
      inCount = Math.min(inLength, Math.floor(budget / 3));
      outCount = Math.min(outLength, budget - inCount);
      inCount = Math.min(inLength, budget - outCount);
    }
    return [prefix, input ? '执行内容：\n' + code(clipPreview(input, inCount)) : '', output ? '结果：\n' + code(clipPreview(output, outCount, outputClip)) : ''].filter(Boolean).join('\n\n');
  };
  let lo = 0, hi = inLength + outLength;
  const full = build(hi);
  if (fits(full)) return full;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(build(mid))) lo = mid; else hi = mid - 1;
  }
  return build(lo);
}
