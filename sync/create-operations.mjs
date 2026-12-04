import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateImage } from '../note-files.mjs';
import { validatePersonalDocument } from '../personal-document-schema.mjs';
import { syncAuthority, transaction } from '../personal-library.mjs';
import { journalStore, validJournalDate } from '../journal.mjs';
import { digest, spec } from './snapshot.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const maxOperationBytes = 32 * 1024 * 1024;
const maxBodyBytes = 4 * 1024 * 1024;
const lifetime = 5 * 60 * 1000;
const types = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp']]);

function parseEnvelope(body) {
  if (typeof body.payload !== 'string' || !sha.test(body.hash) || digest(body.payload) !== body.hash) return null;
  const value = JSON.parse(body.payload);
  return (value?.version === 1 && value.kind === undefined || value?.version === 2 &&
    ['journal-save', 'journal-delete', 'journal-tag'].includes(value.kind) &&
    (value.revision === null || sha.test(value.revision))) && [value.opId, value.knowledgeId, value.libraryId]
    .every(id => typeof id === 'string' && uuid.test(id)) ? value : null;
}

function validate(value) {
  if (value.kind === 'journal-tag') {
    const validTag = tag => tag === null || tag && typeof tag.name === 'string' && tag.name.trim() &&
      tag.name.length <= 100 && (tag.parentId === null || uuid.test(tag.parentId));
    return validTag(value.before) && validTag(value.after) && (value.before || value.after) ? new Map() : null;
  }
  if (value.kind === 'journal-delete') return value.revision === null ? null : new Map();
  if (value.kind === 'journal-save' && !validJournalDate(value.date)) return null;
  if (typeof value.title !== 'string' ||
      value.title.length > 180 || !Array.isArray(value.tagIds) || value.tagIds.length > 128 ||
      new Set(value.tagIds).size !== value.tagIds.length ||
      value.tagIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) ||
      !Array.isArray(value.images) || value.images.length > 32 || !value.document ||
      Buffer.byteLength(JSON.stringify(value.document)) > 512 * 1024) return null;
  const aliases = new Map();
  const hashes = new Map();
  for (const image of value.images) {
    const { name, hash, mime, size } = image ?? {};
    if (typeof name !== 'string' || !uuid.test(name.split('.')[0]) ||
        !types.has(mime) || name !== name.split('.')[0] + '.' + types.get(mime) ||
        aliases.has(name) || !sha.test(hash) || !Number.isInteger(size) || size < 1 || size > spec.imageBytes) return null;
    const previous = hashes.get(hash);
    if (previous && (previous.mime !== mime || previous.size !== size)) return null;
    aliases.set(name, hash);
    hashes.set(hash, image);
  }
  if ([...hashes.values()].reduce((total, image) => total + image.size, 0) > maxOperationBytes) return null;
  const { root, attachments } = validatePersonalDocument(value.document, name => aliases.get(name));
  if (attachments.size !== aliases.size || (value.version === 1 && !root.textContent.trim() && !attachments.size)) return null;
  return hashes;
}

export async function createOperations({ db, store, queueWrite, now = Date.now }) {
  const directory = await mkdtemp(join(tmpdir(), 'chronicle-upload-'));
  const sessions = new Map();
  const incoming = new Set();
  let retiring = 0;
  const table = db.prepare('SELECT payload_hash, receipt FROM sync_create_receipts WHERE library_id=? AND op_id=?');
  const insert = db.prepare('INSERT INTO sync_create_receipts VALUES (?, ?, ?, ?)');
  const tag = db.prepare('SELECT 1 FROM tags WHERE id=?');
  const journal = journalStore(db);
  const note = db.prepare('SELECT 1 FROM knowledge WHERE id=?');
  const storedImage = db.prepare('SELECT mime, length(bytes) AS size FROM images WHERE id=?');
  const storedBytes = db.prepare('SELECT bytes FROM images WHERE id=?');
  const capture = (library, value, hash, data) => {
    const receipt = { opId: value.opId, knowledgeId: value.knowledgeId, libraryId: library, hash, ...data };
    insert.run(library, value.opId, hash, JSON.stringify(receipt));
    return [200, { receipt }];
  };
  const error = (status, code) => [status, { error: code }];
  const sessionKey = (device, op) => device + ':' + op;
  const file = (session, hash) => join(directory, session.id + '-' + hash);
  function clear(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    retiring++;
    const removal = (async () => {
      await session.upload?.catch(() => {});
      await Promise.all([...session.ready].map(hash => rm(file(session, hash), { force: true })));
      retiring--;
    })();
    incoming.add(removal);
    void removal.catch(() => {}).finally(() => incoming.delete(removal));
  }
  const hasImage = ({ hash, mime, size }, verify = false) => {
    const stored = storedImage.get(hash);
    if (stored && (stored.mime !== mime || stored.size !== size)) throw new Error('Conflicting stored image metadata');
    if (stored && verify && digest(storedBytes.get(hash).bytes) !== hash) throw new Error('Stored image hash mismatch');
    return Boolean(stored);
  };
  function expire() {
    for (const [key, session] of sessions) if (session.expires <= now()) clear(key);
  }
  const timer = setInterval(expire, 1000).unref();

  async function route(req, device, library, authorized, input) {
    const prefix = '/v2/create-operations/';
    const path = req.url.slice(prefix.length);
    if (path === 'capabilities' && req.method === 'GET') {
      return [200, { version: 1, paused: Boolean(syncAuthority(db).write_paused) }];
    }
    const match = /^([a-f0-9-]{36})(?:\/(commit|images\/([a-f0-9]{64})))?$/.exec(path);
    if (path !== 'prepare' && (!match || !uuid.test(match[1]))) return error(404, 'unknown-route');
    if (req.method === 'GET' && match && !match[2]) {
      return queueWrite(() => {
        if (!authorized()) return error(401, 'device-unauthorized');
        const row = table.get(library, match[1]);
        return [200, { receipt: row ? JSON.parse(row.receipt) : null }];
      });
    }
    if (req.method === 'PUT' && match?.[3]) {
      const key = sessionKey(device, match[1]);
      const hash = match[3];
      const session = sessions.get(key);
      const image = session?.hashes.get(hash);
      if (syncAuthority(db).write_paused) return error(423, 'restore-paused');
      if (!authorized() || !image || session.expires <= now() ||
          session.id !== req.headers['x-chronicle-upload']) return error(409, 'restart-upload');
      if (session.ready.has(hash) || session.reusable.has(hash) && hasImage(image)) return [200, { verified: true }];
      if (session.uploading || Number(req.headers['content-length']) !== image.size ||
          req.headers['content-type'] !== image.mime) return error(400, 'wrong-image-size-or-type');
      session.uploading = true;
      const upload = (async () => {
        let size = 0;
        const target = file(session, hash);
        let completed = false;
        try {
          const output = await open(target, 'wx', 0o600);
          try {
            if (req.destroyed) throw new Error('Image request disconnected');
            for await (const chunk of req) {
              size += chunk.length;
              if (size > image.size) throw new Error('Image exceeds declared size');
              await output.writeFile(chunk);
            }
          } finally { await output.close(); }
          const bytes = readFileSync(target);
          if (sessions.get(key) !== session || !authorized() || size !== image.size ||
              digest(bytes) !== hash || validateImage(bytes, image.mime) !== types.get(image.mime)) return error(422, 'image-validation');
          session.ready.add(hash);
          completed = true;
          return [200, { verified: true }];
        } catch {
          return error(422, 'image-transfer-failed');
        } finally {
          session.uploading = false;
          if (!completed) await rm(target, { force: true });
        }
      })();
      session.upload = upload;
      incoming.add(upload);
      try { return await upload; } finally { incoming.delete(upload); }
    }
    if (req.method !== 'POST' || (path !== 'prepare' && match?.[2] !== 'commit')) return error(404, 'unknown-route');
    const body = await input(req, maxBodyBytes);
    let value;
    try { value = parseEnvelope(body); } catch { return error(422, 'invalid-operation'); }
    if (!value) return error(422, 'invalid-operation');
    if (value.libraryId !== library || (match && value.opId !== match[1])) return error(409, 'wrong-operation');
    const key = sessionKey(device, value.opId);
    const prepare = path === 'prepare';
    let hashes;
    try { hashes = validate(value); } catch { hashes = null; }
    const result = await queueWrite(() => transaction(db, () => {
      if (!authorized()) return error(401, 'device-unauthorized');
      const previous = table.get(library, value.opId);
      if (previous) return previous.payload_hash === body.hash ? [200, { receipt: JSON.parse(previous.receipt) }]
        : error(409, 'operation-payload-conflict');
      if (syncAuthority(db).write_paused) return error(423, 'restore-paused');
      if (!hashes) return capture(library, value, body.hash, { status: 'rejected', code: 'invalid-note' });
      const isJournal = value.version === 2;
      const tagChange = value.kind === 'journal-tag';
      if (tagChange) {
        const current = journal.tag(value.knowledgeId);
        const before = value.before;
        if (current ? current.name !== before?.name || current.parent_id !== before.parentId : before !== null) {
          return capture(library, value, body.hash, { status: 'rejected', code: 'journal-tag-conflict' });
        }
      }
      const missingTags = (tagChange || value.kind === 'journal-delete' ? [] : value.tagIds).filter(id =>
        isJournal ? !journal.hasTag(id) : !tag.get(id));
      if (missingTags.length) return capture(library, value, body.hash, { status: 'rejected', code: 'missing-tags', missingTags });
      if (isJournal && !tagChange && journal.conflict(value.knowledgeId, value.revision)) {
        return capture(library, value, body.hash, { status: 'rejected', code: 'journal-revision-conflict' });
      }
      if (!isJournal && note.get(value.knowledgeId)) return capture(library, value, body.hash, { status: 'rejected', code: 'knowledge-id-conflict' });
      let session = sessions.get(key);
      if (session && session.hash !== body.hash) return error(409, 'operation-payload-conflict');
      if (prepare) {
        if (!session) {
          if (sessions.size + retiring >= 4) return error(503, 'upload-capacity');
          const reusable = new Set(hashes.keys());
          if (value.kind === 'journal-save') {
            const assets = journal.get(value.knowledgeId)?.assets ?? {};
            for (const { name, hash } of value.images) if (assets[name] !== hash) reusable.delete(hash);
          }
          session = { reusable, id: randomBytes(32).toString('hex'), expires: now() + lifetime, hash: body.hash,
            hashes, ready: new Set(), uploading: false };
          sessions.set(key, session);
        }
        return [200, { session: session.id, missing: [...hashes.values()]
          .filter(image => !(session.reusable.has(image.hash) && hasImage(image)) && !session.ready.has(image.hash)).map(image => image.hash) }];
      }
      if (!session || session.id !== body.session || session.expires <= now()) return error(409, 'restart-upload');
      const staged = new Map();
      for (const image of hashes.values()) {
        if (session.reusable.has(image.hash) && hasImage(image, true)) continue;
        if (!session.ready.has(image.hash)) return error(409, 'restart-upload');
        const bytes = readFileSync(file(session, image.hash));
        if (bytes.length !== image.size || digest(bytes) !== image.hash) return error(409, 'restart-upload');
        staged.set(image.hash, bytes);
      }
      const revision = randomBytes(32).toString('hex');
      const at = new Date(now()).toISOString();
      if (tagChange) {
        try { journal.changeTag(value.knowledgeId, value.after, value.before === null); }
        catch (error) {
          if (error.status !== 400 && error.status !== 409) throw error;
          return capture(library, value, body.hash, { status: 'rejected', code: 'journal-tag-conflict' });
        }
      } else if (value.kind === 'journal-delete') journal.remove(value.knowledgeId);
      else if (value.kind === 'journal-save') {
        const insertImage = db.prepare('INSERT INTO images VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING');
        for (const [hash, bytes] of staged) insertImage.run(hash, hashes.get(hash).mime, bytes);
        journal.write(value.knowledgeId, value, revision, at, new Map(value.images.map(image => [image.name, image.hash])));
      } else store.insertSyncKnowledge(value, revision, at, staged);
      return capture(library, value, body.hash, { status: 'committed', revision, at });
    }));
    if (result[1].receipt) clear(key);
    return result;
  }
  return {
    route,
    revoke(device) {
      for (const key of sessions.keys()) if (key.startsWith(device + ':')) clear(key);
    },
    async close() {
      clearInterval(timer);
      for (const key of sessions.keys()) clear(key);
      await Promise.allSettled(incoming);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
