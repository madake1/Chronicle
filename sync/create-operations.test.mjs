import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { createKnowledgeService, knowledgeMetadataVersion } from '../knowledge.mjs';
import { enableSyncAuthority, openLibrary, openLibrarySnapshot, syncAuthority } from '../personal-library.mjs';
import { restorePersonalBackup, savePersonalBackup, validatePersonalLibrary } from '../personal-maintenance.mjs';
import { personalStore } from '../personal-store.mjs';
import { createWriteQueue } from '../runtime-config.mjs';
import { decodeOperation } from './operation-handlers.mjs';
import { createOperations } from './create-operations.mjs';
import { digest, snapshot } from './snapshot.mjs';
import { syntheticPng } from './synthetic-png.mjs';
import { gunzipSync } from 'node:zlib';

const document = (text, images = []) => ({ type: 'doc', content: [{ type: 'paragraph', content: [
  { type: 'text', text },
  ...images.map(image => ({ type: 'image', attrs: { name: image.name, attachmentId: image.hash, src: null } })),
] }] });
const envelope = value => {
  const payload = JSON.stringify(value);
  return { payload, hash: digest(payload) };
};

test('legacy operation envelopes map to entity actions without changing their wire identity', () => {
  const identity = { opId: randomUUID(), libraryId: randomUUID(), knowledgeId: randomUUID() };
  const fixtures = [
    [{ ...identity, version: 1 }, 'knowledge', 'create', null],
    [{ ...identity, version: 2, kind: 'journal-save', revision: null }, 'journal', 'create', null],
    [{ ...identity, version: 2, kind: 'journal-save', revision: 'a'.repeat(64) }, 'journal', 'update', 'a'.repeat(64)],
    [{ ...identity, version: 2, kind: 'journal-delete', revision: 'b'.repeat(64) }, 'journal', 'delete', 'b'.repeat(64)],
    [{ ...identity, version: 2, kind: 'journal-tag', revision: null }, 'journalTag', 'change', null],
  ];
  for (const [payload, entity, action, expectedRevision] of fixtures) {
    const wire = envelope(payload);
    const operation = decodeOperation(wire);
    assert.equal(operation.opId, identity.opId);
    assert.equal(operation.entityId, identity.knowledgeId);
    assert.equal(operation.libraryId, identity.libraryId);
    assert.deepEqual([operation.entity, operation.action, operation.expectedRevision], [entity, action, expectedRevision]);
    assert.deepEqual(envelope(operation.payload), wire);
    assert.equal(decodeOperation({ ...wire, hash: '0'.repeat(64) }), null);
  }
  assert.equal(decodeOperation(envelope({ ...identity, version: 3 })), null);
});

test('desktop stale-state write serializes with phone commit, loss and replay preserve one receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-create-test-'));
  const file = join(root, 'chronicle.sqlite');
  const initial = join(root, 'before-migration.sqlite');
  const saved = join(root, 'receipt-backup.sqlite');
  const library = randomUUID();
  let db, operations;
  const releaseDesktop = Promise.withResolvers();
  try {
    const ids = await generateSnapshot(file, { extensions: false });
    db = await openLibrary(file, { mode: 'formal' });
    const original = snapshot(file);
    const originalDigest = original.hash;
    original.close();
    await assert.rejects(enableSyncAuthority(db, { library, backupPath: join(root, 'rejected.sqlite'),
      validate: handle => {
        if (syncAuthority(handle)) throw new Error('injected migration validation failure');
        validatePersonalLibrary(handle);
      } }), /injected migration/);
    assert.equal(syncAuthority(db), null);
    await enableSyncAuthority(db, { library, backupPath: initial, validate: validatePersonalLibrary });
    const oldClient = snapshot(file);
    assert.equal(oldClient.hash, originalDigest);
    const projected = JSON.parse(gunzipSync(oldClient.compress()));
    assert.equal(projected.schema, 4);
    assert.equal(projected.protocol, 2);
    assert(!('sync_create_receipts' in projected.tables));
    oldClient.close();

    const store = personalStore(db);
    const writes = createWriteQueue();
    const desktopRead = Promise.withResolvers();
    let phoneQueued;
    operations = await createOperations({ db, store, queueWrite(action) {
      const result = writes.enqueue(action);
      phoneQueued?.resolve();
      return result;
    } });
    const op = (extra = {}) => ({ version: 1, libraryId: library, opId: randomUUID(), knowledgeId: randomUUID(),
      title: 'Synthetic phone note', tagIds: [ids.child], document: document('Phone text'), images: [], ...extra });
    const route = (method, path, body, bytes, headers = {}) => {
      const req = bytes ?? {};
      req.url = '/v2/create-operations/' + path;
      req.method = method;
      req.headers = headers;
      return operations.route(req, 'test-device', library, () => true, () => body);
    };
    const existing = db.prepare('SELECT id AS hash,mime,length(bytes) AS size FROM images').get();
    const newPng = syntheticPng(32);
    const images = [{ ...existing, name: randomUUID() + '.png' },
      { hash: digest(newPng), mime: 'image/png', size: newPng.length, name: randomUUID() + '.png' }];
    const value = op({ document: document('Phone text', images), images });
    const packed = envelope(value);
    const [prepared, { missing, session }] = await route('POST', 'prepare', packed);
    assert.equal(prepared, 200);
    assert.deepEqual(missing, [images[1].hash]);
    const imageRequest = value.opId + '/images/' + images[1].hash;
    const headers = { 'content-length': newPng.length, 'content-type': 'image/png', 'x-chronicle-upload': session };
    assert.equal((await route('PUT', imageRequest, null, Readable.from([newPng.subarray(0, 20)]), headers))[0], 422);
    assert.equal((await route('PUT', imageRequest, null, Readable.from([newPng]), headers))[0], 200);
    assert.deepEqual((await route('POST', 'prepare', packed))[1].missing, []);

    const desktop = createKnowledgeService({ store, send: (_, status) => status, readJson: req => req.payload,
      queueWrite: action => writes.enqueue(async () => {
        desktopRead.resolve();
        await releaseDesktop.promise;
        return action();
      }) });
    const before = store.readStructuredDocument('knowledge:' + ids.note);
    const updated = structuredClone(before.document);
    updated.content[0].content[0].text = 'Desktop changed while phone waited';
    const desktopWrite = desktop.handle({
      method: 'PUT', payload: { revision: before.revision, document: updated },
    }, {}, new URL('/api/knowledge/' + ids.note + '/document', 'http://localhost'));
    await desktopRead.promise;
    phoneQueued = Promise.withResolvers();
    const committed = route('POST', value.opId + '/commit', { ...packed, session });
    await phoneQueued.promise;
    assert.equal(db.prepare('SELECT 1 FROM knowledge WHERE id=?').get(value.knowledgeId), undefined);
    releaseDesktop.resolve();
    assert.equal(await desktopWrite, 200);
    await committed; // Drop the response as a transport would after SQLite committed.
    const [status, { receipt }] = await route('GET', value.opId);
    assert.equal(status, 200);
    assert.equal(receipt.status, 'committed');
    assert.deepEqual(await Promise.all([
      route('POST', value.opId + '/commit', { ...packed, session }),
      route('POST', 'prepare', packed),
    ]), [[200, { receipt }], [200, { receipt }]]);
    assert.equal((await route('POST', 'prepare', envelope({ ...value, title: 'Different payload' })))[0], 409);
    const state = store.readKnowledge();
    assert.equal(state.notes.length, 2);
    assert.deepEqual(state.notes.find(row => row.id === value.knowledgeId).tagIds, [ids.child]);
    assert.equal(store.loadImage('knowledge:' + value.knowledgeId, images[1].name).bytes.length, newPng.length);
    assert.deepEqual(store.readStructuredDocument('knowledge:' + ids.note).document, updated);
    assert.equal(state.relations.length, 1);
    validatePersonalLibrary(db);

    const rollback = op();
    const rollbackRequest = envelope(rollback);
    const [, rollbackSession] = await route('POST', 'prepare', rollbackRequest);
    db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON sync_create_receipts
      BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END;`);
    await assert.rejects(route('POST', rollback.opId + '/commit', { ...rollbackRequest, session: rollbackSession.session }),
      /injected receipt write failure/);
    db.exec('DROP TRIGGER fail_receipt');
    assert.equal(db.prepare('SELECT 1 FROM knowledge WHERE id=?').get(rollback.knowledgeId), undefined);
    assert.deepEqual((await route('GET', rollback.opId))[1], { receipt: null });

    const removed = op();
    const request = envelope(removed);
    const [, preparedAgain] = await route('POST', 'prepare', request);
    await writes.enqueue(() => db.prepare('DELETE FROM tags WHERE id=?').run(ids.child));
    const [, rejected] = await route('POST', removed.opId + '/commit', { ...request, session: preparedAgain.session });
    assert.equal(rejected.receipt.status, 'rejected');
    assert.deepEqual(rejected.receipt.missingTags, [ids.child]);
    const invalid = op();
    const [, preRejected] = await route('POST', 'prepare', envelope(invalid));
    assert.equal(preRejected.receipt.status, 'rejected');
    assert.deepEqual((await route('GET', invalid.opId))[1], preRejected);
    await writes.enqueue(() => db.prepare('INSERT INTO tags VALUES (?,NULL,?)').run(ids.child, 'Recreated'));
    assert.deepEqual((await route('POST', removed.opId + '/commit', { ...request, session: preparedAgain.session }))[1], rejected);
    assert.equal(store.readKnowledge().notes.length, 2);
    const malformed = op({ document: { type: 'not-a-document' } });
    const [, malformedReceipt] = await route('POST', 'prepare', envelope(malformed));
    assert.equal(malformedReceipt.receipt.code, 'invalid-note');
    assert.deepEqual((await route('GET', malformed.opId))[1], malformedReceipt);

    await savePersonalBackup({ data: root, mode: 'formal', destination: saved });
    const backed = openLibrarySnapshot(saved, 'formal');
    assert.equal(syncAuthority(backed).library_id, library);
    assert.equal(syncAuthority(backed).write_paused, 1);
    assert.equal(backed.prepare('SELECT count(*) AS n FROM sync_create_receipts').get().n, 4);
    backed.close();
    const restoredCopy = join(root, 'restored-copy');
    await mkdir(restoredCopy);
    await restorePersonalBackup({ data: restoredCopy, mode: 'formal', source: saved });
    const restoredView = openLibrarySnapshot(join(restoredCopy, 'chronicle.sqlite'), 'formal');
    try {
      assert.deepEqual({ ...syncAuthority(restoredView) }, { library_id: library, write_paused: 1 });
      const recorded = restoredView.prepare('SELECT receipt FROM sync_create_receipts WHERE op_id=?').get(value.opId);
      assert.deepEqual(JSON.parse(recorded.receipt), receipt);
    } finally { restoredView.close(); }
    await operations.close();
    operations = null;
    db.close();
    db = null;
    await restorePersonalBackup({ data: root, mode: 'formal', source: initial, previous: join(root, 'pre-restore.sqlite') });
    db = await openLibrary(file, { mode: 'formal' });
    assert.deepEqual({ ...syncAuthority(db) }, { library_id: library, write_paused: 1 });
    operations = await createOperations({ db, store: personalStore(db), queueWrite: writes.enqueue });
    assert.equal((await route('POST', 'prepare', packed))[0], 423);
    assert.equal(db.prepare('SELECT count(*) AS n FROM knowledge').get().n, 1);
  } finally {
    releaseDesktop.resolve();
    await operations?.close();
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('paired catalog edits recheck versions, attachment ownership and reference impact at commit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chronicle-knowledge-'));
  const file = join(root, 'chronicle.sqlite');
  const library = randomUUID();
  let db, operations;
  try {
    const { note, child, work } = await generateSnapshot(file, { extensions: false });
    db = await openLibrary(file, { mode: 'formal' });
    await enableSyncAuthority(db, { library, backupPath: join(root, 'backup.sqlite'), validate: validatePersonalLibrary });
    const store = personalStore(db);
    operations = await createOperations({ db, store, queueWrite: createWriteQueue().enqueue });
    const submit = async (payload, intervene = () => {}) => {
      const packed = envelope({ version: 2, libraryId: library, images: [], ...payload });
      const send = async (path, body) => {
        const [status, result] = await operations.route({ method: 'POST', url: '/v2/create-operations/' + path },
          'phone', library, () => true, () => body);
        assert.equal(status, 200);
        return result;
      };
      const prepared = await send('prepare', packed);
      if (prepared.receipt) return prepared.receipt;
      intervene();
      const { receipt } = await send(payload.opId + '/commit', { ...packed, session: prepared.session });
      assert.deepEqual((await send('prepare', packed)).receipt, receipt);
      return receipt;
    };
    const workOp = () => ({ kind: 'work-save', knowledgeId: work, opId: randomUUID(),
      revision: store.workVersion(work), patch: {}, noteAction: 'keep' });
    const photo = db.prepare(`SELECT name,image_id AS hash,mime,length(bytes) AS size FROM document_images
      JOIN images ON images.id=image_id WHERE document_id=?`).get('knowledge:' + note);
    const forged = envelope({ version: 2, libraryId: library, ...workOp(), noteAction: 'save',
      document: document('Not attached to this work', [photo]), images: [photo] });
    const [, prepared] = await operations.route({ method: 'POST', url: '/v2/create-operations/prepare' },
      'phone', library, () => true, () => forged);
    assert.deepEqual(prepared.missing, [photo.hash]);
    assert.equal((await submit({ ...workOp(), patch: { segments: [] } })).code, 'invalid-note');
    assert.equal((await submit({ ...workOp(), targets: [randomUUID()] })).code, 'work-target-missing');
    const prior = store.readWorks();
    const noteRevision = store.readStructuredDocument('work-note:' + work).revision;
    const removal = await submit({ ...workOp(), kind: 'work-delete' }, () => {
      db.prepare('INSERT INTO relations VALUES (?,?)').run('knowledge:' + note, 'work-note:' + work);
    });
    assert.equal(removal.code, 'work-version-conflict');
    assert.deepEqual(store.readWorks(), prior);
    assert.equal((await submit({ ...workOp(), patch: { region: 'Phone region', type: '动漫' } })).status, 'committed');
    assert.deepEqual(store.readWorks(), prior.map(row => row.id === work ? { ...row, region: 'Phone region', type: '动漫' } : row));
    assert.equal(store.readStructuredDocument('work-note:' + work).revision, noteRevision);
    const draftBytes = syntheticPng(4);
    const workOwner = 'work-note:' + work;
    const waiting = store.uploadDocumentImage(workOwner, draftBytes, 'image/png');
    const staleDelete = { ...workOp(), noteAction: 'delete' };
    assert.equal((await submit(staleDelete, () => store.saveWorkNote(work, document('New revision'), noteRevision))).code,
      'work-version-conflict');
    assert.equal((await submit({ ...workOp(), noteAction: 'delete' })).status, 'committed');
    db.exec("CREATE TEMP TRIGGER guard_absent_note BEFORE UPDATE ON library BEGIN SELECT RAISE(ABORT,'unexpected write'); END");
    try {
      assert.equal((await submit({ ...workOp(), noteAction: 'delete' })).status, 'committed');
    } finally { db.exec('DROP TRIGGER guard_absent_note'); }
    assert.deepEqual(store.loadImage(workOwner, waiting.name).bytes, draftBytes);
    assert.deepEqual(store.syncKnowledgeState(note).links, ['work:' + work]);
    validatePersonalLibrary(db);

    const state = () => store.syncKnowledgeState(note);
    const expected = () => ({
      knowledgeId: note, opId: randomUUID(), revision: state().revision,
      metadataVersion: knowledgeMetadataVersion(state(), state().links),
    });
    const baseline = state();
    const change = () => ({ ...expected(), kind: 'knowledge-update', title: 'Unedited title', tagIds: [],
      changes: ['document'], document: document('Phone body') });
    const blank = { type: 'doc', content: [{ type: 'paragraph' }] };
    assert.equal((await submit({ ...change(), document: blank })).code, 'invalid-note');
    assert.equal((await submit({ ...change(), document: document('　 ') })).code, 'invalid-note');
    assert.equal(state().revision, baseline.revision);
    // Historical empty knowledge can still be repaired without rewriting the body.
    const legacy = randomUUID();
    store.writeKnowledge({ tags: [], relations: [], notes: [
      { id: legacy, title: '', tagIds: [], createdAt: new Date().toISOString() }] },
    { id: legacy, source: blank, revision: 'b'.repeat(64) });
    const emptyNote = store.syncKnowledgeState(legacy);
    assert.equal((await submit({ ...change(), knowledgeId: legacy, revision: emptyNote.revision,
      metadataVersion: knowledgeMetadataVersion(emptyNote, []), document: blank,
      changes: ['title'], title: 'Repaired' })).status, 'committed');
    assert.equal(store.syncKnowledgeState(legacy).title, 'Repaired');
    assert.equal(store.syncKnowledgeState(legacy).revision, emptyNote.revision);
    await t.test('backup preserves untyped receipts for historical knowledge and tag IDs', async () => {
      const id = 'Legacy_note-01', tagId = 'Tag_1-a';
      store.writeKnowledge({ tags: [], relations: [], notes: [
        { id, title: 'Original', tagIds: [], createdAt: new Date().toISOString() }] },
      { id, source: document('Original'), revision: 'd'.repeat(64) });
      const before = store.syncKnowledgeState(id);
      const tagReceipt = await submit({ kind: 'knowledge-tag', knowledgeId: tagId, opId: randomUUID(),
        revision: null, before: null, after: { id: tagId, name: 'Legacy', parentId: null } });
      const noteReceipt = await submit({ ...change(), knowledgeId: id, revision: before.revision,
        metadataVersion: knowledgeMetadataVersion(before, []), changes: ['tagIds'], tagIds: [tagId] });
      for (const receipt of [tagReceipt, noteReceipt]) {
        assert.equal(receipt.status, 'committed');
        assert.equal(receipt.entity, undefined);
      }
      const saved = join(root, 'historical.sqlite');
      const receipts = handle => handle.prepare('SELECT * FROM sync_create_receipts ORDER BY op_id').all();
      const original = receipts(db);
      await savePersonalBackup({ data: root, mode: 'formal', destination: saved });
      const copy = openLibrarySnapshot(saved, 'formal');
      try {
        validatePersonalLibrary(copy);
        assert.deepEqual(receipts(copy), original);
        assert.deepEqual(personalStore(copy).syncKnowledgeState(id).tagIds, [tagId]);
      } finally { copy.close(); }
    });
    const old = change();
    assert.equal((await submit(old, () => {
      db.prepare("UPDATE knowledge SET metadata=json_set(metadata,'$.title','Concurrent') WHERE id=?").run(note);
    })).code, 'knowledge-version-conflict');
    assert.equal(state().revision, baseline.revision);
    assert.equal((await submit(change())).status, 'committed');
    assert.equal(state().title, 'Concurrent');
    for (const key of ['annotations', 'links', 'references', 'tagIds']) assert.deepEqual(state()[key], baseline[key]);
    const deletion = { ...expected(), kind: 'knowledge-delete', impact: digest(JSON.stringify(state().references)) };
    assert.equal((await submit(change())).status, 'committed');
    assert.equal((await submit(deletion)).code, 'knowledge-version-conflict');
    const tags = store.readKnowledge().tags;
    const leaf = tags.find(tag => tag.id === child), parent = tags.find(tag => tag.id === leaf.parentId);
    const tagChange = (before, after, extra) => submit({ kind: 'knowledge-tag', opId: randomUUID(),
      knowledgeId: before?.id ?? after.id, revision: null, before, after, ...extra });
    for (const receipt of [
      await tagChange(parent, { ...parent, parentId: child }),
      await tagChange(null, { ...leaf, id: randomUUID() }),
      await tagChange(leaf, null, { impact: digest(JSON.stringify([[], []])) }),
      await tagChange({ ...leaf, name: 'Stale' }, { ...leaf, name: 'Changed' }),
    ]) assert.equal(receipt.code, 'knowledge-tag-conflict');
    assert.deepEqual(store.readKnowledge().tags, tags);
    assert.equal((await tagChange(leaf, null, { impact: digest(JSON.stringify([[], [note]])) })).status, 'committed');
    assert.deepEqual(state().tagIds, [parent.id]);
    const pending = store.uploadDocumentImage('knowledge:' + note, draftBytes, 'image/png');
    assert.equal((await submit({ ...expected(), kind: 'knowledge-delete',
      impact: digest(JSON.stringify(state().references)) })).status, 'committed');
    assert.equal(state(), null);
    assert.deepEqual(store.loadImage('knowledge:' + note, pending.name).bytes, draftBytes);
    const journalId = randomUUID();
    const created = await submit({ kind: 'journal-save', knowledgeId: journalId, opId: randomUUID(),
      title: '', date: '2026-01-01', tagIds: [], revision: null, document: document('Journal') });
    assert.equal(created.status, 'committed');
    const journalDraft = store.uploadDocumentImage('journal:' + journalId, draftBytes, 'image/png');
    assert.equal((await submit({ kind: 'journal-delete', knowledgeId: journalId, opId: randomUUID(),
      revision: created.revision })).status, 'committed');
    assert.deepEqual(store.loadImage('journal:' + journalId, journalDraft.name).bytes, draftBytes);
    assert.equal(store.readTopics()[0].articles[0].blocks[0].deleted, true);
    validatePersonalLibrary(db);
  } finally {
    await operations?.close();
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
});
