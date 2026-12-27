import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StatementSync } from 'node:sqlite';
import { backupLibrary, checkLibrary, collectUnreferencedImages, openLibrary, transaction } from './personal-library.mjs';
import { restorePersonalBackup } from './personal-maintenance.mjs';
import { personalStore } from './personal-store.mjs';
import { journalStore } from './journal.mjs';
import { operationHandlers } from './sync/operation-handlers.mjs';
import { syntheticPng } from './sync/synthetic-png.mjs';

const mime = 'image/png';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = 'a'.repeat(64);
const doc = (...photos) => ({ type: 'doc', content: [{ type: 'paragraph', content: [
  { type: 'text', text: '图文测试' }, ...photos.map(({ name, attachmentId }) =>
    ({ type: 'image', attrs: { name, attachmentId, src: null } })),
] }] });

async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-images-'));
  let db;
  try {
    db = await openLibrary(join(root, 'source.sqlite'), { mode: 'demo', initialize: true });
    await run(db, personalStore(db), root);
    checkLibrary(db);
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
}

function seed(db, size) {
  const image = db.prepare('INSERT INTO images VALUES (?,?,?)');
  const draft = db.prepare('INSERT INTO draft_images VALUES (?,?,?,?)');
  transaction(db, () => {
    db.exec("INSERT INTO tags VALUES ('a',NULL,'标签')");
    for (let i = 0; i < size; i++) {
      const bytes = syntheticPng(3), id = hash(bytes);
      image.run(id, mime, bytes);
      draft.run('seed:' + i, randomUUID() + '.png', id, Date.now() + 86400000);
    }
  });
  assert.equal(db.prepare('SELECT count(DISTINCT id) n FROM images').get().n, size);
}

// Trace executions, including statements prepared at connection setup.
function tracer(t) {
  let active;
  for (const method of ['get', 'run', 'all', 'iterate']) {
    const original = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function (...args) {
      if (active) active.push([this.sourceSQL, args]);
      return original.apply(this, args);
    });
  }
  return async action => {
    active = [];
    const start = performance.now();
    try {
      await action();
      return { queries: active, ms: +(performance.now() - start).toFixed(3) };
    } finally { active = null; }
  };
}

function counts(db) {
  return ['images', 'document_images', 'journal_images', 'draft_images'].map(table =>
    db.prepare('SELECT count(*) n FROM ' + table).get().n);
}

function verify(db) {
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(db.prepare(`SELECT id FROM images WHERE
    NOT EXISTS (SELECT 1 FROM document_images WHERE image_id=images.id) AND
    NOT EXISTS (SELECT 1 FROM journal_images WHERE image_id=images.id) AND
    NOT EXISTS (SELECT 1 FROM draft_images WHERE image_id=images.id) LIMIT 1`).get(), undefined);
}

test('image lifecycle stays bounded across 100, 1000 and 10000 distinct PNGs', async t => {
  const trace = tracer(t);
  let baseline;
  for (const size of [100, 1000, 10000]) await isolated(async (db, store, root) => {
    seed(db, size);
    const result = {};
    const changes = () => db.prepare('SELECT total_changes() n').get().n;
    async function measure(name, expected, action) {
      const before = counts(db), initial = changes();
      const { queries, ms } = await trace(action);
      const delta = changes() - initial;
      const ids = [];
      for (const [sql, args] of queries) {
        if (/^DELETE FROM images/i.test(sql.trim())) ids.push(args[0]);
        if (name === 'backup' || !/\b(images|draft_images|document_images|journal_images)\b/i.test(sql)) continue;
        if (/^SELECT/i.test(sql.trim())) assert.doesNotMatch(sql, /\bbytes\b|SELECT\s+\*/i);
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
        for (const row of plan) assert.doesNotMatch(row.detail, /^SCAN (images|draft_images|document_images|journal_images)\b/i, sql);
        if (/^DELETE FROM images/i.test(sql.trim())) {
          assert.ok(plan.some(row => row.detail.startsWith('SEARCH images USING INDEX')));
          for (const index of ['document_images_image', 'journal_images_image', 'draft_images_image']) {
            assert.ok(plan.some(row => row.detail.includes(index)), index);
          }
        }
      }
      assert.equal(ids.length, expected, name);
      assert.equal(new Set(ids).size, ids.length);
      result[name] = { sql: queries.length, delta, candidates: ids.length, ms, before, after: counts(db) };
      verify(db);
    }
    const save = (id, document, tagIds = []) => store.atomic(() => {
      const previous = store.readEntry(id);
      store.saveEntry(previous, { id, title: tagIds.length ? '修改' : '测试', revision, tagIds }, [], document);
    });
    const upload = (owner, bytes = syntheticPng(4)) => store.uploadDocumentImage(owner, bytes, mime);
    const remove = id => store.atomic(() => store.removeKnowledge(id));
    await measure('create', 0, () => save('a', doc()));
    await measure('metadata', 0, () => save('a', undefined, ['a']));
    const changed = doc();
    changed.content[0].content[0].text = '修改纯文字正文';
    await measure('text', 0, () => save('a', changed, ['a']));
    await measure('add', 1, () => save('a', doc(upload('knowledge:a'))));
    const shared = syntheticPng(4);
    await measure('replace', 2, () => save('a', doc(upload('knowledge:a', shared))));
    const alias = upload('knowledge:b', shared);
    save('b', doc(alias, alias));
    await measure('partial', 1, () => remove('a'));
    assert.deepEqual(store.loadImage('knowledge:b', alias.name).bytes, shared);
    await measure('last', 1, () => remove('b'));
    save('multi', doc(...Array.from({ length: 3 }, () => upload('knowledge:multi'))));
    await measure('multi', 3, () => remove('multi'));
    const blocks = ['b', 'c'].map(id => ({ id, type: 'markdown', document: doc(upload('block:t:a:' + id)) }));
    store.writeTopics([{ id: 't', title: '专题', overviewDocument: doc(upload('topic:t')), workIds: [],
      articles: [{ id: 'a', title: '文章', blocks }] }], 't');
    await measure('topic', 3, () => store.writeTopics([], 't'));
    const journal = journalStore(db), id = randomUUID();
    const uploaded = upload(journal.owner(id));
    transaction(db, () => journal.write(id, { title: '', tagIds: [], date: '2026-01-01',
      document: doc(uploaded) }, revision, new Date().toISOString()));
    await measure('journal', 1, () => transaction(db, () => journal.remove(id)));
    store.writeWorks([{ id: 'w', title: '作品', segments: [] }], true);
    const workRevision = store.saveWorkNote('w', doc(upload('work-note:w')), null);
    await measure('work', 1, () => store.deleteWorkNote('w', workRevision));
    const expired = upload('knowledge:expired');
    db.prepare('UPDATE draft_images SET expires_at=0 WHERE name=?').run(expired.name);
    await measure('expiry', 1, () => save('text', doc()));
    const handlers = operationHandlers(db, store);
    const sync = action => {
      const bytes = syntheticPng(4), attachmentId = hash(bytes), name = randomUUID() + '.png';
      const payload = { knowledgeId: 'phone', title: '', tagIds: [], changes: ['document'],
        document: doc({ name, attachmentId }), images: [{ name, hash: attachmentId, mime }] };
      transaction(db, () => handlers['knowledge:' + action].write({ payload, entityId: 'phone' },
        revision, new Date().toISOString(), new Map([[attachmentId, bytes]])));
    };
    await measure('syncCreate', 1, () => sync('create'));
    await measure('syncUpdate', 1, () => sync('update'));
    await measure('syncDelete', 1, () => sync('delete'));
    const photo = upload('knowledge:keep', shared);
    save('keep', doc(photo));
    db.exec("CREATE TEMP TRIGGER fail_gc AFTER DELETE ON images BEGIN SELECT RAISE(ABORT,'failed GC'); END");
    await measure('rollback', 1, () => assert.throws(() => remove('keep'), /failed GC/));
    db.exec('DROP TRIGGER fail_gc');
    assert.deepEqual(store.loadImage('knowledge:keep', photo.name).bytes, shared);
    const source = join(root, 'backup.sqlite'), data = join(root, 'restored');
    await mkdir(data);
    await measure('backup', 0, async () => {
      await backupLibrary(db, source, 'demo');
      await restorePersonalBackup({ data, source, mode: 'demo' });
      const copy = await openLibrary(join(data, 'chronicle.sqlite'), { mode: 'demo' });
      try { assert.deepEqual(personalStore(copy).loadImage('knowledge:keep', photo.name).bytes, shared); }
      finally { copy.close(); }
    });
    assert.deepEqual(counts(db), [size + 1, 1, 0, size]);
    console.log(size, JSON.stringify(result));
    const metrics = Object.values(result).map(row => [row.sql, row.delta, row.candidates]);
    baseline ??= metrics;
    assert.deepEqual(metrics, baseline);
  });
});

// Additional lifecycle cases deliberately exercise shared owners and failed commits.
test('aliases, drafts and cross-owner references protect a shared BLOB until commit', () =>
  isolated(async (db, store) => {
    const bytes = syntheticPng(5);
    const upload = owner => store.uploadDocumentImage(owner, bytes, mime);
    const first = upload('knowledge:a'), second = upload('knowledge:a');
    const save = document => store.atomic(() => store.saveEntry(store.readEntry('a'),
      { id: 'a', revision, title: '', tagIds: [] }, [], document));
    save(doc(first, second, first));
    save(doc(second, first));
    save(doc(second, first));
    assert.deepEqual(counts(db), [1, 2, 0, 0]);
    const journal = journalStore(db), id = randomUUID();
    const owner = journal.owner(id), kept = upload(owner), pending = upload(owner);
    transaction(db, () => journal.write(id, { title: '', tagIds: [], date: '2026-01-01',
      document: doc(kept) }, revision, new Date().toISOString()));
    store.writeWorks([{ id: 'w', title: '作品', segments: [] }], true);
    store.saveWorkNote('w', doc(upload('work-note:w')), null);
    const topic = { id: 't', title: '专题', workIds: [], overviewDocument: doc(upload('topic:t')),
      articles: [{ id: 'a', title: '文章', blocks: ['x', 'y'].map(block => ({
        type: 'markdown', id: block, document: doc(upload('block:t:a:' + block)),
      })) }] };
    store.writeTopics([topic], 't');
    assert.deepEqual(counts(db), [1, 6, 1, 1]);
    save(doc(second));
    assert.throws(() => store.loadImage('knowledge:a', first.name));
    assert.deepEqual(store.loadImage('knowledge:a', second.name).bytes, bytes);
    store.atomic(() => store.removeKnowledge('a'));
    store.writeWorks([], true);
    topic.articles[0].blocks.pop();
    store.writeTopics([topic], 't');
    assert.deepEqual(counts(db), [1, 2, 1, 1]);
    topic.articles = [];
    store.writeTopics([topic], 't');
    assert.deepEqual(counts(db), [1, 1, 1, 1]);
    store.writeTopics([], 't');
    assert.deepEqual(counts(db), [1, 0, 1, 1]);
    assert.deepEqual(Buffer.from(journal.image(id, kept.name).bytes), bytes);
    // Release the last committed reference. An unsaved draft still owns the BLOB.
    transaction(db, () => journal.write(id, { title: '', tagIds: [], date: '2026-01-01',
      document: doc() }, revision, new Date().toISOString()));
    assert.deepEqual(counts(db), [1, 0, 0, 1]);
    assert.deepEqual(Buffer.from(journal.image(id, pending.name).bytes), bytes);
    store.discardDraftImage(owner, pending.name);
    assert.deepEqual(counts(db), [0, 0, 0, 0]);
  }));

test('candidate deduplication, deferred FK failure and reattachment within one transaction', t =>
  isolated(async (db, store) => {
    const bytes = syntheticPng(5);
    const a = store.uploadDocumentImage('knowledge:a', bytes, mime);
    const b = store.uploadDocumentImage('knowledge:a', bytes, mime);
    store.atomic(() => store.saveEntry(null, { id: 'a', title: '', tagIds: [], revision }, [], doc(a, b)));
    const trace = tracer(t);
    const { queries } = await trace(() => transaction(db, () => {
      db.exec("DELETE FROM document_images WHERE document_id='knowledge:a'");
      for (const item of [a, b]) db.prepare("INSERT INTO document_images VALUES ('knowledge:a',?,?)")
        .run(item.name, item.attachmentId);
    }));
    assert.equal(queries.filter(([sql]) => /^DELETE FROM images/i.test(sql.trim())).length, 1);
    assert.throws(() => transaction(db, () => {
      store.removeKnowledge('a');
      db.exec("INSERT INTO tags VALUES ('invalid','missing','deferred')");
    }), /FOREIGN KEY/);
    assert.deepEqual(store.loadImage('knowledge:a', a.name).bytes, bytes);
    assert.deepEqual(counts(db), [1, 2, 0, 0]);
    assert.equal(db.prepare('SELECT count(*) n FROM lost_images').get().n, 0);
    store.atomic(() => store.removeKnowledge('a'));
    assert.deepEqual(counts(db), [0, 0, 0, 0]);
  }));

test('expiry uses bounded batches and historical orphans require explicit maintenance', () =>
  isolated(async db => {
    seed(db, 260);
    db.exec('UPDATE draft_images SET expires_at=0');
    const bytes = syntheticPng(4);
    db.prepare('INSERT INTO images VALUES (?,?,?)').run(hash(bytes), mime, bytes);
    for (const remaining of [132, 4, 0]) {
      transaction(db, () => db.exec("UPDATE tags SET name='编辑' WHERE id='a'"));
      assert.deepEqual(counts(db), [remaining + 1, 0, 0, remaining]);
    }
    assert.equal(collectUnreferencedImages(db), 1);
    verify(db);
  }));
