import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './scripts/knowledge-fixture.mjs';
import { createKnowledgeService } from './knowledge.mjs';
import { openLibrary, transaction } from './personal-library.mjs';
import { personalStore } from './personal-store.mjs';
import { listDelta } from './public/knowledge-list.mjs';

function harness(store) {
  let reads = 0;
  const forbidden = () => assert.fail('list must not request whole catalogues');
  const service = createKnowledgeService({
    store: { ...store, readKnowledge: forbidden, readTopics: forbidden, readWorks: forbidden,
      readStructuredDocument(id) { reads++; return store.readStructuredDocument(id); } },
    readWorks: forbidden, readJson: req => req.payload, queueWrite: fn => fn(),
    send: (_, status, data) => { assert.equal(status, 200); return data; },
  });
  return async (path = '?limit=40', method = 'GET', payload) => {
    reads = 0;
    const data = await service.handle({ method, payload }, {}, new URL('/api/knowledge' + path, 'http://localhost'));
    return { data, reads };
  };
}

for (const size of [100, 1000, 10000]) test('知识列表分页、中文检索和增量保存 ' + size, async () => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-list-'));
  const file = join(root, 'chronicle.sqlite');
  let db;
  try {
    const data = await fixture(file, size);
    db = data.db;
    const { ids, store } = data;
    const request = harness(store);
    const first = await request();
    assert.equal(first.reads, 40);
    assert.equal(first.data.total, size);
    const anchored = await request('?anchor=' + ids[0]);
    assert.equal(anchored.data.includesAnchor, true);
    assert.equal(anchored.reads, 40);
    assert.equal((await request('?tag=b&anchor=' + ids[0])).data.includesAnchor, false);
    assert.ok(Buffer.byteLength(JSON.stringify(first.data)) < 16000);
    assert.deepEqual(Object.keys(first.data.notes[0]).sort(), ['createdAt', 'excerpt', 'id', 'tagIds', 'title']);
    const page = await request('?offset=40');
    assert.deepEqual([...first.data.notes, ...page.data.notes].map(n => n.id), ids.slice(-80).reverse());
    for (const path of ['?limit=0', '?limit=41', '?offset=-1', '?offset=1.5']) {
      await assert.rejects(request(path), { status: 400 });
    }
    const parent = first.data.tags.find(t => t.id === 'a');
    assert.equal(parent.count, size / 2);
    assert.equal(parent.directCount, size / 4);
    for (const [path, count] of [['tag=a', size / 2], ['tag=untagged', size / 4], ['related=work:w', size / 5],
      ['topic=t', Math.ceil(size / 3)], ['collection=unfiled', Math.floor(2 * size / 3)],
      ['collection=filed&tag=untagged', Math.ceil(size / 12)]]) {
      const result = await request('?' + path);
      assert.equal(result.data.total, count);
      assert.equal(result.reads, Math.min(40, count));
    }
    assert.equal((await request('?topic=t&tag=c')).data.tags.find(t => t.id === 'c').count,
      ids.filter((_, i) => i % 3 === 0 && i % 4 === 2).length);
    const search = await request('?q=深页孤证');
    assert.equal(search.data.notes[0].id, ids[0]);
    assert.equal(search.data.total, 1);
    assert.equal(search.reads, size);
    assert.equal((await request('?q=人文%20%2F%20历史')).data.total, size / 2);
    assert.equal((await request('?q=记录%200')).data.total, 1);
    assert.equal((await request('?tag=b&q=深页孤证')).data.total, 0);
    const id = ids.at(-1);
    const note = (await request('/' + id)).data;
    const metadata = { title: '标题已更新', tagIds: ['a', 'b'], related: [], version: note.metadataVersion,
      listStamp: first.data.stamp, listQuery: '新正文' };
    const saved = await request('/' + id + '/document', 'PUT', { revision: note.revision, metadata,
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '新正文' }] }] } });
    assert.equal(saved.reads, 1);
    assert.equal(saved.data.before, first.data.stamp);
    assert.equal(saved.data.stamp, (await request('/stamp')).data.stamp);
    assert.notEqual(saved.data.stamp, first.data.stamp);
    assert.equal(saved.data.excerpt, '新正文');
    assert.equal(saved.data.bodyMatches, true);
    const current = await request();
    assert.equal(current.data.notes[0].excerpt, saved.data.excerpt);
    const phone = { knowledgeId: id, changes: ['title', 'document'], title: '手机稿',
      document: note.document, images: [] };
    transaction(db, () => store.updateSyncKnowledge(phone, 'b'.repeat(64), new Date().toISOString(), new Map()));
    const synced = await request();
    assert.notEqual(synced.data.stamp, saved.data.stamp);
    assert.equal(synced.reads, 40);
    assert.equal(synced.data.notes[0].title, '手机稿');
    assert.equal(synced.data.notes[0].excerpt, first.data.notes[0].excerpt);
    transaction(db, () => store.removeKnowledge(id));
    assert.equal((await request()).data.total, size - 1);
    const external = new DatabaseSync(file);
    try { external.exec("UPDATE tags SET name='新标签' WHERE id='b'"); } finally { external.close(); }
    const changed = await request();
    assert.equal(changed.data.tags.find(t => t.id === 'b').name, '新标签');
    db.close();
    db = await openLibrary(file, { mode: 'demo' });
    const reopened = await harness(personalStore(db))();
    assert.deepEqual(reopened.data.notes, changed.data.notes);
    assert.notEqual(reopened.data.stamp, changed.data.stamp);
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('局部更新维护父子标签、作品、收录状态及搜索范围', () => {
  const tags = [{ id: 'a', name: '父', parentId: null, count: 1, directCount: 1 },
    { id: 'b', name: '子', parentId: 'a', count: 1, directCount: 1 }];
  const previous = { tagIds: ['a', 'b'] };
  const saved = { title: 'Title', tagIds: ['b'], related: [{ type: 'work', id: 'w' }] };
  const delta = (filter, old = previous, next = saved) => listDelta(structuredClone(tags), old, next, filter);
  const result = listDelta(tags, previous, saved, { tag: 'a', related: 'work:w', query: '父 / 子' });
  assert.equal(result.visible, true);
  assert.deepEqual(tags.map(t => [t.count, t.directCount]), [[1, 0], [1, 1]]);
  assert.equal(delta({ query: 'title' }).visible, true);
  for (const filter of [{ tag: 'untagged' }, { query: '没有' }, { related: 'work:x' }]) {
    assert.equal(delta(filter).difference, -1);
  }
  assert.equal(delta({ topic: 'topic' }, null).visible, false);
  assert.equal(delta({ collection: 'filed' }, null).visible, false);
  assert.equal(delta({ collection: 'unfiled' }, null).difference, 1);
  assert.equal(delta({}, previous, null).difference, -1);
});
