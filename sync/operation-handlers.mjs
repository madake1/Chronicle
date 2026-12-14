import { validatePersonalDocument } from '../personal-document-schema.mjs';
import { knowledgeMetadataVersion } from '../knowledge.mjs';
import { journalStore, validJournalDate } from '../journal.mjs';
import { digest, spec } from './snapshot.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const maxOperationBytes = 32 * 1024 * 1024;
const types = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp']]);

// Keep the original serialized payload and receipt intact at the transport boundary.
export function decodeOperation({ payload, hash }) {
  if (typeof payload !== 'string' || !sha.test(hash) || digest(payload) !== hash) return null;
  const value = JSON.parse(payload);
  const entityPattern = value?.version === 2 && value.kind?.startsWith('knowledge-') ? /^[a-zA-Z0-9_-]{1,100}$/ : uuid;
  if (typeof value?.knowledgeId !== 'string' || !entityPattern.test(value.knowledgeId)) return null;
  if (![value?.opId, value?.libraryId].every(id => typeof id === 'string' && uuid.test(id))) return null;
  let entity, action, expectedRevision = null;
  if (value.version === 1 && value.kind === undefined) {
    entity = 'knowledge';
    action = 'create';
  } else if (value.version === 2 && (value.revision === null || typeof value.revision === 'string' && sha.test(value.revision))) {
    expectedRevision = value.revision;
    switch (value.kind) {
      case 'knowledge-update':
      case 'knowledge-delete':
        if (!expectedRevision || !sha.test(value.metadataVersion)) return null;
        entity = 'knowledge';
        action = value.kind === 'knowledge-update' ? 'update' : 'delete';
        break;
      case 'knowledge-tag':
        entity = 'knowledgeTag';
        action = 'change';
        break;
      case 'journal-save':
        entity = 'journal';
        action = expectedRevision === null ? 'create' : 'update';
        break;
      case 'journal-delete':
        entity = 'journal';
        action = 'delete';
        break;
      case 'journal-tag':
        entity = 'journalTag';
        action = 'change';
        break;
      default: return null;
    }
  } else return null;
  return { opId: value.opId, entityId: value.knowledgeId, libraryId: value.libraryId, entity, action,
    expectedRevision, payload: value, images: value.images };
}

function documentImages(value, requireBody) {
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
  if (attachments.size !== aliases.size || (requireBody && !root.textContent.trim() && !attachments.size)) return null;
  return hashes;
}


const reject = code => ({ status: 'rejected', code });
const missing = (ids, exists) => {
  const missingTags = ids.filter(id => !exists(id));
  return missingTags.length ? { ...reject('missing-tags'), missingTags } : null;
};

export function operationHandlers(db, store) {
  const tag = db.prepare('SELECT 1 FROM tags WHERE id=?');
  const note = db.prepare('SELECT 1 FROM knowledge WHERE id=?');
  const journal = journalStore(db);
  const insertImage = db.prepare('INSERT INTO images VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING');
  const knowledge = {
    images: ({ payload }) => documentImages(payload, true),
    check: ({ payload, entityId }) => missing(payload.tagIds, id => tag.get(id)) ??
      (note.get(entityId) ? reject('knowledge-id-conflict') : null),
    reusable: (_, hashes) => new Set(hashes.keys()),
    write({ payload }, revision, at, staged) {
      store.insertSyncKnowledge(payload, revision, at, staged);
    },
  };
  function checkKnowledge({ entityId, expectedRevision, payload, action }) {
    const current = store.syncKnowledgeState(entityId);
    if (!current || expectedRevision !== current.revision ||
        knowledgeMetadataVersion(current, current.links) !== payload.metadataVersion ||
        (action === 'delete' && digest(JSON.stringify(current.references)) !== payload.impact)) {
      return reject('knowledge-version-conflict');
    }
    if (action === 'update' && payload.changes.includes('tagIds')) return missing(payload.tagIds, id => tag.get(id));
  }
  const writeJournal = {
    images: ({ payload }) => validJournalDate(payload.date) ? documentImages(payload, false) : null,
    check: ({ payload, entityId, expectedRevision }) => missing(payload.tagIds, journal.hasTag) ??
      (journal.conflict(entityId, expectedRevision) ? reject('journal-revision-conflict') : null),
    reusable({ entityId, images }, hashes) {
      const result = new Set(hashes.keys());
      const assets = journal.get(entityId)?.assets ?? {};
      for (const { name, hash } of images) if (assets[name] !== hash) result.delete(hash);
      return result;
    },
    write({ entityId, payload, images }, revision, at, staged, hashes) {
      for (const [hash, bytes] of staged) insertImage.run(hash, hashes.get(hash).mime, bytes);
      journal.write(entityId, payload, revision, at, new Map(images.map(image => [image.name, image.hash])));
    },
  };

  const noImages = () => new Map();
  const noReuse = () => new Set();
  return {
    'knowledge:create': knowledge,
    'knowledge:update': {
      images: ({ payload }) => Array.isArray(payload.changes) && payload.changes.length > 0 &&
        payload.changes.every(key => ['title', 'tagIds', 'document'].includes(key)) ? documentImages(payload, payload.changes.includes('document')) : null,
      check: checkKnowledge,
      reusable({ entityId, images }) {
        const owned = new Map(db.prepare('SELECT name,image_id FROM document_images WHERE document_id=?')
          .all('knowledge:' + entityId).map(row => [row.name, row.image_id]));
        return new Set(images.filter(image => owned.get(image.name) === image.hash).map(image => image.hash));
      },
      write({ payload, expectedRevision }, revision, at, staged) {
        store.updateSyncKnowledge(payload, revision, at, staged);
        return { status: 'committed', revision: payload.changes.includes('document') ? revision : expectedRevision, at };
      },
    },
    'knowledge:delete': {
      images: ({ payload }) => sha.test(payload.impact) && payload.images?.length === 0 ? noImages() : null,
      reusable: noReuse, check: checkKnowledge,
      write({ entityId }) { store.removeSyncKnowledge(entityId); },
    },
    'knowledgeTag:change': {
      images({ entityId, payload: { before, after, images, impact } }) {
        const valid = row => row === null || row?.id === entityId && typeof row.name === 'string' &&
          row.name.trim() && row.name.length <= 100 && (row.parentId === null ||
            typeof row.parentId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(row.parentId));
        return images?.length === 0 && valid(before) && valid(after) && (after || before && sha.test(impact)) ? noImages() : null;
      },
      reusable: noReuse,
      check({ entityId, payload }) {
        if (!store.checkSyncTag(entityId, payload)) return reject('knowledge-tag-conflict');
      },
      write({ entityId, payload }, revision, at) { store.writeSyncTag(entityId, payload, at); },
    },
    'journal:create': writeJournal,
    'journal:update': writeJournal,
    'journal:delete': {
      images: ({ expectedRevision }) => expectedRevision === null ? null : noImages(),
      reusable: noReuse,
      check: ({ entityId, expectedRevision }) =>
        journal.conflict(entityId, expectedRevision) ? reject('journal-revision-conflict') : null,
      write: ({ entityId }) => { journal.remove(entityId); },
    },
    'journalTag:change': {
      images({ payload: { before, after } }) {
        const validTag = tag => tag === null || tag && typeof tag.name === 'string' && tag.name.trim() &&
          tag.name.length <= 100 && (tag.parentId === null || uuid.test(tag.parentId));
        return validTag(before) && validTag(after) && (before || after) ? noImages() : null;
      },
      reusable: noReuse,
      check({ entityId, payload: { before } }) {
        const current = journal.tag(entityId);
        const matches = current ? current.name === before?.name && current.parent_id === before.parentId : before === null;
        return matches ? null : reject('journal-tag-conflict');
      },
      write({ entityId, payload: { before, after } }) {
        try { journal.changeTag(entityId, after, before === null); }
        catch (error) {
          if (error.status !== 400 && error.status !== 409) throw error;
          return reject('journal-tag-conflict');
        }
      },
    },
  };
}
