import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cachedChrome: string | null | undefined;

export function findChromiumBinary(env = process.env, home = homedir()): string | undefined {
  if (env === process.env && home === homedir() && cachedChrome !== undefined) {
    return cachedChrome ?? undefined;
  }
  const resolved = resolveChromiumBinary(env, home);
  if (env === process.env && home === homedir()) {
    cachedChrome = resolved ?? null;
  }
  return resolved;
}

function resolveChromiumBinary(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const explicit = env.T3_FEISHU_CHROME_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const pwDir = join(home, '.cache', 'ms-playwright');
  if (existsSync(pwDir)) {
    try {
      const entries = readdirSync(pwDir);
      const versions = (prefix: string) => entries
        .filter(name => name.startsWith(prefix))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));

      for (const dir of versions('chromium-')) {
        for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const full = join(pwDir, dir, rel);
          if (existsSync(full)) return full;
        }
      }
      for (const dir of versions('chromium_headless_shell-')) {
        for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
          const full = join(pwDir, dir, rel);
          if (existsSync(full)) return full;
        }
      }
    } catch { /* ignore cache read errors */ }
  }

  for (const sysPath of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  ]) {
    if (existsSync(sysPath)) return sysPath;
  }
  return undefined;
}

export interface HtmlScreenshotOptions {
  width?: number;
  height?: number;
  timeoutMs?: number;
  chromePath?: string;
}

export async function renderHtmlToPng(
  htmlPath: string,
  options: HtmlScreenshotOptions = {},
): Promise<Uint8Array | undefined> {
  const chrome = options.chromePath ?? findChromiumBinary();
  if (!chrome) return undefined;
  const width = clampInt(options.width ?? 728, 320, 1440);
  const height = clampInt((options.height ?? 800) + 24, 240, 4000);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-shot-'));
  const outPath = join(dir, 'visual.png');
  try {
    await execFileAsync(chrome, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--window-size=${width},${height}`,
      `--screenshot=${outPath}`,
      pathToFileURL(htmlPath).href,
    ], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    if (!existsSync(outPath)) return undefined;
    const bytes = new Uint8Array(readFileSync(outPath));
    return bytes.byteLength > 0 ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}
