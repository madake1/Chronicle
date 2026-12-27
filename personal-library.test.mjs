import { markdownDocument } from './personal-document.mjs';
import { checkDocument } from './personal-document-schema.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { journalStore } from './journal.mjs';
import { personalStore } from './personal-store.mjs';
import { restorePersonalBackup, savePersonalBackup, validatePersonalLibrary } from './personal-maintenance.mjs';
import { backupLibrary, checkLibrary, collectUnreferencedImages, openLibrary, syncAuthority, stageImage, syncDocumentImages, transaction } from './personal-library.mjs';

test('SQLite validates mode, rolls back failed writes, and backs up committed WAL data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle SQLite 测试 '));
  const source = join(directory, 'chronicle.sqlite');
  const destination = join(directory, 'backup.sqlite');
  try {
    await assert.rejects(openLibrary(source, { mode: 'formal' }), { code: 'ENOENT' });
    const db = await openLibrary(source, { mode: 'formal', initialize: true });
    try {
      await assert.rejects(openLibrary(source, { mode: 'formal', initialize: true }), { code: 'EEXIST' });
      await assert.rejects(openLibrary(source, { mode: 'demo' }), /模式不匹配/);
      assert.throws(() => transaction(db, () => {
        db.exec("INSERT INTO works VALUES ('failed', 0, '{}')");
        throw new Error('injected failure');
      }), /injected failure/);
      assert.equal(db.prepare('SELECT count(*) AS total FROM works').get().total, 0);
      assert.throws(() => db.exec("INSERT INTO knowledge_tags VALUES ('absent', 'absent', 0)"), /FOREIGN KEY/);
      db.exec('PRAGMA wal_autocheckpoint = 0;');
      db.exec("INSERT INTO works VALUES ('committed', 0, '{}')");
      assert.ok((await stat(source + '-wal')).size > 0);
      await backupLibrary(db, destination, 'formal');
      await assert.rejects(backupLibrary(db, destination, 'formal'), { code: 'EEXIST' });
      const snapshot = await openLibrary(destination, { mode: 'formal' });
      try {
        checkLibrary(snapshot);
        assert.equal(snapshot.prepare('SELECT id FROM works').get().id, 'committed');
      } finally {
        snapshot.close();
      }
      db.exec('PRAGMA user_version = 999');
      await assert.rejects(openLibrary(source, { mode: 'formal' }), /格式不兼容/);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('deleting knowledge leaves the article block at its original position', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle SQLite references '));
  try {
    const db = await openLibrary(join(directory, 'chronicle.sqlite'), { mode: 'demo', initialize: true });
    try {
      db.exec(`
        INSERT INTO knowledge VALUES ('knowledge-1', '{}');
        INSERT INTO topics VALUES ('topic-1', 0, '{}');
        INSERT INTO articles VALUES ('topic-1', 'article-1', 0, 'Article');
        INSERT INTO article_blocks VALUES
          ('topic-1', 'article-1', 'block-1', 2, 'knowledge', 'knowledge-1', 'knowledge-1', 'Original');
        DELETE FROM knowledge WHERE id = 'knowledge-1';
        INSERT INTO knowledge VALUES ('knowledge-2', '{}');
      `);
      const block = db.prepare('SELECT * FROM article_blocks').get();
      assert.equal(block.id, 'block-1');
      assert.equal(block.position, 2);
      assert.equal(block.original_knowledge_id, 'knowledge-1');
      assert.equal(block.knowledge_id, null);
      assert.equal(block.hint, 'Original');
      checkLibrary(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('shared images use one BLOB and survive until the last committed or draft reference is removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle SQLite images '));
  try {
    const db = await openLibrary(join(directory, 'chronicle.sqlite'), { mode: 'development', initialize: true });
    try {
      db.exec(`
        INSERT INTO knowledge VALUES ('a', '{}'), ('b', '{}');
        INSERT INTO documents (id, knowledge_id, revision, format_version, body) VALUES
          ('knowledge:a', 'a', 'r1', 1, '{"type":"doc"}'),
          ('knowledge:b', 'b', 'r1', 1, '{"type":"doc"}');
      `);
      const bytes = Buffer.from('synthetic binary');
      const now = Date.now(), expiresAt = now + 60_000;
      const stage = (owner, name) => stageImage(db, { owner, name, mime: 'image/png', bytes, expiresAt });
      const first = stage('knowledge:a', 'a.png');
      assert.equal(stage('knowledge:b', 'b.png'), first);
      assert.equal(db.prepare('SELECT count(*) AS total FROM images').get().total, 1);
      assert.throws(() => transaction(db, () => syncDocumentImages(db, 'knowledge:b', ['a.png'], now)), /附件不属于/);
      transaction(db, () => syncDocumentImages(db, 'knowledge:a', ['a.png'], now));
      assert.equal(collectUnreferencedImages(db, now), 0);
      transaction(db, () => syncDocumentImages(db, 'knowledge:a', [], now));
      assert.equal(collectUnreferencedImages(db, expiresAt - 1), 0);
      assert.equal(collectUnreferencedImages(db, expiresAt), 1);
      checkLibrary(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('backup captures WAL, restore retains the previous library, and rejects wrong mode or inconsistent data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle restore '));
  const file = join(directory, 'chronicle.sqlite');
  const backup = join(directory, 'snapshot.sqlite');
  const previous = join(directory, 'pre-restore.sqlite');
  const work = { id: 'restore-test', title: 'before', type: '小说', status: '未开始', segments: [] };
  try {
    const db = await openLibrary(file, { mode: 'formal', initialize: true });
    try {
      const store = personalStore(db);
      db.exec('PRAGMA wal_autocheckpoint = 0');
      store.writeWorks([work], false);
      store.saveWorkNote(work.id, markdownDocument('恢复测试'), null);
      await savePersonalBackup({ data: directory, mode: 'formal', destination: backup });
      store.writeWorks([{ ...work, title: 'after' }], false);
      db.exec("INSERT INTO knowledge VALUES ('broken', '{}')");
      assert.throws(() => validatePersonalLibrary(db), /缺少正文/);
      db.exec("DELETE FROM knowledge WHERE id = 'broken'");
    } finally {
      db.close();
    }
    await assert.rejects(restorePersonalBackup({ data: directory, mode: 'demo', source: backup, previous }), /模式不匹配/);
    await restorePersonalBackup({ data: directory, mode: 'formal', source: backup, previous });
    for (const [path, title] of [[file, 'before'], [previous, 'after']]) {
      const opened = await openLibrary(path, { mode: 'formal' });
      try {
        validatePersonalLibrary(opened);
        const store = personalStore(opened);
        assert.equal(store.readWorks()[0].title, title);
        assert.equal(checkDocument(store.readStructuredDocument('work-note:' + work.id).document).textContent, '恢复测试');
      } finally {
        opened.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('native JSON survives SQLite backup without a Markdown roundtrip', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle native document '));
  const source = join(directory, 'chronicle.sqlite');
  const destination = join(directory, 'backup.sqlite');
  try {
    const db = await openLibrary(source, { mode: 'development', initialize: true });
    const owner = 'work-note:work';
    const store = personalStore(db);
    let revision, document;
    try {
      store.writeWorks([{ id: 'work' }, { id: 'other' }], false);
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1sAAAAASUVORK5CYII=', 'base64');
      const name = store.upload(owner, bytes, 'image/png').slice('assets/'.length);
      const { image_id: attachmentId } = db.prepare('SELECT image_id FROM draft_images WHERE name = ?').get(name);
      document = { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: '原生正文', marks: [{ type: 'underline' },
          { type: 'textColor', attrs: { color: '#123456' } }, { type: 'highlight', attrs: { color: '#ffe699' } }] },
        { type: 'image', attrs: { attachmentId, name, width: 320 } },
      ] }] };
      assert.throws(() => store.saveWorkNote('other', document, null), /附件引用与授权不一致/);
      revision = store.saveWorkNote('work', document, null);
      assert.throws(() => store.saveWorkNote('work', document, null), { status: 409 });
      assert.ok(checkDocument(store.readStructuredDocument(owner).document).eq(checkDocument(document)));
      await backupLibrary(db, destination, 'development', validatePersonalLibrary);
    } finally {
      db.close();
    }
    const snapshot = await openLibrary(destination, { mode: 'development' });
    try {
      const saved = personalStore(snapshot).readStructuredDocument(owner);
      assert.equal(saved.revision, revision);
      assert.ok(checkDocument(saved.document).eq(checkDocument(document)));
    } finally {
      snapshot.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('V9.0 SQLite snapshots restore and upgrade without changing text or revisions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle v1 upgrade '));
  const source = join(directory, 'chronicle.sqlite');
  const destination = join(directory, 'v1-backup.sqlite');
  try {
    const db = await openLibrary(source, { mode: 'development', initialize: true });
    const store = personalStore(db);
    store.writeWorks([{ id: 'work' }], false);
    const revision = store.saveWorkNote('work', markdownDocument('**旧库正文**'), null);
    db.exec(`DROP TABLE journal_entry_tags; DROP TABLE journal_images; DROP TABLE journal_tags; DROP TABLE journal;
      DROP TABLE sync_create_receipts; DROP TABLE sync_authority;
      UPDATE documents SET format_version = 1; PRAGMA user_version = 1;`);
    db.close();
    await savePersonalBackup({ data: directory, mode: 'development', destination });
    const restored = await mkdtemp(join(directory, 'restored-'));
    await restorePersonalBackup({ data: restored, mode: 'development', source: destination });
    const upgraded = await openLibrary(join(restored, 'chronicle.sqlite'), { mode: 'development' });
    try {
      assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 4);
      assert.equal(upgraded.prepare('SELECT format_version FROM documents').get().format_version, 2);
      const saved = personalStore(upgraded).readStructuredDocument('work-note:work');
      assert.equal(saved.revision, revision);
      assert.ok(checkDocument(saved.document).eq(checkDocument(markdownDocument('**旧库正文**'))));
      validatePersonalLibrary(upgraded);
    } finally {
      upgraded.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('schema 3 authority upgrades with receipts intact and complete backup restores journal and image', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Chronicle journal backup '));
  const source = join(directory, 'chronicle.sqlite');
  const backup = join(directory, 'backup.sqlite');
  const restored = join(directory, 'restored');
  const libraryId = randomUUID(), opId = randomUUID(), knowledgeId = randomUUID(), id = randomUUID();
  const hash = 'a'.repeat(64);
  let db;
  try {
    db = await openLibrary(source, { mode: 'formal', initialize: true });
    db.exec(`DROP TABLE journal_entry_tags; DROP TABLE journal_images; DROP TABLE journal_tags; DROP TABLE journal;
      PRAGMA user_version = 3;`);
    db.prepare('INSERT INTO sync_authority VALUES (1, ?, 0)').run(libraryId);
    db.prepare('INSERT INTO sync_create_receipts VALUES (?, ?, ?, ?)').run(libraryId, opId, hash,
      JSON.stringify({ libraryId, opId, hash, knowledgeId, status: 'committed', revision: hash }));
    db.close();
    db = await openLibrary(source, { mode: 'formal' });
    assert.equal(syncAuthority(db).library_id, libraryId);
    assert.equal(db.prepare('SELECT op_id FROM sync_create_receipts').get().op_id, opId);
    const journal = journalStore(db);
    assert.deepEqual(journal.list(), { notes: [], tags: [], total: 0, includesAnchor: undefined });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
    const image = personalStore(db).uploadDocumentImage(journal.owner(id), png, 'image/png');
    const tag = transaction(db, () => journal.changeTag(null, { name: '备份合成' }));
    const document = markdownDocument('![合成](./' + image.path + ')', () => image.attachmentId);
    const record = transaction(db, () => journal.write(id, { title: '', date: '1995-01-03',
      document, tagIds: [tag.id] }, hash, '2026-12-05T00:00:00Z'));
    await savePersonalBackup({ data: directory, mode: 'formal', destination: backup });
    await mkdir(restored);
    await restorePersonalBackup({ data: restored, mode: 'formal', source: backup });
    db.close();
    db = await openLibrary(join(restored, 'chronicle.sqlite'), { mode: 'formal' });
    const recovered = journalStore(db);
    assert.deepEqual(recovered.get(id), record);
    assert.deepEqual(Buffer.from(recovered.image(id, image.name).bytes), png);
    assert.equal(syncAuthority(db).write_paused, 1);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
