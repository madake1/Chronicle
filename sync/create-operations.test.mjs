import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { createKnowledgeService } from '../knowledge.mjs';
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

    const desktop = createKnowledgeService({ store, queueWrite: writes.enqueue, send: (_, status) => status,
      readJson: req => req.payload, readWorks: async () => {
        desktopRead.resolve();
        await releaseDesktop.promise;
        return store.readWorks();
      } });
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
