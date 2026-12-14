import { createHash } from 'node:crypto';
import { access, mkdtemp, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { catalogId, checkLibrary, backupLibrary, enableSyncAuthority, openLibrary, openLibrarySnapshot,
  syncAuthority, transaction } from './personal-library.mjs';
import { documentFormatVersion } from './personal-document.mjs';
import { validatePersonalDocument } from './personal-document-schema.mjs';
import { journalId, validJournalDate } from './journal.mjs';
import { validateImage } from './note-files.mjs';
import { locateData, lockData } from './runtime-config.mjs';

export function validatePersonalLibrary(db) {
  checkLibrary(db);
  const authority = syncAuthority(db);
  if (authority) {
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
    if (!uuid.test(authority.library_id)) throw new Error('同步资料库身份无效');
    for (const row of db.prepare('SELECT * FROM sync_create_receipts').iterate()) {
      const receipt = JSON.parse(row.receipt);
      // Legacy receipts omit entity even for non-UUID knowledge and tag IDs.
      const entityId = [undefined, 'knowledge', 'knowledgeTag', 'work'].includes(receipt.entity) ? catalogId : uuid;
      if (receipt.libraryId !== row.library_id || receipt.opId !== row.op_id || receipt.hash !== row.payload_hash ||
          !uuid.test(row.op_id) || typeof receipt.knowledgeId !== 'string' || !entityId.test(receipt.knowledgeId) || !/^[a-f0-9]{64}$/.test(row.payload_hash) ||
          (receipt.status === 'committed' ? !/^[a-f0-9]{64}$/.test(receipt.revision) : receipt.status !== 'rejected')) {
        throw new Error('同步回执格式无效');
      }
    }
  }
  const requireEmpty = (sql, message) => {
    if (db.prepare(sql).get()) throw new Error(message);
  };
  requireEmpty(`
    SELECT id FROM knowledge WHERE NOT EXISTS (SELECT 1 FROM documents WHERE knowledge_id = knowledge.id)
    UNION ALL SELECT id FROM topics WHERE NOT EXISTS (SELECT 1 FROM documents
      WHERE topic_id = topics.id AND article_id IS NULL)
    UNION ALL SELECT id FROM article_blocks WHERE kind = 'markdown' AND NOT EXISTS (
      SELECT 1 FROM documents WHERE topic_id = article_blocks.topic_id AND article_id = article_blocks.article_id
        AND block_id = article_blocks.id)
  `, '资料条目缺少正文');
  requireEmpty(`
    SELECT documents.id FROM documents JOIN article_blocks
      ON documents.topic_id = article_blocks.topic_id AND documents.article_id = article_blocks.article_id
      AND documents.block_id = article_blocks.id WHERE article_blocks.kind <> 'markdown'
  `, '引用块包含独立正文');
  requireEmpty(`
    SELECT id FROM works WHERE NOT EXISTS (SELECT 1 FROM relation_targets WHERE work_id = works.id AND id = 'work:' || works.id)
    UNION ALL SELECT id FROM knowledge WHERE NOT EXISTS (
      SELECT 1 FROM relation_targets WHERE knowledge_id = knowledge.id AND id = 'knowledge:' || knowledge.id)
    UNION ALL SELECT id FROM documents WHERE work_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM relation_targets WHERE note_id = documents.id AND id = 'work-note:' || documents.work_id)
    UNION ALL SELECT relation_targets.id FROM relation_targets JOIN documents ON note_id = documents.id
      WHERE documents.work_id IS NULL
  `, '关联目标与资料条目不一致');
  const tags = new Map(db.prepare('SELECT id, parent_id FROM tags').all().map(row => [row.id, row.parent_id]));
  for (const initial of tags.keys()) {
    const seen = new Set();
    for (let id = initial; id !== null; id = tags.get(id)) {
      if (seen.has(id) || !tags.has(id)) throw new Error('标签层级不一致');
      seen.add(id);
    }
  }
  const libraryVersion = db.prepare('PRAGMA user_version').get().user_version;
  const links = db.prepare('SELECT name, image_id FROM document_images WHERE document_id = ?');
  for (const row of db.prepare('SELECT id, format_version, body, revision FROM documents').iterate()) {
    if (row.format_version < 1 || row.format_version > Math.min(libraryVersion, documentFormatVersion) || !/^[a-f0-9]{64}$/.test(row.revision)) throw new Error('正文版本不兼容');
    const aliases = new Map(links.all(row.id).map(link => [link.name, link.image_id]));
    const { attachments: used } = validatePersonalDocument(JSON.parse(row.body), name => aliases.get(name));
    if (used.size !== aliases.size) throw new Error('正文附件引用与授权不一致');
  }
  if (libraryVersion >= 4) {
    const journalTags = new Map(db.prepare('SELECT id, parent_id FROM journal_tags').all().map(row => [row.id, row.parent_id]));
    for (const initial of journalTags.keys()) {
      const seen = new Set();
      for (let id = initial; id !== null; id = journalTags.get(id)) {
        if (seen.has(id) || !journalTags.has(id)) throw new Error('手记标签层级不一致');
        seen.add(id);
      }
    }
    const journalLinks = db.prepare('SELECT name, image_id FROM journal_images WHERE entry_id = ?');
    for (const row of db.prepare('SELECT id, date, revision, body FROM journal').iterate()) {
      if (!journalId.test(row.id) || !validJournalDate(row.date) || !/^[a-f0-9]{64}$/.test(row.revision)) {
        throw new Error('手记元数据无效');
      }
      const aliases = new Map(journalLinks.all(row.id).map(link => [link.name, link.image_id]));
      const { attachments } = validatePersonalDocument(JSON.parse(row.body), name => aliases.get(name));
      if (attachments.size !== aliases.size) throw new Error('手记正文附件引用与授权不一致');
    }
  }
  for (const { id, mime, bytes } of db.prepare('SELECT id, mime, bytes FROM images').iterate()) {
    if (id !== createHash('sha256').update(bytes).digest('hex')) throw new Error('图片散列校验失败');
    validateImage(Buffer.from(bytes), mime);
  }
}

export async function savePersonalBackup({ data, mode, destination }) {
  const db = openLibrarySnapshot(join(resolve(data), 'chronicle.sqlite'), mode);
  const output = resolve(destination);
  let created = false;
  try {
    const authority = syncAuthority(db);
    await backupLibrary(db, output, mode, validatePersonalLibrary);
    created = true;
    if (authority) {
      const saved = await openLibrary(output, { mode });
      try { await enableSyncAuthority(saved, { library: authority.library_id, paused: true }); }
      finally { saved.close(); }
    }
  } catch (error) {
    if (created) await rm(output, { force: true });
    throw error;
  } finally {
    db.close();
  }
}

async function exists(file) {
  try { await access(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function restorePersonalBackup({ data, mode, source, previous }) {
  const { canonical, identity } = await locateData({ data: resolve(data) });
  const guard = await lockData(identity);
  let staging;
  try {
    const target = join(canonical, 'chronicle.sqlite');
    const hasTarget = await exists(target);
    if (!hasTarget && (await readdir(canonical)).length) throw new Error('恢复目标必须为空目录或现有 SQLite 库');
    if (hasTarget && !previous) throw new Error('恢复现有库前必须指定独立的备份文件');
    staging = await mkdtemp(join(canonical, '.restore-'));
    const candidate = join(staging, 'chronicle.sqlite');
    const migrationBackup = join(staging, 'pre-migration.sqlite');
    let currentAuthority;
    const snapshot = openLibrarySnapshot(resolve(source), mode);
    try {
      await backupLibrary(snapshot, candidate, mode, validatePersonalLibrary);
    } finally {
      snapshot.close();
    }
    if (hasTarget) {
      const current = await openLibrary(target, { mode });
      try {
        currentAuthority = syncAuthority(current);
        await backupLibrary(current, resolve(previous), mode, validatePersonalLibrary);
      } finally {
        current.close();
      }
      for (const suffix of ['-wal', '-shm', '-journal']) {
        if (await exists(target + suffix)) throw new Error('资料库仍存在运行日志，请确认旧实例已完全停止');
      }
    }
    if (mode === 'formal') {
      const restored = await openLibrary(candidate, { mode });
      try {
        const savedAuthority = syncAuthority(restored);
        if (currentAuthority && savedAuthority && currentAuthority.library_id !== savedAuthority.library_id) {
          throw new Error('备份属于不同的同步资料库');
        }
        const authority = currentAuthority ?? savedAuthority;
        if (authority) await enableSyncAuthority(restored, {
          library: authority.library_id, paused: true, backupPath: migrationBackup, validate: validatePersonalLibrary,
        });
      } finally { restored.close(); }
    }
    await rename(candidate, target);
  } finally {
    try {
      if (staging) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          await rm(join(staging, 'chronicle.sqlite' + suffix), { force: true });
          await rm(join(staging, 'pre-migration.sqlite' + suffix), { force: true });
        }
        await rmdir(staging);
      }
    } finally {
      await new Promise((done, reject) => guard.close(error => error ? reject(error) : done()));
    }
  }
}

export async function resumeSyncWrites(data, libraryId) {
  const { canonical, identity } = await locateData({ data: resolve(data) });
  const guard = await lockData(identity);
  try {
    const db = await openLibrary(join(canonical, 'chronicle.sqlite'), { mode: 'formal' });
    try {
      if (syncAuthority(db)?.library_id !== libraryId) throw new Error('同步资料库身份不匹配');
      validatePersonalLibrary(db);
      transaction(db, () => db.exec('UPDATE sync_authority SET write_paused = 0'));
    } finally { db.close(); }
  } finally { await new Promise((done, reject) => guard.close(error => error ? reject(error) : done())); }
}
