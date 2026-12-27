import { randomBytes, randomUUID } from 'node:crypto';
import { NoteError } from './note-files.mjs';
import { checkDocument, renderPersonalDocument, validatePersonalDocument } from './personal-document-schema.mjs';
import { transaction } from './personal-library.mjs';
import { imageLimit, noteLimit } from './note-storage.mjs';

export const journalId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (status, message) => { throw new NoteError(status, message); };
export function validJournalDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return false;
  const parsed = new Date(date);
  return !isNaN(parsed) && parsed.toISOString().slice(0, 10) === date;
}

const excerpt = text => text.replace(/\s+/g, ' ').match(/^.{0,120}/u)[0];
export function journalStore(db) {
  const version = db.prepare('SELECT revision,created_at FROM journal WHERE id=?');
  const row = db.prepare('SELECT * FROM journal WHERE id = ?');
  const tagIds = db.prepare('SELECT tag_id FROM journal_entry_tags WHERE entry_id = ? ORDER BY position');
  const links = db.prepare('SELECT name, image_id FROM journal_images WHERE entry_id = ?');
  const draftLink = db.prepare('SELECT image_id FROM draft_images WHERE owner_key = ? AND name = ? AND expires_at > ?');
  const tag = db.prepare('SELECT * FROM journal_tags WHERE id = ?');
  const owner = id => 'journal:' + id;
  const read = entry => ({
    id: entry.id, title: entry.title, date: entry.date, revision: entry.revision,
    createdAt: entry.created_at, updatedAt: entry.updated_at, document: JSON.parse(entry.body),
    tagIds: tagIds.all(entry.id).map(link => link.tag_id),
    assets: Object.fromEntries(links.all(entry.id).map(link => [link.name, link.image_id])),
  });
  function get(id) {
    const entry = row.get(id);
    return entry ? read(entry) : null;
  }
  const body = db.prepare('SELECT body FROM journal WHERE id=?');
  const textOf = id => checkDocument(JSON.parse(body.get(id).body)).textContent;
  function list({ offset = 0, limit = 40, q = '', tag: selected = '', anchor } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 40) {
      fail(400, '随记分页范围无效');
    }
    const tags = db.prepare(`WITH RECURSIVE paths(id,parentId,name,path,depth) AS (
      SELECT id,parent_id,name,name,0 FROM journal_tags WHERE parent_id IS NULL
      UNION ALL SELECT t.id,t.parent_id,t.name,p.path || ' / ' || t.name,p.depth+1
        FROM journal_tags t JOIN paths p ON t.parent_id=p.id
    ), ancestors(child,parent) AS (
      SELECT id,id FROM journal_tags
      UNION SELECT a.child,t.parent_id FROM ancestors a JOIN journal_tags t ON t.id=a.parent
        WHERE t.parent_id IS NOT NULL
    ), counts AS (
      SELECT a.parent AS id,count(DISTINCT j.entry_id) AS count,sum(j.tag_id=a.parent) AS directCount
      FROM journal_entry_tags j JOIN ancestors a ON j.tag_id=a.child GROUP BY a.parent
    )
    SELECT p.*,coalesce(c.count,0) AS count,coalesce(c.directCount,0) AS directCount
      FROM paths p LEFT JOIN counts c ON c.id=p.id`).all();
    const index = new Map(tags.map(t => [t.id, t]));
    if (selected && selected !== 'untagged' && !index.has(selected)) selected = '';
    const args = [];
    let where = '';
    if (selected === 'untagged') {
      where = 'WHERE NOT EXISTS (SELECT 1 FROM journal_entry_tags WHERE entry_id=j.id)';
    } else if (selected) {
      const descendants = tags.filter(t => {
        for (let item = t; item; item = index.get(item.parentId)) if (item.id === selected) return true;
        return false;
      });
      where = 'WHERE j.id IN (SELECT entry_id FROM journal_entry_tags WHERE tag_id IN (SELECT value FROM json_each(?)))';
      args.push(JSON.stringify(descendants.map(t => t.id)));
    }
    const needle = q.trim().toLowerCase();
    const excerpts = new Map();
    if (needle) {
      // Preserve rich-text textContent and Unicode matching across the entire filtered set.
      const matchingTags = tags.filter(t => t.path.toLowerCase().includes(needle)).map(t => t.id);
      const tagged = new Set(matchingTags.length ? db.prepare(
        'SELECT DISTINCT entry_id FROM journal_entry_tags WHERE tag_id IN (SELECT value FROM json_each(?))'
      ).all(JSON.stringify(matchingTags)).map(row => row.entry_id) : []);
      const ids = [];
      for (const item of db.prepare('SELECT j.id,j.title FROM journal j ' + where + ' ORDER BY date DESC,id').iterate(...args)) {
        if (!item.title.toLowerCase().includes(needle) && !tagged.has(item.id)) {
          const text = textOf(item.id);
          if (!text.toLowerCase().includes(needle)) continue;
          if (ids.length >= offset && ids.length < offset + limit) excerpts.set(item.id, excerpt(text));
        }
        ids.push(item.id);
      }
      where = 'WHERE j.id IN (SELECT value FROM json_each(?))';
      args.splice(0, args.length, JSON.stringify(ids));
    }
    const total = db.prepare('SELECT count(*) n FROM journal j ' + where).get(...args).n;
    const notes = db.prepare(`SELECT j.id,j.date,j.title FROM journal j ${where}
      ORDER BY date DESC,id LIMIT ? OFFSET ?`).all(...args, limit, offset);
    const byId = new Map(notes.map(item => {
      item.text = excerpts.get(item.id) ?? excerpt(textOf(item.id));
      item.tagIds = [];
      return [item.id, item];
    }));
    const links = db.prepare(`SELECT entry_id,tag_id FROM journal_entry_tags
      WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id,position`);
    for (const link of links.all(JSON.stringify([...byId.keys()]))) byId.get(link.entry_id).tagIds.push(link.tag_id);
    const includesAnchor = anchor ? Boolean(db.prepare('SELECT 1 FROM journal j ' + where +
      (where ? ' AND' : ' WHERE') + ' j.id=?').get(...args, anchor)) : undefined;
    return { notes, tags, total, includesAnchor };
  }
  function conflict(id, revision) {
    return (version.get(id)?.revision ?? null) !== revision;
  }
  function write(id, input, revision, at, manifest = null) {
    const existing = version.get(id);
    if (typeof input.title !== 'string' || input.title.length > 180 || !validJournalDate(input.date) ||
        !Array.isArray(input.tagIds) || input.tagIds.length > 128 ||
        new Set(input.tagIds).size !== input.tagIds.length ||
        input.tagIds.some(id => typeof id !== 'string' || !tag.get(id))) fail(400, '标题、日期或手记标签无效');
    const saved = new Map(links.all(id).map(link => [link.name, link.image_id]));
    const resolve = name => manifest ? manifest.get(name) : saved.get(name) ?? draftLink.get(owner(id), name, Date.now())?.image_id;
    const { root, attachments } = validatePersonalDocument(input.document, resolve);
    db.prepare(`
      INSERT INTO journal VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, date = excluded.date, updated_at = excluded.updated_at,
        revision = excluded.revision, body = excluded.body
    `).run(id, input.title.trim(), input.date, existing?.created_at ?? at, at, revision, JSON.stringify(root.toJSON()));
    db.prepare('DELETE FROM journal_entry_tags WHERE entry_id = ?').run(id);
    const addTag = db.prepare('INSERT INTO journal_entry_tags VALUES (?, ?, ?)');
    input.tagIds.forEach((tagId, index) => addTag.run(id, tagId, index));
    db.prepare('DELETE FROM journal_images WHERE entry_id = ?').run(id);
    const addImage = db.prepare('INSERT INTO journal_images VALUES (?, ?, ?)');
    const consume = db.prepare('DELETE FROM draft_images WHERE owner_key = ? AND name = ? AND image_id = ?');
    for (const name of attachments) {
      const hash = resolve(name);
      addImage.run(id, name, hash);
      if (!manifest) consume.run(owner(id), name, hash);
    }
    return get(id);
  }
  function remove(id) {
    if (!db.prepare('DELETE FROM journal WHERE id = ?').run(id).changes) fail(404, '找不到手记');
  }
  function changeTag(id, input, creating = false) {
    const existing = id ? tag.get(id) : null;
    if (creating && existing) fail(409, '手记标签已存在');
    if (id && !existing && !creating) fail(404, '找不到手记标签');
    if (input === null) {
      const duplicate = db.prepare(`SELECT 1 FROM journal_tags child JOIN journal_tags sibling
        ON sibling.parent_id IS ? AND sibling.name = child.name AND sibling.id <> ?
        WHERE child.parent_id = ?`).get(existing.parent_id, id, id);
      if (duplicate) fail(409, '提升子标签会造成同级重名');
      db.prepare('UPDATE journal_tags SET parent_id = ? WHERE parent_id = ?').run(existing.parent_id, id);
      db.prepare('UPDATE journal SET revision = lower(hex(randomblob(32))), updated_at = ? WHERE id IN (SELECT entry_id FROM journal_entry_tags WHERE tag_id = ?)')
        .run(new Date().toISOString(), id);
      if (existing.parent_id) {
        db.prepare(`DELETE FROM journal_entry_tags WHERE tag_id = ? AND entry_id IN
          (SELECT entry_id FROM journal_entry_tags WHERE tag_id = ?)`).run(id, existing.parent_id);
        db.prepare('UPDATE journal_entry_tags SET tag_id = ? WHERE tag_id = ?').run(existing.parent_id, id);
      }
      db.prepare('DELETE FROM journal_tags WHERE id = ?').run(id);
      return { deleted: true, parentId: existing.parent_id };
    }
    const name = Object.hasOwn(input, 'name') ? input.name?.trim?.() : existing?.name;
    const parentId = Object.hasOwn(input, 'parentId') ? input.parentId : existing?.parent_id ?? null;
    if (!name || name.length > 100 || (parentId !== null && (typeof parentId !== 'string' || !tag.get(parentId)))) fail(400, '手记标签名称或上级无效');
    for (let parent = parentId; parent; parent = tag.get(parent).parent_id) {
      if (parent === id) fail(409, '不能将标签移到自身或下级');
    }
    if (db.prepare('SELECT 1 FROM journal_tags WHERE parent_id IS ? AND name = ? AND id <> ?').get(parentId, name, id ?? '')) {
      fail(409, '同级标签已存在');
    }
    id ??= randomUUID();
    db.prepare('INSERT INTO journal_tags VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name')
      .run(id, parentId, name);
    return { id, name, parentId };
  }
  function image(id, name) {
    return db.prepare(`SELECT mime, bytes FROM images WHERE id = (
      SELECT image_id FROM journal_images WHERE entry_id = ? AND name = ?
      UNION ALL SELECT image_id FROM draft_images WHERE owner_key = ? AND name = ? AND expires_at > ? LIMIT 1
    )`).get(id, name, owner(id), name, Date.now());
  }
  return { get, list, write, remove, conflict, tag: id => tag.get(id), hasTag: id => Boolean(tag.get(id)), changeTag, image, owner };
}

export function journalHandler({ db, store, readBody, readJson, queueWrite, send }) {
  const journal = journalStore(db);
  const detail = entry => ({ ...entry, html: renderPersonalDocument(entry.document,
    name => '/api/journal/' + entry.id + '/assets/' + name) });
  return async (req, res, url) => {
    const path = url.pathname.slice('/api/journal'.length);
    const method = req.method;
    if (path === '/stamp' && method === 'GET') return send(res, 200, { stamp: store.listStamp() });
    if (!path && method === 'GET') {
      const params = url.searchParams;
      const page = journal.list({ offset: Number(params.get('offset') ?? 0), limit: Number(params.get('limit') ?? 40),
        q: params.get('q') ?? '', tag: params.get('tag'), anchor: params.get('anchor') });
      return send(res, 200, { ...page, stamp: store.listStamp() });
    }
    const tag = /^\/tags(?:\/([a-f0-9-]+))?$/.exec(path);
    if (tag && (tag[1] ? ['PUT', 'DELETE'].includes(method) : method === 'POST')) {
      const input = method === 'DELETE' ? null : await readJson(req, 8192);
      return queueWrite(() => send(res, 200, transaction(db, () => journal.changeTag(tag[1], input))));
    }
    const match = /^\/([a-f0-9-]+)(?:\/(assets)(?:\/([a-z0-9.-]+))?)?$/.exec(path);
    if (!match || !journalId.test(match[1])) fail(404, '找不到手记接口');
    const [, id, assets, name] = match;
    if (assets) {
      if (name && method === 'GET') {
        const image = journal.image(id, name);
        if (!image) fail(404, '找不到手记图片');
        res.writeHead(200, { 'Content-Type': image.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(image.bytes);
      }
      if (!name && method === 'POST') {
        const bytes = await readBody(req, imageLimit);
        return queueWrite(() => send(res, 201, store.uploadDocumentImage(journal.owner(id), bytes, req.headers['content-type'])));
      }
      if (name && method === 'DELETE') return queueWrite(() => {
        store.discardDraftImage(journal.owner(id), name);
        return send(res, 200, {});
      });
    } else {
      if (method === 'GET') {
        const entry = journal.get(id);
        if (!entry) fail(404, '找不到手记');
        return send(res, 200, detail(entry));
      }
      if (method === 'PUT' || method === 'DELETE') {
        const input = await readJson(req, noteLimit);
        return queueWrite(() => {
          const before = store.listStamp();
          const result = transaction(db, () => {
            if (journal.conflict(id, input.revision)) fail(409, '手记已变更，请重新打开后核对');
            if (method === 'DELETE') {
              journal.remove(id);
              return { deleted: true };
            }
            const entry = journal.write(id, input, randomBytes(32).toString('hex'), new Date().toISOString());
            const text = checkDocument(entry.document).textContent;
            return { ...detail(entry), text: excerpt(text), bodyMatches: typeof input.query === 'string' &&
              text.toLowerCase().includes(input.query.trim().toLowerCase()) };
          });
          return send(res, 200, { ...result, before, stamp: store.listStamp() });
        });
      }
    }
    fail(404, '找不到手记接口');
  };
}
