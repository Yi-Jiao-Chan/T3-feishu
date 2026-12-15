import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findChromiumBinary, renderHtmlToPng } from '../src/html-screenshot.js';

test('findChromiumBinary prefers explicit env override and newest playwright chromium', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-chrome-'));
  try {
    const oldBin = join(dir, '.cache', 'ms-playwright', 'chromium-1200', 'chrome-linux64', 'chrome');
    const newBin = join(dir, '.cache', 'ms-playwright', 'chromium-1248', 'chrome-linux64', 'chrome');
    const customBin = join(dir, 'custom-chrome');
    mkdirSync(join(dir, '.cache', 'ms-playwright', 'chromium-1200', 'chrome-linux64'), { recursive: true });
    mkdirSync(join(dir, '.cache', 'ms-playwright', 'chromium-1248', 'chrome-linux64'), { recursive: true });
    writeFileSync(oldBin, '');
    writeFileSync(newBin, '');
    writeFileSync(customBin, '');

    assert.equal(findChromiumBinary({}, dir), newBin);
    assert.equal(findChromiumBinary({ T3_FEISHU_CHROME_BIN: customBin }, dir), customBin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderHtmlToPng returns undefined gracefully when chrome binary is invalid', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-html-'));
  try {
    const html = join(dir, 'demo.html');
    writeFileSync(html, '<!doctype html><html><body><h1>Hello</h1></body></html>');
    const res = await renderHtmlToPng(html, { chromePath: join(dir, 'non-existent-chrome') });
    assert.equal(res, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderHtmlToPng renders a real PNG when local chromium is available', async () => {
  const chrome = findChromiumBinary();
  if (!chrome) return;
  const dir = mkdtempSync(join(tmpdir(), 't3-feishu-html-real-'));
  try {
    const html = join(dir, 'demo.html');
    writeFileSync(html, '<!doctype html><html><body style="background:#fff;padding:16px"><h1>OK</h1></body></html>');
    const png = await renderHtmlToPng(html, { width: 400, height: 240, chromePath: chrome });
    assert(png && png.byteLength > 100, '应输出有效 PNG 字节流');
    // PNG magic bytes: 89 50 4E 47
    assert.deepEqual([...png.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
