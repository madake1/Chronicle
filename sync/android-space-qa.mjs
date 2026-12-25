import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { enableSyncAuthority, openLibrary } from '../personal-library.mjs';
import { validatePersonalLibrary } from '../personal-maintenance.mjs';
import { journalStore } from '../journal.mjs';
import { knowledgeDocument, personalStore } from '../personal-store.mjs';
import { createWriteQueue } from '../runtime-config.mjs';
import { syntheticPng } from './synthetic-png.mjs';
import { startSync } from './server.mjs';
import { digest } from './snapshot.mjs';

const [address, prefixArg, mode] = process.argv.slice(2);
assert(mode === undefined || ['--alpha4', '--journal', '--knowledge', '--works'].includes(mode));
const prefix = Number(prefixArg);
assert(isIPv4(address) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address));
assert(Number.isInteger(prefix) && prefix >= 16 && prefix <= 30, 'Pass the physical LAN IPv4 and prefix');
const mask = (0xffffffff << (32 - prefix)) >>> 0;
const ipNumber = ip => ip.split('.').reduce((number, octet) => (number << 8) | Number(octet), 0);
const suffix = process.env.CHRONICLE_QA_SUFFIX;
assert(suffix === undefined || /^[a-z][a-z0-9]{0,24}$/.test(suffix), 'Invalid QA package suffix');
const packageName = 'com.chronicle.knowledge.spaceqa' + (suffix ? '.' + suffix : '');
const adb = join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe');
const keytool = join(process.env.JAVA_HOME, 'bin', 'keytool.exe');
const run = promisify(execFile);
const command = (exe, args, env = process.env) => run(exe, args, { env, timeout: 180_000 });
const device = process.env.ANDROID_SERIAL ? ['-s', process.env.ANDROID_SERIAL] : ['-d'];
const usb = (...args) => command(adb, [...device, ...args]);
assert.equal((await usb('get-state')).stdout.trim(), 'device');
assert.equal((await usb('shell', 'am', 'get-current-user')).stdout.trim(), '0', 'Owner user required');
const signingStore = process.env.CHRONICLE_QA_KEYSTORE;

const root = await mkdtemp(join(tmpdir(), 'chronicle-space-qa-'));
const source = join(root, 'synthetic.sqlite');
const certFile = join(root, 'cert.pem');
const keyFile = join(root, 'tls.pem');
const keystore = signingStore || join(root, 'qa.p12');
const apkRoot = join(root, 'apk');
const lab = randomBytes(8).toString('hex');
let desktop, server;
try {
  await command(process.env.CHRONICLE_QA_OPENSSL || 'openssl', ['req', '-config',
    fileURLToPath(new URL('./tls.cnf', import.meta.url)), '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=Chronicle Space QA', '-addext', 'subjectAltName=IP:' + address,
    '-keyout', keyFile, '-out', certFile]);
  const env = signingStore ? process.env : { ...process.env, CHRONICLE_ANDROID_SIGNING_PASSWORD: randomBytes(24).toString('hex') };
  if (!signingStore) await command(keytool, ['-genkeypair', '-alias', 'chronicle-android', '-keyalg', 'RSA',
    '-dname', 'CN=Chronicle Space QA', '-validity', '30', '-keystore', keystore,
    '-storepass:env', 'CHRONICLE_ANDROID_SIGNING_PASSWORD'], env);
  await command('pwsh', ['-NoProfile', '-File', fileURLToPath(new URL('../android/build.ps1', import.meta.url)),
    '-Keystore', keystore, '-DiskQa', ...(suffix ? ['-DiskQaSuffix', suffix] : []), '-OutputRoot', apkRoot], env);
  const [build] = await readdir(apkRoot);
  const apkDir = join(apkRoot, build);
  const apk = (await readdir(apkDir)).find(name => name.includes('-diskqa-') && name.endsWith('.apk'));
  assert(apk, 'Isolated APK missing');
  assert.match((await usb('install', '--user', '0', '-r', '--no-incremental', '--no-streaming', join(apkDir, apk))).stdout, /Success/);

  const ids = await generateSnapshot(source, { extensions: false });
  desktop = await openLibrary(source, { mode: 'formal' });
  const store = personalStore(desktop);
  const library = randomUUID();
  const queueWrite = createWriteQueue().enqueue;
  if (mode) await enableSyncAuthority(desktop, {
    library, backupPath: join(root, 'pre-migration.sqlite'), validate: validatePersonalLibrary,
  });
  let fault;
  let uploads = 0;
  let commits = 0;
  let injected = 0;
  const owner = knowledgeDocument(ids.note);
  const photos = [];
  const sizes = [];
  function attach() {
    const bytes = syntheticPng(1200);
    photos.push(store.uploadDocumentImage(owner, bytes, 'image/png'));
    sizes.push(bytes.length);
  }
  function write(label) {
    store.writeKnowledge(store.readKnowledge(), { id: ids.note, revision: randomBytes(32).toString('hex'),
      source: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: label },
        ...photos.map(({ name, attachmentId }) => ({ type: 'image', attrs: { name, attachmentId, src: null } }))] }] },
    });
  }
  const cert = await readFile(certFile);
  server = await startSync({ file: source, address, port: 0, cert, key: await readFile(keyFile),
    state: { library, devices: {} },
    authority: mode ? { db: desktop, store, queueWrite } : undefined,
    observeRequest(req) {
      if (req.method === 'PUT' && req.url.startsWith('/v2/')) {
        uploads++;
        if (fault === 'image') req.once('data', () => { injected++; req.destroy(); });
      }
      if (req.method === 'POST' && req.url.endsWith('/commit')) commits++;
      if (fault === 'snapshot' && req.method === 'POST' && req.url === '/v1/snapshot') {
        injected++;
        req.destroy();
      }
    },
    dropResponse(req, status, result) {
      if (fault !== 'receipt' || !req.url.endsWith('/commit') || status !== 200 || result.receipt?.status !== 'committed') return false;
      injected++;
      return true;
    },
    allowPeer: peer => isIPv4(peer) && (ipNumber(peer) & mask) === (ipNumber(address) & mask) });
  async function instrument(operation, extras = []) {
    console.error('Running ' + operation);
    let stdout;
    try {
      ({ stdout } = await usb('shell', 'am', 'instrument', '-w', '-r', '-e', 'lab', lab, '-e', 'lanCase',
        operation, ...extras, packageName + '/com.chronicle.knowledge.LibraryCheck'));
    } catch {
      throw new Error('USB instrumentation command failed for ' + operation);
    }
    assert.match(stdout, /INSTRUMENTATION_CODE: -1\b/);
    const result = JSON.parse(stdout.split(/\r?\n/).find(line => line.startsWith('{')));
    return result;
  }
  if (mode === '--works') {
    await instrument('space-pair', ['-e', 'address', address, '-e', 'port', String(server.port),
      '-e', 'pin', digest(new X509Certificate(cert).raw), '-e', 'code', server.pair()]);
    await instrument('space-sync');
    const web = name => instrument('works-web-' + name, ['-e', 'knowledgeId', 'work:' + ids.work]);
    const sync = (mode = 'sync') => instrument('knowledge-' + mode, ['-e', 'knowledgeId', 'work:' + ids.work]);
    const read = () => store.readWorks().find(row => row.id === ids.work);
    const original = read();
    assert.equal((await web('edit')).queued, 1);
    desktop.prepare("UPDATE works SET metadata=json_set(metadata,'$.title','Desktop work','$.region','Desktop region') WHERE id=?").run(ids.work);
    assert.equal((await sync()).receipt.code, 'work-version-conflict');
    assert.equal(read().title, 'Desktop work');
    await web('confirm');
    fault = 'snapshot';
    assert.equal((await sync('fail')).status, 'uploaded');
    fault = undefined;
    assert.equal((await sync()).queued, 0);
    assert.equal(read().title, 'Phone work');
    assert.equal(read().type, '动漫');
    assert.equal(read().region, 'Desktop region');
    assert.deepEqual(read().segments, original.segments);
    assert.deepEqual(read().experience, original.experience);
    assert.match(JSON.stringify(store.readStructuredDocument('work-note:' + ids.work)), /Work addition/);
    assert.equal(desktop.prepare('SELECT count(*) AS n FROM document_images WHERE document_id=?').get('work-note:' + ids.work).n, 2);
    assert.deepEqual(store.syncKnowledgeState(ids.note).links, []);
    await web('create');
    assert.equal((await sync()).queued, 0);
    const added = store.readWorks().filter(row => row.title === 'New work');
    assert.equal(added.length, 1);
    assert.equal(added[0].type, '漫画');
    assert(added[0].hasNote);
    assert.deepEqual(store.syncKnowledgeState(ids.note).links, ['work:' + added[0].id]);
    const unchanged = store.readWorks().filter(row => row.id !== ids.work);
    await web('unwrite');
    assert.equal((await sync()).queued, 0);
    assert(!read().hasNote);
    await web('delete');
    assert.equal((await sync()).queued, 0);
    assert.equal(read(), undefined);
    assert.deepEqual(store.readWorks(), unchanged);
    assert.equal(desktop.prepare('SELECT work_id FROM topic_works WHERE original_work_id=?').get(ids.work).work_id, null);
    assert.equal((await sync()).queued, 0);
    validatePersonalLibrary(desktop);
    console.log('Android works QA passed: WebView CRUD, photos, links, conflict, retry, topic placeholder');
  } else if (mode === '--knowledge') {
    await instrument('space-pair', ['-e', 'address', address, '-e', 'port', String(server.port),
      '-e', 'pin', digest(new X509Certificate(cert).raw), '-e', 'code', server.pair()]);
    await instrument('space-sync');
    const step = (name, extras = []) => instrument('knowledge-' + name, ['-e', 'knowledgeId', ids.note, ...extras]);
    const state = () => store.syncKnowledgeState(ids.note);
    const baseline = state();
    assert.equal((await step('web-edit')).queued, 2);
    fault = 'snapshot';
    assert.equal((await step('fail')).status, 'uploaded');
    fault = undefined;
    assert.equal((await step('sync')).queued, 0);
    assert.equal(state().title, 'Phone edit');
    assert.deepEqual(state().links, baseline.links);
    assert.deepEqual(state().annotations, baseline.annotations);
    assert.deepEqual(state().references, baseline.references);
    assert.match(JSON.stringify(store.readStructuredDocument(owner)), /Phone addition/);
    assert.equal(desktop.prepare('SELECT count(*) AS n FROM document_images WHERE document_id=?').get(owner).n, 2);
    const { id: tag } = desktop.prepare("SELECT id FROM tags WHERE name='QA knowledge'").get();
    assert.ok(state().tagIds.includes(tag));
    assert.equal((await step('tags', ['-e', 'tag', tag, '-e', 'parent', ids.child])).queued, 2);
    assert.equal((await step('sync')).queued, 0);
    assert.deepEqual(state().tagIds, [ids.child]);
    assert.equal(desktop.prepare('SELECT id FROM tags WHERE id=?').get(tag), undefined);

    assert.equal((await step('web-title')).status, 'draft');
    desktop.prepare("UPDATE knowledge SET metadata=json_set(metadata,'$.title','Desktop edit') WHERE id=?").run(ids.note);
    assert.equal((await step('sync')).receipt.code, 'knowledge-version-conflict');
    const unchanged = store.readStructuredDocument(owner);
    assert.equal((await step('web-confirm')).status, 'draft');
    fault = 'receipt';
    assert.equal((await step('fail')).status, 'unknown');
    fault = undefined;
    assert.equal((await step('sync')).queued, 0);
    assert.equal(state().title, 'Title only');
    assert.deepEqual(store.readStructuredDocument(owner), unchanged);

    const draftId = randomUUID();
    assert.equal((await instrument('outbox-save', ['-e', 'knowledgeId', draftId, '-e', 'tag', ids.child])).status, 'draft');
    const beforeRemoval = state();
    assert.equal((await step('web-order')).queued, 2);
    assert.equal((await step('sync')).queued, 0);
    const created = store.syncKnowledgeState(draftId);
    assert.equal(created.title, 'Retitled draft');
    assert.deepEqual(created.tagIds, state().tagIds);
    assert.equal(state().tagIds.length, 1);
    assert.notEqual(state().tagIds[0], ids.child);
    assert.equal(state().title, beforeRemoval.title);
    assert.equal(state().revision, beforeRemoval.revision);
    assert.equal(desktop.prepare('SELECT id FROM tags WHERE id=?').get(ids.child), undefined);

    assert.equal((await step('web-delete')).status, 'draft');
    desktop.prepare('UPDATE article_blocks SET id=? WHERE knowledge_id=?').run(randomUUID(), ids.note);
    assert.equal((await step('sync')).receipt.code, 'knowledge-version-conflict');
    assert.equal((await step('web-delete')).queued, 0);
    assert.equal((await step('web-delete')).status, 'draft');
    assert.equal((await step('sync')).queued, 0);
    assert.equal((await step('sync')).queued, 0);
    assert.equal(state(), null);
    assert.equal(desktop.prepare('SELECT knowledge_id FROM article_blocks WHERE original_knowledge_id=?').get(ids.note).knowledge_id, null);
    validatePersonalLibrary(desktop);
    console.log('Android knowledge QA passed: WebView, tags, attachments, conflict review, retries, stale delete and placeholder');
  } else if (mode === '--journal') {
    assert.match((await usb('shell', 'am', 'instrument', '-w', packageName + '/com.chronicle.knowledge.LibraryCheck')).stdout,
      /Chronicle native SQLite checks passed/);
    assert.match((await usb('shell', 'am', 'instrument', '-w', '-e', 'webCase', 'journal',
      packageName + '/com.chronicle.knowledge.LibraryCheck')).stdout, /Chronicle real WebView contract checks passed/);
    await instrument('space-pair', ['-e', 'address', address, '-e', 'port', String(server.port),
      '-e', 'pin', digest(new X509Certificate(cert).raw), '-e', 'code', server.pair()]);
    await instrument('space-sync');
    const id = randomUUID(), args = ['-e', 'knowledgeId', id];
    assert.equal((await instrument('journal-create', [...args, '-e', 'newImage', syntheticPng(4).toString('base64')])).status, 'draft');
    fault = 'receipt';
    // The first operation is the new tag; lose its receipt and retry the original operation.
    await instrument('journal-drop-receipt', args);
    fault = 'snapshot';
    const notInstalled = await instrument('journal-download-failure', args);
    assert.equal(notInstalled.status, 'uploaded');
    assert.equal(notInstalled.entry, undefined);
    fault = undefined;
    const first = await instrument('journal-sync', args);
    assert.equal(first.status, 'cleared');
    assert.equal(first.entry.date, '1988-02-29');
    assert.equal(first.entry.title, '');
    assert.equal(first.entry.tagIds.length, 1);
    assert.equal(Object.keys(first.entry.assets).length, 1);
    const journal = journalStore(desktop);
    assert.deepEqual(journal.get(id).assets, first.entry.assets);
    assert.equal((await instrument('journal-edit', args)).status, 'draft');
    const edited = await instrument('journal-sync', args);
    assert.equal(edited.entry.title, 'Edited offline');
    assert.deepEqual(edited.entry.assets, first.entry.assets);
    assert.equal((await instrument('journal-edit', args)).status, 'draft');
    desktop.prepare("UPDATE journal SET title='Desktop revision', revision=lower(hex(randomblob(32))) WHERE id=?").run(id);
    const conflicted = await instrument('journal-sync', args);
    assert.equal(conflicted.receipt.code, 'journal-revision-conflict');
    assert.equal(conflicted.entry.title, 'Desktop revision');
    assert.equal((await instrument('journal-confirm', args)).status, 'draft');
    assert.equal((await instrument('journal-sync', args)).entry.title, 'Edited offline');
    // Use the real editor on the paired replica. A pending rename must not leak into the preview.
    assert.equal((await instrument('journal-edit', args)).status, 'draft');
    const child = journal.changeTag(null, { name: 'Desktop child', parentId: first.entry.tagIds[0] });
    desktop.prepare('UPDATE journal_entry_tags SET tag_id=? WHERE entry_id=?').run(child.id, id);
    const revise = desktop.prepare("UPDATE journal SET title='Desktop revision', revision=lower(hex(randomblob(32))) WHERE id=?");
    revise.run(id);
    assert.equal((await instrument('journal-sync', args)).receipt.code, 'journal-revision-conflict');
    assert.equal((await instrument('journal-web-confirm', args)).status, 'draft');
    // A later desktop change invalidates the user's confirmation.
    desktop.prepare('DELETE FROM journal_entry_tags WHERE entry_id=?').run(id);
    revise.run(id);
    assert.equal((await instrument('journal-sync', args)).receipt.code, 'journal-revision-conflict');
    assert.equal(journal.get(id).title, 'Desktop revision');
    assert.equal((await instrument('journal-web-confirm', args)).status, 'draft');
    assert.equal((await instrument('journal-sync', args)).status, 'cleared');
    assert.equal(journal.get(id).title, 'Edited offline');
    assert.deepEqual(journal.get(id).tagIds, first.entry.tagIds);
    assert.equal((await instrument('journal-delete', args)).status, 'draft');
    desktop.prepare("UPDATE journal SET title='Desktop revision after delete', revision=lower(hex(randomblob(32))) WHERE id=?").run(id);
    const staleDelete = await instrument('journal-sync', args);
    assert.equal(staleDelete.receipt.code, 'journal-revision-conflict');
    assert.equal(staleDelete.entry.title, 'Desktop revision after delete');
    assert.equal((await instrument('journal-undo-delete', args)).status, 'cleared');
    assert.equal((await instrument('journal-delete', args)).status, 'draft');
    const removed = await instrument('journal-sync', args);
    assert.equal(removed.status, 'cleared');
    assert.equal(removed.entry, undefined);
    assert.equal(journal.get(id), null);
    assert.equal((await instrument('journal-sync', args)).status, 'cleared');
    const deletedId = randomUUID(), deletedArgs = ['-e', 'knowledgeId', deletedId];
    journal.write(deletedId, { title: 'To remove', date: '1999-01-01', tagIds: [],
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Draft' }] }] } }, randomBytes(32).toString('hex'), new Date().toISOString());
    await instrument('journal-sync', deletedArgs);
    assert.equal((await instrument('journal-edit', deletedArgs)).status, 'draft');
    journal.remove(deletedId);
    assert.equal((await instrument('journal-sync', deletedArgs)).receipt.code, 'journal-revision-conflict');
    assert.equal((await instrument('journal-review-deleted', deletedArgs)).status, 'rejected');
    assert.equal(journal.get(deletedId), null);
    assert.equal(uploads, 1);
    validatePersonalLibrary(desktop);
    console.log('Android journal QA passed: standalone backup, offline tags and CRUD, images, lost receipt, revision conflict and repeat sync');
  } else {
    await instrument('space-pair', ['-e', 'address', address, '-e', 'port', String(server.port),
      '-e', 'pin', digest(new X509Certificate(cert).raw), '-e', 'code', server.pair()]);
    attach(); write('synthetic first snapshot');
    const first = await instrument('space-sync');
    attach(); write('synthetic second snapshot');
    const preflight = await instrument('space-preflight');
    const sqliteFull = await instrument('space-sqlite-full');
    const pointerFull = await instrument('space-pointer-full');
    const retry = await instrument('space-sync');
    write('synthetic text-only update');
    const reuse = await instrument('space-sync');
    for (const failed of [preflight, sqliteFull, pointerFull]) assert.equal(failed.images, first.images);
    assert.equal(retry.images, first.images + 1);
    assert.equal(reuse.images, retry.images);
    assert(retry.download > sizes[1] && reuse.download < sizes[1], 'Unexpected image transfer');
    assert.equal(preflight.space.samples.some(sample => sample.phase === 'staging-open'), false);
    let alpha4;
    if (mode) {
      const note = randomUUID();
      const tag = ['-e', 'tag', ids.child];
      const noteArg = ['-e', 'knowledgeId', note];
      const fixture = desktop.prepare('SELECT bytes FROM images ORDER BY length(bytes) LIMIT 1').get().bytes;
      const newImage = syntheticPng(16);
      const notes = id => desktop.prepare('SELECT count(*) AS n FROM knowledge WHERE id=?').get(id).n;
      const receipts = id => desktop.prepare("SELECT count(*) AS n FROM sync_create_receipts WHERE json_extract(receipt,'$.knowledgeId')=?").get(id).n;
      const forceStop = () => usb('shell', 'am', 'force-stop', packageName);
      const draft = await instrument('outbox-save', [...noteArg, ...tag,
        '-e', 'fixtureImage', Buffer.from(fixture).toString('base64'), '-e', 'newImage', newImage.toString('base64')]);
      assert.equal(draft.status, 'draft');
      assert.equal(draft.images, 2);
      assert.equal((await instrument('outbox-delete-test', ['-e', 'knowledgeId', randomUUID()])).deleted, true);
      await forceStop();
      fault = 'image';
      const interrupted = await instrument('outbox-expect-upload-error', noteArg);
      assert.equal(interrupted.status, 'unknown');
      assert.equal(interrupted.op, draft.op);
      assert.equal(notes(note), 0);
      assert.equal(uploads, 1);
      assert.equal(commits, 0);
      await forceStop();
      assert.equal((await instrument('outbox-lock', noteArg)).hash, draft.hash);
      fault = 'receipt';
      const lost = await instrument('outbox-expect-upload-error', noteArg);
      assert.equal(lost.status, 'unknown');
      assert.equal(notes(note), 1);
      assert.equal(receipts(note), 1);
      assert.equal(uploads, 2);
      assert.equal(commits, 1);
      await forceStop();
      fault = 'snapshot';
      const downloaded = await instrument('outbox-download-failure', noteArg);
      assert.equal(downloaded.status, 'uploaded');
      assert.equal(downloaded.receipt.status, 'committed');
      assert.equal(uploads, 2);
      assert.equal(commits, 1);
      await forceStop();
      fault = undefined;
      assert.equal((await instrument('outbox-refresh', noteArg)).status, 'cleared');
      assert.equal(notes(note), 1);
      assert.equal(receipts(note), 1);
      const invalid = randomUUID();
      const invalidArg = ['-e', 'knowledgeId', invalid];
      const withTag = await instrument('outbox-save', [...invalidArg, ...tag]);
      await queueWrite(() => desktop.prepare('DELETE FROM tags WHERE id=?').run(ids.child));
      const rejected = await instrument('outbox-upload', invalidArg);
      assert.equal(rejected.status, 'rejected');
      assert.deepEqual(rejected.receipt.missingTags, [ids.child]);
      assert.equal(notes(invalid), 0);
      const fixed = await instrument('outbox-fix', invalidArg);
      assert.notEqual(fixed.op, withTag.op);
      assert.equal((await instrument('outbox-upload', invalidArg)).status, 'uploaded');
      assert.equal((await instrument('outbox-refresh', invalidArg)).status, 'cleared');
      assert.equal(notes(invalid), 1);
      assert.equal(receipts(invalid), 2);
      assert.equal(injected, 3);
      validatePersonalLibrary(desktop);
      alpha4 = { interrupted: interrupted.status, lostReceipt: lost.status, failedSnapshot: downloaded.status,
        finalOutbox: 'cleared', rejected: rejected.status, uploadAttempts: uploads, commitAttempts: commits,
        newImageBytes: newImage.length, injected, forceStops: 4 };
    }
    console.log(JSON.stringify({ photoBytes: sizes, first, preflight, sqliteFull, pointerFull, retry, reuse, alpha4 }, null, 2));
  }
} finally {
  await server?.close();
  desktop?.close();
  await rm(root, { recursive: true });
  console.error('Windows QA files cleaned up. Android QA package retained.');
}
