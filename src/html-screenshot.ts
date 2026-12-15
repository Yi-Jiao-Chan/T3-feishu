import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

let cachedChrome: string | null | undefined;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
const MAX_CONCURRENT_SHOTS = 2;
let activeShots = 0;
const shotQueue: Array<() => void> = [];

async function withShotSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeShots >= MAX_CONCURRENT_SHOTS) {
    await new Promise<void>(resolve => { shotQueue.push(resolve); });
  }
  activeShots++;
  try {
    return await fn();
  } finally {
    activeShots--;
    shotQueue.shift()?.();
  }
}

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
  return withShotSlot(async () => {
    const dir = mkdtempSync(join(tmpdir(), 't3-feishu-shot-'));
    const outPath = join(dir, 'visual.png');
    const profileDir = join(dir, 'profile');
    let server: Server | undefined;
    try {
      const htmlBytes = readFileSync(htmlPath);
      const token = randomBytes(16).toString('hex');
      const targetPath = `/${token}.html`;
      server = createServer((req, res) => {
        if (req.method !== 'GET' || req.url !== targetPath) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          // 阻断外部网络请求与 file:// 子资源，仅允许内联样式/脚本与 data:/blob: 图像渲染图表。
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
        });
        res.end(htmlBytes);
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === 'string') return undefined;
      const url = `http://127.0.0.1:${address.port}${targetPath}`;
      await runChromium(chrome, [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        `--user-data-dir=${profileDir}`,
        '--hide-scrollbars',
        '--force-device-scale-factor=2',
        `--window-size=${width},${height}`,
        `--screenshot=${outPath}`,
        url,
      ], timeoutMs);
      if (!existsSync(outPath)) return undefined;
      const st = statSync(outPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_SCREENSHOT_BYTES) return undefined;
      return new Uint8Array(readFileSync(outPath));
    } catch {
      return undefined;
    } finally {
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

function runChromium(chrome: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(chrome, args, {
      stdio: 'ignore',
      detached: true,
    });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    };
    const killGroup = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(new Error('Chromium screenshot timed out'));
    }, timeoutMs);
    timer.unref();
    child.once('error', err => finish(err));
    child.once('exit', code => {
      if (code === 0) finish();
      else finish(new Error(`Chromium exited with code ${code ?? -1}`));
    });
  });
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}
