import { createTopicService } from './topics.mjs';
import { projectSpacetime, validAnnotations, workAnnotations, worksVersion } from './spacetime.mjs';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { journalHandler } from './journal.mjs';
import { createKnowledgeService } from './knowledge.mjs';
import { readFile, mkdir, rm } from 'node:fs/promises';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { atomicWrite } from './atomic-write.mjs';
import { NoteError } from './note-files.mjs';
import { exportNote, exportNotes, imageLimit, noteLimit, sendMarkdownZip, sendStandaloneExport } from './note-storage.mjs';
import { openLibrary } from './personal-library.mjs';
import { markdownDocument } from './personal-document.mjs';
import { renderPersonalDocument } from './personal-document-schema.mjs';
import { personalStore, workDocument } from './personal-store.mjs';
import { join } from 'node:path';
import { atlasYears } from './atlas-sources.mjs';
import { experienceError, workTypes } from './public/experience.mjs';
import { asDirectory, configure, createWriteQueue, locateData, lockData, loopback } from './runtime-config.mjs';

const config = configure();
let paths;
try {
  paths = await locateData(config, config.initialize || config.mode === 'development' && !process.env.CHRONICLE_DATA_DIR);
} catch (error) {
  throw new Error('无法打开指定的资料目录。请核对配置或从备份恢复；全新安装需要显式初始化。', { cause: error });
}
const guard = await lockData(paths.identity);
const atlasDirectory = asDirectory(config.atlas);
const assets = new Map([
  ['/topics.mjs', ['topics.mjs', 'text/javascript']],
  ['/topics.css', ['topics.css', 'text/css']],
  ['/knowledge-reader.mjs', ['knowledge-reader.mjs', 'text/javascript']],
  ['/app-shell.mjs', ['app-shell.mjs', 'text/javascript']],
  ['/map-reference.mjs', ['map-reference.mjs', 'text/javascript']],
  ['/timeline-layout.mjs', ['timeline-layout.mjs', 'text/javascript']],
  ['/spacetime', ['spacetime.html', 'text/html']],
  ['/spacetime.mjs', ['spacetime.mjs', 'text/javascript']],
  ['/spacetime-query.mjs', ['spacetime-query.mjs', 'text/javascript']],
  ['/spacetime.css', ['spacetime.css', 'text/css']],
  ['/annotation-editor.mjs', ['annotation-editor.mjs', 'text/javascript']],
  ['/journal', ['journal.html', 'text/html']],
  ['/journal-desktop.mjs', ['journal-desktop.mjs', 'text/javascript']],
  ['/journal.css', ['journal.css', 'text/css']],
  ['/journal-ui.mjs', ['journal-ui.mjs', 'text/javascript']],
  ['/knowledge', ['knowledge.html', 'text/html']],
  ['/knowledge-list.mjs', ['knowledge-list.mjs', 'text/javascript']],
  ['/knowledge.mjs', ['knowledge.mjs', 'text/javascript']],
  ['/knowledge.css', ['knowledge.css', 'text/css']],
  ['/tag-manager.mjs', ['tag-manager.mjs', 'text/javascript']],
  ['/work-knowledge.mjs', ['work-knowledge.mjs', 'text/javascript']],
  ['/', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/notes.mjs', ['notes.mjs', 'text/javascript']],
  ['/note-dialog.mjs', ['note-dialog.mjs', 'text/javascript']],
  ['/batch-notes.mjs', ['batch-notes.mjs', 'text/javascript']],
  ['/notes.css', ['notes.css', 'text/css']],
  ['/diagrams.mjs', ['diagrams.mjs', 'text/javascript']],
  ['/vendor/mermaid.min.js', ['../node_modules/mermaid/dist/mermaid.min.js', 'text/javascript']],
  ['/chronology.mjs', ['chronology.mjs', 'text/javascript']],
  ['/experience.mjs', ['experience.mjs', 'text/javascript']],
  ['/atlas', ['atlas/index.html', 'text/html']],
  ['/atlas/atlas.mjs', ['atlas/atlas.mjs', 'text/javascript']],
  ['/atlas/years.mjs', ['atlas/years.mjs', 'text/javascript']],
  ['/atlas/place-api.mjs', ['atlas/place-api.mjs', 'text/javascript']],
  ['/atlas/event-data.mjs', ['atlas/event-data.mjs', 'text/javascript']],
  ['/atlas/events.mjs', ['atlas/events.mjs', 'text/javascript']],
  ['/atlas/events.json', ['atlas/events.json', 'application/json']],
  ['/atlas/events-wikidata.json', ['atlas/events-wikidata.json', 'application/json']],
  ['/atlas/events-noaa.json', ['atlas/events-noaa.json', 'application/json']],
  ['/atlas/events-milestones.json', ['atlas/events-milestones.json', 'application/json']],
  ['/atlas/events-regional.json', ['atlas/events-regional.json', 'application/json']],
  ['/atlas/places.mjs', ['atlas/places.mjs', 'text/javascript']],
  ['/atlas/data.mjs', ['atlas/data.mjs', 'text/javascript']],
  ['/atlas/comparison.mjs', ['atlas/comparison.mjs', 'text/javascript']],
  ['/atlas/data/historical-basemaps-LICENSE.txt', ['../atlas-data/historical-basemaps-LICENSE.txt', 'text/plain']],
  ['/atlas/geography.mjs', ['atlas/geography.mjs', 'text/javascript']],
  ['/atlas/northern-song-places.json', ['atlas/northern-song-places.json', 'application/json']],
  ['/atlas/atlas.css', ['atlas/atlas.css', 'text/css']],
]);
for (const name of ['maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl-shared.mjs', 'maplibre-gl.css']) {
  assets.set(`/atlas/vendor/${name}`, [`../node_modules/maplibre-gl/dist/${name}`,
    name.endsWith('.css') ? 'text/css' : 'text/javascript']);
}
for (const name of ['manifest.json', 'chronology.json', 'land.geojson', 'lakes.geojson', 'rivers.geojson', 'geography-50.json', 'geography-10.json', 'mountains.json', 'places.json', 'comparison.json', 'comparison--2000.geojson',
  'comparison--500.geojson', 'comparison-1200.geojson', ...atlasYears.map(year => `year-${year}.geojson`)]) {
  assets.set(`/atlas/data/${name}`, [`../atlas-data/${name}`, 'application/json']);
}
const writes = createWriteQueue();
const queueWrite = writes.enqueue;

async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  // Leaving early lets the HTTP handler send a useful error before the socket closes.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new NoteError(413, '上传内容超过大小限制');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request, limit) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new NoteError(415, '需要 JSON 格式');
  }
  const body = await readBody(request, limit);
  try { return JSON.parse(body); } catch {
    throw new NoteError(400, 'JSON 格式无效');
  }
}

function workError(work) {
  if (!work || typeof work.id !== 'string' || !work.id) return '作品 ID 无效';
  if (typeof work.title !== 'string' || !work.title.trim()) return '请输入作品名称';
  if (!workTypes.includes(work.type)) return '请选择有效的作品类型';
  if (!['未开始', '进行中', '已完成', '已放弃'].includes(work.status)) return '请选择有效的作品状态';
  for (const [key, label] of Object.entries({ region: '地区', period: '时期', basis: '依据',
    rating: '评分', synopsis: '简介', notes: '备注', links: '链接' })) {
    if (work[key] !== undefined && typeof work[key] !== 'string') return label + '必须是文本';
  }
  if (!validAnnotations(work.segments, { legacyWork: true })) return '请检查年代、地点坐标或重复的标注 ID';
  return work.experience === undefined ? '' : experienceError(work.experience);
}

const workVersion = work => worksVersion([work]);
const editorEntry = work => ({ version: workVersion(work), work: { ...work, segments: workAnnotations(work) } });

async function handleWork(request, response, id) {
  const method = request.method;
  if (method === 'GET') {
    const work = store.readWork(id);
    if (!work) throw new NoteError(404, '找不到作品');
    return send(response, 200, { ...editorEntry(work), impact: { ...store.deleteImpact(id), hasNote: Boolean(work.hasNote) } });
  }
  let work;
  if (method !== 'DELETE') {
    const input = await readJson(request, 2_000_000);
    const error = workError(input);
    if (error) throw new NoteError(400, error);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.id) || (id && input.id !== id)) {
      throw new NoteError(400, '作品 ID 无效或与地址不一致');
    }
    id = input.id;
    const { hasNote, ...metadata } = input;
    work = { ...metadata, segments: workAnnotations(metadata) };
  }
  const saved = await queueWrite(() => store.changeWork(id, method, work, request.headers['if-match'], workVersion));
  return send(response, method === 'POST' ? 201 : 200, saved ? editorEntry(saved) : { deleted: true });
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

let db;
let store;
let lan;
let lanConsole;
let syncConsole;
try {
  if (paths.newDirectory) await mkdir(paths.canonical);
  db = await openLibrary(join(paths.canonical, 'chronicle.sqlite'), { mode: config.mode, initialize: paths.newDirectory });
  store = personalStore(db);
  if (paths.newDirectory && config.mode === 'demo') {
    const works = JSON.parse(await readFile(new URL('./fixtures.json', import.meta.url), 'utf8'));
    store.writeWorks(works, false);
  }
  if (process.env.CHRONICLE_LAN_CONFIG) {
    if (config.mode !== 'formal') throw new Error('LAN 同步需要正式库模式');
    const sync = await import('./sync/server.mjs');
    syncConsole = sync.syncConsole;
    lan = await sync.startConfiguredSync(process.env.CHRONICLE_LAN_CONFIG, {
      db, store, queueWrite, file: join(paths.canonical, 'chronicle.sqlite'),
    });
  }
} catch (error) {
  db?.close();
  guard.close();
  throw new Error('资料库无法验证。请核对运行模式和 SQLite 资料目录，或从备份恢复。', { cause: error });
}
const { readWorks, writeWorks } = store;
const allowedOrigins = new Set();
const token = randomBytes(32).toString('hex');
let stopping = false;
let address;
const journal = journalHandler({ db, store, readBody, readJson, queueWrite, send });
const knowledge = createKnowledgeService({ store, readWorks, readJson, readBody, send, queueWrite });
const topics = createTopicService({ store, readWorks, readKnowledge: knowledge.read, readJson, readBody, send, queueWrite });
async function handleNote(request, response, id, suffix, name) {
  const findWork = () => {
    const work = store.readWork(id);
    if (!work) throw new NoteError(404, '找不到作品');
    return work;
  };
  const readRichNote = () => {
    const saved = store.readStructuredDocument(workDocument(id));
    if (!saved) return { document: { type: 'doc', content: [{ type: 'paragraph' }] }, revision: null, html: '' };
    return { ...saved, html: renderPersonalDocument(saved.document, name => '/api/works/' + id + '/note/assets/' + name) };
  };
  if (name && suffix !== 'assets') throw new NoteError(404, '找不到笔记接口');
  if (request.method === 'GET') {
    const work = findWork();
    if (!suffix || suffix === 'document') {
      const note = readRichNote();
      if (note.revision) response.setHeader('ETag', '"' + note.revision + '"');
      return send(response, 200, note);
    }
    if (['export.html', 'export.pdf'].includes(suffix)) {
      const owner = workDocument(id);
      const saved = store.readStructuredDocument(owner);
      if (!saved) throw new NoteError(404, '请先保存笔记');
      return await sendStandaloneExport(response, store, work.title, [{ owner, document: saved.document }], suffix.slice(7));
    }
    if (suffix === 'assets' && name) {
      const { bytes, type } = await store.loadImage(workDocument(id), name);
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, no-store' });
      return response.end(bytes);
    }
    if (!name && (suffix === 'export.md' || suffix === 'export.zip')) {
      const zip = suffix.endsWith('.zip');
      const bytes = await exportNote(store, work, zip);
      response.writeHead(200, {
        'Content-Type': zip ? 'application/zip' : 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="note.${zip ? 'zip' : 'md'}"`,
        'Cache-Control': 'no-store',
      });
      return response.end(bytes);
    }
  }
  if (request.method === 'PUT' && (!suffix || suffix === 'document')) {
    const note = await readJson(request, noteLimit * 6 + 4096);
    const content = note?.document;
    if (content?.type !== 'doc' || (note.revision !== null &&
        (typeof note.revision !== 'string' || !/^[a-f0-9]{64}$/.test(note.revision)))) {
      throw new NoteError(400, '笔记内容或版本无效');
    }
    if (Buffer.byteLength(JSON.stringify(content)) > noteLimit) throw new NoteError(413, '笔记不能超过 512 KB');
    const saved = await queueWrite(async () => {
      findWork();
      store.saveWorkNote(id, content, note.revision);
      return { ...readRichNote(), hasNote: true };
    });
    return send(response, 200, saved);
  }
  if (request.method === 'POST' && suffix === 'assets' && !name) {
    const bytes = await readBody(request, imageLimit);
    const image = await queueWrite(async () => {
      findWork();
      return store.uploadDocumentImage(workDocument(id), bytes, request.headers['content-type']);
    });
    return send(response, 201, image);
  }
  if (request.method === 'DELETE' && suffix === 'assets' && name) {
    await queueWrite(() => store.discardDraftImage(workDocument(id), name));
    return send(response, 200, { discarded: true });
  }
  if (request.method === 'DELETE' && !suffix) {
    await queueWrite(async () => {
      findWork();
      const expected = /^"([a-f0-9]{64})"$/.exec(request.headers['if-match'])?.[1];
      store.deleteWorkNote(id, expected);
    });
    return send(response, 200, { deleted: true });
  }
  throw new NoteError(404, '找不到笔记接口');
}

let editorBundle;
const server = createServer(async (request, response) => {
  try {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (!allowedOrigins.has(`http://${request.headers.host}`)) return send(response, 403, { error: '仅允许本机访问' });
    if (request.url === '/_chronicle/instance' && paths.state && !request.headers.origin &&
        request.headers['sec-fetch-site'] !== 'cross-site') {
      const challenge = request.headers['x-chronicle-challenge'];
      if (request.method === 'GET' && /^[a-f0-9]{64}$/.test(challenge ?? '')) {
        const instance = { app: 'Chronicle', mode: config.mode, identity: paths.identity, pid: process.pid, address };
        const proof = createHmac('sha256', token).update(challenge + JSON.stringify(instance)).digest('hex');
        return send(response, 200, { instance, proof });
      }
      if (request.method === 'POST' && request.headers.authorization === `Bearer ${token}`) {
        send(response, 200, { stopping: true });
        return void stop();
      }
    }
    if (stopping) return send(response, 503, { error: 'Chronicle 正在停止' });
    if (request.method !== 'GET' && (request.headers['sec-fetch-site'] === 'cross-site' ||
        (request.headers.origin && !allowedOrigins.has(request.headers.origin)))) {
      return send(response, 403, { error: '请从 Chronicle 本机页面保存' });
    }
    if (request.method === 'GET' && /^\/api\/atlas\/places\/(meta|detail|search|viewport)(?:\?|$)/.test(request.url)) {
      const { handlePlaceQuery } = await import('./atlas-place-index.mjs');
      const [code, result] = await handlePlaceQuery(new URL(request.url, 'http://localhost'), atlasDirectory);
      return send(response, code, result);
    }
    if (request.method === 'GET' && /^\/api\/atlas\/events(?:\?|$)/.test(request.url)) {
      const value = new URL(request.url, 'http://localhost').searchParams.get('year');
      const year = Number(value);
      if (!/^-?\d+$/.test(value ?? '') || !Number.isInteger(year) || year < -3399 || year > 2024) {
        return send(response, 400, { error: '无效的事件时间轴年份' });
      }
      const { readCatalogueYear } = await import('./atlas-event-catalog.mjs');
      return send(response, 200, await readCatalogueYear(year, new URL('events-catalog/', atlasDirectory)));
    }
    if (request.method === 'GET' && request.url === '/api/works?editor=1') {
      return send(response, 200, readWorks().map(editorEntry));
    }
    if (request.method === 'POST' && request.url === '/api/works') return await handleWork(request, response);
    const workRoute = /^\/api\/works\/([a-zA-Z0-9_-]{1,100})$/.exec(request.url);
    if (workRoute && ['GET', 'PUT', 'DELETE'].includes(request.method)) {
      return await handleWork(request, response, workRoute[1]);
    }
    const noteRoute = /^\/api\/works\/([a-zA-Z0-9_-]{1,100})\/note(?:\/(assets|document|export\.md|export\.zip|export\.html|export\.pdf)(?:\/([a-zA-Z0-9.-]+))?)?$/.exec(request.url);
    if (noteRoute) return await handleNote(request, response, ...noteRoute.slice(1));
    if (request.method === 'POST' && request.url === '/api/content/import.md') {
      const markdown = (await readBody(request, noteLimit)).toString('utf8').replace(/^\uFEFF/, '');
      let document;
      try {
        document = markdownDocument(markdown);
      } catch (error) {
        throw new NoteError(400, '无法导入 Markdown：' + error.message);
      }
      return send(response, 200, { document });
    }
    if (request.method === 'GET' && request.url === '/api/content/export-options') {
      return send(response, 200, {
        works: store.readWorks().filter(work => work.hasNote)
          .map(work => ({ key: workDocument(work.id), title: work.title })),
        knowledge: store.readKnowledge().notes.map(note => ({ key: 'knowledge:' + note.id, title: note.title })),
        topics: store.readTopics().filter(topic => topic.articles.length).map(topic => ({
          id: topic.id, title: topic.title,
          articles: topic.articles.map(article => ({ key: 'article:' + topic.id + ':' + article.id, title: article.title })),
        })),
      });
    }
    if (request.url === '/api/content/export.zip') {
      if (request.method === 'POST') {
        const { selection } = (await readJson(request, 128 * 1024)) ?? {};
        if (!Array.isArray(selection) || !selection.length || selection.length > 500 ||
            new Set(selection).size !== selection.length || selection.some(key => typeof key !== 'string')) {
          throw new NoteError(400, '请选择 1 至 500 个不同的导出条目');
        }
        return sendMarkdownZip(response, store, selection);
      }
    }
    if (request.url === '/api/notes/export.zip' && request.method === 'POST') {
      const { ids } = (await readJson(request, 2_000_000)) ?? {};
      if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string') ||
          new Set(ids).size !== ids.length) {
        throw new NoteError(400, '请选择要导出的作品');
      }
      const byId = new Map((await readWorks()).map(work => [work.id, work]));
      const works = ids.map(id => byId.get(id));
      if (works.some(work => !work?.hasNote)) {
        throw new NoteError(409, '部分作品的笔记已不可用，请刷新作品库后重试');
      }
      const zip = await exportNotes(store, works);
      response.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="chronicle-notes.zip"',
        'Cache-Control': 'no-store',
      });
      return response.end(zip);
    }
    if (/^\/api\/topics(?:[/?]|$)/.test(request.url)) {
      return await topics.handle(request, response, new URL(request.url, 'http://localhost'));
    }
    if (/^\/api\/journal(?:[/?]|$)/.test(request.url)) {
      return await journal(request, response, new URL(request.url, 'http://localhost'));
    }
    if (/^\/api\/knowledge(?:[/?]|$)/.test(request.url)) {
      return await knowledge.handle(request, response, new URL(request.url, 'http://localhost'));
    }
    if (/^\/api\/spacetime(?:\?|$)/.test(request.url) && request.method === 'GET') {
      const params = new URL(request.url, 'http://localhost').searchParams;
      const layer = params.get('layer');
      const topicId = params.get('topic');
      const articleId = params.get('article');
      if (layer !== null && !['work', 'knowledge', 'both'].includes(layer)) {
        return send(response, 400, { error: '未知的个人时空图层' });
      }
      if (params.has('topic') && !topicId || params.has('article') && (!articleId || !topicId)) {
        return send(response, 400, { error: '无效的专题或文章范围' });
      }
      const [works, { notes, tags }, scope] = await queueWrite(async () => {
        const [works, knowledgeState] = await Promise.all([
          layer === 'knowledge' ? [] : readWorks(),
          layer === 'work' && !topicId ? { notes: [], tags: [] } : knowledge.read(),
        ]);
        return [works, knowledgeState, topicId ? await topics.scope(topicId, articleId, knowledgeState.notes) : null];
      });
      const ids = scope && new Set(scope.knowledgeIds);
      const worksInScope = scope ? works.filter(work => scope.workIds.includes(work.id)) : works;
      const notesInScope = layer === 'work' ? [] : scope ? notes.filter(note => ids.has(note.id)) : notes;
      const result = projectSpacetime(worksInScope, notesInScope, layer === 'work' ? [] : tags);
      return send(response, 200, scope ? { ...result, scope: { title: scope.title } } : result);
    }
    if (['/api/works', '/api/works?annotations=1'].includes(request.url) && request.method === 'GET') {
      const works = await readWorks();
      response.setHeader('ETag', worksVersion(works));
      const result = request.url.endsWith('?annotations=1') ?
        works.map(work => ({ ...work, segments: workAnnotations(work) })) : works;
      return send(response, 200, result);
    }
    if (request.url === '/api/works' && request.method === 'PUT') {
      const works = await readJson(request, 2_000_000);
      if (!Array.isArray(works) || works.some(workError) ||
          new Set(works.map(work => work.id)).size !== works.length) {
        return send(response, 400, { error: '作品字段、年代或 ID 无效' });
      }
      await queueWrite(async () => {
        const current = await readWorks();
        const version = request.headers['if-match'];
        const protectedLibrary = store.versionedWrites() || [...current, ...works].some(work =>
          work.segments.some(segment => segment.id || segment.place || segment.description || segment.longitude !== undefined));
        if ((version !== undefined && version !== worksVersion(current)) ||
            (version === undefined && protectedLibrary)) {
          throw new NoteError(409, '作品库已变更，请刷新后重新编辑');
        }
        const notes = new Map(current.map(work => [work.id, work.hasNote]));
        const next = works.map(work => ({ ...work, hasNote: notes.get(work.id),
          segments: version === undefined ? work.segments : workAnnotations(work) }));
        await writeWorks(next, version !== undefined);
        response.setHeader('ETag', worksVersion(next));
      });
      return send(response, 200, { saved: true });
    }
    if (request.method === 'GET') {
      const legacy = new URL(request.url, 'http://localhost');
      if (legacy.pathname === '/' && legacy.searchParams.get('page') === 'timeline' && !legacy.searchParams.has('note')) {
        const work = legacy.searchParams.get('work');
        response.writeHead(302, { Location: work ? '/spacetime?work=' + encodeURIComponent(work) : '/spacetime' });
        return response.end();
      }
    }
    if (request.method === 'GET' && request.url === '/rich-editor.js') {
      editorBundle ??= build({
        entryPoints: [fileURLToPath(new URL('./public/rich-editor.mjs', import.meta.url))],
        bundle: true, format: 'esm', minify: true, write: false,
      }).then(result => result.outputFiles[0].contents).catch(error => {
        editorBundle = undefined;
        throw error;
      });
      const bundle = await editorBundle;
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return response.end(bundle);
    }
    const shard = /^\/atlas\/data\/(geometry-\d{1,4}\.json)$/.exec(request.url);
    const asset = request.method === 'GET' && (assets.get(request.url.split('?')[0]) ??
      (shard && [`../atlas-data/${shard[1]}`, 'application/json']));
    if (!asset) return send(response, 404, { error: '页面不存在' });
    const url = asset[0].startsWith('../atlas-data/')
      ? new URL(asset[0].slice('../atlas-data/'.length), atlasDirectory)
      : new URL(`./public/${asset[0]}`, import.meta.url);
    const geography = /\/geography-(?:10|50)\.json$/.test(url.pathname);
    const acceptsGzip = request.headers['accept-encoding']?.split(',').some(encoding => {
      const [name, quality] = encoding.trim().split(/\s*;\s*/);
      return name.toLowerCase() === 'gzip' && (quality === undefined || Number(quality.slice(2)) > 0);
    });
    const compressed = geography && acceptsGzip
      ? await readFile(new URL(`${url.href}.gz`)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      })
      : null;
    const content = compressed ?? await readFile(url).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      if (asset[0] === 'atlas/events-regional.json') {
        return readFile(new URL('events-regional.json', atlasDirectory)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return JSON.stringify({ version: 'regional-not-installed', events: [] });
        });
      }
      throw new NoteError(404, '资源尚未准备');
    });
    response.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8`,
      ...(geography ? { Vary: 'Accept-Encoding' } : {}),
      ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
    });
    response.end(content);
  } catch (error) {
    if (error instanceof NoteError) return send(response, error.status, { error: error.message });
    console.error(error);
    send(response, 500, { error: '无法读取或保存本地资料库' });
  }
});

let stateWritten = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    lanConsole?.close();
    await lan?.close();
    await new Promise(resolve => server.close(resolve));
    await writes.idle();
    db.close();
    if (stateWritten) await rm(paths.state, { force: true });
  } catch (error) {
    console.error('关闭 Chronicle 时出现错误', error);
    process.exitCode = 1;
  } finally {
    guard.close();
  }
}

server.listen({ host: loopback, port: config.port, exclusive: true });
try { await once(server, 'listening'); }
catch (error) {
  await stop();
  throw new Error(`Chronicle 端口 ${config.port} 不可用，未切换到其他端口。`, { cause: error });
}
address = `http://${loopback}:${server.address().port}`;
allowedOrigins.add(address);
allowedOrigins.add(`http://localhost:${server.address().port}`);
if (paths.state) {
  await mkdir(config.logs, { recursive: true });
  if (config.mode === 'formal') {
    await atomicWrite(new URL('installation.json', asDirectory(config.logs)), JSON.stringify({ initialized: true }));
  }
  await atomicWrite(pathToFileURL(paths.state), JSON.stringify({ address, pid: process.pid, token }));
  stateWritten = true;
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
console.log(`Chronicle · ${address}`);
if (lan) lanConsole = syncConsole(lan, () => void stop());
