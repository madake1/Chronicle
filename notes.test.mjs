import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticPng } from './sync/synthetic-png.mjs';
import { unzipSync } from 'fflate';
import { documentMarkdownExport, markdownDocument } from './personal-document.mjs';
import { filterJournal } from './public/journal-ui.mjs';
import { checkDocument } from './personal-document-schema.mjs';

test('作品笔记、图片及导出通过本机 API 往返', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-notes-'));
  let server;
  try {
    for (const name of ['server.mjs', 'personal-library.mjs', 'personal-maintenance.mjs', 'personal-store.mjs', 'personal-document.mjs', 'personal-document-schema.mjs', 'runtime-config.mjs', 'knowledge.mjs', 'journal.mjs', 'topics.mjs', 'spacetime.mjs', 'atlas-sources.mjs', 'note-storage.mjs', 'note-files.mjs', 'atomic-write.mjs', 'fixtures.json', 'public/experience.mjs', 'public/spacetime-projection.mjs']) {
      await cp(new URL(name, import.meta.url), join(root, name));
    }
    await symlink(fileURLToPath(new URL('node_modules', import.meta.url)), join(root, 'node_modules'), 'junction');
    async function start() {
      server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: {
        ...process.env, PORT: '0', CHRONICLE_MODE: 'demo', CHRONICLE_INIT: '1',
        CHRONICLE_DATA_DIR: join(root, 'data'), CHRONICLE_ATLAS_DIR: join(root, 'atlas-data'),
        CHRONICLE_LOG_DIR: join(root, 'logs'),
      } });
      const started = await Promise.race([
        once(server.stdout, 'data'),
        once(server, 'exit').then(() => { throw new Error('临时服务启动失败'); }),
      ]);
      const address = started[0].toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(address);
      return address;
    }
    let address = await start();
    const request = (path, options) => fetch(address + path, options);
    await t.test('便携包可选区域事件可从独立历史资料目录读取', async () => {
      const path = '/atlas/events-regional.json';
      assert.deepEqual(await (await request(path)).json(), { version: 'regional-not-installed', events: [] });
      const atlas = join(root, 'atlas-data');
      await mkdir(atlas, { recursive: true });
      const dataset = { version: 'local-fixture', events: [] };
      await writeFile(join(atlas, 'events-regional.json'), JSON.stringify(dataset));
      assert.deepEqual(await (await request(path)).json(), dataset);
    });
    const assets = new Map();
    const fixture = source => markdownDocument(source, name => assets.get(name));
    const put = (path, value) => request(path, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    });
    const works = await (await request('/api/works')).json();
    await t.test('已有动漫和漫画时可新增作品，未知类型仍拒绝', async () => {
      const mixed = ['动漫', '漫画'].map(type => ({ id: type, title: type, type, status: '已完成', segments: [] }));
      assert.equal((await put('/api/works', [...works, ...mixed])).status, 200);
      const saved = await (await request('/api/works')).json();
      const extra = { ...mixed[0], id: 'extra', type: '小说' };
      assert.equal((await put('/api/works', [...saved, extra])).status, 200);
      assert.equal((await put('/api/works', [...saved, { ...extra, type: '未知' }])).status, 400);
      assert.equal((await put('/api/works', works)).status, 200);
    });
    const id = 'no-date';
    works.push({ id, title: '无年代作品', type: '小说', status: '未开始', segments: [] });
    const experience = { startedOn: '2026-10-02', endedOn: '2026-11-02', durationMinutes: 360 };
    works[0].experience = { ...experience, endedOn: '2026-11-31' };
    assert.equal((await put('/api/works', works)).status, 400);
    works[0].experience = experience;
    assert.equal((await put('/api/works', works)).status, 200);
    assert.deepEqual((await (await request('/api/works')).json())[0].experience, experience);
    const path = `/api/works/${id}/note`;
    assert.equal((await (await request(path)).json()).revision, null);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
    const upload = (body, type = 'image/png', owner = path) => request(owner + '/assets', {
      method: 'POST', headers: { 'Content-Type': type }, body,
    });
    assert.equal((await upload(Buffer.from('<svg/>'))).status, 415);
    await t.test('作品笔记删除只影响匹配版本的正式正文，保护其他窗口的上传', async () => {
      const db = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'));
      const discard = url => request(url, { method: 'DELETE' });
      const erase = revision => request(path, { method: 'DELETE', headers: { 'If-Match': '"' + revision + '"' } });
      const read = async () => (await request(path)).json();
      const photo = async bytes => {
        const response = await upload(bytes);
        assert.equal(response.status, 201);
        const asset = await response.json();
        assets.set(asset.name, asset.attachmentId);
        return asset;
      };
      const url = asset => path + '/' + asset.path;
      const body = asset => fixture('![图](./' + asset.path + ')');
      const dataVersion = () => db.prepare('PRAGMA data_version').get().data_version;
      try {
        const a = await photo(png);
        assert.equal((await request(url(a))).status, 200);
        const before = dataVersion();
        assert.equal((await discard(path)).status, 404);
        assert.equal((await request(url(a))).status, 200);
        assert.equal(dataVersion(), before);
        const created = await put(path, { document: body(a), revision: null });
        assert.equal(created.status, 200);
        const old = (await created.json()).revision;
        const shared = await photo(png), separate = await photo(syntheticPng(3));
        assert.notEqual(shared.name, a.name);
        assert.equal(shared.attachmentId, a.attachmentId);
        const updated = await put(path, { document: body(a), revision: old });
        assert.equal(updated.status, 200);
        const current = (await updated.json()).revision;
        const version = dataVersion();
        assert.equal((await discard(path)).status, 409);
        assert.equal((await erase(old)).status, 409);
        assert.equal(dataVersion(), version);
        assert.equal((await read()).revision, current);
        assert.equal((await erase(current)).status, 200);
        assert.equal((await request(url(a))).status, 404);
        assert.equal((await request(url(shared))).status, 200);
        assert.equal((await request(url(separate))).status, 200);
        assert.equal((await erase(current)).status, 404);
        assert.equal((await discard(url(shared))).status, 200);
        assert.equal((await request(url(shared))).status, 404);
        const restored = await put(path, { document: body(separate), revision: null });
        assert.equal(restored.status, 200);
        const revision = (await restored.json()).revision;
        db.exec("CREATE TRIGGER fail_note_gc AFTER DELETE ON images BEGIN SELECT RAISE(ABORT,'rollback'); END");
        try {
          const prior = dataVersion();
          assert.equal((await erase(revision)).status, 500);
          assert.equal(dataVersion(), prior);
          assert.equal((await read()).revision, revision);
          assert.equal((await request(url(separate))).status, 200);
        } finally { db.exec('DROP TRIGGER fail_note_gc'); }
        assert.equal((await erase(revision)).status, 200);
        assert.equal((await request(url(separate))).status, 404);
      } finally { db.close(); }
    });
    const uploaded = await upload(png);
    assert.equal(uploaded.status, 201);
    const { path: image, name, attachmentId } = await uploaded.json();
    assets.set(name, attachmentId);
    assert.equal((await (await request(path)).json()).revision, null);
    const content = `# 笔记\n\n<svg onload=alert(1)>\n\n[坏链接](javascript:alert(1))\n\n![插图][image]\n\n[image]: ./${image}\n`;
    const response = await put(path, { document: fixture(content), revision: null });
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.match(saved.html, /<h1>笔记<\/h1>/);
    assert.match(saved.html, /<img /);
    assert.ok(saved.html.includes(`${path}/${image}`));
    assert.doesNotMatch(saved.html, /<svg|href="javascript:/);
    assert.equal((await put(path, { document: fixture('旧页覆盖'), revision: null })).status, 409);
    assert.equal((await put('/api/works', works)).status, 200);
    const updated = await (await request('/api/works')).json();
    assert.equal(updated.at(-1).hasNote, saved.hasNote);
    assert.deepEqual(updated.at(-1).segments, []);
    assert.equal(await (await request(path + '/export.md')).text(), documentMarkdownExport(saved.document));
    const zip = unzipSync(new Uint8Array(await (await request(path + '/export.zip')).arrayBuffer()));
    assert.equal(Buffer.from(zip['note.md']).toString(), documentMarkdownExport(saved.document));
    assert.deepEqual(Buffer.from(zip[image]), png);
    assert.deepEqual(Buffer.from(await (await request(`${path}/${image}`)).arrayBuffer()), png);
    assert.equal((await request(`/api/works/${works[0].id}/note/${image}`)).status, 404);
    assert.equal((await request(path + '/assets/%2e%2e%2fnote.md')).status, 404);
    const other = works[0];
    const batch = ids => request('/api/notes/export.zip', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
    });
    assert.equal((await batch([])).status, 400);
    assert.equal((await batch([id, other.id])).status, 409);
    assert.equal((await put(`/api/works/${other.id}/note`, { document: fixture('第二份笔记'), revision: null })).status, 200);
    const bundle = await batch([id, other.id]);
    assert.equal(bundle.status, 200);
    const combined = unzipSync(new Uint8Array(await bundle.arrayBuffer()));
    assert.equal(Buffer.from(combined['1 - 无年代作品/note.md']).toString(), documentMarkdownExport(saved.document));
    assert.deepEqual(Buffer.from(combined[`1 - 无年代作品/${image}`]), png);
    const otherPath = Object.keys(combined).find(name => name.startsWith('2 - ') && name.endsWith('/note.md'));
    assert.equal(Buffer.from(combined[otherPath]).toString(), '第二份笔记');

    await t.test('手记日期、搜索、标签、修订与图片授权独立于知识库', async () => {
      const base = '/api/journal';
      const json = async url => (await request(url)).json();
      const change = (url, method, payload) => request(url, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const empty = await json(base);
      assert.equal(empty.total, 0);
      assert.deepEqual(empty.notes, []);
      assert.deepEqual(empty.tags, []);
      const makeTag = async (url, name, parentId = null) => {
        const response = await change(url + '/tags', 'POST', { name, parentId });
        assert.ok(response.ok);
        return response.json();
      };
      const knowledgeTag = await makeTag('/api/knowledge', '归档');
      const parent = await makeTag(base, '归档');
      const child = await makeTag(base, '旧日记', parent.id);
      assert.notEqual(parent.id, knowledgeTag.id);
      const id = randomUUID(), old = randomUUID(), same = randomUUID();
      const endpoint = base + '/' + id;
      assert.equal((await request(endpoint + '/assets/' + name)).status, 404);
      const attachment = await request(endpoint + '/assets', {
        method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
      });
      assert.equal(attachment.status, 201);
      const journalImage = await attachment.json();
      assert.equal((await request(path + '/assets/' + journalImage.name)).status, 404);
      const document = markdownDocument('**手记里的独有短语**\n\n![合成](./' + journalImage.path + ')',
        alias => alias === journalImage.name ? journalImage.attachmentId : undefined);
      const draft = { title: '', date: '1996-02-29', revision: null, tagIds: [child.id], document };
      assert.equal((await put(endpoint, { ...draft, date: '1996-02-30' })).status, 400);
      assert.equal((await put(endpoint, { ...draft, tagIds: [knowledgeTag.id] })).status, 400);
      const created = await put(endpoint, draft);
      assert.equal(created.status, 200);
      const entry = await created.json();
      assert.match((await json(endpoint)).html, /<strong>手记里的独有短语<\/strong>/);
      assert.notEqual(entry.createdAt.slice(0, 10), entry.date);
      assert.equal((await put(endpoint, draft)).status, 409);
      assert.equal((await put(endpoint, { ...draft, title: '补录', revision: entry.revision })).status, 200);
      const blank = { ...draft, tagIds: [], document: markdownDocument('') };
      assert.equal((await put(base + '/' + same, blank)).status, 200);
      assert.equal((await put(base + '/' + old, { ...blank, date: '1995-01-01' })).status, 200);
      const { notes, tags } = await json(base);
      assert.deepEqual(notes.map(note => note.id), [...[id, same].sort(), old]);
      const searchTags = tags.map(tag => ({ ...tag, path: tag.name }));
      assert.deepEqual((await json(base + '?q=独有短语')).notes.map(note => note.id), [id]);
      assert.deepEqual(filterJournal(notes, searchTags, '独有短语', parent.id).map(note => note.id), [id]);
      assert.deepEqual(filterJournal(notes, searchTags, '旧日记', '').map(note => note.id), [id]);
      assert.deepEqual(filterJournal(notes, searchTags, '', 'untagged').map(note => note.id), [same, old]);
      assert.deepEqual((await json('/api/knowledge?q=独有短语')).notes, []);
      assert.equal((await change(base + '/tags/' + child.id, 'DELETE')).status, 200);
      assert.deepEqual((await json(endpoint)).tagIds, [parent.id]);
      assert.equal((await json('/api/knowledge')).tags.find(tag => tag.id === knowledgeTag.id)?.name, '归档');
      const pending = await (await upload(png, 'image/png', endpoint)).json();
      const { revision } = await json(endpoint);
      assert.equal((await change(endpoint, 'DELETE', { revision })).status, 200);
      assert.equal((await request(endpoint + '/assets/' + journalImage.name)).status, 404);
      assert.equal((await change(endpoint, 'DELETE', { revision: null })).status, 404);
      assert.equal((await request(endpoint + '/' + pending.path)).status, 200);
      assert.equal((await change(endpoint + '/' + pending.path, 'DELETE')).status, 200);
      assert.deepEqual(Buffer.from(await (await request(path + '/assets/' + name)).arrayBuffer()), png);
      await change('/api/knowledge/tags/' + knowledgeTag.id, 'DELETE');
    });

    const base = '/api/knowledge';
    const get = async route => {
      const result = await request(route);
      assert.equal(result.status, 200);
      return result.json();
    };
    const remove = route => request(route, { method: 'DELETE' });
    async function deleteNote(route, impact) {
      const { revision, metadataVersion } = await get(route);
      const topicImpact = impact ?? (await get(route + '/topics')).impact.version;
      return remove(route + '?' + new URLSearchParams({ revision, metadataVersion, topicImpact }));
    }
    const addTag = async (name, parentId = null) => {
      const result = await request(base + '/tags', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parentId }),
      });
      assert.equal(result.status, 201);
      return result.json();
    };
    await t.test('知识录入、层级标签、双向关联及清理', async () => {
      const a = randomUUID(), b = randomUUID();
      const first = `${base}/${a}`, second = `${base}/${b}`;
      assert.equal((await put(first, { document: fixture('  '), revision: null })).status, 400);
      const uploaded = await upload(png, 'image/png', first);
      assert.equal(uploaded.status, 201);
      const { path: image, name, attachmentId } = await uploaded.json();
      assets.set(name, attachmentId);
      const text = `# 历史材料\n\n![图片](${image})`;
      assert.equal((await put(first, { document: fixture(text), revision: null })).status, 200);
      assert.equal((await put(first, { document: fixture('覆盖'), revision: null })).status, 409);
      const longBody = '读书记录' + '摘'.repeat(140) + '索引末尾词';
      assert.equal((await put(second, { document: fixture(longBody), revision: null })).status, 200);
      assert.match((await get(first)).html, /<h1>历史材料<\/h1>/);
      const files = unzipSync(new Uint8Array(await (await request(first + '/export.zip')).arrayBuffer()));
      assert.equal(Buffer.from(files['note.md']).toString(), text);
      assert.deepEqual(Buffer.from(files[image]), png);
      const download = await request(second + '/export.md');
      assert.match(download.headers.get('content-disposition'), /filename="knowledge\.md"/);
      assert.equal(await download.text(), longBody);
      assert.deepEqual(Buffer.from(await (await request(first + '/' + image)).arrayBuffer()), png);
      assert.equal((await get(base + '?tag=untagged')).notes.length, 2);
      const parent = await addTag('人文');
      const child = await addTag('历史', parent.id);
      assert.equal((await put(base + '/tags/' + parent.id, { name: '人文', parentId: child.id })).status, 400);
      const draft = await get(first);
      const payload = {
        version: draft.metadataVersion, title: '史料摘录', tagIds: [parent.id, child.id],
        related: [{ type: 'work', id }],
      };
      for (const legacy of [{ type: 'knowledge', id: b }, { type: 'work-note', id }]) {
        assert.equal((await put(first + '/metadata', { ...payload, related: [legacy] })).status, 400);
      }
      const legacyDb = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'));
      try {
        const insert = legacyDb.prepare('INSERT INTO relations VALUES (?, ?)');
        for (const target of ['knowledge:' + b, 'work-note:' + id]) {
          insert.run(...['knowledge:' + a, target].sort());
        }
      } finally { legacyDb.close(); }
      payload.version = (await get(first)).metadataVersion;
      assert.equal((await put(first + '/metadata', payload)).status, 200);
      assert.equal((await put(first + '/metadata', payload)).status, 409);
      const queryTargets = text => get(base + '/targets?q=' + encodeURIComponent(text));
      assert.deepEqual((await queryTargets('史料摘录')).map(item => item.id), [a]);
      const [unnamed] = await queryTargets('索引末尾词');
      assert.equal(unnamed.id, b);
      assert.equal(unnamed.title, '');
      assert.equal(unnamed.excerpt, longBody.slice(0, 120));
      assert.equal(unnamed.content, undefined);
      assert.equal((await get(first)).related.find(item => item.id === b).excerpt, unnamed.excerpt);
      assert.equal((await get(second)).related[0].id, a);
      assert.equal((await get(base + '?related=work-note:' + id)).notes[0].id, a);
      assert.deepEqual((await get(base + '?tag=' + parent.id)).notes.map(note => note.id), [a]);
      assert.equal((await get(base)).tags.find(tag => tag.id === parent.id).count, 1);
      assert.deepEqual((await get(base + '?q=' + encodeURIComponent('人文') + '&tag=' + child.id)).notes.map(note => note.id), [a]);
      assert.deepEqual((await get(base + '?q=' + encodeURIComponent('历史材料'))).notes.map(note => note.id), [a]);
      const workLinks = `${base}/works/${id}`;
      const preview = await get('/api/works/' + id);
      assert.equal((await put(workLinks + '/' + b)).status, 200);
      assert.equal((await put(workLinks + '/' + b)).status, 200);
      assert.equal((await request('/api/works/' + id, {
        method: 'DELETE', headers: { 'If-Match': '"' + preview.impact.revision + '"' },
      })).status, 409);
      const reverse = (await get(workLinks)).related.filter(note => note.id === b);
      assert.equal(reverse.length, 1);
      assert.equal(reverse[0].excerpt, unnamed.excerpt);
      assert.ok((await get(second)).related.some(item => item.type === 'work' && item.id === id));
      assert.equal((await remove(workLinks + '/' + b)).status, 200);
      assert.deepEqual((await get(second)).related.map(item => item.id), [a]);
      const beforeEdit = await get(first);
      assert.equal((await put(first, { document: fixture('此修改应整体失败'), revision: beforeEdit.revision,
        metadata: { ...payload, version: beforeEdit.metadataVersion, tagIds: ['invalid'] } })).status, 400);
      assert.ok(checkDocument((await get(first)).document).eq(checkDocument(fixture(text))));
      assert.equal((await put(first, { document: fixture(text + '\n\n补充'), revision: beforeEdit.revision,
        metadata: { ...payload, version: beforeEdit.metadataVersion, title: '史料摘录修订' } })).status, 200);
      assert.equal((await get(first)).title, '史料摘录修订');
      assert.deepEqual((await get(base)).notes.map(note => note.id), [b, a]);
      const otherParent = await addTag('研究');
      assert.equal((await put(base + '/tags/' + child.id, { name: '史学', parentId: otherParent.id })).status, 200);
      assert.deepEqual((await get(base + '?tag=' + otherParent.id)).notes.map(note => note.id), [a]);
      assert.equal((await remove(base + '/tags/' + child.id)).status, 200);
      assert.deepEqual((await get(first)).tagIds, [parent.id, otherParent.id]);
      const etag = (await request(path)).headers.get('ETag');
      assert.equal((await request(path, { method: 'DELETE', headers: { 'If-Match': etag } })).status, 200);
      assert.deepEqual((await get(first)).related.map(item => item.type).sort(), ['knowledge', 'work']);
      assert.equal((await put('/api/works', works.filter(work => work.id !== id))).status, 200);
      assert.deepEqual((await get(first)).related.map(item => item.type), ['knowledge']);
      const survivingWork = `${base}/works/${other.id}`;
      assert.equal((await put(survivingWork + '/' + a)).status, 200);
      assert.equal((await request(first + '/' + image)).status, 200);
      const pending = await (await upload(png, 'image/png', first)).json();
      assert.equal((await deleteNote(first)).status, 200);
      assert.equal((await request(first + '/' + pending.path)).status, 200);
      assert.equal((await remove(first + '/' + pending.path)).status, 200);
      assert.equal((await request(first + '/' + image)).status, 404);
      assert.deepEqual((await get(second)).related, []);
      assert.deepEqual((await get(survivingWork)).related, []);
      assert.equal(checkDocument((await get(`/api/works/${other.id}/note`)).document).textContent, '第二份笔记');
      const database = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'), { readOnly: true });
      try {
        assert.equal(database.prepare('SELECT count(*) AS count FROM relations').get().count, 0);
        assert.equal(database.prepare('SELECT count(*) AS count FROM knowledge').get().count, 1);
      } finally {
        database.close();
      }
    });
    await t.test('并发移动和重命名只更新各自字段，保留另一窗口的修改', async () => {
      const oldParent = await addTag('原父级');
      const newParent = await addTag('新父级');
      const tag = await addTag('原标签名', oldParent.id);
      const route = `${base}/tags/${tag.id}`;
      const [moved, renamed] = await Promise.all([
        put(route, { parentId: newParent.id }),
        put(route, { name: '新标签名' }),
      ]);
      assert.equal(moved.status, 200);
      assert.equal(renamed.status, 200);
      let current = (await get(base)).tags.find(item => item.id === tag.id);
      assert.equal(current.name, '新标签名');
      assert.equal(current.parentId, newParent.id);
      assert.equal((await put(route, { name: '第二次重命名' })).status, 200);
      assert.equal((await put(route, { parentId: null })).status, 200);
      current = (await get(base)).tags.find(item => item.id === tag.id);
      assert.equal(current.name, '第二次重命名');
      assert.equal(current.parentId, null);
    });
    await t.test('删除标签原子继承父级，保留后代，并拒绝提升冲突', async () => {
      const top = await addTag('分类');
      const middle = await addTag('待删除', top.id);
      const child = await addTag('下级', middle.id);
      const leaf = await addTag('末级', child.id);
      const conflict = await addTag('下级', top.id);
      const rootConflict = await addTag('下级');
      const extra = await addTag('其他标签');
      async function note(tagIds) {
        const route = `${base}/${randomUUID()}`;
        assert.equal((await put(route, { document: fixture('保留正文'), revision: null,
          metadata: { title: '', tagIds, related: [], version: null } })).status, 200);
        return route;
      }
      const duplicate = await note([top.id, middle.id, extra.id]);
      const inherits = await note([middle.id]);
      const descendant = await note([leaf.id]);
      const before = await get(base);
      const blocked = await remove(base + '/tags/' + middle.id);
      assert.equal(blocked.status, 409);
      assert.match((await blocked.json()).error, /先重命名或移动/);
      assert.deepEqual(await get(base), before);
      assert.equal((await remove(base + '/tags/' + conflict.id)).status, 200);
      assert.equal((await remove(base + '/tags/' + middle.id)).status, 200);
      assert.deepEqual((await get(duplicate)).tagIds, [top.id, extra.id]);
      assert.deepEqual((await get(inherits)).tagIds, [top.id]);
      assert.deepEqual((await get(descendant)).tagIds, [leaf.id]);
      const snapshot = await get(base);
      assert.equal(snapshot.tags.find(tag => tag.id === child.id).parentId, top.id);
      assert.equal(snapshot.tags.find(tag => tag.id === leaf.id).parentId, child.id);
      assert.equal(snapshot.tags.find(tag => tag.id === top.id).directCount, 2);
      const beforeTop = await get(base);
      assert.equal((await remove(base + '/tags/' + top.id)).status, 409);
      assert.deepEqual(await get(base), beforeTop);
      assert.equal((await remove(base + '/tags/' + rootConflict.id)).status, 200);
      assert.equal((await remove(base + '/tags/' + top.id)).status, 200);
      assert.deepEqual((await get(duplicate)).tagIds, [extra.id]);
      assert.deepEqual((await get(inherits)).tagIds, []);
      assert.equal(checkDocument((await get(inherits)).document).textContent, '保留正文');
      assert.ok((await get(base + '?tag=untagged')).notes.some(note => inherits.endsWith('/' + note.id)));
      assert.deepEqual((await get(descendant)).tagIds, [leaf.id]);
      assert.equal((await get(base)).tags.find(tag => tag.id === child.id).parentId, null);
    });
    await t.test('个人时空立即反映实体与标注写入，拒绝旧快照', async () => {
      const oldWorks = await get('/api/works');
      const legacy = { id: 'legacy-point', title: '旧版点年代', type: '小说', status: '未开始',
        segments: [{ kind: 'point', start: 0, end: 50, confidence: '确定' }] };
      assert.equal((await put('/api/works', [...oldWorks, legacy])).status, 200);
      assert.deepEqual((await get('/api/works')).at(-1), legacy);
      const legacyProjection = (await get('/api/spacetime?layer=work')).rows.find(row => row.entityId === 'work:legacy-point');
      assert.equal(legacyProjection.start, 0);
      assert.equal(legacyProjection.end, undefined);
      const route = `${base}/${randomUUID()}`;
      const original = await request('/api/works?annotations=1');
      const version = original.headers.get('ETag');
      const list = await original.json();
      const work = { id, title: '时空测试作品', type: '小说', status: '未开始', segments: [] };
      list.push(work);
      const saveWorks = (items, version) => request('/api/works', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': version },
        body: JSON.stringify(items),
      });
      const rows = async () => (await get('/api/spacetime')).rows;
      assert.deepEqual((await get('/api/spacetime?layer=knowledge')).rows, []);
      assert.deepEqual((await get('/api/spacetime?layer=work')).tags, []);
      assert.equal((await request('/api/spacetime?layer=bad')).status, 400);
      assert.equal((await request('/?page=timeline&work=one', { redirect: 'manual' })).headers.get('location'), '/spacetime?work=one');

      const oldRow = (await rows()).find(row => row.entityId === 'work:' + list[0].id);
      assert.equal(oldRow.id, list[0].segments[0].id);
      work.segments.push({ id: 'zero', longitude: 0, latitude: 0 }, {
        id: 'bc', kind: 'point', start: 0, confidence: '确定',
      });
      const [first, stale] = await Promise.all([saveWorks(list, version), saveWorks(list, version)]);
      assert.deepEqual([first.status, stale.status].sort(), [200, 409], await first.clone().text());
      assert.equal((await put('/api/works', list.map(entry => ({ ...entry, segments: [] })))).status, 409);
      const metadata = { title: '', tagIds: [], related: [{ type: 'work', id }],
        annotations: [{ id: 'place', longitude: 0, latitude: 0 }], version: null };
      assert.equal((await put(route, { document: fixture('正文'), revision: null, metadata })).status, 200);
      assert.equal((await rows()).filter(row => row.entityId === 'work:' + id).length, 2);
      assert.ok((await get('/api/spacetime?layer=work')).rows.every(row => row.entityType === 'work'));
      assert.deepEqual((await get('/api/spacetime?layer=knowledge')).rows.map(row => row.id), ['place']);

      const note = await get(route);
      const updated = { ...metadata, title: '标题已改', version: note.metadataVersion,
        annotations: [{ id: 'place', longitude: 80, latitude: 0 }] };
      assert.equal((await put(route, { document: note.document, revision: note.revision, metadata: updated })).status, 200);
      assert.equal((await put(route, { document: note.document, revision: note.revision, metadata: { ...metadata, version: note.metadataVersion } })).status, 409);
      const currentNote = await get(route);
      const { annotations, ...oldClientMetadata } = updated;
      oldClientMetadata.version = currentNote.metadataVersion;
      assert.equal((await put(route, { document: fixture('省略时空标注仍可写正文'), revision: currentNote.revision,
        metadata: oldClientMetadata })).status, 200);
      const row = (await rows()).find(row => row.id === 'place');
      assert.equal(row.title, '标题已改');
      assert.equal(row.longitude, 80);
      assert.equal((await deleteNote(route)).status, 200);
      assert.ok(!(await rows()).some(row => row.id === 'place'));
      work.segments.shift();
      const revision = (first.ok ? first : stale).headers.get('ETag');
      const saved = await saveWorks(list, revision);
      assert.equal(saved.status, 200);
      assert.ok(!(await rows()).some(row => row.id === 'zero'));
      assert.ok((await rows()).some(row => row.id === 'bc'));
      assert.equal((await saveWorks(list.filter(entry => entry.id !== id), saved.headers.get('ETag'))).status, 200);
      assert.ok(!(await rows()).some(row => row.entityId === 'work:' + id));
      const beforeRestart = await rows();
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
      address = await start();
      assert.deepEqual(await rows(), beforeRestart);
      assert.equal((await put('/api/works', [])).status, 409);
    });
    await t.test('专题引用、失效占位、版本保护、时空范围及恢复', async () => {
      const topicApi = '/api/topics';
      const write = (path, method, data) => request(path, { method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data) });
      const create = async (path, data) => {
        const response = await write(path, 'POST', data);
        assert.ok(response.ok, await response.clone().text());
        return response.json();
      };
      const noteId = randomUUID();
      const secondId = randomUUID();
      const tag = await addTag('专题回归标签');
      for (const note of [noteId, secondId]) {
        assert.equal((await put(base + '/' + note, { document: fixture('用于专题引用的 Markdown'),
          revision: null, metadata: { title: '', tagIds: [tag.id], related: [], version: null,
            annotations: [{ kind: 'point', start: 0, confidence: '确定', longitude: 0, latitude: 0 }] } })).status, 200);
      }
      assert.deepEqual(await get(topicApi), { topics: [] });
      const work = (await get('/api/works'))[0];
      const topic = await create(topicApi, { title: '测试专题', workIds: [work.id] });
      const url = topicApi + '/' + topic.id;
      const first = await create(url + '/articles', { title: '第一篇', version: topic.version });
      const second = await create(url + '/articles', { title: '第二篇', version: first.version });
      const article = url + '/articles/' + first.id;
      const other = url + '/articles/' + second.id;
      const markdown = { id: randomUUID(), type: 'markdown', document: fixture('**正文** <script>alert(1)</script>') };
      const block = { id: randomUUID(), type: 'knowledge', knowledgeId: noteId, hint: '' };
      const repeat = { ...block, id: randomUUID() };
      assert.equal((await put(article, { version: second.version, blocks: [markdown, block, repeat] })).status, 200);
      let detail = await get(url + '?article=' + first.id);
      assert.equal(detail.article.blocks[0].id, markdown.id);
      assert.match(detail.article.blocks[0].html, /<strong>正文<\/strong>/);
      assert.doesNotMatch(detail.article.blocks[0].html, /<script>/);
      assert.equal(detail.knowledge.length, 1);
      assert.equal(detail.article.blocks[1].deleted, false);
      assert.equal((await put(article, { version: second.version, title: '旧窗口' })).status, 409);
      const membership = await get(base + '/' + noteId + '/topics');
      assert.equal(membership.references.length, 2);
      assert.equal(membership.impact.articles, 1);
      const unfiled = async () => (await get(base + '?topic=unfiled&tag=' + tag.id + '&q=Markdown')).notes.map(note => note.id);
      assert.deepEqual(await unfiled(), [secondId]);
      const filed = await get(base + '?collection=filed&tag=' + tag.id + '&q=Markdown');
      assert.deepEqual(filed.notes.map(note => note.id), [noteId]);
      assert.equal((await get(base + '?topic=' + topic.id)).topicTitle, '测试专题');
      assert.equal((await request(base + '?collection=unknown')).status, 400);
      const savedNote = await get(base + '/' + secondId);
      assert.equal((await put(base + '/' + secondId, { document: fixture('## 可读标题\n\n![附件](https://example.com/assets/test.png)\n\n**正文** 与 [链接](https://example.com) Markdown'),
        revision: savedNote.revision })).status, 200);
      const scope = base + '?collection=unfiled&tag=' + tag.id + '&q=';
      assert.ok(!(await get(scope + 'assets/test.png')).notes.some(note => note.id === secondId));
      const filtered = await get(scope + encodeURIComponent('正文'));
      const excerpt = filtered.notes.find(note => note.id === secondId).excerpt;
      assert.equal(excerpt.replace(/\s+/g, ' '), '可读标题 正文 与 链接 Markdown');
      assert.equal(excerpt, '可读标题\n正文 与 链接 Markdown');

      const joined = await create(other + '/references', { version: detail.version, knowledgeId: noteId });
      assert.equal((await deleteNote(base + '/' + noteId, membership.impact.version)).status, 409);
      detail = await get(url + '?article=' + first.id);
      assert.equal(detail.version, joined.version);
      const scoped = '/api/spacetime?topic=' + topic.id + '&article=' + first.id;
      assert.equal((await get(scoped + '&layer=knowledge')).rows[0].entityId, 'knowledge:' + noteId);
      assert.ok((await get(scoped + '&layer=work')).rows.every(row => row.entityId === 'work:' + work.id));
      assert.equal((await request('/api/spacetime?topic=' + randomUUID())).status, 404);
      const after = await get(base + '/' + noteId + '/topics');
      assert.equal(after.impact.articles, 2);
      assert.equal((await deleteNote(base + '/' + noteId, after.impact.version)).status, 200);
      assert.deepEqual((await get(scoped + '&layer=knowledge')).rows, []);
      detail = await get(url + '?article=' + first.id);
      assert.deepEqual(detail.article.blocks.slice(1).map(block => [block.id, block.deleted]), [[block.id, true], [repeat.id, true]]);
      assert.equal((await write(other + '/references', 'POST', { version: detail.version, knowledgeId: noteId })).status, 409);
      assert.equal((await put(article, { version: detail.version, blocks: [block, markdown] })).status, 200);
      detail = await get(url + '?article=' + first.id);
      const replacement = { ...block, knowledgeId: secondId };
      assert.equal((await put(article, { version: detail.version, blocks: [replacement, markdown] })).status, 200);
      assert.deepEqual(await unfiled(), []);
      detail = await get(url + '?article=' + first.id);
      assert.equal(detail.article.blocks[0].id, block.id);
      assert.equal((await put(url + '/order', { version: detail.version, articleIds: [second.id, first.id] })).status, 200);
      const snapshot = await get(url + '?article=' + first.id);
      const closed = once(server, 'exit');
      server.kill();
      await closed;
      server = undefined;
      const restored = await start();
      address = restored;
      const recovered = await (await fetch(restored + url + '?article=' + first.id)).json();
      assert.deepEqual(recovered.article.blocks, snapshot.article.blocks);
      const removed = await fetch(restored + article, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: recovered.version }) });
      assert.equal(removed.status, 200);
      const remainingUnfiled = await (await fetch(restored + base + '?topic=unfiled&tag=' + tag.id)).json();
      assert.ok(remainingUnfiled.notes.some(note => note.id === secondId));
      assert.equal((await fetch(restored + url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: (await removed.json()).version }) })).status, 200);
      assert.equal((await fetch(restored + base + '/' + secondId)).status, 200);
      assert.equal((await fetch(restored + scoped)).status, 404);
    });
    await t.test('知识、作品笔记和文章各保存 100 次，只保留当前正文', async () => {
      const work = (await get('/api/works'))[0];
      const workRoute = `/api/works/${work.id}/note`;
      const noteId = randomUUID();
      const noteRoute = `${base}/${noteId}`;
      const create = async (path, body) => {
        const response = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.ok(response.ok);
        return response.json();
      };
      const topic = await create('/api/topics', { title: '百次保存' });
      const topicRoute = '/api/topics/' + topic.id;
      let article = await create(topicRoute + '/articles', { title: '正文', version: topic.version });
      const articleRoute = topicRoute + '/articles/' + article.id;
      const blockId = randomUUID();
      let workRevision = (await get(workRoute)).revision;
      let noteRevision = null;
      for (let index = 0; index < 100; index++) {
        const markdown = '正文第 ' + index + ' 次';
        const workResult = await put(workRoute, { document: fixture(markdown), revision: workRevision });
        assert.equal(workResult.status, 200);
        workRevision = (await workResult.json()).revision;
        const noteResult = await put(noteRoute, { document: fixture(markdown), revision: noteRevision });
        assert.equal(noteResult.status, 200);
        noteRevision = (await noteResult.json()).revision;
        const result = await put(articleRoute, {
          version: article.version, blocks: [{ id: blockId, type: 'markdown', document: fixture(markdown) }],
        });
        assert.equal(result.status, 200);
        article = await result.json();
      }
      const paths = await readdir(join(root, 'data'));
      assert.ok(paths.includes('chronicle.sqlite'));
      assert.ok(paths.every(name => /^chronicle\.sqlite(?:-wal|-shm)?$/.test(name)));
      const database = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'), { readOnly: true });
      try {
        const row = database.prepare(`
          SELECT count(*) AS count FROM documents WHERE work_id = ? OR knowledge_id = ? OR block_id = ?
        `).get(work.id, noteId, blockId);
        assert.equal(row.count, 3);
      } finally {
        database.close();
      }
      assert.equal(checkDocument((await get(noteRoute)).document).textContent, '正文第 99 次');
      assert.equal(checkDocument((await get(workRoute)).document).textContent, '正文第 99 次');
      assert.equal(checkDocument((await get(topicRoute + '?article=' + article.id)).article.blocks[0].document).textContent, '正文第 99 次');
    });
    await t.test('原生 JSON 作品笔记和知识接口保留图片宽度及并发版本', async () => {
      const noteId = randomUUID();
      const knowledge = '/api/knowledge/' + noteId;
      const uploadResponse = await request(knowledge + '/assets', {
        method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
      });
      assert.equal(uploadResponse.status, 201);
      const { attachmentId, name } = await uploadResponse.json();
      const document = { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: '原生接口检索', marks: [{ type: 'underline' },
          { type: 'textColor', attrs: { color: '#123456' } }, { type: 'highlight', attrs: { color: '#ffe699' } }] },
        { type: 'image', attrs: { attachmentId, name, width: 224 } },
      ] }] };
      const knowledgeRoute = knowledge + '/document';
      const result = await put(knowledgeRoute, { document, revision: null });
      assert.equal(result.status, 200);
      const saved = await result.json();
      assert.deepEqual((await (await request(knowledgeRoute)).json()).document, saved.document);
      assert.equal(saved.document.content[0].content[1].attrs.width, 224);
      assert.match(saved.html, /<u>|color:#123456|background-color:#ffe699/);
      const rendered = await (await request(knowledge + '/export.html')).text();
      assert.match(rendered, /background-color:#ffe699/);
      const markdown = await (await request(knowledge + '/export.md')).text();
      assert.match(markdown, /原生接口检索/);
      assert.doesNotMatch(markdown, /#123456/);
      assert.equal((await put(knowledgeRoute, { document, revision: null })).status, 409);
      const search = await (await request('/api/knowledge?q=' + encodeURIComponent('原生接口检索'))).json();
      assert.equal(search.notes.find(note => note.id === noteId).excerpt, '原生接口检索');

      const [work] = await (await request('/api/works')).json();
      const workPath = '/api/works/' + work.id + '/note';
      const workRoute = workPath + '/document';
      const current = await (await request(workRoute)).json();
      assert.equal((await put(workRoute, { document, revision: current.revision })).status, 400);
      const workUpload = await request(workPath + '/assets', {
        method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
      });
      assert.equal(workUpload.status, 201);
      const workImage = await workUpload.json();
      Object.assign(document.content[0].content[1].attrs, {
        attachmentId: workImage.attachmentId, name: workImage.name,
      });
      const updated = await put(workRoute, { document, revision: current.revision });
      assert.equal(updated.status, 200, await updated.clone().text());
      assert.equal((await (await request(workRoute)).json()).document.content[0].content[1].attrs.width, 224);
    });
    await t.test('新专题草稿附件事务与四类原生富文本重启回读', async () => {
      const create = async (path, input, status = 201) => {
        const response = await request(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        });
        assert.equal(response.status, status);
        return response.json();
      };
      const photo = async (path, draft = false, status = 201) => {
        const response = await request(path + '/assets' + (draft ? '?draft=1' : ''), {
          method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
        });
        assert.equal(response.status, status);
        if (!response.ok) return;
        const { attachmentId, name } = await response.json();
        return { attachmentId, name, width: 200 };
      };
      const body = (attrs, text = '富文本回归') => ({ type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text, marks: [{ type: 'underline' },
          { type: 'textColor', attrs: { color: '#123456' } }, { type: 'highlight', attrs: { color: '#ffe699' } }] },
        { type: 'image', attrs },
      ] }] });
      const topicId = randomUUID();
      const topicPath = '/api/topics/' + topicId;
      const abandonedPath = '/api/topics/' + randomUUID();
      await photo(topicPath, false, 404);
      const overviewPhoto = await photo(topicPath, true);
      const preview = topicPath + '/assets/' + overviewPhoto.name;
      assert.deepEqual(Buffer.from(await (await request(preview)).arrayBuffer()), png);
      assert.equal((await request(topicPath)).status, 404);
      assert.equal((await request(abandonedPath + '/assets/' + overviewPhoto.name + '?draft=1')).status, 404);
      await create('/api/topics', { id: topicId, title: '', overviewDocument: body(overviewPhoto) }, 400);
      assert.equal((await request(preview)).status, 200);
      await create('/api/topics', { id: randomUUID(), title: '越权', overviewDocument: body(overviewPhoto) }, 400);
      const cancelled = await photo(abandonedPath, true);
      const cancelledPreview = abandonedPath + '/assets/' + cancelled.name;
      assert.equal(cancelled.attachmentId, overviewPhoto.attachmentId);
      await create('/api/topics', { id: topicId, title: '事务失败', overviewDocument: body(cancelled) }, 400);
      assert.equal((await request(topicPath)).status, 404);
      assert.equal((await request(preview)).status, 200);
      assert.equal((await remove(cancelledPreview)).status, 200);
      assert.equal((await request(cancelledPreview)).status, 404);
      const expired = await photo(abandonedPath, true);
      const db = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'));
      try {
        db.prepare('UPDATE draft_images SET expires_at = 0 WHERE name = ?').run(expired.name);
        assert.equal((await request(abandonedPath + '/assets/' + expired.name)).status, 404);
        const topic = await create('/api/topics', { id: topicId, title: '原生专题', overviewDocument: body(overviewPhoto) });
        assert.equal(topic.version, 1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM draft_images WHERE name IN (?, ?, ?)').get(overviewPhoto.name, expired.name, cancelled.name).n, 0);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM document_images WHERE name = ?').get(overviewPhoto.name).n, 1);
      } finally { db.close(); }
      assert.equal((await remove(preview)).status, 200);
      assert.equal((await request(preview)).status, 200);
      await photo(topicPath, true, 409);
      const article = await create(topicPath + '/articles', { version: 1, title: '文章' }, 200);
      const articlePath = topicPath + '/articles/' + article.id;
      const blockId = randomUUID();
      const noteId = randomUUID();
      const knowledgePath = '/api/knowledge/' + noteId;
      const knowledgePhoto = await photo(knowledgePath);
      const knowledge = await (await put(knowledgePath, { revision: null, document: body(knowledgePhoto, '知识原文') })).json();
      const reference = await create(articlePath + '/references', { version: article.version, knowledgeId: noteId });
      const blockPath = articlePath + '/blocks/' + blockId;
      const blockPhoto = await photo(blockPath);
      assert.equal(blockPhoto.attachmentId, overviewPhoto.attachmentId);
      const workRoute = '/api/works/' + (await get('/api/works'))[0].id + '/note';
      const workPhoto = await photo(workRoute);
      const previousWork = await get(workRoute);
      const work = await (await put(workRoute, { revision: previousWork.revision, document: body(workPhoto) })).json();
      const blocks = attrs => [
        { id: reference.id, type: 'knowledge', knowledgeId: noteId, hint: '' },
        { id: blockId, type: 'markdown', document: body(attrs) },
      ];
      assert.equal((await put(articlePath, { version: reference.version, blocks: blocks(overviewPhoto) })).status, 400);
      const saved = await put(articlePath, { version: reference.version, blocks: blocks(blockPhoto) });
      assert.equal(saved.status, 200);
      const detail = await get(topicPath + '?article=' + article.id);
      assert.equal(detail.overviewDocument.content[0].content[1].attrs.width, 200);
      assert.ok(detail.overviewHtml.includes(topicPath + '/assets/' + overviewPhoto.name));
      assert.match(detail.overviewHtml, /width="200"/);
      assert.ok(detail.article.blocks[1].html.includes(blockPath + '/assets/' + blockPhoto.name));
      assert.deepEqual(detail.article.blocks.map(block => block.id), [reference.id, blockId]);
      assert.equal(detail.article.blocks[0].knowledgeId, noteId);
      assert.equal(detail.article.blocks[1].document.content[0].content[1].attrs.name, blockPhoto.name);
      assert.equal((await put(articlePath, { version: reference.version, blocks: blocks(blockPhoto) })).status, 409);
      assert.deepEqual(Buffer.from(await (await request(blockPath + '/assets/' + blockPhoto.name)).arrayBuffer()), png);
      assert.equal((await request(blockPath + '/assets/' + overviewPhoto.name)).status, 404);
      assert.ok((await get('/api/topics')).topics.some(item => item.id === topicId));
      const htmlResponse = await request(articlePath + '/export.html');
      assert.equal(htmlResponse.status, 200);
      assert.match(htmlResponse.headers.get('content-disposition'), /^attachment/);
      const html = await htmlResponse.text();
      assert.ok(html.includes('知识原文'));
      assert.ok(html.includes('data:image/png;base64,' + png.toString('base64')));
      assert.doesNotMatch(html, /<img[^>]+src="\/api\//);
      assert.deepEqual(await get(topicPath + '?article=' + article.id), detail);
      const download = async options => unzipSync(new Uint8Array(await (
        await request('/api/content/export.zip', options)).arrayBuffer()));
      const selection = ['article:' + topicId + ':' + article.id, 'knowledge:' + noteId];
      const archive = await download({ method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selection }) });
      const directory = 'topics/' + topicId + '/articles/' + article.id;
      const manifest = JSON.parse(Buffer.from(archive['manifest.json']).toString());
      assert.equal(manifest.scope, 'selection');
      assert.deepEqual(manifest.topics[0].articles[0].blocks.map(block => block.id), [reference.id, blockId]);
      assert.match(Buffer.from(archive[directory + '/blocks/' + blockId + '/note.md']).toString(),
        new RegExp('assets/' + blockPhoto.name.replace('.', '\\.')));
      assert.deepEqual(Buffer.from(archive[directory + '/blocks/' + blockId + '/assets/' + blockPhoto.name]), png);
      assert.ok(archive['knowledge/' + noteId + '/note.md']);
      const options = await get('/api/content/export-options');
      assert.deepEqual(options.topics.find(item => item.id === topicId), {
        id: topicId, title: '原生专题', articles: [{ key: 'article:' + topicId + ':' + article.id, title: '文章' }],
      });
      assert.ok(options.knowledge.some(item => item.key === 'knowledge:' + noteId));
      assert.ok(options.works.some(item => item.key.startsWith('work-note:')));
      assert.equal((await request('/api/content/export.zip')).status, 404);
      const articleOnly = await download({ method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selection: selection.slice(0, 1) }) });
      assert.ok(articleOnly['knowledge/' + noteId + '/note.md']);
      assert.deepEqual(await get(topicPath + '?article=' + article.id), detail);

      const closed = once(server, 'exit');
      server.kill();
      await closed;
      address = await start();
      assert.equal((await put(knowledgePath, { revision: knowledge.revision, content: '旧格式覆盖' })).status, 400);
      assert.equal((await put(workRoute, { revision: work.revision, content: '旧格式覆盖' })).status, 400);
      const reopened = await get(topicPath + '?article=' + article.id);
      assert.deepEqual(reopened, detail);
      assert.deepEqual((await get(topicPath)).articles, [{ id: article.id, title: '文章' }]);
      assert.deepEqual((await get(knowledgePath)).document, knowledge.document);
      assert.deepEqual((await get(workRoute)).document, work.document);
      assert.equal((await put(workRoute, { revision: work.revision, document: work.document })).status, 200);
      assert.equal((await put(knowledgePath, { revision: knowledge.revision, document: knowledge.document })).status, 200);
      assert.equal((await put(topicPath, { version: reopened.version, overviewDocument: reopened.overviewDocument })).status, 200);
      assert.equal((await put(articlePath, { version: reopened.version + 1, blocks: blocks(blockPhoto) })).status, 200);
    });
    await t.test('单条作品独立保存、版本冲突和删除保护', async () => {
      const change = (method, id, body, version) => request('/api/works' + (id ? '/' + id : ''), {
        method, headers: { 'Content-Type': 'application/json', ...(version ? { 'If-Match': version } : {}) },
        body: JSON.stringify(body),
      });
      const create = (id, type) => change('POST', '', { id, title: id, type, status: '未开始', segments: [], hasNote: true });
      // An unsupported historical type must neither block editing nor be rewritten.
      const db = new DatabaseSync(join(root, 'data', 'chronicle.sqlite'));
      try {
        db.exec(`UPDATE works SET metadata=json_set(metadata,'$.type','历史分类')
          WHERE position=(SELECT min(position) FROM works);
          CREATE TRIGGER protect_existing BEFORE UPDATE ON works WHEN OLD.id NOT IN ('comic','anime')
          BEGIN SELECT RAISE(ABORT,'unrelated work rewritten'); END;`);
      } finally { db.close(); }
      const before = await get('/api/works');
      assert.equal(before[0].type, '历史分类');
      assert.equal((await create('comic', '漫画')).status, 201);
      assert.equal((await create('anime', '动漫')).status, 201);
      assert.equal((await create('comic', '动漫')).status, 409);
      assert.equal((await create('bad', '无效')).status, 400);
      const list = await get('/api/works?editor=1');
      const [a, b] = list.slice(-2);
      assert.equal(a.work.hasNote, undefined);
      const update = entry => change('PUT', entry.work.id, { ...entry.work, title: '新版' }, entry.version);
      assert.equal((await update(a)).status, 200);
      assert.equal((await update(b)).status, 200);
      assert.equal((await update(a)).status, 409);
      assert.equal((await change('PUT', 'comic', a.work)).status, 409);
      assert.equal((await change('PUT', 'comic', b.work, a.version)).status, 400);
      const path = '/api/works/comic';
      const preview = await get(path);
      const remove = entry => change('DELETE', 'comic', undefined, '"' + entry.impact.revision + '"');
      assert.equal((await put(path + '/note', { document: fixture('保留笔记'), revision: null })).status, 200);
      assert.equal((await remove(preview)).status, 409);
      const edited = await change('PUT', 'comic', { ...preview.work, title: '再次编辑' }, preview.version);
      assert.equal((await edited.json()).work.hasNote, true);
      assert.equal(checkDocument((await get(path + '/note')).document).textContent, '保留笔记');
      assert.equal((await remove(await get(path))).status, 200);
      assert.equal((await request(path)).status, 404);
      assert.deepEqual((await get('/api/works')).slice(0, -1), before);
      assert.equal((await get('/api/works/anime')).work.title, '新版');
    });
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'exit');
      server.kill();
      await closed;
    }
    await rm(root, { force: true, recursive: true });
  }
});
