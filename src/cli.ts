#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, realpathSync, openSync, closeSync, renameSync, statSync, constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ConfigError, loadConfig, readSecret } from './config.js';
import { Store } from './store.js';
import { T3Client } from './t3.js';
import { FeishuGateway } from './feishu.js';
import { Bridge } from './bridge.js';
import { errorCode } from './cards.js';
import { runLocked } from './lock.js';
import { findChromiumBinary } from './html-screenshot.js';

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : undefined;
}
const configPath = resolve(arg('--config') ?? process.env.T3_FEISHU_CONFIG ?? join(homedir(), '.config/t3-feishu/config.json'));
const command = process.argv[2] ?? 'help';
const print = (value: unknown) => console.log(JSON.stringify(value));
const log = (event: string, detail?: Record<string, unknown>) => print({ time: new Date().toISOString(), event, ...detail });

function privateWrite(file: string, text: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmp, flags, 0o600);
  try {
    try {
      writeFileSync(fd, text, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function readDbOwnerId(stateDirectory: string): string | undefined {
  const file = join(stateDirectory, 'bridge.sqlite');
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("SELECT value FROM meta WHERE key='ownerId'").get() as { value?: string } | undefined)?.value;
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  if (command === 'help' || command === '--help') {
    console.log([
      'T3-feishu',
      '',
      'setup --credentials <private env file> [--origin <url>] [--config <path>]',
      'doctor [--config <path>]',
      'serve [--config <path>]',
      'status [--config <path>]',
      'pair-code [--config <path>]',
      'review list|retry <key>|dismiss <key> [--config <path>]',
      'service install|uninstall [--config <path>]',
      '',
      'Set T3_FEISHU_CONFIG or pass --config to override ~/.config/t3-feishu/config.json.',
      'Supports T3 Code orchestration protocol 2. Node >=22.16 required.',
    ].join('\n'));
    return;
  }
  if (command === 'setup') {
    if (existsSync(configPath)) throw new CliError('Configuration already exists; refusing to overwrite it');
    const source = arg('--credentials');
    if (!source) throw new CliError('Specify --credentials');
    const env: Record<string, string> = {};
    for (const line of readFileSync(source, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([\w]+)\s*[:=]\s*(.*?)\s*$/.exec(line);
      if (m) env[m[1]!.toLowerCase()] = m[2]!.replace(/^['"]|['"]$/g, '');
    }
    const appId = env.app_id ?? env.feishu_app_id, secret = env.app_secret ?? env.feishu_app_secret;
    if (!appId || !secret) throw new CliError('Credentials need app_id and app_secret');
    const base = dirname(configPath), tokenFile = join(base, 't3.token'), secretFile = join(base, 'feishu.secret'), pairingTokenFile = join(base, 'pairing-code');
    privateWrite(secretFile, secret + '\n');
    privateWrite(pairingTokenFile, randomBytes(18).toString('base64url') + '\n');
    if (!existsSync(tokenFile)) {
      // Capture credentials; never inherit subprocess stdout/stderr into ordinary logs.
      const token = execFileSync('t3', ['auth', 'session', 'issue', '--label', 't3-feishu', '--scope', 'orchestration:read', '--scope', 'orchestration:operate', '--ttl', '30d', '--token-only'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (!token || /\s/.test(token)) throw new Error('Unexpected token issuance response');
      privateWrite(tokenFile, token + '\n');
    }
    privateWrite(configPath, JSON.stringify({ t3: { origin: arg('--origin') ?? 'http://127.0.0.1:3773', tokenFile }, feishu: { appId, secretFile, pairingTokenFile, allowedUsers: [] }, stateDirectory: join(homedir(), '.local/state/t3-feishu'), discovery: { enabled: true, projectIds: [], roots: [], providers: [] }, defaults: { provider: 'antigravity' }, pollMs: 3000, maxAttachmentBytes: 31457280 }, null, 2) + '\n');
    print({ configured: true, config: configPath, next: 'Run doctor, then serve. Use pair-code to pair the owner privately.' });
    return;
  }
  const config = loadConfig(configPath);
  if (command === 'serve' && !process.argv.includes('--lock-held')) {
    process.exitCode = await runLocked(config.stateDirectory, fileURLToPath(import.meta.url), process.argv.slice(2));
    if (process.exitCode === 73) log('already-running');
    return;
  }
  if (command === 'pair-code') {
    if (!config.feishu.pairingTokenFile) throw new CliError('Pairing is not configured');
    // This explicit command intentionally displays only the one-time pairing code.
    console.log(`/pair ${readSecret(config.feishu.pairingTokenFile)}`);
    return;
  }
  if (command === 'status') {
    const file = join(config.stateDirectory, 'bridge.sqlite');
    if (!existsSync(file)) { print({ initialized: false }); return; }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const dbOwnerId = (db.prepare("SELECT value FROM meta WHERE key='ownerId'").get() as { value?: string } | undefined)?.value;
      const paired = Boolean(config.feishu.ownerId || dbOwnerId);
      const bindings = Number((db.prepare('SELECT COUNT(*) as count FROM bindings').get() as { count?: number } | undefined)?.count ?? 0);
      const lastSuccessfulPoll = (db.prepare("SELECT value FROM meta WHERE key='lastSuccessfulPoll'").get() as { value?: string } | undefined)?.value ?? null;
      const countByState = (table: string) => db.prepare(`SELECT state, COUNT(*) as count FROM ${table} GROUP BY state`).all();
      print({
        initialized: true,
        paired,
        bindings,
        lastSuccessfulPoll,
        inbox: countByState('inbox'),
        outbox: countByState('outbox'),
        groups: countByState('groups'),
        cot: countByState('cot_streams'),
      });
    } finally {
      db.close();
    }
    return;
  }
  if (command === 'review') {
    const sub = process.argv[3];
    const file = join(config.stateDirectory, 'bridge.sqlite');
    if (sub === 'list') {
      if (!existsSync(file)) { print({ initialized: false, items: [] }); return; }
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const outbox = db.prepare("SELECT 'outbox' AS \"table\", key, state, chat_id, created_at FROM outbox WHERE state IN ('needs-review','unknown') ORDER BY created_at").all();
        const groups = db.prepare("SELECT 'groups' AS \"table\", thread_id AS key, state, chat_id, created_at FROM groups WHERE state IN ('needs-review','unknown') ORDER BY created_at").all();
        const cot = db.prepare("SELECT 'cot_streams' AS \"table\", key, state, chat_id, created_at FROM cot_streams WHERE state IN ('needs-review','unknown') ORDER BY created_at").all();
        print({ items: [...outbox, ...groups, ...cot] });
      } finally {
        db.close();
      }
      return;
    }
    if (sub !== 'retry' && sub !== 'dismiss') {
      throw new CliError('Specify review list, review retry <key>, or review dismiss <key>');
    }
    const key = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined;
    if (!key) throw new CliError(`Specify review ${sub} <key>`);
    if (!process.argv.includes('--lock-held')) {
      process.exitCode = await runLocked(config.stateDirectory, fileURLToPath(import.meta.url), process.argv.slice(2));
      if (process.exitCode === 73) log('already-running');
      return;
    }
    if (!existsSync(file)) throw new CliError('State database is not initialized');
    const db = new DatabaseSync(file);
    try {
      if (sub === 'retry') {
        if (db.prepare(`UPDATE outbox
          SET state='pending', retry_at=0, attempts=0,
              first_attempt_at=CASE WHEN message_id IS NULL THEN 0 ELSE first_attempt_at END,
              attempt_payload=CASE WHEN message_id IS NULL THEN NULL ELSE attempt_payload END,
              attempt_hash=CASE WHEN message_id IS NULL THEN NULL ELSE attempt_hash END
          WHERE key=? AND state IN ('needs-review','unknown')`).run(key).changes > 0) {
          print({ action: 'retry', table: 'outbox', key, updated: true });
          return;
        }
        if (db.prepare("DELETE FROM groups WHERE thread_id=? AND state IN ('needs-review','unknown')").run(key).changes > 0) {
          print({ action: 'retry', table: 'groups', key, updated: true });
          return;
        }
        if (db.prepare("UPDATE cot_streams SET state='ready', retry_at=0, attempts=0 WHERE key=? AND state='unknown'").run(key).changes > 0) {
          print({ action: 'retry', table: 'cot_streams', key, updated: true });
          return;
        }
        throw new CliError('No matching review item found');
      }
      if (db.prepare("UPDATE outbox SET state='dismissed' WHERE key=? AND state IN ('needs-review','unknown')").run(key).changes > 0) {
        print({ action: 'dismiss', table: 'outbox', key, updated: true });
        return;
      }
      if (db.prepare("UPDATE groups SET state='dismissed' WHERE thread_id=? AND state IN ('needs-review','unknown')").run(key).changes > 0) {
        print({ action: 'dismiss', table: 'groups', key, updated: true });
        return;
      }
      if (db.prepare("UPDATE cot_streams SET state='closed' WHERE key=? AND state='unknown'").run(key).changes > 0) {
        print({ action: 'dismiss', table: 'cot_streams', key, updated: true });
        return;
      }
      throw new CliError('No matching review item found');
    } finally {
      db.close();
    }
  }
  if (command === 'service') {
    if (process.platform !== 'linux') throw new CliError('Service installation requires Linux systemd');
    const file = join(homedir(), '.config/systemd/user/t3-feishu.service');
    if (process.argv[3] === 'uninstall') {
      try { execFileSync('systemctl', ['--user', 'disable', '--now', 't3-feishu.service']); } catch { /* service may already be disabled or missing */ }
      if (existsSync(file)) unlinkSync(file);
      execFileSync('systemctl', ['--user', 'daemon-reload']);
      return;
    }
    if (process.argv[3] !== 'install') throw new CliError('Specify service install or uninstall');
    const entry = fileURLToPath(import.meta.url);
    const quote = (s: string) => '"' + s.replaceAll('%', '%%').replaceAll('$', '$$').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r') + '"';
    const workingDirectory = realpathSync(join(dirname(entry), '..'));
    if (/[\r\n]/.test(workingDirectory)) throw new CliError('Unsupported service directory');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `[Unit]\nDescription=T3 Code Feishu bridge\nAfter=network-online.target t3code.service\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory.replaceAll('%', '%%')}\nExecStart=${quote(process.execPath)} ${quote(entry)} serve --config ${quote(configPath)}\nRestart=on-failure\nRestartSec=5\nTimeoutStopSec=40\nUMask=0077\nNoNewPrivileges=true\n\n[Install]\nWantedBy=default.target\n`);
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 't3-feishu.service']);
    print({ installed: true });
    return;
  }
  if (command === 'doctor') {
    const ownerConfigured = Boolean(config.feishu.ownerId || readDbOwnerId(config.stateDirectory));
    const chromiumAvailable = Boolean(findChromiumBinary());
    const errors: Record<string, string> = {};
    let tokenFileAgeDays: number | null = null;
    try {
      const mtimeMs = statSync(config.t3.tokenFile).mtimeMs;
      tokenFileAgeDays = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
    } catch (error) {
      errors.tokenFile = errorCode(error);
    }

    let t3Connected = false;
    let t3Version: string | null = null;
    let versionSupported = false;
    let threadCount: number | null = null;
    const t3 = new T3Client({ origin: config.t3.origin, tokenFile: config.t3.tokenFile });
    try {
      const info = await t3.info();
      t3Version = info.version;
      versionSupported = true;
      await t3.connect();
      t3Connected = true;
      const threads = await t3.threads();
      threadCount = threads.length;
    } catch (error) {
      errors.t3 = errorCode(error);
    } finally {
      await t3.close();
    }

    let feishuCredentialsValid = false;
    let feishu: FeishuGateway | undefined;
    try {
      feishu = new FeishuGateway({
        appId: config.feishu.appId,
        appSecret: readSecret(config.feishu.secretFile),
        domain: config.feishu.domain,
        allowBotMessages: !!config.feishu.allowedBots?.length,
      }, { diagnostic: log });
      feishuCredentialsValid = Boolean(await feishu.botId());
    } catch (error) {
      errors.feishu = errorCode(error);
    } finally {
      if (feishu) await feishu.close();
    }

    print({
      t3Connected,
      t3Version,
      versionSupported,
      threadCount,
      feishuCredentialsValid,
      ownerConfigured,
      chromiumAvailable,
      tokenFileAgeDays,
      ...(Object.keys(errors).length ? { errors } : {}),
    });
    if (!t3Connected || threadCount === null || !feishuCredentialsValid) process.exitCode = 1;
    return;
  }
  if (command !== 'serve') throw new CliError('Unknown command');
  const t3 = new T3Client({ origin: config.t3.origin, tokenFile: config.t3.tokenFile });
  let onFatal: (() => void) | undefined;
  const feishu = new FeishuGateway({ appId: config.feishu.appId, appSecret: readSecret(config.feishu.secretFile), domain: config.feishu.domain, allowBotMessages: !!config.feishu.allowedBots?.length }, { diagnostic: log, onFatalError: () => onFatal?.() });
  const store = new Store(config.stateDirectory), bridge = new Bridge(config, store, t3, feishu, log);
  let shutdown: Promise<void> | undefined;
  const stop = () => shutdown ??= (async () => { await bridge.stop(); store.close(); log('stopped'); })();
  const exitWith = (code: number) => { void stop().catch(() => {}).finally(() => process.exit(code)); };
  onFatal = () => exitWith(1);
  process.on('SIGTERM', () => exitWith(0));
  process.on('SIGINT', () => exitWith(0));
  try {
    await bridge.start();
    log('ready', { paired: Boolean(config.feishu.ownerId || store.meta('ownerId')) });
  } catch (e) {
    await stop();
    throw e;
  }
}
main().catch(error => {
  if (error instanceof ConfigError || error instanceof CliError) {
    console.error(JSON.stringify({ event: 'fatal', kind: errorCode(error), message: error.message }));
  } else {
    console.error(JSON.stringify({ event: 'fatal', kind: errorCode(error) }));
  }
  process.exitCode = 1;
});
