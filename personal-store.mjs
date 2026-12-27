import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NoteError, validateImage } from './note-files.mjs';
import { documentFormatVersion } from './personal-document.mjs';
import { validatePersonalDocument } from './personal-document-schema.mjs';
import { collectUnreferencedImages, stageImage, syncDocumentImages, transaction } from './personal-library.mjs';

const imageAlias = /^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/;
const leaseDuration = 24 * 60 * 60 * 1000;
const parse = row => JSON.parse(row.metadata);
export const workDocument = id => 'work-note:' + id;
export const knowledgeDocument = id => 'knowledge:' + id;
export const overviewDocument = id => 'topic:' + id;
export const blockDocument = (topic, article, block) => ['block', topic, article, block].join(':');

export function personalStore(db) {
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const mutate = operation => transaction(db, () => {
    const result = operation();
    collectUnreferencedImages(db, Date.now(), false);
    return result;
  });

  function image(owner, name, draft = false) {
    if (!imageAlias.test(name)) return null;
    const committed = get('SELECT image_id FROM document_images WHERE document_id = ? AND name = ?', owner, name);
    return committed?.image_id ?? (draft
      ? get('SELECT image_id FROM draft_images WHERE owner_key = ? AND name = ? AND expires_at > ?', owner, name, Date.now())?.image_id
      : null);
  }

  function upload(owner, bytes, type) {
    const extension = validateImage(bytes, type);
    const name = randomUUID() + '.' + extension;
    stageImage(db, { owner, name, mime: type, bytes, expiresAt: Date.now() + leaseDuration });
    return 'assets/' + name;
  }

  function uploadDocumentImage(owner, bytes, type) {
    const path = upload(owner, bytes, type);
    const name = path.slice('assets/'.length);
    return { path, name, attachmentId: image(owner, name, true) };
  }

  function discardDraftImage(owner, name) {
    if (!imageAlias.test(name)) throw new NoteError(404, '找不到图片草稿');
    mutate(() => run('DELETE FROM draft_images WHERE owner_key = ? AND name = ?', owner, name));
  }

  function loadImage(owner, name, draft = true) {
    const id = image(owner, name, draft);
    const row = id && get('SELECT bytes, mime FROM images WHERE id = ?', id);
    if (!row) throw new NoteError(404, '找不到图片');
    return { bytes: Buffer.from(row.bytes), type: row.mime };
  }

  function readStructuredDocument(id) {
    const row = get('SELECT body, revision, format_version FROM documents WHERE id = ?', id);
    if (!row) return null;
    if (row.format_version !== documentFormatVersion) throw new Error('正文格式版本无法读取');
    return { revision: row.revision, document: JSON.parse(row.body) };
  }

  function writeDocument(id, owners, source, revision = randomBytes(32).toString('hex')) {
    const resolve = name => image(id, name, true);
    let body, attachments;
    try {
      const validated = validatePersonalDocument(source, resolve);
      attachments = validated.attachments;
      body = validated.root.toJSON();
    } catch (cause) {
      throw new NoteError(400, '正文无法保存：' + cause.message);
    }
    run(`
      INSERT INTO documents (id, knowledge_id, work_id, topic_id, article_id, block_id, revision, format_version, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, format_version = excluded.format_version, body = excluded.body
    `, id, owners.knowledge ?? null, owners.work ?? null, owners.topic ?? null,
    owners.article ?? null, owners.block ?? null, revision, documentFormatVersion, JSON.stringify(body));
    syncDocumentImages(db, id, attachments);
    return revision;
  }

  function readWorks() {
    return all(`
      SELECT works.metadata, documents.id AS note FROM works
      LEFT JOIN documents ON documents.work_id = works.id ORDER BY works.position
    `).map(row => {
      const work = parse(row);
      if (row.note) work.hasNote = true;
      return work;
    });
  }

  function readWork(id) {
    const row = get(`SELECT works.metadata, documents.id AS note FROM works
      LEFT JOIN documents ON documents.work_id = works.id WHERE works.id=?`, id);
    if (!row) return null;
    const work = parse(row);
    if (row.note) work.hasNote = true;
    return work;
  }

  function deleteImpact(id) {
    const args = ['work:' + id, workDocument(id)];
    return {
      revision: workVersion(id),
      relations: get('SELECT count(*) AS n FROM relations WHERE first IN (?,?) OR second IN (?,?)',
        ...args, ...args).n,
      topics: get('SELECT count(*) AS n FROM topic_works WHERE work_id=?', id).n,
    };
  }

  function changeWork(id, method, work, expected, versionOf) {
    return transaction(db, () => {
      const current = readWork(id);
      if (method === 'POST') {
        if (current) throw new NoteError(409, '作品 ID 已存在');
        insertWork(work);
      } else {
        if (!current) throw new NoteError(404, '作品已删除，请刷新页面');
        const deleting = method === 'DELETE';
        const version = deleting ? '"' + workVersion(id) + '"' : versionOf(current);
        if (!expected || expected !== version) throw new NoteError(409,
          deleting ? '作品、笔记或关联已变更，请重新核对后删除' : '这部作品已变更，请刷新后核对再保存');
        if (deleting) {
          removeWork(id);
          collectUnreferencedImages(db, Date.now(), false);
        } else {
          run('UPDATE works SET metadata=? WHERE id=?', JSON.stringify(work), id);
        }
      }
      run('UPDATE library SET versioned_writes=1 WHERE singleton=1');
      return method === 'DELETE' ? null : readWork(id);
    });
  }

  function insertWork(work) {
    run('INSERT INTO works SELECT ?,coalesce(max(position),-1)+1,? FROM works', work.id, JSON.stringify(work));
    run('INSERT INTO relation_targets VALUES (?,NULL,?,NULL)', 'work:' + work.id, work.id);
  }

  function removeWork(id) {
    run('DELETE FROM draft_images WHERE owner_key=?', workDocument(id));
    run('DELETE FROM works WHERE id=?', id);
  }

  function writeWorks(works, versioned) {
    mutate(() => {
      const ids = new Set(works.map(work => work.id));
      for (const { id } of all('SELECT id FROM works')) {
        if (!ids.has(id)) removeWork(id);
      }
      run('UPDATE works SET position = -position - 1');
      for (const [position, { hasNote, ...work }] of works.entries()) {
        run(`INSERT INTO works VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET position = excluded.position, metadata = excluded.metadata`,
        work.id, position, JSON.stringify(work));
        run('INSERT OR IGNORE INTO relation_targets VALUES (?, NULL, ?, NULL)', 'work:' + work.id, work.id);
      }
      run('UPDATE library SET versioned_writes = ? WHERE singleton = 1', Number(versioned));
    });
  }

  function saveWorkNote(id, source, expected) {
    return mutate(() => {
      const owner = workDocument(id);
      const current = get('SELECT revision FROM documents WHERE id = ?', owner)?.revision ?? null;
      if (current !== expected) throw new NoteError(409, '笔记已在其他页面更新，请重新打开笔记核对');
      const revision = writeDocument(owner, { work: id }, source);
      run('INSERT OR IGNORE INTO relation_targets VALUES (?, NULL, NULL, ?)', owner, owner);
      return revision;
    });
  }

  function deleteWorkNote(id) {
    return mutate(() => {
      const owner = workDocument(id);
      run('DELETE FROM draft_images WHERE owner_key = ?', owner);
      return run('DELETE FROM documents WHERE id = ?', owner).changes > 0;
    });
  }

  // Hash the stored metadata bytes, not a reserialization of legacy fields on Android.
  function workVersion(id) {
    const work = get('SELECT metadata FROM works WHERE id=?', id);
    if (!work) return null;
    const key = 'work:' + id, owner = workDocument(id);
    const hash = value => createHash('sha256').update(value).digest('hex');
    const revision = get('SELECT revision FROM documents WHERE work_id=?', id)?.revision ?? null;
    const pairs = all('SELECT first,second FROM relations WHERE first IN (?,?) OR second IN (?,?) ORDER BY first,second',
      key, owner, key, owner).map(row => [row.first, row.second]);
    const topics = all('SELECT topic_id FROM topic_works WHERE work_id=? ORDER BY topic_id', id).map(row => row.topic_id);
    return hash(JSON.stringify([hash(work.metadata), revision, pairs, topics]));
  }

  function writeSyncWork({ entityId: id, action, payload }, revision, staged) {
    if (!db.isTransaction) throw new Error('Work write requires an authority transaction');
    const key = 'work:' + id, owner = workDocument(id);
    const { patch, targets, noteAction, document, images } = payload;
    if (action === 'delete') removeWork(id);
    else if (noteAction === 'delete') {
      run('DELETE FROM draft_images WHERE owner_key=?', owner);
      run('DELETE FROM documents WHERE id=?', owner);
    }
    if (action !== 'delete') {
      if (action === 'create') {
        insertWork({ id, segments: [], ...patch });
      } else if (Object.keys(patch).length) {
        const current = parse(get('SELECT metadata FROM works WHERE id=?', id));
        run('UPDATE works SET metadata=? WHERE id=?', JSON.stringify({ ...current, ...patch }), id);
      }
      if (noteAction === 'save') {
        writeSyncDocument(owner, { work: id }, document, images, revision, staged);
        run('INSERT OR IGNORE INTO relation_targets VALUES (?,NULL,NULL,?)', owner, owner);
      }
      if (targets) {
        const wanted = new Set(targets.map(knowledgeDocument));
        for (const { first } of all("SELECT first FROM relations WHERE second=? AND first LIKE 'knowledge:%'", key)) {
          if (!wanted.delete(first)) run('DELETE FROM relations WHERE first=? AND second=?', first, key);
        }
        for (const first of wanted) run('INSERT INTO relations VALUES (?,?)', first, key);
      }
    }
    run('UPDATE library SET versioned_writes=1 WHERE singleton=1');
    collectUnreferencedImages(db, Date.now(), false);
  }

  function linkedKnowledge(workId) {
    if (!get('SELECT 1 FROM works WHERE id=?', workId)) throw new NoteError(404, '找不到作品');
    // Relation keys are sorted, so knowledge always precedes work.
    return all(`SELECT k.id, k.metadata FROM relations r
      JOIN relation_targets t ON t.id=r.first JOIN knowledge k ON k.id=t.knowledge_id
      WHERE r.second=? ORDER BY r.first`, 'work:' + workId)
      .map(row => ({ type: 'knowledge', id: row.id, title: parse(row).title }));
  }

  function setWorkLink(workId, noteId, linked) {
    return transaction(db, () => {
      const note = knowledgeDocument(noteId), work = 'work:' + workId;
      if (!get('SELECT 1 FROM relation_targets WHERE id=?', note) ||
          !get('SELECT 1 FROM relation_targets WHERE id=?', work)) {
        throw new NoteError(404, '作品或知识已不存在');
      }
      if (linked) run('INSERT OR IGNORE INTO relations VALUES (?,?)', note, work);
      else run('DELETE FROM relations WHERE first=? AND second=?', note, work);
      return linkedKnowledge(workId);
    });
  }

  function readTags() {
    return all('SELECT id, name, parent_id AS parentId FROM tags ORDER BY rowid');
  }

  function tagAssignments() {
    const tagIds = new Map();
    for (const row of all('SELECT knowledge_id, tag_id FROM knowledge_tags ORDER BY knowledge_id, position')) {
      if (!tagIds.has(row.knowledge_id)) tagIds.set(row.knowledge_id, []);
      tagIds.get(row.knowledge_id).push(row.tag_id);
    }
    return tagIds;
  }

  // Page and search projections never fetch document bodies. The caller resolves excerpts
  // only after filtering and pagination. No persistent index or schema migration.
  const instance = randomUUID();
  function listStamp() {
    const row = get('SELECT total_changes() AS changes, data_version AS version FROM pragma_data_version');
    return instance + '-' + row.version + '-' + row.changes;
  }

  function listCounts(tags, where = '', args = []) {
    const counts = all(`WITH RECURSIVE ancestors(child,parent) AS (
      SELECT id,id FROM tags
      UNION SELECT a.child,t.parent_id FROM ancestors a JOIN tags t ON t.id=a.parent WHERE t.parent_id IS NOT NULL
    )
    SELECT a.parent AS id, count(DISTINCT kt.knowledge_id) AS count,
      sum(kt.tag_id=a.parent) AS directCount
    FROM knowledge_tags kt JOIN ancestors a ON a.child=kt.tag_id
    ${where ? 'WHERE kt.knowledge_id IN (SELECT k.id FROM knowledge k ' + where + ')' : ''}
    GROUP BY a.parent`, ...args);
    const byId = new Map(counts.map(row => [row.id, row]));
    return tags.map(tag => ({ ...tag, count: 0, directCount: 0, ...byId.get(tag.id) }));
  }

  function knowledgePage({ tags, tag, descendants, related, topic, collection, offset, limit, search, anchor }) {
    const filters = [], args = [];
    if (tag === 'untagged') filters.push('NOT EXISTS (SELECT 1 FROM knowledge_tags WHERE knowledge_id=k.id)');
    else if (tag) {
      filters.push('k.id IN (SELECT knowledge_id FROM knowledge_tags WHERE tag_id IN (SELECT value FROM json_each(?)))');
      args.push(JSON.stringify([...descendants]));
    }
    if (related) {
      filters.push(`k.id IN (SELECT t.knowledge_id FROM relation_targets t WHERE t.id IN
        (SELECT first FROM relations WHERE second=? UNION ALL SELECT second FROM relations WHERE first=?))`);
      args.push(related, related);
    }
    if (topic) {
      filters.push('EXISTS (SELECT 1 FROM article_blocks WHERE knowledge_id=k.id AND topic_id=?)');
      args.push(topic);
    }
    if (collection) filters.push((collection === 'unfiled' ? 'NOT ' : '') +
      'EXISTS (SELECT 1 FROM article_blocks WHERE knowledge_id=k.id)');
    let where = filters.length ? 'WHERE ' + filters.join(' AND ') : '';
    if (search) {
      const matches = [];
      const candidates = db.prepare(`SELECT k.id,json_extract(k.metadata,'$.title') AS title FROM knowledge k ${where}`);
      for (const item of candidates.iterate(...args)) if (search(item)) matches.push(item.id);
      where = 'WHERE k.id IN (SELECT value FROM json_each(?))';
      args.splice(0, args.length, JSON.stringify(matches));
    }
    const total = get('SELECT count(*) AS n FROM knowledge k ' + where, ...args).n;
    const notes = all(`SELECT k.id,json_extract(k.metadata,'$.title') AS title,
      json_extract(k.metadata,'$.createdAt') AS createdAt FROM knowledge k ${where}
      ORDER BY createdAt DESC,k.rowid DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
    const assignments = all(`SELECT knowledge_id,tag_id FROM knowledge_tags
      WHERE knowledge_id IN (SELECT value FROM json_each(?)) ORDER BY knowledge_id,position`,
    JSON.stringify(notes.map(note => note.id)));
    const byId = new Map(notes.map(note => [note.id, note.tagIds = []]));
    for (const row of assignments) byId.get(row.knowledge_id).push(row.tag_id);
    const includesAnchor = anchor ? Boolean(get('SELECT 1 FROM knowledge k ' + where +
      (where ? ' AND' : ' WHERE') + ' k.id=?', ...args, anchor)) : undefined;
    return { notes, total, includesAnchor, tags: topic || collection ? listCounts(tags, where, args) : listCounts(tags),
      topicTitle: topic ? get("SELECT json_extract(metadata,'$.title') AS title FROM topics WHERE id=?", topic)?.title : undefined };
  }

  function relatedLabel(target) {
    if (!target || !get('SELECT 1 FROM relation_targets WHERE id=?', target)) return;
    return relatedEntry(target);
  }

  function readKnowledge() {
    const tags = readTags();
    const tagIds = tagAssignments();
    const notes = all(`
      SELECT knowledge.id, knowledge.metadata, documents.revision FROM knowledge
      LEFT JOIN documents ON documents.knowledge_id = knowledge.id ORDER BY knowledge.rowid
    `).map(row => {
      if (!row.revision) throw new Error('知识条目缺少正文');
      return { ...parse(row), id: row.id, revision: row.revision, tagIds: tagIds.get(row.id) ?? [] };
    });
    const relations = all('SELECT first, second FROM relations').map(row => [row.first, row.second]);
    return { notes, tags, relations };
  }

  function insertKnowledge(id, metadata, tags) {
    run('INSERT INTO knowledge VALUES (?,?)', id, JSON.stringify(metadata));
    run('INSERT INTO relation_targets VALUES (?,?,NULL,NULL)', knowledgeDocument(id), id);
    tags.forEach((tag, position) => run('INSERT INTO knowledge_tags VALUES (?,?,?)', id, tag, position));
  }

  // Synthetic fixtures only. A supplied state seeds one new entry. Omit it to replace only its body.
  function writeKnowledge(state, { id, source, revision }) {
    mutate(() => {
      if (state) {
        if (state.notes.length !== 1 || state.notes[0].id !== id) throw new Error('Expected one synthetic entry');
        const { tagIds, id: _, revision: ignored, ...metadata } = state.notes[0];
        for (const tag of state.tags) run('INSERT OR IGNORE INTO tags VALUES (?,?,?)', tag.id, tag.parentId, tag.name);
        insertKnowledge(id, metadata, tagIds);
        for (const pair of state.relations) if (pair.includes(knowledgeDocument(id))) {
          run('INSERT INTO relations VALUES (?,?)', ...pair);
        }
      }
      writeDocument(knowledgeDocument(id), { knowledge: id }, source, revision);
    });
  }

  function readEntry(id) {
    const row = get('SELECT metadata, revision FROM knowledge k JOIN documents d ON d.knowledge_id=k.id WHERE k.id=?', id);
    if (!row) return null;
    const owner = knowledgeDocument(id);
    const links = all('SELECT first,second FROM relations WHERE first=? OR second=? ORDER BY first,second', owner, owner)
      .map(pair => pair.first === owner ? pair.second : pair.first);
    return { note: { ...parse(row), id, revision: row.revision, tagIds: assignedTags(id) }, links };
  }

  function relatedEntry(target) {
    const [type, id] = target.split(':');
    const row = type === 'knowledge' ? get('SELECT metadata FROM knowledge WHERE id=?', id) :
      get('SELECT metadata FROM works WHERE id=?', id);
    if (!row) throw new NoteError(400, '存在无效的关联目标');
    return { type, id, title: parse(row).title };
  }

  function references(id) {
    return all(`SELECT b.topic_id AS topicId,json_extract(t.metadata,'$.title') AS topicTitle,
      b.article_id AS articleId,a.title AS articleTitle,b.id AS blockId
      FROM article_blocks b JOIN topics t ON t.id=b.topic_id
      JOIN articles a ON a.topic_id=b.topic_id AND a.id=b.article_id
      WHERE b.knowledge_id=? ORDER BY t.position,a.position,b.position`, id);
  }

  function saveEntry(previous, { id, revision, tagIds, ...metadata }, links, source) {
    if (!db.isTransaction) throw new Error('Knowledge save requires a transaction');
    if (!previous) insertKnowledge(id, metadata, tagIds);
    else {
      run('UPDATE knowledge SET metadata=? WHERE id=?', JSON.stringify(metadata), id);
      if (JSON.stringify(previous.note.tagIds) !== JSON.stringify(tagIds)) replaceTags(id, tagIds);
    }
    const owner = knowledgeDocument(id);
    const old = new Set(previous?.links);
    for (const target of links) {
      if (!old.delete(target)) run('INSERT INTO relations VALUES (?,?)', owner, target);
    }
    for (const target of old) run('DELETE FROM relations WHERE first=? AND second=?', owner, target);
    if (source) {
      writeDocument(owner, { knowledge: id }, source, revision);
      collectUnreferencedImages(db, Date.now(), false);
    }
  }

  // Caller owns the authority transaction and has validated the attachment manifest.
  function insertSyncKnowledge({ knowledgeId, title, tagIds, document, images }, revision, now, staged) {
    if (!db.isTransaction) throw new Error('Sync knowledge insert requires an authority transaction');
    const owner = knowledgeDocument(knowledgeId);
    insertKnowledge(knowledgeId, { title: title.trim(), createdAt: now, updatedAt: now }, tagIds);
    for (const { name, hash, mime } of images) {
      const bytes = staged.get(hash);
      if (bytes) run('INSERT INTO images VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING', hash, mime, bytes);
      run('INSERT INTO draft_images VALUES (?, ?, ?, ?)', owner, name, hash, Date.now() + leaseDuration);
    }
    writeDocument(owner, { knowledge: knowledgeId }, document, revision);
  }

  function syncKnowledgeState(id) {
    const entry = readEntry(id);
    if (!entry) return null;
    const { id: ignored, ...note } = entry.note;
    const references = all('SELECT topic_id,article_id,id FROM article_blocks WHERE knowledge_id=? ORDER BY topic_id,article_id,id', id)
      .map(row => [row.topic_id, row.article_id, row.id]);
    return { ...note, links: entry.links, references };
  }

  function assignedTags(id) {
    return all('SELECT tag_id FROM knowledge_tags WHERE knowledge_id=? ORDER BY position', id).map(row => row.tag_id);
  }

  function replaceTags(id, tags) {
    run('DELETE FROM knowledge_tags WHERE knowledge_id=?', id);
    tags.forEach((tag, position) => run('INSERT INTO knowledge_tags VALUES (?, ?, ?)', id, tag, position));
  }

  function writeSyncDocument(owner, owners, document, images, revision, staged) {
    const aliases = new Map(images.map(image => [image.name, image.hash]));
    const { root } = validatePersonalDocument(document, name => aliases.get(name));
    run(`INSERT INTO documents (id,knowledge_id,work_id,revision,format_version,body) VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET body=excluded.body, revision=excluded.revision, format_version=excluded.format_version`,
    owner, owners.knowledge ?? null, owners.work ?? null, revision, documentFormatVersion, JSON.stringify(root.toJSON()));
    run('DELETE FROM document_images WHERE document_id=?', owner);
    for (const { name, hash, mime } of images) {
      if (staged.has(hash)) run('INSERT OR IGNORE INTO images VALUES (?,?,?)', hash, mime, staged.get(hash));
      run('INSERT INTO document_images (document_id,name,image_id) VALUES (?,?,?)', owner, name, hash);
    }
  }

  function updateSyncKnowledge({ knowledgeId: id, changes, title, tagIds, document, images }, revision, at, staged) {
    if (!db.isTransaction) throw new Error('Knowledge update requires an authority transaction');
    const metadata = parse(get('SELECT metadata FROM knowledge WHERE id=?', id));
    if (changes.includes('title')) metadata.title = title.trim();
    if (changes.includes('tagIds')) replaceTags(id, tagIds);
    if (changes.includes('document')) {
      const owner = knowledgeDocument(id);
      writeSyncDocument(owner, { knowledge: id }, document, images, revision, staged);
      collectUnreferencedImages(db, Date.now(), false);
    }
    metadata.updatedAt = at;
    run('UPDATE knowledge SET metadata=? WHERE id=?', JSON.stringify(metadata), id);
  }

  function removeKnowledge(id) {
    if (!db.isTransaction) throw new Error('Knowledge deletion requires a transaction');
    run('DELETE FROM draft_images WHERE owner_key=?', knowledgeDocument(id));
    // article_blocks.knowledge_id uses ON DELETE SET NULL, retaining position, hint and original ID.
    run('DELETE FROM knowledge WHERE id=?', id);
    collectUnreferencedImages(db, Date.now(), false);
  }

  function checkSyncTag(id, { before, after, impact }) {
    const current = get('SELECT name,parent_id FROM tags WHERE id=?', id);
    if (current ? current.name !== before?.name || current.parent_id !== before.parentId : before !== null) return false;
    const siblings = parent => all('SELECT name FROM tags WHERE parent_id IS ? AND id<>?', parent, id).map(row => row.name);
    if (after) {
      for (let parent = after.parentId; parent !== null;) {
        const row = get('SELECT parent_id FROM tags WHERE id=?', parent);
        if (!row || parent === id) return false;
        parent = row.parent_id;
      }
      return !siblings(after.parentId).includes(after.name.trim());
    }
    const children = all('SELECT id,name FROM tags WHERE parent_id=? ORDER BY id', id).map(row => [row.id, row.name]);
    const names = new Set(siblings(before.parentId));
    if (children.some(([, name]) => names.has(name))) return false;
    const affected = all('SELECT knowledge_id FROM knowledge_tags WHERE tag_id=? ORDER BY knowledge_id', id).map(row => row.knowledge_id);
    return createHash('sha256').update(JSON.stringify([children, affected])).digest('hex') === impact;
  }

  function writeTag(id, { before, after }, at) {
    if (!db.isTransaction) throw new Error('Tag change requires an authority transaction');
    if (after) {
      run('INSERT INTO tags VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name',
        id, after.parentId, after.name.trim());
      return;
    }
    run('UPDATE tags SET parent_id=? WHERE parent_id=?', before.parentId, id);
    for (const { knowledge_id: entry } of all('SELECT knowledge_id FROM knowledge_tags WHERE tag_id=?', id)) {
      replaceTags(entry, [...new Set(assignedTags(entry).flatMap(tag => tag === id ? before.parentId ?? [] : tag))]);
      run("UPDATE knowledge SET metadata=json_set(metadata,'$.updatedAt',?) WHERE id=?", at, entry);
    }
    run('DELETE FROM tags WHERE id=?', id);
  }

  function readTopics({ bodies = false, overviews = false } = {}) {
    return all('SELECT * FROM topics ORDER BY position').map(row => {
      const overview = overviews || bodies ? readStructuredDocument(overviewDocument(row.id)) : null;
      if ((overviews || bodies) && !overview) throw new Error('专题缺少简介正文');
      return {
        ...parse(row), id: row.id, overviewDocument: overview?.document,
        workIds: all('SELECT original_work_id FROM topic_works WHERE topic_id = ? ORDER BY position', row.id).map(work => work.original_work_id),
        articles: all('SELECT id, title FROM articles WHERE topic_id = ? ORDER BY position', row.id).map(article => ({
          id: article.id, title: article.title,
          blocks: all('SELECT * FROM article_blocks WHERE topic_id = ? AND article_id = ? ORDER BY position', row.id, article.id)
            .map(block => {
              if (block.kind === 'knowledge') return { id: block.id, type: block.kind, knowledgeId: block.original_knowledge_id,
                hint: block.hint, ...(block.knowledge_id === null ? { deleted: true } : {}) };
              const owner = blockDocument(row.id, article.id, block.id);
              const document = bodies ? readStructuredDocument(owner) : get('SELECT revision FROM documents WHERE id = ?', owner);
              if (!document) throw new Error('文章内容块缺少正文');
              return { id: block.id, type: block.kind, revision: document.revision,
                ...(bodies ? { document: document.document } : {}) };
            }),
        })),
      };
    });
  }

  function writeTopics(topics, changedId) {
    mutate(() => {
      const topic = topics.find(item => item.id === changedId);
      if (!topic) {
        run('DELETE FROM topics WHERE id = ?', changedId);
        return;
      }
      const { id, overviewDocument: introduction, workIds, articles, ...metadata } = topic;
      run(`INSERT INTO topics VALUES (?, COALESCE((SELECT MAX(position) + 1 FROM topics), 0), ?)
           ON CONFLICT(id) DO UPDATE SET metadata = excluded.metadata`, id, JSON.stringify(metadata));
      if (introduction !== undefined) writeDocument(overviewDocument(id), { topic: id }, introduction);
      run('DELETE FROM topic_works WHERE topic_id = ?', id);
      workIds.forEach((work, position) => run('INSERT INTO topic_works VALUES (?, ?, ?, ?)',
        id, work, get('SELECT id FROM works WHERE id = ?', work)?.id ?? null, position));
      const articleIds = new Set(articles.map(article => article.id));
      for (const row of all('SELECT id FROM articles WHERE topic_id = ?', id)) {
        if (!articleIds.has(row.id)) run('DELETE FROM articles WHERE topic_id = ? AND id = ?', id, row.id);
      }
      run('UPDATE articles SET position = -position - 1 WHERE topic_id = ?', id);
      for (const [position, article] of articles.entries()) {
        run(`INSERT INTO articles VALUES (?, ?, ?, ?)
             ON CONFLICT(topic_id, id) DO UPDATE SET position = excluded.position, title = excluded.title`,
          id, article.id, position, article.title);
        const previous = new Map(all('SELECT * FROM article_blocks WHERE topic_id = ? AND article_id = ?', id, article.id)
          .map(row => [row.id, row]));
        const byId = new Map(article.blocks.map(block => [block.id, block]));
        for (const [blockId, row] of previous) {
          if (byId.get(blockId)?.type !== row.kind) run('DELETE FROM article_blocks WHERE topic_id = ? AND article_id = ? AND id = ?', id, article.id, blockId);
        }
        run('UPDATE article_blocks SET position = -position - 1 WHERE topic_id = ? AND article_id = ?', id, article.id);
        for (const [ordinal, block] of article.blocks.entries()) {
          const original = block.knowledgeId ?? null;
          const active = original && !block.deleted && get('SELECT id FROM knowledge WHERE id = ?', original) ? original : null;
          run(`INSERT INTO article_blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(topic_id, article_id, id) DO UPDATE SET position = excluded.position,
                 original_knowledge_id = excluded.original_knowledge_id, knowledge_id = excluded.knowledge_id, hint = excluded.hint`,
            id, article.id, block.id, ordinal, block.type, original, active, block.hint ?? null);
          const source = block.document;
          if (block.type === 'markdown' && source !== undefined) {
            writeDocument(blockDocument(id, article.id, block.id), { topic: id, article: article.id, block: block.id },
              source, block.revision);
          }
        }
      }
    });
  }

  return {
    workVersion, writeSyncWork, upload, uploadDocumentImage, discardDraftImage, loadImage, readStructuredDocument, readWorks, readWork, changeWork, deleteImpact, writeWorks, saveWorkNote, deleteWorkNote, insertSyncKnowledge,
    syncKnowledgeState, updateSyncKnowledge, removeKnowledge, checkSyncTag, writeTag,
    atomic: action => transaction(db, action),
    hasTag: id => Boolean(get('SELECT 1 FROM tags WHERE id=?', id)),
    hasWork: id => Boolean(get('SELECT 1 FROM works WHERE id=?', id)),
    requireTag(id) {
      const row = typeof id === 'string' && get('SELECT id,name,parent_id AS parentId FROM tags WHERE id=?', id);
      if (!row) throw new NoteError(404, '找不到该条目');
      return row;
    },
    childTags: parent => all('SELECT id,name FROM tags WHERE parent_id IS ?', parent),
    hasKnowledge: id => Boolean(get('SELECT 1 FROM knowledge WHERE id=?', id)),
    readEntry, saveEntry, references, relatedEntry,
    readTags, listCounts, knowledgePage, relatedLabel, listStamp, assignedTags,
    linkedKnowledge, setWorkLink, readKnowledge, writeKnowledge, readTopics, writeTopics,
    versionedWrites: () => Boolean(get('SELECT versioned_writes FROM library').versioned_writes),
  };
}
