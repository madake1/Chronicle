import { listDelta } from './knowledge-list.mjs';
import { closeToolMenu, link, restoreReading, toolsMenu } from './knowledge-reader.mjs';
import { chooseArticle, mountTopics, topicHref } from './topics.mjs';
import { annotationEditor } from './annotation-editor.mjs';
import { createNoteDialog, noteRequest, saveNoteDownload } from './note-dialog.mjs';
import { createTagManager } from './tag-manager.mjs';

const $ = id => document.getElementById(id);
const base = '/api/knowledge';
const params = new URLSearchParams(location.search);
const topicsMode = params.get('section') === 'topics';
let selectedTopic = params.get('topic') ?? '';
let collection = params.get('collection') ?? (selectedTopic === 'unfiled' ? 'unfiled' : '');
if (selectedTopic === 'unfiled') selectedTopic = '';
if (!['filed', 'unfiled'].includes(collection)) collection = '';
const types = { knowledge: '知识', work: '作品', 'work-note': '作品笔记' };
const editorPage = $('knowledge-editor');
const editorBar = editorPage.querySelector('.knowledge-editor-bar');
new ResizeObserver(([entry]) => {
  editorPage.style.setProperty('--knowledge-editor-bar-height', `${entry.borderBoxSize[0].blockSize}px`);
}).observe(editorBar, { box: 'border-box' });
editorPage.querySelector('.knowledge-editor-layout').append($('metadata-template').content);
const libraryArea = topicsMode ? $('topics-area') : $('records-area');
const pageHead = document.querySelector('.knowledge-page-head');
let editorReturn;
const editor = createNoteDialog(editorPage, {
  entity: '知识',
  onVisibility(open) {
    if (open) editorReturn = { focus: document.activeElement, scroll: window.scrollY };
    libraryArea.hidden = pageHead.hidden = open;
    if (open) window.scrollTo(0, 0);
    else {
      window.scrollTo(0, editorReturn.scroll);
      if (editorReturn.focus instanceof HTMLElement && editorReturn.focus.isConnected) {
        editorReturn.focus.focus({ preventScroll: true });
      }
    }
  },
});
const entityKey = item => `${item.type}:${item.id}`;
const entityLabel = item => item.title || item.excerpt || '无标题知识';
const expandedTags = new Set();
let revealLinkedTag = params.has('tag');
const recordDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
let tags = [], selectedTag = params.get('tag') ?? '', selectedNote = null, metadata;
let visibleNotes = new Set();
let pendingNote;
let relatedTo = params.get('related'), listVersion = 0, readerVersion = 0;

function el(tag, text, className) {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (className) item.className = className;
  return item;
}
function button(text, action) {
  const item = el('button', text);
  item.type = 'button';
  item.onclick = action;
  return item;
}
async function json(url, method = 'GET', payload) {
  const options = { method };
  if (payload !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  return (await noteRequest(url, options)).json();
}
function report(error) { $('knowledge-status').textContent = error.message; }
function tagPaths(parent = null, prefix = '') {
  return tags.filter(tag => tag.parentId === parent).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .flatMap(tag => {
      const path = prefix ? `${prefix} / ${tag.name}` : tag.name;
      return [{ ...tag, path }, ...tagPaths(tag.id, path)];
    });
}
function tree(parent = null) {
  const items = tags.filter(tag => tag.parentId === parent).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const list = el('ul');
  for (const tag of items) {
    const item = el('li');
    const line = el('div', null, 'tag-line');
    const control = button(tag.name, () => browse(tag.id));
    control.setAttribute('aria-pressed', String(selectedTag === tag.id));
    control.className = 'tag-filter';
    control.dataset.tagControl = 'select-' + tag.id;
    control.append(el('span', tag.count, 'tag-count'));
    if (tags.some(child => child.parentId === tag.id)) {
      const children = tree(tag.id);
      children.id = `tag-group-${tag.id}`;
      const toggle = button('', () => {
        if (expandedTags.has(tag.id)) expandedTags.delete(tag.id);
        else expandedTags.add(tag.id);
        updateToggle();
      });
      toggle.className = 'tag-toggle';
      toggle.dataset.tagControl = 'expand-' + tag.id;
      toggle.setAttribute('aria-controls', children.id);
      function updateToggle() {
        const expanded = expandedTags.has(tag.id);
        children.hidden = !expanded;
        toggle.textContent = expanded ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? '折叠' : '展开'}${tag.name}下的标签`);
      }
      updateToggle();
      line.append(toggle, control);
      item.append(line, children);
    } else {
      line.append(control);
      item.append(line);
    }
    list.append(item);
  }
  return list;
}
function writeFilterUrl() {
  const url = new URL(location.href);
  const values = { tag: selectedTag, topic: selectedTopic, collection, related: relatedTo,
    q: $('knowledge-search').value.trim() };
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  history.replaceState(null, '', url);
}
function reloadFilters() {
  clearTimeout(searchTimer);
  supersedeReaderRequest();
  writeFilterUrl();
  void loadList().catch(report);
}
function browse(tag) {
  selectedTag = tag;
  relatedTo = null;
  reloadFilters();
}
function renderFilters(result) {
  const filters = $('record-filters');
  filters.replaceChildren();
  function chip(label, callback) {
    const item = button(label + ' ×', callback);
    item.setAttribute('aria-label', '清除' + label);
    filters.append(item);
  }
  if (collection) chip(collection === 'filed' ? '已收录' : '未收录', () => {
    collection = '';
    $('collection-filter').value = '';
    reloadFilters();
  });
  if (selectedTopic) chip(result.topicTitle ? '专题范围 · ' + result.topicTitle : '专题范围已失效', () => {
    selectedTopic = '';
    reloadFilters();
  });
  filters.hidden = !filters.childElementCount;
}
const pageSize = 40;
const list = $('knowledge-list');
const more = button('加载更多', () => void loadList(true).catch(report));
more.className = 'quiet';
more.hidden = true;
$('reader').after(more);
let total = 0, stamp, loading = false, appliedQuery;
const observer = new IntersectionObserver(entries => {
  if (entries.at(-1).isIntersecting && !loading && !more.hidden) void loadList(true).catch(report);
}, { rootMargin: '240px' });

function listQuery() {
  const query = new URLSearchParams();
  if (selectedTag) query.set('tag', selectedTag);
  if (relatedTo) query.set('related', relatedTo);
  if (selectedTopic) query.set('topic', selectedTopic);
  if (collection) query.set('collection', collection);
  if ($('knowledge-search').value.trim()) query.set('q', $('knowledge-search').value.trim());
  return query;
}

function updateBoundary() {
  $('list-count').textContent = total + ' 条';
  observer.disconnect();
  more.hidden = visibleNotes.size >= total;
  if (!more.hidden) observer.observe(more);
  if (!total) list.replaceChildren(el('p', '没有符合条件的知识', 'meta'));
}

async function loadList(append = false, anchor = null) {
  const query = listQuery();
  const key = query.toString();
  if (append && (loading || key !== appliedQuery || visibleNotes.size >= total)) return;
  const version = ++listVersion;
  loading = true;
  more.disabled = true;
  query.set('limit', pageSize);
  if (anchor) query.set('anchor', anchor);
  query.set('offset', append ? visibleNotes.size : 0);
  let result;
  try {
    result = await json(`${base}?${query}`);
  } catch (error) {
    if (version === listVersion) throw error;
    return;
  } finally {
    if (version === listVersion) {
      loading = false;
      more.disabled = false;
    }
  }
  if (version !== listVersion || key !== listQuery().toString()) return;
  if (append && result.stamp !== stamp) return refreshCurrent();
  appliedQuery = key;
  stamp = result.stamp;
  total = result.total;
  if (append) {
    for (const note of result.notes) {
      if (!visibleNotes.has(note.id)) list.append(makeRow(note));
      visibleNotes.add(note.id);
    }
    if (selectedNote) placeReader();
    updateBoundary();
    return visibleNotes;
  }
  visibleNotes = new Set(result.notes.map(note => note.id));
  if (pendingNote && !visibleNotes.has(pendingNote)) supersedeReaderRequest();
  if (selectedNote && !visibleNotes.has(selectedNote) && !(selectedNote === anchor && result.includesAnchor)) closeReader();
  tags = result.tags;
  if (revealLinkedTag) {
    const parents = new Map(tags.map(tag => [tag.id, tag.parentId]));
    for (let id = parents.get(selectedTag); id && !expandedTags.has(id); id = parents.get(id)) expandedTags.add(id);
    revealLinkedTag = false;
  }
  const focusedTag = document.activeElement?.dataset.tagControl;
  $('tag-tree').replaceChildren(tags.length ? tree() : el('p', '还没有标签', 'meta'));
  if (focusedTag) $('tag-tree').querySelector(`[data-tag-control="${CSS.escape(focusedTag)}"]`)?.focus({ preventScroll: true });
  $('list-heading').textContent = relatedTo ? `${result.relatedTarget ? entityLabel(result.relatedTarget) : '此条目'}的关联知识` :
    selectedTag === 'untagged' ? '无标签知识' : tags.find(tag => tag.id === selectedTag)?.name ?? '全部知识';
  renderFilters(result);
  $('all').setAttribute('aria-pressed', String(!relatedTo && !selectedTag && !selectedTopic && !collection && !$('knowledge-search').value.trim()));
  $('untagged').setAttribute('aria-pressed', String(selectedTag === 'untagged'));
  const rows = result.notes.map(makeRow);
  const reader = $('reader');
  const focus = reader.contains(document.activeElement) ? document.activeElement : null;
  closeToolMenu();
  $('knowledge-list').after(reader);
  list.replaceChildren(...rows);
  updateBoundary();
  placeReader();
  if (!reader.hidden && focus?.isConnected) focus.focus({ preventScroll: true });
  return result.includesAnchor ? new Set([...visibleNotes, anchor]) : visibleNotes;
}
function makeRow({ id, createdAt, title, excerpt, tagIds }) {
  const row = el('article', null, 'knowledge-row');
  row.dataset.noteId = id;
  row.dataset.createdAt = createdAt;
  const open = button('', () => {
    if (selectedNote === id) closeReader(true);
    else if (pendingNote === id) supersedeReaderRequest();
    else void showNote(id).catch(report);
  });
  open.className = 'knowledge-entry';
  open.setAttribute('aria-expanded', String(id === selectedNote && !$('reader').hidden));
  open.setAttribute('aria-controls', 'reader');
  const text = el('span', null, 'knowledge-entry-text');
  text.append(el('strong', title || '无标题知识'));
  if (excerpt) text.append(el('span', excerpt, 'knowledge-excerpt'));
  open.append(text);
  const names = tagIds.map(id => tags.find(tag => tag.id === id)?.name).filter(Boolean);
  const footer = el('span', null, 'entry-meta');
  for (const name of names) footer.append(el('span', name, 'knowledge-tag'));
  const time = el('time', recordDate.format(new Date(createdAt)), 'meta');
  time.dateTime = createdAt;
  footer.append(time);
  text.append(footer);
  row.append(open);
  return row;
}
async function patchList(previous, result) {
  const saved = result.deleted ? null : result;
  const id = saved?.id ?? previous.id;
  const query = listQuery();
  if (!stamp || stamp !== result.before || appliedQuery !== query.toString() ||
      (previous && !visibleNotes.has(id))) {
    return (await loadList(false, id))?.has(id);
  }
  ++listVersion;
  loading = more.disabled = false;
  stamp = result.stamp;
  const { visible, changed, difference } = listDelta(tags, previous, saved, {
    tag: selectedTag, topic: selectedTopic, collection, related: relatedTo, query: query.get('q')?.toLowerCase(),
  });
  for (const tag of changed) {
    const counter = $('tag-tree').querySelector(`[data-tag-control="select-${CSS.escape(tag.id)}"] .tag-count`);
    if (counter) counter.textContent = tag.count;
  }
  const row = noteEntry(id)?.closest('.knowledge-row');
  if (!visible) {
    if (pendingNote === id) supersedeReaderRequest();
    if (selectedNote === id) closeReader();
    visibleNotes.delete(id);
    row?.remove();
  } else {
    const replacement = makeRow(saved);
    if (row) {
      if (row.contains($('reader'))) replacement.append($('reader'));
      row.replaceWith(replacement);
    } else {
      if (!total) list.replaceChildren();
      const next = [...list.children].find(item => item.dataset.createdAt <= saved.createdAt);
      list.insertBefore(replacement, next ?? null);
      visibleNotes.add(id);
    }
  }
  total += difference;
  updateBoundary();
  return visible;
}

// Revalidate on return from another window. The stamp is an invalidation
// hint only. All edits and deletions still require their own version checks.
async function revalidate() {
  if (topicsMode || !editorPage.hidden || loading || !stamp || document.hidden) return;
  const version = listVersion, intent = readerVersion;
  const current = await json(base + '/stamp');
  if (version !== listVersion || current.stamp === stamp || !editorPage.hidden) return;
  if (intent === readerVersion) await refreshCurrent();
}
async function refreshCurrent() {
  const id = selectedNote, intent = readerVersion;
  const visible = await loadList(false, id);
  if (id && visible?.has(id) && intent === readerVersion) await showNote(id, { external: true });
  return visible;
}
window.addEventListener('focus', () => void revalidate().catch(report));
document.addEventListener('visibilitychange', () => void revalidate().catch(report));
function noteEntry(id) {
  return document.querySelector(`[data-note-id="${CSS.escape(id ?? '')}"] .knowledge-entry`);
}
function placeReader() {
  const reader = $('reader');
  const old = reader.closest('.knowledge-row');
  const row = reader.hidden ? null : noteEntry(selectedNote)?.closest('.knowledge-row');
  if (old && old !== row) {
    old.classList.remove('knowledge-row-open');
    const control = old.querySelector('.knowledge-entry');
    control.hidden = false;
    control.setAttribute('aria-expanded', 'false');
  }
  if (row) {
    row.classList.add('knowledge-row-open');
    const control = row.querySelector('.knowledge-entry');
    control.setAttribute('aria-expanded', 'true');
    control.hidden = true;
    if (reader.parentElement !== row) row.append(reader);
  } else if (reader.previousElementSibling !== list) list.after(reader);
}
function closeReader(restore = false) {
  const original = noteEntry(selectedNote);
  ++readerVersion;
  selectedNote = pendingNote = null;
  closeToolMenu();
  const reader = $('reader');
  reader.hidden = true;
  placeReader();
  const url = new URL(location.href);
  url.searchParams.delete('note');
  history.replaceState(null, '', url);
  if (restore) restoreReading(original ?? $('list-heading'));
}
function supersedeReaderRequest() {
  pendingNote = null;
  ++readerVersion;
}
function editBody(note = null, onSave) {
  const id = note?.id ?? crypto.randomUUID();
  editor.open({
    title: note?.title,
    heading: note ? '编辑知识' : '记录知识',
    url: `${base}/${id}`,
    draft: !note,
    edit: true,
    metadata: {
      load: value => loadMetadata(id, value),
      value: () => topicsMode ? metadataInput() : { ...metadataInput(), listStamp: stamp,
        listQuery: $('knowledge-search').value.trim() },
      pending: () => metadata?.addingTag,
      dirty: () => {
        try { return JSON.stringify(metadataInput()) !== metadata.initial; }
        catch { return true; }
      },
    },
    onSaved: async saved => {
      if (onSave) {
        try { await onSave(saved); } catch (error) { report(error); }
        return;
      }
      const intent = readerVersion;
      try {
        const visible = await patchList(note, saved);
        if (visible && intent === readerVersion) await showNote(id, { saved, external: true });
      } catch (error) { report(error); }
    },
  });
}
async function showNote(id, { external = false, saved } = {}) {
  if (!external && !visibleNotes.has(id)) return;
  pendingNote = id;
  $('knowledge-status').textContent = '';
  const version = ++readerVersion;
  let note;
  try {
    note = saved ?? await json(`${base}/${id}/document`);
  } catch (error) {
    if (version !== readerVersion) return;
    pendingNote = null;
    if (external && !selectedNote) closeReader();
    throw error;
  }
  if (version !== readerVersion) return;
  const reader = $('reader');
  const moveFocus = document.activeElement === noteEntry(id) ||
    (reader.contains(document.activeElement) && !reader.hidden);
  selectedNote = id;
  pendingNote = null;
  closeToolMenu();
  const url = new URL(location.href);
  url.searchParams.set('note', id);
  history.replaceState(null, '', url);
  const time = el('time', `记录于 ${recordDate.format(new Date(note.createdAt))}`, 'meta');
  time.dateTime = note.createdAt;
  const article = el('article', null, 'note-preview');
  article.innerHTML = note.html;
  const topics = el('section', null, 'reader-section');
  const topicList = el('div', null, 'knowledge-memberships');
  const topicHeading = el('div', null, 'reader-section-heading');
  const addToTopic = button('＋ 加入专题', () => { void chooseArticle(id, () => {
    if (collection || selectedTopic) void revalidate().catch(report);
    else void renderMembership();
  }); });
  topicHeading.append(el('h3', '所属专题'), addToTopic);
  topics.append(topicHeading, topicList);
  async function renderMembership() {
    try {
      const { references } = await json(`${base}/${id}/topics`);
      if (!reader.contains(topicList) || reader.hidden) return;
      const counts = new Map();
      const displayed = new Map();
      for (const item of references) counts.set(item.articleId, (counts.get(item.articleId) ?? 0) + 1);
      topicList.replaceChildren(...references.map(item => {
        const next = (displayed.get(item.articleId) ?? 0) + 1;
        displayed.set(item.articleId, next);
        const suffix = counts.get(item.articleId) > 1 ? ` · 引用 ${next}` : '';
        return link(`${item.topicTitle} / ${item.articleTitle}${suffix}`, topicHref(item.topicId, item.articleId, item.blockId));
      }));
      if (!references.length) topicList.append(el('span', '未收录', 'meta'));
    } catch (error) {
      if (reader.contains(topicList) && !reader.hidden) topicList.textContent = error.message;
    }
  }
  const close = button('', () => closeReader(true));
  close.className = 'reader-collapse';
  close.title = '收起';
  close.setAttribute('aria-label', '收起');
  close.setAttribute('aria-controls', 'reader');
  close.setAttribute('aria-expanded', 'true');
  const remove = button('删除知识', async () => {
      try {
        const { impact } = await json(`${base}/${id}/topics`);
        if (!confirm(`删除这条知识？它被 ${impact.topics} 个专题的 ${impact.articles} 篇文章引用，${impact.references} 处引用将保留已删除占位。`)) return;
        const query = new URLSearchParams({ topicImpact: impact.version, revision: note.revision,
          metadataVersion: note.metadataVersion, listStamp: stamp });
        const result = await json(`${base}/${id}?${query}`, 'DELETE');
        await patchList(note, result);
        $('knowledge-status').textContent = '知识已删除';
      } catch (error) { report(error); }
    });
  let exporting = false;
  async function exportNote(extension) {
    if (exporting) return;
    exporting = true;
    try {
      const filename = (note.title || '无标题知识').replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);
      await saveNoteDownload(filename + '.' + extension, extension,
        () => noteRequest(`${base}/${id}/export.${extension}`));
    } catch (error) {
      if (error.name !== 'AbortError') report(error);
    } finally { exporting = false; }
  }
  const menu = toolsMenu('⋯', [
    button('导出 HTML', () => exportNote('html')),
    button('导出 PDF', () => exportNote('pdf')),
    button('导出 Markdown', () => exportNote('md')),
    button('导出 Markdown ZIP', () => exportNote('zip')),
    remove,
  ], 'reader-menu');
  menu.querySelector('summary').setAttribute('aria-label', '更多操作');
  remove.className = 'topic-danger';
  const actions = el('div', null, 'reader-actions');
  const edit = button('编辑', () => editBody(note));
  edit.setAttribute('aria-label', '编辑知识');
  actions.append(edit, menu);

  const links = el('section', null, 'reader-section');
  if (note.related.length) {
    links.append(el('h3', '关联条目'));
    const targets = el('div', null, 'reader-targets');
    for (const item of note.related) {
      targets.append(button(`${types[item.type]} · ${entityLabel(item)}`, () => preview(item).catch(report)));
    }
    links.append(targets);
  }
  const names = note.tagIds.map(id => tags.find(tag => tag.id === id)?.name).filter(Boolean);
  const heading = el('h2');
  const titleToggle = button(note.title || '无标题知识', () => closeReader(true));
  titleToggle.className = 'reader-title-toggle';
  titleToggle.setAttribute('aria-controls', 'reader');
  titleToggle.setAttribute('aria-expanded', 'true');
  heading.append(titleToggle);
  const meta = el('div', null, 'entry-meta reader-meta');
  for (const name of names) meta.append(el('span', name, 'knowledge-tag'));
  meta.append(time);
  const header = el('header', null, 'reader-heading');
  const titleRow = el('div', null, 'reader-title-row');
  titleRow.append(heading, actions, close);
  header.append(titleRow);
  const paper = el('div', null, 'reader-paper');
  paper.append(header, meta, article);
  const references = el('footer', null, 'reader-references');
  references.append(topics);
  if (note.related.length) references.append(links);
  paper.append(references);
  reader.replaceChildren(paper);
  reader.hidden = false;
  placeReader();
  if (moveFocus || (external && document.activeElement === document.body)) restoreReading(titleToggle);
  void renderMembership();
}
async function preview(item) {
  const dialog = $('related-preview');
  const body = dialog.querySelector('article');
  $('related-title').textContent = entityLabel(item);
  const jump = $('related-jump');
  const id = encodeURIComponent(item.id);
  if (item.type === 'knowledge') {
    const note = await json(`${base}/${id}/document`);
    body.innerHTML = note.html;
    jump.href = `/knowledge?note=${id}`;
  } else if (item.type === 'work-note') {
    const note = await json(`/api/works/${id}/note/document`);
    body.innerHTML = note.html;
    jump.href = `/?work=${id}&note=1`;
  } else {
    const { work } = await json('/api/works/' + id);
    body.replaceChildren(el('p', [work?.type, work?.region, work?.period].filter(Boolean).join(' · '), 'meta'),
      el('p', work?.synopsis || '暂无作品简介'));
    jump.href = `/?work=${id}`;
  }
  dialog.showModal();
}
function options(control, first) {
  control.replaceChildren(new Option(first, ''), ...tagPaths().map(tag => new Option(tag.path, tag.id)));
}
function choice(text, key, selected, changed) {
  const label = el('label');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = selected.has(key);
  input.onchange = () => {
    if (input.checked) selected.add(key);
    else selected.delete(key);
    changed?.();
  };
  label.append(input, text);
  return label;
}

function selectedChoices(host, selected, names, changed) {
  host.replaceChildren(...[...selected].map(id => {
    const remove = button((names.get(id) || id) + ' ×', () => { selected.delete(id); changed(); });
    remove.setAttribute('aria-label', '移除 ' + (names.get(id) || id));
    return remove;
  }));
}

function metadataChoices() {
  const query = $('tag-search').value.trim().toLowerCase();
  const paths = tagPaths();
  const names = new Map(paths.map(tag => [tag.id, tag.path]));
  const refreshSelected = () => selectedChoices($('selected-note-tags'), metadata.tags, names, metadataChoices);
  refreshSelected();
  const childrenByParent = new Map();
  for (const tag of paths) {
    if (!childrenByParent.has(tag.parentId)) childrenByParent.set(tag.parentId, []);
    childrenByParent.get(tag.parentId).push(tag);
  }
  function branch(parent) {
    return (childrenByParent.get(parent) ?? []).map(tag => {
      const node = el('div', null, 'tag-choice-node');
      const row = el('div', null, 'tag-choice-row');
      const children = branch(tag.id);
      if (children.length) {
        const toggle = button(metadata.openTags.has(tag.id) ? '▾' : '▸', () => {
          childrenHost.hidden = !childrenHost.hidden;
          if (childrenHost.hidden) metadata.openTags.delete(tag.id);
          else metadata.openTags.add(tag.id);
          toggle.textContent = childrenHost.hidden ? '▸' : '▾';
          toggle.setAttribute('aria-expanded', String(!childrenHost.hidden));
        });
        const childrenHost = el('div', null, 'tag-choice-children');
        childrenHost.hidden = !metadata.openTags.has(tag.id);
        childrenHost.append(...children);
        toggle.setAttribute('aria-label', tag.name + '的子标签');
        toggle.setAttribute('aria-expanded', String(!childrenHost.hidden));
        row.append(toggle);
        node.append(row, childrenHost);
      } else node.append(row);
      row.append(choice(tag.name, tag.id, metadata.tags, refreshSelected), button('＋', () => {
        $('inline-tag-form').open = true;
        $('inline-parent').value = tag.id;
        $('inline-tag').focus();
      }));
      row.lastChild.setAttribute('aria-label', '在' + tag.name + '下新建标签');
      return node;
    });
  }
  const rows = query ? paths.filter(tag => tag.path.toLowerCase().includes(query))
    .map(tag => choice(tag.path, tag.id, metadata.tags, refreshSelected)) : branch(null);
  $('tag-choices').replaceChildren(...(rows.length ? rows : [el('p', '没有匹配的标签', 'meta')]));
}

let targetVersion = 0;
let targetTimer;
function renderWorkChoices() {
  const { links, workNames, workMatches } = metadata;
  const redraw = () => renderWorkChoices();
  selectedChoices($('selected-note-works'), links, workNames, redraw);
  const rows = workMatches.map(item => choice(item.title, item.id, links, () =>
    selectedChoices($('selected-note-works'), links, workNames, redraw)));
  $('target-choices').replaceChildren(...(rows.length ? rows : [el('p', '没有匹配的作品', 'meta')]));
}
function searchTargets() {
  clearTimeout(targetTimer);
  const version = ++targetVersion;
  if (!$('relation-fields').open) return;
  const query = new URLSearchParams({ q: $('target-search').value, type: 'work' });
  $('target-choices').replaceChildren(el('p', '正在查找作品…', 'meta'));
  targetTimer = setTimeout(async () => {
    try {
      const targets = await json(`${base}/targets?${query}`);
      if (version !== targetVersion) return;
      metadata.workMatches = targets;
      for (const item of targets) metadata.workNames.set(item.id, item.title);
      renderWorkChoices();
    } catch (error) {
      if (version === targetVersion) $('target-choices').textContent = error.message;
    }
  }, 140);
}
const noteAnnotations = annotationEditor($('note-annotations'), $('add-note-annotation'));

function metadataInput() {
  const related = [...metadata.links].sort().map(id => ({ type: 'work', id }));
  return { title: $('metadata-title').value, tagIds: [...metadata.tags].sort(), related, annotations: noteAnnotations.value(), version: metadata.note.metadataVersion };
}
function loadMetadata(id, note) {
  const works = (note?.related ?? []).filter(item => item.type === 'work');
  metadata = { note: note ?? { id, metadataVersion: null }, tags: new Set(note?.tagIds), openTags: new Set(),
    links: new Set(works.map(item => item.id)), workNames: new Map(works.map(item => [item.id, item.title])), workMatches: [] };
  renderWorkChoices();
  $('inline-tag-form').open = false;
  $('metadata-title').value = note?.title ?? '';
  noteAnnotations.load(note?.annotations);
  $('annotation-fields').open = false;
  $('tag-fields').open = $('relation-fields').open = false;
  searchTargets();
  $('tag-search').value = $('target-search').value = $('inline-tag').value = '';
  $('metadata-error').textContent = '';
  options($('inline-parent'), '无上级');
  metadataChoices();
  metadata.initial = JSON.stringify(metadataInput());
}
async function changeTag(id, method, payload) {
  const result = await json(id ? `${base}/tags/${id}` : `${base}/tags`, method, payload);
  if (method === 'DELETE') {
    expandedTags.delete(id);
    if (selectedTag === id) {
      selectedTag = result.parentId ?? '';
      writeFilterUrl();
    }
  }
  const visible = await loadList();
  if (visible?.has(selectedNote) && $('tag-dialog').open) await showNote(selectedNote);
  return result;
}
for (const control of document.querySelectorAll('[data-close]')) control.onclick = () => control.closest('dialog').close();
$('new-note').onclick = () => editBody();
$('all').onclick = () => {
  selectedTopic = selectedTag = collection = '';
  relatedTo = null;
  $('collection-filter').value = $('knowledge-search').value = '';
  reloadFilters();
};
$('untagged').onclick = () => browse('untagged');
$('collection-filter').onchange = event => { collection = event.target.value; reloadFilters(); };
let searchTimer;
$('knowledge-search').oninput = () => {
  clearTimeout(searchTimer);
  ++listVersion;
  supersedeReaderRequest();
  writeFilterUrl();
  searchTimer = setTimeout(() => void loadList().catch(report), 160);
};
const tagManager = createTagManager($('tag-dialog'), { paths: tagPaths, changeTag });
$('manage-tags').onclick = () => tagManager.open();
$('tag-search').oninput = metadataChoices;
$('target-search').oninput = searchTargets;
$('relation-fields').ontoggle = searchTargets;
$('inline-add').onclick = async () => {
  const active = metadata;
  if (active.addingTag) return;
  active.addingTag = true;
  try {
    const tag = await changeTag('', 'POST', { name: $('inline-tag').value, parentId: $('inline-parent').value || null });
    if (metadata !== active) return;
    active.tags.add(tag.id);
    if (tag.parentId) active.openTags.add(tag.parentId);
    $('inline-tag-form').open = false;
    $('inline-tag').value = $('tag-search').value = '';
    options($('inline-parent'), '无上级');
    metadataChoices();
  } catch (error) {
    if (metadata === active) $('metadata-error').textContent = error.message;
  } finally { active.addingTag = false; }
};
const exportDialog = $('content-export-dialog');
const exportOptions = $('content-export-options');
const exportStatus = $('content-export-status');
const exportSelected = $('content-export-selected');
const exportSearch = $('content-export-search');
const exportCount = $('content-export-count');
const exportKeys = new Set();
const exportExpanded = new Set();
let exportBusy = false;
let exportEntries;
let exportRequest = 0;

function refreshExportCount() {
  exportCount.textContent = '已选 ' + exportKeys.size + ' 项';
  exportSelected.disabled = exportBusy || exportKeys.size === 0;
}
function renderExportOptions() {
  if (!exportEntries) return;
  const query = exportSearch.value.trim().toLowerCase();
  function group(id, name, entries, showCount = false) {
    const titleMatches = name.toLowerCase().includes(query);
    const visible = titleMatches ? entries : entries.filter(item => (item.title || '无标题').toLowerCase().includes(query));
    if (!visible.length) return [];
    const section = el('details');
    section.open = Boolean(query) || exportExpanded.has(id);
    section.ontoggle = () => {
      if (query) return;
      if (section.open) exportExpanded.add(id);
      else exportExpanded.delete(id);
    };
    section.append(el('summary', name + (showCount ? ' · ' + entries.length + ' 篇文章' : '')),
      ...visible.map(entry => choice(entry.title || '无标题', entry.key, exportKeys, refreshExportCount)));
    return [section];
  }
  const { topics, knowledge, works } = exportEntries;
  const groups = [...topics.flatMap(topic => group(topic.id, topic.title, topic.articles, true)),
    ...group('knowledge', '单独选择知识', knowledge), ...group('works', '作品笔记', works)];
  exportOptions.replaceChildren(...(groups.length ? groups : [el('p', '没有匹配的可导出条目。', 'meta')]));
}
$('content-export').onclick = async () => {
  if (exportBusy) return;
  const version = ++exportRequest;
  exportEntries = undefined;
  exportKeys.clear();
  exportExpanded.clear();
  exportSearch.value = '';
  exportOptions.replaceChildren();
  refreshExportCount();
  exportStatus.textContent = '正在读取可导出条目…';
  exportDialog.showModal();
  try {
    const entries = await json('/api/content/export-options');
    if (!exportDialog.open || version !== exportRequest) return;
    exportEntries = entries;
    renderExportOptions();
    exportStatus.textContent = '';
  } catch (error) {
    if (version === exportRequest && exportDialog.open) exportStatus.textContent = error.message;
  }
};
exportSearch.oninput = renderExportOptions;
exportSelected.onclick = async () => {
  if (exportBusy || !exportKeys.size) return;
  if (exportKeys.size > 500) {
    exportStatus.textContent = '单批最多 500 个条目。';
    return;
  }
  exportBusy = true;
  refreshExportCount();
  exportStatus.textContent = '正在导出…';
  try {
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selection: [...exportKeys] }) };
    await saveNoteDownload('Chronicle-Markdown.zip', 'zip', () => noteRequest('/api/content/export.zip', options));
    exportStatus.textContent = '已导出。';
  } catch (error) {
    exportStatus.textContent = error.name === 'AbortError' ? '' : error.message;
  } finally {
    exportBusy = false;
    refreshExportCount();
  }
};

if (topicsMode) {
  $('knowledge-search').hidden = $('new-note').hidden = true;
  $('records-area').hidden = true;
  $('topics-area').hidden = false;
  $('records-nav').removeAttribute('aria-current');
  $('topics-nav').setAttribute('aria-current', 'page');
  void mountTopics($('topics-area'), params, async (note, done) => {
    try {
      tags = (await json(base + '/tags')).tags;
      editBody(note, done);
    } catch (error) {
      const status = $('topics-area').querySelector('[role=alert]');
      status.textContent = error.message;
    }
  });
} else {
  $('knowledge-search').value = params.get('q') ?? '';
  $('collection-filter').value = collection;
  writeFilterUrl();
  try {
    const visible = await loadList();
    const linkedNote = params.get('note');
    if (visible && linkedNote && !selectedNote) await showNote(linkedNote, { external: true });
  } catch (error) { report(error); }
}
