import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLibrary } from '../personal-library.mjs';
import { validatePersonalLibrary, restorePersonalBackup } from '../personal-maintenance.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../personal-document-schema.mjs';
import { personalStore } from '../personal-store.mjs';
import { layoutTimeline } from '../public/timeline-layout.mjs';
import { formatYear } from '../public/chronology.mjs';
import { journalTagInput } from './web/bridge.mjs';
import { mobileTimelineRows } from './web/timeline.mjs';
import { generateSnapshot } from './synthetic-snapshot.mjs';
import { filterKnowledge, filterWorks, matchesText, tagRoot } from './web/catalog.mjs';

const execute = promisify(execFile);

test('journal tag bridge distinguishes creation from an existing entity', async () => {
  const fixture = new URL('./bridge-contract-vectors.json', import.meta.url);
  for (const { method, id, input, nativeId, invalid } of JSON.parse(await readFile(fixture, 'utf8'))) {
    if (invalid) assert.throws(() => journalTagInput(id, method, input));
    else assert.deepEqual(journalTagInput(id, method, input), {
      ...input, action: { POST: 'create', PUT: 'update', DELETE: 'delete' }[method], id: nativeId, deleted: method === 'DELETE',
    });
  }
});

test('mobile works combine type and search with date and name sorting', () => {
  const works = [
    { title: 'Book 12', type: '小说' },
    { title: 'Book 10', type: '小说', experience: { startedOn: '2020-01-01', endedOn: '2026-01-01' } },
    { title: 'Book 2', type: '小说', experience: { lastExperiencedOn: '2025-01-01' } },
    { title: 'Game', type: '游戏', synopsis: 'Book', experience: { startedOn: '2024-01-01' } },
  ];
  const types = new Set(['小说']);
  const titles = sort => filterWorks(works, { query: 'book', sort, types }).map(work => work.title);
  assert.deepEqual(titles('recent'), ['Book 10', 'Book 2', 'Book 12']);
  assert.deepEqual(titles('oldest'), ['Book 2', 'Book 10', 'Book 12']);
  assert.deepEqual(titles('title'), ['Book 2', 'Book 10', 'Book 12']);
  types.add('游戏');
  assert.deepEqual(titles('oldest'), ['Game', 'Book 2', 'Book 10', 'Book 12']);
});

test('mobile catalog combines topic and descendant tags with multilingual offline search', () => {
  const tags = new Map([
    ['parent', { id: 'parent', name: '地理' }],
    ['child', { id: 'child', name: '交通工程', parentId: 'parent' }],
    ['other', { id: 'other', name: '历史' }],
  ]);
  const notes = [
    { id: 'offline', title: '', text: 'Panama 运河', tagIds: ['child'], queueStatus: 'unknown' },
    { id: 'canal', title: '巴拿马运河', text: 'Panama 船闸', tagIds: ['child'], createdAt: '2026-12-01' },
    { id: 'history', title: 'Panama 历史', text: '', tagIds: ['other'], createdAt: '2026-12-02' },
  ];
  const memberships = new Map([['canal', [{ id: 'waterways' }]], ['history', [{ id: 'waterways' }]]]);
  const selected = { tags: new Set(['parent']), topics: new Set() };
  const search = (query) => filterKnowledge(notes, { query, sort: 'createdAt', selected, tags, memberships }).map(note => note.id);
  assert.deepEqual(search('  ＰＡＮＡＭＡ 交通 '), ['offline', 'canal']);
  selected.topics.add('waterways');
  assert.deepEqual(search('panama'), ['canal']);
  selected.tags.add('other');
  assert.deepEqual(search('panama'), ['history', 'canal']);
  selected.topics.clear();
  selected.topics.add('');
  assert.deepEqual(search('运河'), ['offline']);
  assert.deepEqual(search('不存在'), []);
  assert.equal(matchesText('', []), true);
  assert.equal(tagRoot(tags.get('child'), tags), 'parent');
});
test('untagged knowledge includes empty or stale tag references and combines with topic and search', () => {
  const tags = new Map([['valid', { id: 'valid', name: '旅行' }]]);
  const notes = [
    { id: 'draft', title: '城市笔记', queueStatus: 'draft', tagIds: ['stale'] },
    { id: 'empty', title: '城市资料' },
    { id: 'tagged', title: '城市漫游', tagIds: ['valid', 'stale'] },
  ];
  const memberships = new Map([['empty', [{ id: 'city' }]]]);
  const selected = { tags: new Set(['']), topics: new Set() };
  const search = query => filterKnowledge(notes, { query, sort: 'createdAt', selected, tags, memberships }).map(note => note.id);
  assert.deepEqual(search('城市'), ['draft', 'empty']);
  assert.deepEqual(search('资料'), ['empty']);
  selected.topics.add('');
  assert.deepEqual(search('城市'), ['draft']);
  selected.tags.add('valid');
  assert.deepEqual(search('城市'), ['draft', 'tagged']);
  selected.tags.delete('valid');
  notes[0].tagIds.push('valid');
  assert.deepEqual(search('城市'), []);
  selected.tags.clear();
  selected.topics.clear();
  assert.deepEqual(search('城市'), ['draft', 'empty', 'tagged']);
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');

test('Android web assets and migrated SQLite fixture round-trip through desktop validation and restore', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-android-fixture-'));
  try {
    const assets = join(root, 'assets');
    await execute(process.execPath, ['android/build-web.mjs', assets]);
    const names = (await readdir(assets)).sort();
    assert.deepEqual(names, ['index.html', 'journal.css', 'knowledge.css', 'mobile.css', 'mobile.mjs', 'notes.css', 'schema.json', 'sync-spec.json', 'third-party-notices.txt']);
    assert.match(await readFile(join(assets, 'third-party-notices.txt'), 'utf8'), /@tiptap\/core 3\.35\.1/);
    const { version, migrations } = JSON.parse(await readFile(join(assets, 'schema.json'), 'utf8'));
    const database = join(root, 'fixture.sqlite');
    const db = new DatabaseSync(database);
    const id = randomUUID(), name = randomUUID() + '.png';
    const owner = 'knowledge:' + id;
    const attachmentId = createHash('sha256').update(png).digest('hex');
    const revision = createHash('sha256').update(id).digest('hex');
    const child = randomUUID(), parent = randomUUID();
    const document = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Android 合成知识', marks: [{ type: 'bold' }] },
      { type: 'image', attrs: { attachmentId, name, width: 240, src: null } },
    ] }] };
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA application_id = 1128813134;');
      for (const batch of migrations) for (const statement of batch) db.exec(statement);
      db.exec('PRAGMA user_version = ' + version);
      db.exec('BEGIN IMMEDIATE');
      db.prepare("INSERT INTO library (singleton, mode) VALUES (1, 'formal')").run();
      db.prepare('INSERT INTO knowledge VALUES (?, ?)').run(id, JSON.stringify({ title: '合成', createdAt: '2026-12-01T00:00:00Z' }));
      db.prepare('INSERT INTO tags VALUES (?, NULL, ?)').run(parent, '上级');
      db.prepare('INSERT INTO tags VALUES (?, ?, ?)').run(child, parent, '下级');
      db.prepare('INSERT INTO knowledge_tags VALUES (?, ?, 0)').run(id, child);
      db.prepare('INSERT INTO relation_targets (id, knowledge_id) VALUES (?, ?)').run(owner, id);
      db.prepare('INSERT INTO documents (id, knowledge_id, body, revision, format_version) VALUES (?, ?, ?, ?, 2)')
        .run(owner, id, JSON.stringify(document), revision);
      db.prepare('INSERT INTO images VALUES (?, ?, ?)').run(attachmentId, 'image/png', png);
      db.prepare('INSERT INTO document_images VALUES (?, ?, ?)').run(owner, name, attachmentId);
      db.exec('COMMIT');
      assert.throws(() => db.prepare('INSERT INTO document_images VALUES (?, ?, ?)').run(owner, name, 'unknown'));
      validatePersonalLibrary(db);
      const snapshot = join(root, 'snapshot.sqlite');
      db.prepare('VACUUM INTO ?').run(snapshot);
      const restored = join(root, 'restored');
      await mkdir(restored);
      await restorePersonalBackup({ data: restored, mode: 'formal', source: snapshot });
      const read = await openLibrary(join(restored, 'chronicle.sqlite'), { mode: 'formal' });
      try {
        const row = read.prepare('SELECT revision, body FROM documents WHERE knowledge_id = ?').get(id);
        assert.equal(row.revision, revision);
        assert.deepEqual(JSON.parse(row.body), document);
        assert.equal(read.prepare('SELECT parent_id FROM tags WHERE id = ?').get(child).parent_id, parent);
        const retrieved = read.prepare('SELECT bytes FROM images WHERE id = ?').get(attachmentId);
        assert.deepEqual(Buffer.from(retrieved.bytes), png);
        const authorize = candidate => read.prepare('SELECT image_id FROM document_images WHERE document_id = ? AND name = ?').get(owner, candidate)?.image_id;
        assert.equal(validatePersonalDocument(document, authorize).attachments.has(name), true);
        assert.throws(() => validatePersonalDocument(document, () => undefined), /授权/);
        assert.match(renderPersonalDocument(document, key => '/fixtures/' + key), /<strong>Android 合成知识<\/strong><img/);
      } finally { read.close(); }
    } finally { db.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop backup supplies real Android work, knowledge and dense timeline projections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-alpha2-projection-'));
  try {
    assert.deepEqual(mobileTimelineRows([], [], []), []);
    const snapshot = join(root, 'desktop.sqlite');
    const ids = await generateSnapshot(snapshot);
    const restored = join(root, 'mobile');
    await mkdir(restored);
    await restorePersonalBackup({ data: restored, mode: 'formal', source: snapshot });
    const db = await openLibrary(join(restored, 'chronicle.sqlite'), { mode: 'formal' });
    try {
      const store = personalStore(db);
      const works = store.readWorks();
      const { notes, tags, relations } = store.readKnowledge();
      assert.equal(works[0].hasNote, true);
      assert.equal(notes[0].tagIds[0], ids.child);
      assert.equal(relations[0][1], 'work:' + ids.work);
      assert.equal(store.readTopics()[0].articles[0].blocks[0].knowledgeId, ids.note);
      assert.equal(db.prepare('SELECT value FROM synthetic_extension').get().value, 'preserve');
      const rows = mobileTimelineRows(works, notes, tags);
      const span = rows.find(item => item.key.endsWith(':cross-era'));
      assert.deepEqual([formatYear(span.start), formatYear(span.end)], ['公元前 3 年', '2 年']);
      assert.equal(rows.filter(item => item.start === undefined).length, 1);
      const layout = layoutTimeline(rows, [-5, 5], 340);
      assert.ok(layout.clusters.some(cluster => cluster.side === 'work'));
      assert.ok(layout.items.some(item => item.side === 'knowledge'));
      assert.equal(layout.items.length + layout.clusters.flatMap(cluster => cluster.rows).length, rows.length - 1);
    } finally { db.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
