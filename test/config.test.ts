import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ConfigError, loadConfig, readSecret } from '../src/config.js';

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePrivate(file: string, content: string): string {
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function baseConfig(dir: string) {
  return {
    t3: {
      origin: 'http://127.0.0.1:3773',
      tokenFile: join(dir, 't3.token'),
    },
    feishu: {
      appId: 'cli_test_app',
      secretFile: join(dir, 'feishu.secret'),
      ownerId: 'ou_owner_1',
      allowedUsers: ['ou_user_2'],
      domain: 'feishu',
    },
    stateDirectory: join(dir, 'state'),
    discovery: { enabled: true, projectIds: [], roots: [], providers: [] },
    defaults: { provider: 'antigravity' },
  };
}

test('loadConfig parses a valid configuration with defaults and overrides', t => {
  const dir = makeTempDir(t);
  const cfgPath = join(dir, 'config.json');
  const raw = {
    ...baseConfig(dir),
    t3: { origin: 'https://t3.example.test', tokenFile: join(dir, 't3.token') },
    feishu: {
      ...baseConfig(dir).feishu,
      allowedBots: [{ openId: 'ou_bot_1', chatId: 'oc_chat_1', expiresAt: '2030-01-01T00:00:00Z' }],
    },
    contextWindowOverrides: { 'custom-model': 200_000 },
  };
  writeFileSync(cfgPath, JSON.stringify(raw));

  const cfg = loadConfig(cfgPath);
  assert.equal(cfg.t3.origin, 'https://t3.example.test', 'HTTPS origin should be accepted and normalized');
  assert.equal(cfg.maxAttachmentBytes, 30 * 1024 * 1024, 'default maxAttachmentBytes should be 30 MiB');
  assert.equal(cfg.pollMs, 3000, 'default pollMs should be 3000');
  assert.deepEqual(cfg.feishu.allowedUsers, ['ou_owner_1', 'ou_user_2'], 'ownerId should be included in allowedUsers');
  assert.equal(cfg.feishu.allowedBots?.length, 1, 'valid allowedBots entry should be preserved');
  assert.equal(cfg.contextWindowOverrides?.['custom-model'], 200_000, 'valid contextWindowOverrides entry should be loaded');
  assert.equal(Object.getPrototypeOf(cfg.contextWindowOverrides), null, 'contextWindowOverrides map should use null prototype');
});

test('loadConfig rejects invalid origins, allowedBots, and contextWindowOverrides', t => {
  const dir = makeTempDir(t);
  const writeCfg = (name: string, content: string) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  };

  // Invalid t3.origin cases
  const badOrigins = [
    'http://example.test:3773',
    'https://user:pass@example.test',
    'https://example.test/subpath',
    'https://example.test/?q=1',
    'not-a-url',
  ];
  for (const [i, origin] of badOrigins.entries()) {
    const raw = baseConfig(dir);
    raw.t3.origin = origin;
    const file = writeCfg(`bad-origin-${i}.json`, JSON.stringify(raw));
    assert.throws(() => loadConfig(file), ConfigError, `origin "${origin}" should be rejected with ConfigError`);
  }

  // Invalid allowedBots cases
  const badBots: unknown[] = [
    'not-an-array',
    [{ openId: 'bad_id', chatId: 'oc_1', expiresAt: '2030-01-01T00:00:00Z' }],
    [{ openId: 'ou_1', chatId: 'bad_chat', expiresAt: '2030-01-01T00:00:00Z' }],
    [{ openId: 'ou_1', chatId: 'oc_1', expiresAt: 'not-a-date' }],
  ];
  for (const [i, allowedBots] of badBots.entries()) {
    const raw = { ...baseConfig(dir), feishu: { ...baseConfig(dir).feishu, allowedBots } };
    const file = writeCfg(`bad-bots-${i}.json`, JSON.stringify(raw));
    assert.throws(() => loadConfig(file), ConfigError, `invalid allowedBots case #${i} should be rejected`);
  }

  // Prototype pollution and out-of-range contextWindowOverrides
  const protoJson = JSON.stringify(baseConfig(dir)).replace(/\}$/, ',"contextWindowOverrides":{"__proto__":128000}}');
  const protoFile = writeCfg('proto-override.json', protoJson);
  assert.throws(() => loadConfig(protoFile), ConfigError, '__proto__ key in contextWindowOverrides must be rejected');

  const badOverrides: Record<string, unknown>[] = [
    { constructor: 128000 },
    { prototype: 128000 },
    { '   ': 128000 },
    { 'too-small': 999 },
    { 'too-large': 100_000_001 },
    { 'non-integer': 128000.5 },
  ];
  for (const [i, overrides] of badOverrides.entries()) {
    const raw = { ...baseConfig(dir), contextWindowOverrides: overrides };
    const file = writeCfg(`bad-override-${i}.json`, JSON.stringify(raw));
    assert.throws(() => loadConfig(file), ConfigError, `invalid contextWindowOverrides case #${i} should be rejected`);
  }

  const raw = { ...baseConfig(dir), defaults: { provider: 'antigravity', runtimeMode: 'invalid-mode' } };
  const badModeFile = writeCfg('bad-runtime-mode.json', JSON.stringify(raw));
  assert.throws(() => loadConfig(badModeFile), ConfigError, 'invalid defaults.runtimeMode must be rejected');

  const okDefaultFile = writeCfg('default-runtime-mode.json', JSON.stringify(baseConfig(dir)));
  assert.equal(loadConfig(okDefaultFile).defaults.runtimeMode, 'full-access', 'defaults.runtimeMode should default to full-access');
});

test('readSecret validates permissions, symlinks, size limit, and whitespace', t => {
  const dir = makeTempDir(t);

  const okFile = writePrivate(join(dir, 'ok.secret'), 'secret-token-value\n');
  assert.equal(readSecret(okFile), 'secret-token-value', 'valid 0600 secret file should be read and trimmed');

  const wideFile = join(dir, 'wide.secret');
  writeFileSync(wideFile, 'secret-value\n', { mode: 0o644 });
  chmodSync(wideFile, 0o644);
  assert.throws(() => readSecret(wideFile), ConfigError, '0644 secret file must be rejected');

  const linkFile = join(dir, 'link.secret');
  symlinkSync(okFile, linkFile);
  assert.throws(() => readSecret(linkFile), ConfigError, 'symlink secret file must be rejected');

  const hugeFile = writePrivate(join(dir, 'huge.secret'), 'a'.repeat(16385));
  assert.throws(() => readSecret(hugeFile), ConfigError, 'secret file larger than 16384 bytes must be rejected');

  const emptyFile = writePrivate(join(dir, 'empty.secret'), '   \n\t  ');
  assert.throws(() => readSecret(emptyFile), ConfigError, 'blank secret file must be rejected');

  const spaceFile = writePrivate(join(dir, 'space.secret'), 'token with space\n');
  assert.throws(() => readSecret(spaceFile), ConfigError, 'secret containing internal whitespace must be rejected');
});
