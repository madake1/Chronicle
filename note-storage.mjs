import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';
import { NoteError, referencedImages, renderNoteMarkdown } from './note-files.mjs';
import { checkDocument, escapeHtml, renderPersonalDocument } from './personal-document-schema.mjs';
import { documentMarkdownExport } from './personal-document.mjs';
import { blockDocument, knowledgeDocument, overviewDocument, workDocument } from './personal-store.mjs';

export const noteLimit = 512 * 1024;
export const imageLimit = 8 * 1024 * 1024;

export function loadNote(store, work) {
  const saved = store.readDocument(workDocument(work.id));
  if (!saved) return { content: '', revision: null, html: '' };
  return { ...saved, html: renderNoteMarkdown(saved.content, `/api/works/${work.id}/note/assets`) };
}
export async function exportNote(store, work, zip) {
  if (zip) return exportNotes(store, [work], false);
  const saved = store.readStructuredDocument(workDocument(work.id));
  if (saved === null) throw new NoteError(404, '请先保存笔记');
  return Buffer.from(documentMarkdownExport(saved.document));
}

async function addNoteFiles(content, loadAsset, add) {
  add('note.md', Buffer.from(content));
  for (const name of new Set(referencedImages(content))) {
    const { bytes } = await loadAsset(name);
    add(`assets/${name}`, bytes);
  }
}

export async function exportNoteContent(content, loadAsset, zip) {
  if (!zip) return Buffer.from(content);
  const { files, add } = archiveFiles();
  await addNoteFiles(content, loadAsset, add);
  return zipSync(files, { level: 0 });
}

function archiveFiles() {
  const files = {};
  let size = 0;
  function add(path, bytes) {
    size += bytes.length;
    if (size > 128 * 1024 * 1024) throw new NoteError(413, 'ZIP 超过 128 MB，请分批导出或减少笔记中的图片');
    files[path] = bytes;
  }
  return { files, add };
}

export async function exportNotes(store, works, group = true) {
  const { files, add } = archiveFiles();
  for (const [index, work] of works.entries()) {
    const title = work.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60).trim().replace(/\.+$/, '') || '作品';
    const prefix = group ? `${index + 1} - ${title}/` : '';
    const saved = store.readStructuredDocument(workDocument(work.id));
    if (saved === null) throw new NoteError(404, `《${work.title}》没有已保存的笔记`);
    await addNoteFiles(documentMarkdownExport(saved.document), name => store.loadImage(workDocument(work.id), name, false), (path, bytes) => add(prefix + path, bytes));
  }
  return zipSync(files, { level: 0 });
}

const standaloneStyle = `
  :root{color-scheme:light; font:16px/1.65 system-ui, "Microsoft YaHei", sans-serif; color:#20211d; background:#fff}
  body{max-width:52rem; margin:2rem auto; padding:0 1rem; overflow-wrap:anywhere}
  h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid}
  img{max-width:100%;height:auto;break-inside:avoid}
  pre{white-space:pre-wrap;padding:.8rem;background:#f1f1ed}
  code{font-family:Consolas, monospace}
  blockquote{border-left:3px solid #aaa;margin-left:0;padding-left:1rem}
  table{border-collapse:collapse;max-width:100%}
  th,td{border:1px solid #999;padding:.3rem .5rem}
  @page{size:A4;margin:16mm}
  @media print{body{max-width:none;margin:0;padding:0} tr{break-inside:avoid}}
`;

function standaloneHtml(store, title, sections) {
  let imageBytes = 0;
  const images = new Map();
  const content = sections.map(({ owner, document, heading, message }) => {
    const label = heading ? '<h2>' + escapeHtml(heading) + '</h2>' : '';
    if (!document) return label + '<p>' + escapeHtml(message) + '</p>';
    return label + renderPersonalDocument(document, name => {
      const key = owner + ':' + name;
      if (!images.has(key)) {
        const { bytes, type } = store.loadImage(owner, name, false);
        images.set(key, 'data:' + type + ';base64,' + bytes.toString('base64'));
      }
      const image = images.get(key);
      imageBytes += image.length;
      if (imageBytes > 128 * 1024 * 1024) throw new NoteError(413, 'HTML 内嵌图片超过 128 MB');
      return image;
    });
  }).join('\n');
  const escapedTitle = escapeHtml(title);
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'">' +
    '<title>' + escapedTitle + '</title><style>' + standaloneStyle + '</style>' +
    '<body><h1>' + escapedTitle + '</h1>' + content + '</body></html>';
}

const runBrowser = promisify(execFile);
let printing = false;
async function printPdf(html) {
  if (process.platform !== 'win32') throw new NoteError(503, 'PDF 导出需要 Windows 上的 Microsoft Edge');
  const paths = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map(path => join(path, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  let executable;
  for (const candidate of paths) {
    if (await access(candidate).then(() => true, () => false)) {
      executable = candidate;
      break;
    }
  }
  if (!executable) throw new NoteError(503, '找不到 Microsoft Edge，请使用 HTML 文件的浏览器打印功能');
  if (printing) throw new NoteError(429, '已有 PDF 正在生成，请稍后再试');
  printing = true;
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(), 'chronicle-print-'));
    const source = join(directory, 'document.html');
    const destination = join(directory, 'document.pdf');
    await writeFile(source, html, 'utf8');
    await runBrowser(executable, [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--no-pdf-header-footer', '--user-data-dir=' + join(directory, 'browser'),
      '--print-to-pdf=' + destination, pathToFileURL(source).href,
    ], { timeout: 45_000, windowsHide: true });
    const pdf = await readFile(destination);
    if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('无效的 PDF 文件');
    return pdf;
  } catch (cause) {
    throw new NoteError(503, '无法生成 PDF，请重试或使用 HTML 文件的浏览器打印功能', { cause });
  } finally {
    printing = false;
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
      .catch(error => console.error('无法清理 PDF 临时目录', error.code));
  }
}

export async function sendStandaloneExport(response, store, title, sections, format) {
  title ||= '无标题';
  const html = standaloneHtml(store, title, sections);
  const content = format === 'pdf' ? await printPdf(html) : html;
  const fileTitle = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100).trim() || 'chronicle';
  response.writeHead(200, {
    'Content-Type': format === 'pdf' ? 'application/pdf' : 'text/html; charset=utf-8',
    'Content-Disposition': 'attachment; filename=chronicle.' + format + "; filename*=UTF-8''" +
      encodeURIComponent(fileTitle + '.' + format),
    'Cache-Control': 'no-store',
  });
  response.end(content);
}

const markdownLimitations = 'Markdown 导出会省略下划线、文字颜色、高亮、图片显示尺寸和合并单元格布局。SQLite 备份包含完整正文和附件。';

export function exportLibraryMarkdown(store, selection) {
  const { files, add } = archiveFiles();
  const { notes, tags, relations } = store.readKnowledge();
  const works = store.readWorks();
  const topics = store.readTopics();
  const wanted = selection && new Set(selection);
  const available = new Set([
    ...notes.map(note => knowledgeDocument(note.id)),
    ...works.filter(work => work.hasNote).map(work => workDocument(work.id)),
    ...topics.flatMap(topic => topic.articles.map(article => 'article:' + topic.id + ':' + article.id)),
  ]);
  if (wanted && [...wanted].some(key => !available.has(key))) throw new NoteError(404, '部分导出条目已不存在');
  const selected = key => !wanted || wanted.has(key);
  const usedTopics = [];
  const usedKnowledge = new Set();
  const usedWorks = new Set();

  function addDocument(path, owner) {
    const saved = store.readStructuredDocument(owner);
    if (!saved) throw new NoteError(404, '导出正文不存在');
    add(path + '/note.md', Buffer.from(documentMarkdownExport(saved.document)));
    const names = new Set();
    checkDocument(saved.document).descendants(node => {
      if (node.type.name === 'image' && node.attrs.attachmentId) names.add(node.attrs.name);
    });
    for (const name of names) add(path + '/assets/' + name, store.loadImage(owner, name, false).bytes);
  }

  for (const topic of topics) {
    const articles = topic.articles.filter(article => selected('article:' + topic.id + ':' + article.id));
    if (wanted && !articles.length) continue;
    const directory = 'topics/' + topic.id;
    addDocument(directory + '/overview', overviewDocument(topic.id));
    usedTopics.push({ ...topic, articles });
    for (const article of articles) {
      const path = directory + '/articles/' + article.id;
      const outline = ['# ' + article.title];
      for (const block of article.blocks) {
        if (block.type === 'markdown') {
          addDocument(path + '/blocks/' + block.id, blockDocument(topic.id, article.id, block.id));
          outline.push('[打开正文块](blocks/' + block.id + '/note.md)');
        } else if (block.deleted) {
          outline.push('> 原始知识已删除');
        } else {
          usedKnowledge.add(block.knowledgeId);
          outline.push('[打开引用知识](../../../../knowledge/' + block.knowledgeId + '/note.md)');
        }
      }
      add(path + '/article.md', Buffer.from(outline.join('\n\n') + '\n'));
    }
  }
  for (const note of notes) {
    const owner = knowledgeDocument(note.id);
    if (!selected(owner) && !usedKnowledge.has(note.id)) continue;
    usedKnowledge.add(note.id);
    addDocument('knowledge/' + note.id, owner);
  }
  for (const work of works) {
    const owner = workDocument(work.id);
    if (wanted && !selected(owner)) continue;
    usedWorks.add(work.id);
    if (work.hasNote) addDocument('works/' + work.id, owner);
  }
  add('README.md', Buffer.from('# Chronicle Markdown 导出\n\n' + markdownLimitations + '\n'));
  add('manifest.json', Buffer.from(JSON.stringify({
    version: 1, scope: wanted ? 'selection' : 'library', limitations: markdownLimitations,
    works: works.filter(work => usedWorks.has(work.id)), knowledge: notes.filter(note => usedKnowledge.has(note.id)),
    tags, relations: relations.filter(pair => !wanted || pair.some(key =>
      key.startsWith('knowledge:') ? usedKnowledge.has(key.slice(10)) :
        usedWorks.has(key.slice(key.indexOf(':') + 1)))),
    topics: usedTopics,
  }, null, 2)));
  return zipSync(files, { level: 0 });
}

export function sendMarkdownZip(response, store, selection) {
  const zip = exportLibraryMarkdown(store, selection);
  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename=chronicle-markdown.zip',
    'Cache-Control': 'no-store',
  });
  response.end(zip);
}
