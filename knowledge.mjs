import { topicIndex, topicImpact } from './topics.mjs';
import { saveAnnotations } from './spacetime.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NoteError } from './note-files.mjs';
import { checkDocument, renderPersonalDocument } from './personal-document-schema.mjs';
import { documentMarkdownExport } from './personal-document.mjs';
import { knowledgeDocument } from './personal-store.mjs';
import { exportNoteContent, imageLimit, noteLimit, sendStandaloneExport } from './note-storage.mjs';

const plainText = node => node.textBetween(0, node.content.size, '\n',
  child => ['hardBreak', 'softBreak'].includes(child.type.name) ? ' ' : '');
const excerpt = text => Array.from(text.trim().replace(/[^\S\n]+/g, ' ').replace(/\n+/g, '\n')).slice(0, 120).join('');

const kinds = new Set(['knowledge', 'work', 'work-note']);
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const key = ({ type, id }) => `${type}:${id}`;
const fail = (status, message) => { throw new NoteError(status, message); };
export const knowledgeMetadataVersion = (note, keys) => createHash('sha256')
  .update(JSON.stringify([note.title, note.tagIds, keys.sort(), ...(note.annotations ? [note.annotations] : [])])).digest('hex');

function descendants(tags, id) {
  const result = new Set([id]);
  for (const parent of result) {
    for (const tag of tags) if (tag.parentId === parent) result.add(tag.id);
  }
  return result;
}

function tagPaths(tags) {
  const byId = new Map(tags.map(tag => [tag.id, tag]));
  return new Map(tags.map(tag => {
    const names = [tag.name];
    for (let parent = byId.get(tag.parentId); parent; parent = byId.get(parent.parentId)) names.unshift(parent.name);
    return [tag.id, names.join(' / ').toLowerCase()];
  }));
}

function countTags(state) {
  const byId = new Map(state.tags.map(tag => [tag.id, tag.parentId]));
  const counts = new Map();
  const direct = new Map();
  for (const note of state.notes) {
    const ancestors = new Set();
    for (const id of note.tagIds) {
      direct.set(id, (direct.get(id) ?? 0) + 1);
      for (let tag = id; tag && !ancestors.has(tag); tag = byId.get(tag)) ancestors.add(tag);
    }
    for (const id of ancestors) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return state.tags.map(tag => ({ ...tag, count: counts.get(tag.id) ?? 0, directCount: direct.get(tag.id) ?? 0 }));
}

export function createKnowledgeService({ store, readWorks, readJson, readBody, send, queueWrite, readTopics }) {
  const read = store.readKnowledge;
  function structuredContent(note) {
    const saved = store.readStructuredDocument(knowledgeDocument(note.id));
    if (!saved) throw new Error('知识条目缺少正文');
    return saved.document;
  }
  function targets(state, works) {
    return new Map([
      ...state.notes.map(note => ({ type: 'knowledge', id: note.id, title: note.title })),
      ...works.flatMap(work => {
        const entry = { type: 'work', id: work.id, title: work.title };
        return work.hasNote ? [entry, { ...entry, type: 'work-note' }] : [entry];
      }),
    ].map(item => [key(item), item]));
  }
  function describeTargets(state, entries, query = '', limit = Infinity) {
    const notes = new Map(state.notes.map(note => [note.id, note]));
    const results = [];
    for (const entry of entries) {
      if (results.length >= limit) break;
      const titleMatches = entry.title.toLowerCase().includes(query);
      if (entry.type !== 'knowledge' || (entry.title && titleMatches)) {
        if (titleMatches) results.push(entry);
        continue;
      }
      const text = plainText(checkDocument(structuredContent(notes.get(entry.id))));
      if (titleMatches || text.toLowerCase().includes(query)) {
        results.push({ ...entry, excerpt: excerpt(text) });
      }
    }
    return results;
  }
  function related(state, catalogue, target) {
    return state.relations.flatMap(pair => {
      if (!pair.includes(target)) return [];
      const item = catalogue.get(pair.find(item => item !== target));
      return item ? [item] : [];
    });
  }
  function requireEntry(id) {
    return store.readEntry(id) ?? fail(404, '找不到该条目');
  }

  function applyMetadata(previous, note, input) {
    if (!input || typeof input.title !== 'string' || input.title.length > 180 || !Array.isArray(input.tagIds) ||
        !Array.isArray(input.related)) fail(400, '标题、标签或关联无效，请刷新后重试');
    const version = previous ? knowledgeMetadataVersion(previous.note, previous.links) : null;
    if (input.version !== version) fail(409, '知识元数据已变更，请复制草稿，重新打开后核对');
    const tagIds = [...new Set(input.tagIds)];
    if (!tagIds.every(id => typeof id === 'string' && store.hasTag(id))) fail(400, '标签无效，请刷新后重试');
    const links = new Set(previous?.links.filter(target => !target.startsWith('work:')));
    for (const item of input.related) {
      if (!kinds.has(item?.type) || typeof item.id !== 'string' || !idPattern.test(item.id) ||
          key(item) === knowledgeDocument(note.id)) fail(400, '存在无效的关联目标');
      if (item.type !== 'work' && !links.has(key(item))) fail(400, '只能新增作品关联');
      if (item.type === 'work' && !store.hasWork(item.id)) fail(400, '存在无效的关联目标');
      links.add(key(item));
    }
    if (Object.hasOwn(input, 'annotations')) note.annotations = saveAnnotations(input.annotations);
    Object.assign(note, { title: input.title.trim(), tagIds, updatedAt: new Date().toISOString() });
    return [...links];
  }

  async function list(response, url, state, topics = []) {
    const catalogue = targets(state, await readWorks());
    const tag = url.searchParams.get('tag');
    const selected = tag && tag !== 'untagged' ? descendants(state.tags, tag) : null;
    const relatedTo = url.searchParams.get('related');
    const query = url.searchParams.get('q')?.trim().toLowerCase();
    const paths = query ? tagPaths(state.tags) : null;
    let notes = state.notes;
    const topic = url.searchParams.get('topic');
    const collection = url.searchParams.get('collection') || (topic === 'unfiled' ? 'unfiled' : '');
    const topicScope = topic && topic !== 'unfiled' ? topics.find(entry => entry.id === topic) : null;
    if (topic || collection) {
      const index = topicIndex(topics, notes);
      if (topic && topic !== 'unfiled') notes = notes.filter(note => index.byTopic.get(topic)?.has(note.id));
      if (collection) notes = notes.filter(note => index.memberships.has(note.id) === (collection === 'filed'));
    }
    if (tag === 'untagged') notes = notes.filter(note => !note.tagIds.length);
    if (selected) notes = notes.filter(note => note.tagIds.some(id => selected.has(id)));
    if (relatedTo) {
      const ids = new Set(related(state, catalogue, relatedTo).filter(item => item.type === 'knowledge').map(item => item.id));
      notes = notes.filter(note => ids.has(note.id));
    }
    const results = [];
    for (const note of notes) {
      const text = plainText(checkDocument(structuredContent(note)));
      if (query && !note.title.toLowerCase().includes(query) && !text.toLowerCase().includes(query) &&
          !note.tagIds.some(id => paths.get(id)?.includes(query))) continue;
      results.push({ ...note, excerpt: excerpt(text) });
    }
    results.reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const target = catalogue.get(relatedTo);
    const [relatedTarget] = target ? describeTargets(state, [target]) : [];
    return send(response, 200, { notes: results, tags: countTags(topic || collection ? { ...state, notes: results } : state), relatedTarget, topicTitle: topicScope?.title });
  }
  async function tagRequest(request, response, id) {
    const input = request.method === 'DELETE' ? {} : await readJson(request, 8192);
    const result = await queueWrite(() => store.atomic(() => {
      const existing = id ? store.requireTag(id) : null;
      if (request.method === 'DELETE') {
        const names = new Set(store.childTags(existing.parentId).filter(tag => tag.id !== id).map(tag => tag.name));
        for (const child of store.childTags(id)) {
          if (names.has(child.name)) fail(409, `提升「${child.name}」会造成同级重名，请先重命名或移动标签`);
          names.add(child.name);
        }
        store.writeTag(id, { before: existing, after: null }, new Date().toISOString());
        return { deleted: true, parentId: existing.parentId };
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '标签内容无效');
      const name = Object.hasOwn(input, 'name') ? (typeof input.name === 'string' ? input.name.trim() : '') : existing?.name;
      const parentId = Object.hasOwn(input, 'parentId') ? input.parentId : existing?.parentId ?? null;
      if (!name || name.length > 100) fail(400, '请输入 1 至 100 个字符的标签名');
      const seen = new Set([id]);
      for (let parent = parentId; parent !== null;) {
        if (seen.has(parent)) fail(400, '标签不能移到自身或下级标签');
        seen.add(parent);
        parent = store.requireTag(parent).parentId;
      }
      if (store.childTags(parentId).some(tag => tag.id !== id && tag.name === name)) fail(409, '同级已有同名标签');
      const tag = { id: id ?? randomUUID(), name, parentId };
      if (!existing || existing.name !== name || existing.parentId !== parentId) store.writeTag(tag.id, { after: tag });
      return tag;
    }));
    return send(response, id ? 200 : 201, result);
  }
  async function handle(request, response, url) {
    const { method } = request;
    const path = url.pathname;
    if (path === '/api/knowledge' && method === 'GET') {
      const collection = url.searchParams.get('collection');
      if (collection && !['filed', 'unfiled'].includes(collection)) fail(400, '收录状态无效');
      const [state, topics] = url.searchParams.get('topic') || collection ?
        await queueWrite(() => Promise.all([read(), readTopics()])) : [await read(), []];
      return list(response, url, state, topics);
    }
    if (path === '/api/knowledge/tags' && method === 'GET') return send(response, 200, { tags: countTags(store.tagCountsInput()) });
    if (path === '/api/knowledge/targets' && method === 'GET') {
      const type = url.searchParams.get('type');
      const state = type === 'work' ? { notes: [] } : await read();
      const catalogue = targets(state, await readWorks());
      const query = url.searchParams.get('q')?.trim().toLowerCase();
      const limit = type ? 40 : Infinity;
      const entries = type ? [...catalogue.values()].filter(item => item.type === type) : catalogue.values();
      return send(response, 200, describeTargets(state, entries, query, limit));
    }
    const workLink = /^\/api\/knowledge\/works\/([a-zA-Z0-9_-]{1,100})(?:\/([a-z0-9-]{36}))?$/.exec(path);
    if (workLink) {
      const [, workId, noteId] = workLink;
      const reading = !noteId && method === 'GET';
      if (reading || (noteId && ['PUT', 'DELETE'].includes(method))) {
        const notes = reading ? store.linkedKnowledge(workId) :
          await queueWrite(() => store.setWorkLink(workId, noteId, method === 'PUT'));
        return send(response, 200, { related: describeTargets({ notes }, notes) });
      }
    }
    const tag = /^\/api\/knowledge\/tags(?:\/([a-z0-9-]+))?$/.exec(path);
    if (tag && ((!tag[1] && method === 'POST') || (tag[1] && ['PUT', 'DELETE'].includes(method)))) {
      return tagRequest(request, response, tag[1]);
    }
    const membership = /^\/api\/knowledge\/([a-z0-9-]{36})\/topics$/.exec(path);
    if (membership && method === 'GET') {
      if (!store.hasKnowledge(membership[1])) fail(404, '找不到该条目');
      const references = store.references(membership[1]);
      return send(response, 200, { references, impact: topicImpact(references) });
    }
    const match = /^\/api\/knowledge\/([a-z0-9-]{36})(?:\/(assets|document|export\.md|export\.zip|export\.html|export\.pdf|metadata)(?:\/([a-z0-9.-]+))?)?$/.exec(path);
    if (!match) fail(404, '找不到知识库接口');
    const [, id, suffix, name] = match;
    if (name && suffix !== 'assets') fail(404, '找不到知识库接口');
    const noteUrl = `/api/knowledge/${id}`;
    const richBody = note => {
      const document = structuredContent(note);
      return { document, html: renderPersonalDocument(document, name => noteUrl + '/assets/' + name) };
    };
    function detail({ note, links }) {
      const entries = links.map(store.relatedEntry);
      return { ...note, ...richBody(note), metadataVersion: knowledgeMetadataVersion(note, links),
        related: describeTargets({ notes: entries }, entries) };
    }
    if (method === 'GET' && (!suffix || suffix === 'document')) {
      return send(response, 200, detail(requireEntry(id)));
    }
    if (method === 'GET' && suffix === 'assets' && name) {
      const { bytes, type } = store.loadImage(knowledgeDocument(id), name);
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, no-store' });
      return response.end(bytes);
    }
    if (method === 'DELETE' && suffix === 'assets' && name) {
      await queueWrite(() => store.discardDraftImage(knowledgeDocument(id), name));
      return send(response, 200, { discarded: true });
    }
    if (method === 'POST' && suffix === 'assets' && !name) {
      const bytes = await readBody(request, imageLimit);
      const asset = await queueWrite(() => store.uploadDocumentImage(knowledgeDocument(id), bytes, request.headers['content-type']));
      return send(response, 201, asset);
    }
    if (method === 'GET' && ['export.html', 'export.pdf'].includes(suffix)) {
      const note = requireEntry(id).note;
      return await sendStandaloneExport(response, store, note.title || '无标题知识',
        [{ owner: knowledgeDocument(id), document: structuredContent(note) }], suffix.slice(7));
    }
    if (method === 'GET' && !name && ['export.md', 'export.zip'].includes(suffix)) {
      const note = requireEntry(id).note;
      const zip = suffix.endsWith('.zip');
      const bytes = await exportNoteContent(documentMarkdownExport(structuredContent(note)), asset => store.loadImage(knowledgeDocument(id), asset, false), zip);
      response.writeHead(200, { 'Content-Type': zip ? 'application/zip' : 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="knowledge.${zip ? 'zip' : 'md'}"; filename*=UTF-8''${encodeURIComponent('知识条目')}.${zip ? 'zip' : 'md'}` });
      return response.end(bytes);
    }
    if (method === 'PUT' && (!suffix || suffix === 'document')) {
      const input = await readJson(request, noteLimit * 6 + 512 * 1024);
      const source = input?.document;
      if (source?.type !== 'doc') fail(400, '正文格式无效');
      if (Buffer.byteLength(JSON.stringify(source)) > noteLimit) fail(413, '知识正文不能超过 512 KB');
      let node;
      try { node = checkDocument(source); }
      catch { fail(400, '正文格式无效'); }
      let image = false;
      node.descendants(child => { if (child.type.name === 'image' && child.attrs.attachmentId) image = true; });
      if (!plainText(node).trim() && !image) fail(400, '请填写正文');
      const entry = await queueWrite(() => store.atomic(() => {
        const previous = store.readEntry(id);
        if (input.revision !== (previous?.note.revision ?? null)) fail(409, '知识已变更，请重新打开后核对');
        const now = new Date().toISOString();
        const note = { id, title: '', tagIds: [], createdAt: now, ...previous?.note,
          revision: randomBytes(32).toString('hex'), updatedAt: now };
        const links = input.metadata === undefined ? previous?.links ?? [] : applyMetadata(previous, note, input.metadata);
        store.saveEntry(previous, note, links, source);
        return detail({ note, links });
      }));
      return send(response, 200, entry);
    }
    if (method === 'PUT' && suffix === 'metadata' && !name) {
      const input = await readJson(request, 512 * 1024);
      const saved = await queueWrite(() => store.atomic(() => {
        const previous = requireEntry(id);
        const note = { ...previous.note };
        const links = applyMetadata(previous, note, input);
        store.saveEntry(previous, note, links);
        return note;
      }));
      return send(response, 200, saved);
    }
    if (method === 'DELETE' && !suffix) {
      await queueWrite(() => store.atomic(() => {
        const { note, links } = requireEntry(id);
        if (url.searchParams.get('revision') !== note.revision ||
            url.searchParams.get('metadataVersion') !== knowledgeMetadataVersion(note, links)) {
          fail(409, '知识已变更，请重新打开核对后再删除');
        }
        if (url.searchParams.get('topicImpact') !== topicImpact(store.references(id)).version) {
          fail(409, '专题引用已变更，请重新确认删除影响');
        }
        store.removeKnowledge(id);
      }));
      return send(response, 200, { deleted: true });
    }
    fail(404, '找不到知识库接口');
  }
  return { read, handle };
}
