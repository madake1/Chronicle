import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { StatementSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary, transaction, checkLibrary } from './personal-library.mjs';
import { personalStore } from './personal-store.mjs';
import { createKnowledgeService } from './knowledge.mjs';
import { documentFormatVersion } from './personal-document.mjs';

const doc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
function seed(db, size) {
  const insert = db.prepare('INSERT INTO knowledge VALUES (?,?)');
  const tag = db.prepare("INSERT INTO knowledge_tags VALUES (?,'a',0)");
  const target = db.prepare('INSERT INTO relation_targets VALUES (?,?,NULL,NULL)');
  const body = db.prepare('INSERT INTO documents(id,knowledge_id,revision,format_version,body) VALUES (?,?,?,?,?)');
  const metadata = JSON.stringify({ title: 'seed', createdAt: new Date().toISOString() });
  const content = JSON.stringify(doc('unchanged'));
  transaction(db, () => {
    db.exec("INSERT INTO tags VALUES ('a',NULL,'a')");
    for (let i = 0; i < size; i++) {
      const id = randomUUID(), key = 'knowledge:' + id;
      insert.run(id, metadata);
      target.run(key, id);
      tag.run(id);
      body.run(key, id, 'a'.repeat(64), documentFormatVersion, content);
    }
  });
}

function meter(db) {
  const queries = [];
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const rows = {};
  async function measure(name, operation) {
    queries.length = 0;
    const before = changes();
    const hooks = ['get', 'run', 'all', 'iterate'].map(method => {
      const original = StatementSync.prototype[method];
      return mock.method(StatementSync.prototype, method, function (...args) {
        queries.push([this.sourceSQL, args]);
        return original.apply(this, args);
      });
    });
    const exec = db.exec.bind(db);
    hooks.push(mock.method(db, 'exec', sql => {
      queries.push([sql, []]);
      return exec(sql);
    }));
    const start = performance.now();
    let result;
    try { result = await operation(); }
    finally { for (const hook of hooks) hook.mock.restore(); }
    const ms = performance.now() - start;
    rows[name] = [queries.length, changes() - before, +ms.toFixed(3)];
    for (const [sql, args] of queries) {
      if (!/^\s*(SELECT|UPDATE|DELETE|INSERT)/i.test(sql)) continue;
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
      for (const { detail } of plan) {
        if (detail === 'SCAN lost_images') continue; // Transaction-local candidate set only.
        assert.doesNotMatch(detail, /^SCAN /, sql + ' → ' + detail);
      }
    }
    return result;
  }
  return { rows, measure };
}

async function scenario(db, size) {
  seed(db, size);
  const { rows, measure } = meter(db);
  const store = personalStore(db);
  store.writeWorks([{ id: 'w', title: 'w', segments: [] }], true);
  const deps = { store, readWorks: store.readWorks, queueWrite: fn => fn(), readJson: req => req.body,
    send: (_, status, value) => { assert.ok(status < 300); return value; } };
  const service = createKnowledgeService(deps);
  const id = randomUUID(), path = '/api/knowledge/' + id;
  const call = (method, suffix = '', body) => service.handle({ method, body }, {}, new URL(path + suffix, 'http://localhost'));
  const meta = (note, tag = 'a', title = 'title') => ({ title, tagIds: [tag], related: [], version: note?.metadataVersion ?? null });
  const create = () => call('PUT', '', { revision: null, document: doc('new'), metadata: meta(null) });
  const initial = await measure('create', create);
  await measure('title', () => call('PUT', '/metadata', meta(initial, 'a', 'edited')));
  const note = await measure('detail', () => call('GET'));
  const edited = await measure('body', () => call('PUT', '', { revision: note.revision, document: doc('changed') }));
  db.exec("INSERT INTO tags VALUES ('b',NULL,'b')");
  await measure('tag', () => call('PUT', '/metadata', meta(edited, 'b', 'edited')));
  const link = method => service.handle({ method }, {}, new URL('http://localhost/api/knowledge/works/w/' + id));
  await measure('link', () => link('PUT'));
  await measure('unlink', () => link('DELETE'));
  async function remove(name) {
    const current = await call('GET');
    const { impact } = await call('GET', '/topics');
    const query = new URLSearchParams({ topicImpact: impact.version, revision: current.revision, metadataVersion: current.metadataVersion });
    await measure(name, () => call('DELETE', '?' + query));
  }
  await remove('delete');
  await create();
  store.writeTopics([{ id: 't', title: 'topic', overviewDocument: doc('intro'), workIds: [],
    articles: [{ id: 'article', title: 'article', blocks: [{ id: 'block', type: 'knowledge', knowledgeId: id, hint: 'hint' }] }] }], 't');
  await remove('referenced');
  assert.equal(db.prepare('SELECT knowledge_id FROM article_blocks').get().knowledge_id, null);
  // Protect seeded rows during a second lifecycle, outside the timed measurements.
  const other = db.prepare('SELECT id FROM knowledge LIMIT 1').get().id;
  store.setWorkLink('w', other, true);
  for (const [table, column, allowed] of [
    ['knowledge', 'id', id], ['knowledge_tags', 'knowledge_id', id], ['documents', 'knowledge_id', id],
    ['relations', 'first', 'knowledge:' + id], ['relation_targets', 'knowledge_id', id],
  ]) {
    for (const action of ['UPDATE', 'DELETE']) db.exec(`CREATE TRIGGER guard_${table}_${action}
      BEFORE ${action} ON ${table} WHEN OLD.${column} IS NOT '${allowed}'
      BEGIN SELECT RAISE(ABORT, 'unrelated ${table}'); END`);
  }
  const measured = { ...rows };
  const original = await create();
  assert.deepEqual((await call('GET', '/topics')).references, []);
  const impact = (await measure('membership', () => call('GET', '/topics'))).impact.version;
  const deletion = entry => call('DELETE', '?' + new URLSearchParams({ topicImpact: impact,
    revision: entry.revision, metadataVersion: entry.metadataVersion }));
  await assert.rejects(call('DELETE'), { status: 409 });
  await link('PUT');
  await assert.rejects(deletion(original), { status: 409 });
  await assert.rejects(call('PUT', '/metadata', meta(original)), { status: 409 });
  const linked = await call('GET');
  assert.deepEqual(linked.related.map(item => item.id), ['w']);
  assert.ok(store.linkedKnowledge('w').some(item => item.id === id));
  db.exec(`CREATE TRIGGER fail_document BEFORE UPDATE ON documents WHEN OLD.knowledge_id='${id}'
    BEGIN SELECT RAISE(ABORT, 'forced rollback'); END`);
  await assert.rejects(call('PUT', '', { revision: linked.revision, document: doc('rollback'),
    metadata: meta(linked, 'b', 'rollback') }), /forced rollback/);
  assert.deepEqual(await call('GET'), linked);
  db.exec('DROP TRIGGER fail_document');
  const mobile = { knowledgeId: id, changes: ['document'], document: doc('phone'), images: [] };
  transaction(db, () => store.updateSyncKnowledge(mobile, 'b'.repeat(64), new Date().toISOString(), new Map()));
  await assert.rejects(call('PUT', '', { revision: linked.revision, document: doc('stale') }), { status: 409 });
  await assert.rejects(deletion(linked), { status: 409 });
  const phone = await call('GET');
  assert.equal(phone.metadataVersion, linked.metadataVersion);
  assert.equal(phone.document.content[0].content[0].text, 'phone');
  transaction(db, () => store.updateSyncKnowledge({ knowledgeId: id, changes: ['title'], title: 'mobile' },
    phone.revision, new Date().toISOString(), new Map()));
  await assert.rejects(deletion(phone), { status: 409 });
  const renamed = await call('GET');
  assert.equal(renamed.revision, phone.revision);
  assert.equal(renamed.title, 'mobile');
  const withTag = await call('PUT', '/metadata', meta(renamed, 'b'));
  assert.deepEqual(withTag.tagIds, ['b']);
  assert.deepEqual(store.linkedKnowledge('w').map(item => item.id), [other]);
  await assert.rejects(deletion(renamed), { status: 409 });
  const tagRequest = (method, body) => service.handle({ method, body }, {},
    new URL('http://localhost/api/knowledge/tags/b'));
  await measure('rename', () => tagRequest('PUT', { name: 'renamed', parentId: 'a' }));
  await measure('promote', () => tagRequest('DELETE'));
  assert.equal(rows.rename[1], 1);
  assert.equal(rows.promote[1], 4);
  const inherited = await call('GET');
  assert.deepEqual(inherited.tagIds, ['a']);
  await link('PUT');
  await deletion(await call('GET'));
  assert.deepEqual(store.linkedKnowledge('w').map(item => item.id), [other]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM knowledge').get().n, size);
  checkLibrary(db);
  return measured;
}

test('knowledge row operations remain bounded at 100, 1000 and 10000 entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicle-rows-'));
  try {
    let baseline;
    for (const size of [100, 1000, 10000]) {
      const db = await openLibrary(join(dir, size + '.sqlite'), { mode: 'demo', initialize: true });
      try {
        const rows = await scenario(db, size);
        const counts = Object.fromEntries(Object.entries(rows).map(([name, [sql, changes]]) => [name, [sql, changes]]));
        baseline ??= counts;
        assert.deepEqual(counts, baseline);
        assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row[1]])),
          { create: 4, title: 1, detail: 0, body: 2, tag: 3, link: 1, unlink: 1, delete: 4, referenced: 5 });
        console.log(size, JSON.stringify(rows));
      } finally { db.close(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
