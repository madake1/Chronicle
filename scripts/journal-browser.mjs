// Optional end-to-end regression. Run from repository root with Playwright Core
// available in the test environment. No browser library is shipped with Chronicle.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { journalFixture } from './journal-fixture.mjs';

const { chromium } = await import(process.env.CHRONICLE_PLAYWRIGHT ?? 'playwright-core');
const root = await mkdtemp(join(tmpdir(), 'chronicle-browser-'));
let browser, server;
try {
  const file = join(root, 'chronicle.sqlite');
  const { db, ids } = await journalFixture(file, 1000);
  db.close();
  server = spawn(process.execPath, ['server.mjs'], { env: { ...process.env, PORT: '0',
    CHRONICLE_MODE: 'demo', CHRONICLE_INIT: '0', CHRONICLE_DATA_DIR: root, CHRONICLE_LAN_CONFIG: '',
    CHRONICLE_LOG_DIR: join(root, 'logs'), CHRONICLE_ATLAS_DIR: join(root, 'atlas') } });
  const address = await Promise.race([
    once(server.stdout, 'data').then(([data]) => data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]),
    once(server, 'exit').then(() => { throw new Error('Test server stopped'); }),
  ]);
  assert.ok(address);
  browser = await chromium.launch({ executablePath: process.env.CHRONICLE_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
  page.setDefaultTimeout(8000);
  const failures = [], requests = [];
  page.on('pageerror', error => failures.push(error.message));
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/journal') requests.push(request.url());
  });
  page.on('dialog', dialog => dialog.accept());
  const click = selector => page.locator(selector).first().click();
  const fill = (selector, value) => page.locator(selector).first().fill(value);
  const save = () => click('.journal-draft button[type=submit]');
  const edit = () => click('[data-action=edit]');
  const rows = page.locator('.knowledge-row');
  const waitTitle = title => page.waitForFunction(value =>
    !document.querySelector('#reader').hidden && document.querySelector('#reader h2')?.textContent === value, title);
  await page.goto(address + '/journal');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 40);
  assert.ok(await page.locator('.journal-results *').count() <= 400);
  await click('.tag-toggle');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await rows.nth(79).waitFor();
  assert.deepEqual(await rows.evaluateAll(items => items.map(item => item.dataset.noteId)), ids.slice(0, 80));
  const start = requests.length;
  await rows.nth(58).locator('button').first().click();
  await waitTitle('记录 58');
  const scroll = await page.evaluate(() => scrollY);
  await edit();
  await fill('[name=title]', '深页编辑');
  await click('.journal-tag-choices input[value=b]');
  await save();
  await waitTitle('深页编辑');
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - scroll) < 200);
  assert.equal(await page.textContent('[data-tag-control=select-a] .tag-count'), '501');
  assert.equal(await page.locator('.tag-toggle').first().getAttribute('aria-expanded'), 'true');
  await edit();
  await fill('input[type=date]', '2030-01-01');
  await save();
  await rows.first().locator('#reader').waitFor();
  await click('[data-action=delete]');
  await page.waitForFunction(() => document.querySelector('#list-count').textContent === '999 条');
  assert.equal(await page.textContent('[data-tag-control=select-a] .tag-count'), '500');
  await click('[data-action=new]');
  await fill('[name=title]', '新增验收');
  await fill('.tiptap', '筛选验收');
  await save();
  await waitTitle('新增验收');
  assert.equal(requests.length, start);
  await fill('#knowledge-search', '筛选验收');
  await page.waitForFunction(() => document.querySelector('#list-count').textContent === '1 条');
  const filtered = requests.length;
  await edit();
  await fill('.tiptap', '替换正文');
  await save();
  await page.waitForFunction(() => document.querySelector('#list-count').textContent === '0 条');
  assert.equal(requests.length, filtered);
  assert.ok(await page.locator('#reader').isHidden());
  await fill('#knowledge-search', '深页孤证');
  await page.locator('[data-note-id="' + ids.at(-1) + '"]').waitFor();
  await click('.knowledge-entry');
  await page.locator('#reader img').first().waitFor();
  await page.waitForFunction(() => document.querySelector('#reader img')?.naturalWidth > 0);

  // Hold an older response until a newer filter has already rendered.
  const stalled = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/journal?*', async route => {
    if (new URL(route.request().url()).searchParams.get('q') === '延时请求') {
      const result = await route.fetch();
      stalled.resolve();
      await release.promise;
      await route.fulfill({ response: result });
    } else await route.continue();
  });
  await fill('#knowledge-search', '延时请求');
  await stalled.promise;
  await fill('#knowledge-search', '替换正文');
  await page.waitForFunction(() => document.querySelector('.knowledge-entry strong')?.textContent === '新增验收');
  release.resolve();
  await page.waitForTimeout(150);
  assert.equal(await rows.count(), 1);
  const other = await browser.newPage();
  await other.goto(address + '/journal');
  await other.locator('.knowledge-entry').first().click();
  await other.locator('[data-action=edit]').first().click();
  await other.locator('[name=title]').fill('另一窗口修订');
  await other.locator('.journal-draft button[type=submit]').first().click();
  await other.waitForFunction(() => document.querySelector('#reader h2')?.textContent === '另一窗口修订');
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => document.querySelector('.knowledge-entry strong')?.textContent === '另一窗口修订');
  await click('.knowledge-entry');
  await edit();
  await fill('[name=title]', '保留本地草稿');
  await other.locator('[data-action=edit]').click();
  await other.locator('[name=title]').fill('更新版本');
  await other.locator('.journal-draft button[type=submit]').click();
  await other.waitForFunction(() => document.querySelector('#reader h2').textContent === '更新版本');
  await save();
  await page.locator('.journal-status').filter({ hasText: '已变更' }).waitFor();
  assert.equal(await page.inputValue('[name=title]'), '保留本地草稿');
  await click('[data-action=cancel]');
  await waitTitle('更新版本');
  await other.close();
  assert.deepEqual(failures, []);
  console.log('PASS', browser.version(), 'paging, incremental CRUD, scroll, filters, stale responses and images');
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
