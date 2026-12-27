import test from 'node:test';
import assert from 'node:assert/strict';
import { notePages } from './web/note-pages.mjs';
import { noteOrder } from './web/catalog.mjs';

test('Android legacy knowledge IDs use SQLite ordering at equal timestamps', () => {
  const rows = ['a', '_', 'Z', '2', '-'].map(id => ({ id, createdAt: '2026' }));
  assert.deepEqual(rows.sort(noteOrder('createdAt')).map(row => row.id), ['-', '2', 'Z', '_', 'a']);
});

function container() {
  const children = [];
  return {
    children,
    append(...items) { children.push(...items); },
    insertBefore(item, before) {
      if (children.includes(item)) item.remove();
      children.splice(before ? children.indexOf(before) : children.length, 0, item);
    },
    card(row) { return { row, remove() { children.splice(children.indexOf(this), 1); } }; },
  };
}

for (const journal of [false, true]) for (const size of [100, 1000, 10000]) {
  test('Android ' + (journal ? '随记' : '知识') + ' 分页和单条更新 ' + size, () => {
    const options = { query: '', sort: journal ? 'date' : 'createdAt', selected: { tags: new Set(), topics: new Set() },
      tags: new Map([['a', { name: '读书' }]]), memberships: new Map() };
    const order = noteOrder(options.sort, journal);
    const data = Array.from({ length: size }, (_, i) => ({
      id: String(i).padStart(5, '0'), createdAt: '2020', date: '2020', title: '记录 ' + i, tagIds: ['a'],
    }));
    const deep = data.at(-1).id;
    const calls = [];
    const pages = notePages(journal, (op, input) => {
      calls.push([op, input]);
      if (op === 'noteWindow') {
        assert.equal(input.journal, journal);
        return { notes: structuredClone(data.slice(input.offset, input.offset + 40)), total: data.length };
      }
      if (op === (journal ? 'journalList' : 'list')) return { notes: structuredClone(data) };
      assert.equal(op, 'notePage');
      assert.ok(input.ids.length <= 40);
      if (input.terms) for (const terms of Object.values(input.terms)) assert.deepEqual(terms, ['panama']);
      return Object.fromEntries(input.ids.map(id => [id, input.terms ? id === deep : '摘要']));
    });
    const host = container();
    let { notes } = pages.start();
    const render = change => pages.show(host, pages.filter(notes, options, change), host.card, '', !change);
    const displayed = () => host.children.map(child => child.row.id);
    function update(id, detail) {
      const index = data.findIndex(row => row.id === id);
      const previous = data[index];
      if (previous) data.splice(index, 1);
      if (detail) data.push(detail);
      data.sort(order);
      const row = pages.replace(id, detail, previous);
      render({ id, row });
    }
    render();
    assert.equal(pages.count(), size);
    assert.equal(host.children.length, 40);
    assert.deepEqual(calls.map(([op]) => op), ['noteWindow', 'notePage']);
    pages.more();
    assert.deepEqual(displayed(), data.slice(0, 80).map(row => row.id));
    const first = host.children[0], changed = data[58];
    calls.length = 0;
    update(changed.id, { ...changed, title: '修订', queueStatus: 'draft', date: '2030' });
    assert.equal(host.children[1], first);
    assert.equal(host.children[0].row.title, '修订');
    assert.equal(pages.pending(), 1);
    assert.deepEqual(calls.map(([, input]) => input.ids), [[changed.id]]);
    update(changed.id, changed);
    assert.equal(pages.pending(), 0);
    update('new', { ...changed, id: 'new', date: '1900', createdAt: '1900' });
    assert.equal(pages.count(), size + 1);
    update(data[3].id, null);
    assert.equal(pages.count(), size);
    assert.ok(!calls.some(([op]) => op !== 'notePage'));
    pages.more();
    assert.deepEqual(displayed(), data.slice(0, host.children.length).map(row => row.id));
    options.query = '读书 ＰＡＮＡＭＡ';
    render();
    assert.deepEqual(displayed(), [deep]);
    calls.length = 0;
    update(deep, { ...data.find(item => item.id === deep), title: '修订搜索' });
    assert.ok(calls.every(([op, input]) => op === 'notePage' && input.ids.length === 1));
    options.query = '';
    data[0].title = '同步后';
    ({ notes } = pages.start());
    render();
    assert.equal(host.children[0].row.title, '同步后');
    assert.equal(host.children.length, 40);
  });
}
