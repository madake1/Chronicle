import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StatementSync, DatabaseSync } from 'node:sqlite';
import { journalFixture } from './scripts/journal-fixture.mjs';
import { journalStore } from './journal.mjs';
import { personalStore } from './personal-store.mjs';
import { transaction } from './personal-library.mjs';

for (const size of [100, 1000, 10000]) test('随记分页、正文读取范围及跨页筛选 ' + size, async t => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-journal-'));
  const file = join(root, 'journal.sqlite');
  t.after(() => rm(root, { recursive: true, force: true }));
  const { db, ids } = await journalFixture(file, size);
  try {
    const journal = journalStore(db), store = personalStore(db);
    const queries = [];
    for (const method of ['get', 'all', 'iterate']) {
      const original = StatementSync.prototype[method];
      t.mock.method(StatementSync.prototype, method, function (...args) {
        queries.push([this.sourceSQL, args]);
        return original.apply(this, args);
      });
    }
    for (const [offset, tag, expected] of [[0, '', ids], [40, '', ids],
      [0, 'a', ids.filter((_, i) => i % 2)], [0, 'untagged', ids.filter((_, i) => !(i % 4))]]) {
      queries.length = 0;
      const page = journal.list({ offset, tag });
      const slice = expected.slice(offset, offset + 40);
      assert.equal(page.total, expected.length);
      assert.deepEqual(page.notes.map(row => row.id), slice);
      assert.ok(page.notes.every(row => [...row.text].length <= 120 && !row.document && !row.assets));
      assert.ok(queries.length <= 44);
      assert.ok(queries.every(([sql]) => !/images|SELECT\s+\*/i.test(sql)));
      const bodies = queries.filter(([sql]) => /\bbody\b/.test(sql));
      assert.deepEqual(bodies.map(([, args]) => args[0]), slice);
      const [sql, args] = bodies[0];
      assert.match(db.prepare('EXPLAIN QUERY PLAN ' + sql).get(...args).detail, /SEARCH journal USING INDEX/);
      const parent = page.tags.find(item => item.id === 'a');
      assert.equal(parent.count, size / 2);
      assert.equal(parent.directCount, size / 4);
    }
    assert.throws(() => journal.list({ limit: 41 }));
    assert.throws(() => journal.list({ offset: -1 }));
    const anchor = ids.at(-1);
    assert.equal(journal.list({ anchor }).includesAnchor, true);
    assert.equal(journal.list({ anchor, tag: 'untagged' }).includesAnchor, false);
    assert.equal(journal.list({ q: '生活 / 读书' }).total, size / 2);
    assert.equal(journal.list({ q: '记录 9' }).notes[0].id, ids[9]);
    const deep = journal.list({ q: '深页孤证', tag: 'a' });
    assert.deepEqual(deep.notes.map(row => row.id), [anchor]);
    assert.ok(!deep.notes[0].text.includes('深页孤证'));
    const old = journal.get(anchor), stamp = store.listStamp();
    transaction(db, () => journal.write(anchor, { ...old, date: '2030-02-01' }, 'b'.repeat(64), new Date().toISOString()));
    assert.notEqual(store.listStamp(), stamp);
    assert.ok(journal.conflict(anchor, old.revision));
    assert.equal(journal.list().notes[0].id, anchor);
    transaction(db, () => journal.changeTag('b', { parentId: 'c', name: '足迹' }));
    assert.equal(journal.list({ q: '旅行 / 足迹' }).total, size / 2);
    assert.equal(journal.list({ tag: 'a' }).total, size / 4);
    const before = store.listStamp();
    const other = new DatabaseSync(file);
    try { other.prepare('UPDATE journal SET title=? WHERE id=?').run('外部修订', anchor); }
    finally { other.close(); }
    assert.notEqual(store.listStamp(), before);
    assert.equal(journal.list().notes[0].title, '外部修订');
    transaction(db, () => journal.remove(anchor));
    assert.equal(journal.list({ anchor }).includesAnchor, false);
  } finally { db.close(); }
});
