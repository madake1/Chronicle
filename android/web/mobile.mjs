import { mountWorkEditor } from './work-editor.mjs';
import { call, tagInput } from './bridge.mjs';
import { tagsWithPaths, tagPath } from '../../public/tag-manager.mjs';
import { mountJournal } from '../../public/journal-ui.mjs';
import { createRichEditor } from '../../public/rich-editor.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../../personal-document-schema.mjs';
import { describe } from '../../public/chronology.mjs';
import { mobileTimelineRows, mountTimeline } from './timeline.mjs';
import { notePages } from './note-pages.mjs';
import { filterWorks, tagRoot } from './catalog.mjs';

const $ = id => document.getElementById(id);
const status = $('status');
const report = error => { status.textContent = error.message; };
let notes = [];
let tags = [];
let pendingTags = 0, rejectedTagActions = [], tagManager;
let reviewedKnowledge, confirmedKnowledge;
let topics = [];
let tagIndex = new Map();
let memberships = new Map();
let works = [];
let relations = [];
let current;
let editor;
let granted;
let baseline;
const pages = { works: '作品库', timeline: '时间轴', catalog: '知识库', journal: '随记' };
const positions = new Map();
const batchSize = 40;
const listPages = {
  works: { host: $('work-list'), rows: [], shown: 0, card: workCard },
};
const knowledgePages = notePages(false), journalPages = notePages(true);
let catalogLoaded = false;
const history = [];
const content = $('content');
let screen = 'works';
let page = 'works';
let activeId;
let saving = false;
let syncBusy = false;
let syncState = {};
let feedback = '';
let syncTone = '';
const knowledgeFilters = { tags: new Set(), topics: new Set() };
const workFilters = { types: new Set() };
const journalFilters = { tags: new Set(), topics: new Set() };
let journalTags = [];
let journalPane = 'list';
let journalScroll = 0;
let filterPage;
let journalPending = 0, journalLoaded = false;
const refreshJournal = () => journal.refresh();
const journalChanged = pending => {
  journalPending = pending;
  journalLoaded = true;
  if (syncTone === 'success' && pendingCount()) setSyncFeedback('');
  renderSyncButton();
  renderSyncFeedback();
};
const journal = mountJournal($('journal'), {
  createRichEditor,
  render: (note, imageUrl) => renderPersonalDocument(note.document, imageUrl),
  onChange: journalChanged,
  mobile: {
    bind: bindDraftTools,
    pages: journalPages,
    bindTagManager(manager) { tagManager = manager; },
    show(pane, note, actions) {
      if (screen !== 'journal') return;
      if (journalPane !== pane) {
        if (journalPane === 'list') journalScroll = content.scrollTop;
        content.scrollTop = pane === 'list' ? journalScroll : 0;
        journalPane = pane;
      }
      const editing = pane === 'draft';
      const reading = pane === 'reader';
      $('back').hidden = !editing && !reading;
      $('draft-actions').hidden = !editing;
      $('reader-actions').hidden = !reading || !actions.edit && !actions.remove;
      $('edit').hidden = reading && !actions.edit;
      $('remove').hidden = reading && !actions.remove;
      $('remove').textContent = reading ? actions.removeLabel : '删除';
      $('new').hidden = pane !== 'list';
      $('new').disabled = pane === 'list' && !actions.available;
      $('sync-quick').hidden = $('library-menu').hidden = pane !== 'list';
      $('page-title').textContent = editing ? (note.revision ? '编辑随记' : '新增随记') :
        reading ? '随记详情' : pages.journal;
      document.body.classList.toggle('editing', editing);
      renderSyncFeedback();
    },
    results(rows, tags, query, sort, change) {
      const index = new Map(tags.map(tag => [tag.id, { ...tag, name: tag.path }]));
      for (const id of journalFilters.tags) if (id && !index.has(id)) journalFilters.tags.delete(id);
      const filtered = journalPages.filter(rows, { query, sort, selected: journalFilters, tags: index, memberships: new Map() }, change);
      return { rows: filtered, filterCount: journalFilters.tags.size };
    },
    card(note, tags, status, open) {
      return noteCard(note, {
        fallback: '无标题随记', open, date: note.date, status, index: new Map(tags.map(tag => [tag.id, tag])),
      });
    },
    readerMeta(meta, note, tags, status) {
      const time = el('time', note.date);
      time.dateTime = note.date;
      meta.className = 'meta card-metadata';
      const chips = el('span');
      chips.className = 'tag-chips';
      chips.append(...tagChips(note.tagIds, new Map(tags.map(tag => [tag.id, tag]))));
      const queue = el('span', status);
      queue.className = 'queue-label';
      meta.replaceChildren(chips, queue, time);
    },
    openFilter(tags) {
      journalTags = tags;
      openFilters('journal');
    },
  },
  api: {
    local: true,
    assets: id => '/api/journal/' + id + '/assets',
    list: journalPages.start,
    get: id => call('journalGet', { id }),
    afterDelete: id => call('noteAfterDelete', { journal: true, id }).note,
    begin: id => call('journalBegin', { id }),
    close: () => call('journalClose'),
    save: input => call('journalSave', input),
    remove: ({ id, revision, title, date, queueStatus, kind }) =>
      call('journalDelete', { id, revision, title, date, queueStatus, kind }),
    clearTags: () => call('journalClearTags'),
    tag: (id, method, input) => call('journalTag', tagInput(id, method, input)),
    review: id => call('journalReview', { id }),
    reviewAssets: id => '/api/journal-review/' + id + '/assets',
    discard: (id, name) => call('journalDiscard', { id, name }),
    async upload(id, file) {
      if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
      const data = await imageData(file);
      return call('journalUpload', { id, mime: file.type, data });
    },
  },
});

function imageData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.readAsDataURL(file);
  });
}

function view(name) {
  if (name === 'catalog' || name === 'timeline') ensureCatalog();
  screen = name;
  for (const section of [...Object.keys(pages), 'work-reader', 'reader', 'draft', 'sync']) $(section).hidden = section !== name;
  $('new').hidden = !(name === 'works' && syncState.readonly) && name !== 'catalog' && name !== 'journal';
  $('new').disabled = name === 'journal' && !journalLoaded;
  $('new').setAttribute('aria-label', name === 'works' ? '新增作品' : name === 'journal' ? '新增随记' : '新增知识');
  $('edit').hidden = $('remove').hidden = false;
  $('remove').textContent = '删除';
  $('sync-quick').hidden = !Object.hasOwn(pages, name);
  $('back').hidden = name !== 'reader' && name !== 'draft';
  $('reader-actions').hidden = name !== 'reader' || Boolean(current?.queueStatus && !editablePending(current));
  if (name === 'reader' && current.kind === 'knowledge-delete') {
    $('edit').hidden = true;
    $('remove').textContent = '撤销删除';
  } else if (name === 'reader' && current.kind === 'knowledge-update') $('remove').textContent = '放弃修改';
  $('draft-actions').hidden = name !== 'draft';
  $('import').hidden = Boolean(syncState.readonly);
  if (name === 'journal') {
    journal.showList();
    if (!journalLoaded) void refreshJournal().catch(report);
  }
  $('backup-outbox').hidden = !syncState.readonly;
  $('library-menu').hidden = !Object.hasOwn(pages, name);
  $('library-menu').open = false;
  $('page-title').textContent = name === 'draft' ? (current.revision ? '编辑知识' : '新增知识') :
    name === 'sync' ? '连接' : name === 'reader' ? '知识详情' : pages[page];
  document.body.classList.toggle('editing', name === 'draft');
  renderSyncFeedback();
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  status.textContent = '';
  content.scrollTop = positions.get(name) ?? 0;
  if (name === 'timeline') {
    knowledgePages.complete();
    timeline.update(mobileTimelineRows(works, notes, tags));
  }
}
function attempt(action) {
  return async event => {
    event?.preventDefault();
    try { await action(); } catch (error) { report(error); }
  };
}
const label = note => note.title || '无标题知识';
const assetPath = id => '/api/knowledge/' + id + '/assets';
const editablePending = note => ['draft', 'rejected'].includes(note?.queueStatus);
const queueLabel = note => (note.deleting || note.kind === 'knowledge-delete') ?
  ({ draft: '待同步删除，可撤销', rejected: '删除未生效，请撤销后重新核对', unknown: '删除等待确认', uploaded: '已删除，等待更新副本' })[note.queueStatus] :
  note.receipt?.code === 'knowledge-version-conflict' ? '电脑端已变更，请编辑并核对版本' : ({
  draft: '待同步', unknown: '等待电脑确认', uploaded: '已上传，待更新副本',
  rejected: note.receipt?.code === 'missing-tags' ? '标签已失效，请重新选择' : '提交被拒绝，请核对原稿',
})[note.queueStatus];
const timeline = mountTimeline({
  axis: $('axis'), range: $('year-range'), group: $('axis-group'), unknown: $('unknown'),
  fit: $('zoom-fit'), zoomIn: $('zoom-in'), zoomOut: $('zoom-out'),
  open: (kind, id) => void attempt(() => openDetail(kind, id))(),
});

function el(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

function action(text, handler) {
  const control = el('button', text);
  control.type = 'button';
  control.onclick = attempt(handler);
  return control;
}

function listEntry(title, details, handler) {
  const item = el('li');
  const button = action(title, handler);
  for (const line of details.filter(Boolean)) button.append(el('small', line));
  item.append(button);
  return item;
}

function ensureCatalog() {
  if (!catalogLoaded) refresh();
}

function refresh() {
  let topicReferences;
  ({ notes, tags, works, relations, topics = [], topicReferences = [], pendingTags = 0, rejectedTagActions = [] } = knowledgePages.start());
  $('knowledge-tag-rejections').hidden = !rejectedTagActions.length;
  $('knowledge-tag-rejections').textContent = rejectedTagActions.length + ' 条标签操作被拒绝，核对处理';
  catalogLoaded = true;
  tagIndex = new Map(tags.map(tag => [tag.id, tag]));
  for (const id of knowledgeFilters.tags) if (id && !tagIndex.has(id)) knowledgeFilters.tags.delete(id);
  const topicIndex = new Map(topics.map(topic => [topic.id, topic]));
  memberships = new Map();
  for (const [topicId, id] of topicReferences) {
    if (!topicIndex.has(topicId)) continue;
    if (!memberships.has(id)) memberships.set(id, []);
    memberships.get(id).push(topicIndex.get(topicId));
  }
  if (syncTone === 'success' && pendingCount()) setSyncFeedback('');
  else {
    renderSyncButton();
    renderSyncFeedback();
  }
  renderList();
  renderWorks(false);
  if (screen === 'timeline') {
    knowledgePages.complete();
    timeline.update(mobileTimelineRows(works, notes, tags));
  }
}
function setListPage(name, rows, empty, reset) {
  const list = listPages[name];
  list.rows = rows;
  list.shown = Math.min(rows.length, reset ? batchSize : Math.max(batchSize, list.shown));
  list.host.replaceChildren(...(rows.length ? rows.slice(0, list.shown).map(list.card) : [el('li', empty)]));
  if (reset) {
    positions.delete(name);
    if (screen === name) content.scrollTop = 0;
  }
}

content.addEventListener('scroll', () => {
  if (content.scrollHeight - content.scrollTop - content.clientHeight > 240) return;
  if (screen === 'catalog') return knowledgePages.more();
  if (screen === 'journal' && journalPane === 'list') return journalPages.more();
  const list = listPages[screen];
  if (!list || list.shown >= list.rows.length) return;
  const end = Math.min(list.shown + batchSize, list.rows.length);
  list.host.append(...list.rows.slice(list.shown, end).map(list.card));
  list.shown = end;
}, { passive: true });

function renderList(reset = true, change) {
  const query = $('search').value;
  const visible = knowledgePages.filter(notes, { query, sort: $('knowledge-sort').value,
    selected: knowledgeFilters, tags: tagIndex, memberships }, change);
  const active = updateFilterButton('knowledge-filter', knowledgeFilters);
  if (reset) {
    positions.delete('catalog');
    if (screen === 'catalog') content.scrollTop = 0;
  }
  knowledgePages.show($('notes'), visible, knowledgeCard, query.trim() || active ? '没有匹配的知识' : '暂无知识', reset);
  $('knowledge-summary').textContent = (active ? '筛选结果' : '全部知识') + ' · ' + knowledgePages.count() + ' 条';
}

function patchKnowledge(id, detail, previous) {
  const row = knowledgePages.replace(id, detail, previous);
  if (!detail) {
    memberships.delete(id);
    relations = relations.filter(pair => !pair.includes('knowledge:' + id));
  }
  renderList(false, { id, row });
  renderSyncButton();
  if (syncTone === 'success' && pendingCount()) setSyncFeedback('');
  else renderSyncFeedback();
}

function knowledgeCard(note) {
  return noteCard(note, {
    fallback: label(note), open: () => openDetail('knowledge', note.id),
    date: (note.updatedAt || note.createdAt)?.slice(0, 10), status: queueLabel(note), index: tagIndex,
    topicTitles: (memberships.get(note.id) ?? []).map(topic => topic.title).filter(Boolean),
  });
}
function noteCard(note, { fallback, open, date, status, index, topicTitles = [] }) {
  const item = listEntry(note.title?.trim() || (note.text ? '' : fallback), [], open);
  const button = item.firstChild;
  if (note.text) {
    const excerpt = el('span', note.text.replace(/\s+/g, ' ').slice(0, 300));
    excerpt.className = note.title?.trim() ? 'card-excerpt' : 'card-excerpt untitled';
    button.append(excerpt);
  }
  const chips = el('span');
  chips.className = 'tag-chips';
  chips.append(...tagChips(note.tagIds, index));
  if (chips.childElementCount || date) {
    const metadata = el('span');
    metadata.className = 'card-metadata';
    if (chips.childElementCount) metadata.append(chips);
    if (date) {
      const time = el('time', date);
      time.dateTime = date;
      metadata.append(time);
    }
    button.append(metadata);
  }
  if (topicTitles.length) button.append(el('small', topicTitles.join(' · ')));
  if (status) {
    const queue = el('small', status);
    queue.className = 'queue-label';
    button.append(queue);
  }
  return item;
}
function tagChips(ids, index = tagIndex) {
  const chips = [];
  for (const id of ids ?? []) {
    const tag = index.get(id);
    if (!tag) continue;
    let hash = 0;
    for (const char of tagRoot(tag, index)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    const chip = el('span', tag.name);
    chip.className = 'tag-chip';
    chip.dataset.tone = hash % 4;
    chips.push(chip);
  }
  return chips;
}

function experienceText(work) {
  const { startedOn, endedOn, lastExperiencedOn, durationMinutes } = work.experience ?? {};
  return [
    startedOn && endedOn ? startedOn + ' — ' + endedOn : startedOn || endedOn || lastExperiencedOn,
    Number.isInteger(durationMinutes) ? durationMinutes + ' 分钟' : '',
  ].filter(Boolean).join(' · ');
}

const workQueue = work => work.deletingNote && work.queueStatus === 'draft' ? '笔记待删除，可放弃原稿撤销' : queueLabel(work);
const workEditor = mountWorkEditor({
  imageData, report, getNotes: () => { ensureCatalog(); knowledgePages.complete(); return notes; },
  changed(id) {
    refresh();
    if (!works.some(row => row.id === id)) backDetail();
    else if (screen === 'works') openDetail('work', id);
    else readWork(id);
  },
});

function workCard(work) {
  return listEntry(work.title,
    [[workQueue(work), work.type, experienceText(work)].filter(Boolean).join(' · '), work.notes],
    () => openDetail('work', work.id));
}

function renderWorks(reset = true) {
  const query = $('work-search').value;
  const visible = filterWorks(works, { query, sort: $('work-sort').value, types: workFilters.types });
  const active = updateFilterButton('work-filter', workFilters);
  $('work-summary').textContent = `${active ? '筛选结果' : '全部作品'} · ${visible.length} 项`;
  setListPage('works', visible, query.trim() || active ? '没有匹配的作品' : '暂无作品', reset);
}

function related(host, keys) {
  const targets = new Set(relations.flatMap(([first, second]) =>
    keys.includes(first) ? [second] : keys.includes(second) ? [first] : []));
  const actions = new Map();
  for (const target of targets) {
    const [type, id] = target.split(':');
    const kind = type === 'work-note' ? 'work' : type;
    if (kind === 'knowledge' && !notes.some(row => row.id === id)) knowledgePages.complete();
    const item = (kind === 'work' ? works : notes).find(row => row.id === id);
    if (item && !keys.includes(kind + ':' + id)) {
      actions.set(kind + ':' + id, action(label(item), () => openDetail(kind, id)));
    }
  }
  host.replaceChildren(...(actions.size ? [el('h3', '关联条目'), ...actions.values()] : []));
}

function readWork(id) {
  const work = works.find(item => item.id === id);
  if (!work) throw new Error('作品已不存在');
  activeId = id;
  workEditor.actions(work, syncState.readonly);
  $('work-status').textContent = workQueue(work) || '';
  $('work-title').textContent = work.title;
  const fields = [['分类', [work.type, work.status].filter(Boolean).join(' · ')],
    ['背景', [work.region, work.period, work.basis].filter(Boolean).join(' · ')], ['评分', work.rating], ['相关链接', work.links],
    ['体验记录', experienceText(work)], ['简介', work.synopsis], ['简评', work.notes],
    ['时空标注', work.segments?.map(segment => [segment.start === undefined ? '年代未知' : describe(segment),
      segment.place, segment.description].filter(Boolean).join(' · ')).join('\n')]];
  $('work-info').replaceChildren(...fields.filter(([, value]) => value)
    .flatMap(([field, value]) => [el('h3', field), el('p', value)]));
  const { document } = work.hasNote ? call('workNote', { id }) : {};
  $('work-note').innerHTML = document
    ? '<h3>作品笔记</h3>' + renderPersonalDocument(document, name => '/api/works/' + encodeURIComponent(id) + '/assets/' + name)
    : '';
  related($('work-related'), ['work:' + id, 'work-note:' + id]);
  view('work-reader');
}

function openDetail(kind, id) {
  ensureCatalog();
  const previous = { screen, id: activeId, scroll: content.scrollTop };
  positions.set(screen, content.scrollTop);
  positions.delete(kind === 'work' ? 'work-reader' : 'reader');
  if (kind === 'work') readWork(id);
  else read(id);
  history.push(previous);
}

function read(id) {
  current = call('get', { id });
  activeId = id;
  $('read-title').textContent = label(current);
  $('read-title').setAttribute('aria-label', label(current) + '，返回上一页');
  const chips = tagChips(current.tagIds);
  $('read-tags').replaceChildren(...chips);
  $('read-tags').hidden = !chips.length;
  const queue = queueLabel(current);
  $('read-queue').textContent = queue ?? '';
  $('read-queue').hidden = !queue;
  $('body').innerHTML = renderPersonalDocument(current.document, name => assetPath(id) + '/' + name);
  related($('knowledge-related'), ['knowledge:' + id]);
  view('reader');
}

function backDetail() {
  const previous = history.pop();
  if (!previous) { view(page); return; }
  positions.set(previous.screen, previous.scroll);
  if (previous.screen === 'work-reader') readWork(previous.id);
  else if (previous.screen === 'reader' && notes.some(note => note.id === previous.id)) read(previous.id);
  else view(Object.hasOwn(pages, previous.screen) ? previous.screen : page);
}
function tagRows() {
  const result = [];
  function visit(parent, prefix, depth) {
    for (const tag of tags.filter(item => item.parentId === parent)) {
      const path = prefix ? prefix + ' / ' + tag.name : tag.name;
      result.push({ ...tag, path, depth });
      visit(tag.id, path, depth + 1);
    }
  }
  visit(null, '', 0);
  return result;
}

function updateFilterButton(id, filters) {
  const count = Object.values(filters).reduce((total, values) => total + values.size, 0);
  $(id).textContent = count ? `筛选 · ${count}` : '筛选';
  return count;
}

const filterDialog = $('filters');
const activeFilters = () => filterPage === 'works' ? workFilters : filterPage === 'journal' ? journalFilters : knowledgeFilters;
function filterOption(group, id, name) {
  const input = el('input');
  input.type = 'checkbox';
  input.name = group;
  input.value = id;
  input.checked = activeFilters()[group].has(id);
  const label = el('label');
  label.append(input, name);
  return label;
}

function tagFilterTree(parent, rows = tags) {
  const list = el('ul');
  for (const tag of rows.filter(tag => tag.parentId === parent)) {
    const item = el('li');
    const option = filterOption('tags', tag.id, tag.name);
    const children = tagFilterTree(tag.id, rows);
    if (children.childElementCount) {
      const branch = el('details');
      const toggle = el('summary', '下级标签');
      toggle.setAttribute('aria-label', tag.name + '的下级标签');
      branch.append(toggle, children);
      item.append(option, branch);
    } else item.append(option);
    list.append(item);
  }
  return list;
}

function openFilters(name) {
  filterPage = name;
  filterDialog.returnValue = 'cancel';
  const fields = $('filter-fields');
  $('filter-manage-tags').hidden = name === 'works';
  if (name === 'works') {
    const types = [...new Set(works.map(work => work.type).filter(Boolean))].sort();
    fields.replaceChildren(el('h3', '作品类型'),
      ...types.map(type => filterOption('types', type, type)));
  } else {
    const quick = el('div');
    quick.className = 'quick-filters';
    const journalPage = name === 'journal';
    quick.append(filterOption('tags', '', journalPage ? '无标签随记' : '无标签知识'));
    if (!journalPage) quick.append(filterOption('topics', '', '未收录专题的知识'));
    fields.replaceChildren(quick, el('h3', '标签树'), tagFilterTree(null, journalPage ? journalTags : tags));
  }
  filterDialog.showModal();
}

$('filter-reset').onclick = () => {
  for (const input of filterDialog.querySelectorAll('input:checked')) input.checked = false;
};
filterDialog.onclose = () => {
  if (filterDialog.returnValue !== 'apply') return;
  const filters = activeFilters();
  const values = new FormData(filterDialog.querySelector('form'));
  for (const group of Object.keys(filters)) filters[group] = new Set(values.getAll(group));
  if (filterPage === 'works') renderWorks();
  else if (filterPage === 'journal') journal.draw();
  else renderList();
  content.scrollTop = 0;
};
function changeKnowledgeTag(id, method, input) {
  const result = call('knowledgeTag', tagInput(id, method, input));
  refresh();
  return result;
}
$('filter-manage-tags').onclick = () => {
  filterDialog.close('cancel');
  if (filterPage === 'journal') journal.manageTags();
  else tagManager.open({ paths: () => { knowledgePages.complete(); return tagsWithPaths(tags, notes); }, changeTag: changeKnowledgeTag });
};
$('knowledge-tag-rejections').onclick = attempt(() => {
  if (!confirm(rejectedTagActions.join('、') + ' 未能写入电脑。清除失败操作并按电脑端标签重新核对？知识原稿会保留。')) return;
  call('outboxClearKnowledgeTags');
  refresh();
});
$('knowledge-filter').onclick = () => openFilters('catalog');
$('work-filter').onclick = () => openFilters('works');
$('knowledge-sort').onchange = () => { renderList(); content.scrollTop = 0; };
$('work-sort').onchange = () => { renderWorks(); content.scrollTop = 0; };
const selected = () => [...$('tags').querySelectorAll('input:checked')].map(input => input.value);
function renderTags(values) {
  const rows = tagRows();
  if (!rows.length) {
    $('tags').replaceChildren(el('p', '暂无标签，可在「知识库 → 筛选 → 管理标签」中新建。'));
    return;
  }
  $('tags').replaceChildren(...rows.map(tag => {
    const row = document.createElement('label');
    row.style.setProperty('--depth', Math.min(tag.depth, 6));
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.value = tag.id;
    check.checked = values.includes(tag.id);
    row.append(check, ' ' + tag.name);
    return row;
  }));
}
function draftValue(document = editor.getDocument()) {
  return { title: $('title').value, tagIds: selected(), document };
}

function bindDraftTags(section) {
  const dialog = section.querySelector('.draft-tags');
  const list = dialog.querySelector('.draft-tag-list');
  const heading = el('strong');
  const cancel = action('取消', () => dialog.close());
  const done = action('完成', () => dialog.close('apply'));
  done.autofocus = true;
  const header = el('header');
  header.append(cancel, heading, done);
  dialog.prepend(header);
  const name = el('span');
  const count = el('span');
  let initial;
  const button = action('', () => {
    initial = new Set([...list.querySelectorAll('input:checked')].map(input => input.value));
    dialog.returnValue = 'cancel';
    dialog.showModal();
    dialog.scrollTop = 0;
  });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'apply') return;
    for (const input of list.querySelectorAll('input[type=checkbox]')) {
      input.checked = initial.has(input.value);
    }
    updateTags();
  });
  button.className = 'draft-tag-button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.append(name, count);
  section.querySelector('.mobile-draft-row input').after(button);

  function updateTags() {
    const names = [...list.querySelectorAll('input:checked')].map(input => input.parentElement.textContent.trim());
    name.textContent = names.length ? names[0] : '＋ 标签';
    count.textContent = names.length > 1 ? '+' + (names.length - 1) : '';
    heading.textContent = names.length ? '已选 ' + names.length + ' 个标签' : '选择标签';
    button.setAttribute('aria-label', names.length ? '选择标签，已选' + names.join('、') : '选择标签');
  }
  list.addEventListener('change', updateTags);
  return updateTags;
}

function bindDraftTools(section) {
  const updateTags = bindDraftTags(section);
  const tools = section.querySelector('.mobile-draft-tools');
  const format = section.querySelector('.mobile-draft-format');
  const toggle = section.querySelector('.mobile-draft-toggle');
  let open = false;
  let viewportWidth = 0;
  let viewportHeight = 0;

  function update() {
    if (section.hidden) return;
    if (innerWidth !== viewportWidth) {
      viewportWidth = innerWidth;
      viewportHeight = innerHeight;
    }
    viewportHeight = Math.max(viewportHeight, innerHeight);
    const compact = viewportHeight - innerHeight > 100 || content.scrollTop > 0;
    if (!compact) open = false;
    tools.toggleAttribute('data-compact', compact);
    toggle.hidden = !compact;
    format.hidden = compact && !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? '格式 ▴' : '格式 ▾';
  }

  content.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update);
  toggle.addEventListener('pointerdown', event => event.preventDefault());
  toggle.onclick = () => { open = !open; update(); };
  section.addEventListener('beforeinput', () => {
    if (!open) return;
    open = false;
    update();
  });
  return {
    mount(toolbar) {
      updateTags();
      format.replaceChildren(toolbar);
      open = false;
      update();
    },
  };
}

const knowledgeDraftTools = bindDraftTools($('draft'));

function openDraft(note) {
  if (syncBusy || note.queueStatus && !editablePending(note) || note.kind === 'knowledge-delete') throw new Error('请先等待同步确认或撤销删除');
  reviewedKnowledge = confirmedKnowledge = undefined;
  $('knowledge-conflict').hidden = note.receipt?.code !== 'knowledge-version-conflict';
  $('knowledge-version').hidden = true;
  $('knowledge-review-status').textContent = '';
  positions.set(screen, content.scrollTop);
  positions.delete('draft');
  current = note;
  const id = note.id;
  if (syncState.readonly) call('outboxBegin', { id });
  granted = new Map(Object.entries(note.assets ?? {}));
  $('title').value = note.title ?? '';
  renderTags(note.tagIds ?? []);
  view('draft');
  if (note.pendingTagRemoval && !note.queueStatus) report(new Error('标签删除待同步，请先同步标签，再重新打开这条知识。'));
  const authorization = granted;
  editor = createRichEditor($('editor'), {
    assetsUrl: () => assetPath(id),
    markdownImport: false,
    markdownSource: true,
    pickImage: () => $('image').click(),
    discard: async name => { call(syncState.readonly ? 'outboxDiscard' : 'discard', { id, name }); authorization.delete(name); },
    async upload(file) {
      if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
      const data = await imageData(file);
      const image = call(syncState.readonly ? 'outboxUpload' : 'upload', { id, mime: file.type, data });
      authorization.set(image.name, image.attachmentId);
      return image;
    },
    onError: report,
  });
  editor.setDocument(note.document);
  knowledgeDraftTools.mount($('editor').querySelector('.rich-toolbar'));
  baseline = JSON.stringify(draftValue());
}
function closeDraft() {
  if (saving) return false;
  if ((editor.pending() || editor.sourceChanged() || JSON.stringify(draftValue()) !== baseline) &&
      !confirm('有未保存的内容。放弃修改？')) return false;
  editor.destroy();
  editor = undefined;
  if (syncState.readonly) call('outboxClose');
  if (current.revision) read(current.id);
  else view('catalog');
  return true;
}
function hasBody(node) {
  return node.type === 'image' && Boolean(node.attrs?.attachmentId) || Boolean(node.text?.trim()) || node.content?.some(hasBody);
}

$('new').onclick = attempt(() => screen === 'works' ? workEditor.create() : screen === 'journal' ? journal.create() : openDraft({ id: crypto.randomUUID(), revision: null }));
let searchTimer;
$('search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(attempt(() => renderList()), 180);
};
$('work-search').oninput = renderWorks;
for (const pane of [$('body'), $('work-note')]) pane.onclick = event => {
  if (event.target.closest('a')) event.preventDefault();
};
$('back').onclick = attempt(() => screen === 'journal' ? journal.back() : screen === 'draft' ? closeDraft() : backDetail());
$('work-back').onclick = attempt(backDetail);
$('read-title').onclick = attempt(backDetail);
$('edit').onclick = attempt(() => screen === 'journal' ? journal.edit() : openDraft(current));
$('cancel').onclick = attempt(() => screen === 'journal' ? journal.cancel() : closeDraft());
$('remove').onclick = attempt(() => {
  if (screen === 'journal') return journal.remove();
  if (syncBusy) throw new Error('请等待同步完成');
  const prompt = current.kind === 'knowledge-delete' ? '撤销这次删除，重新查看电脑副本？' :
    current.kind === 'knowledge-update' ? '放弃手机上的修改并恢复电脑副本？' :
    current.queueStatus ? '删除这条未提交的手机稿？' :
    '删除这条知识？将移除 ' + current.linkCount + ' 条关联，' + current.referenceCount +
      ' 处专题引用将保留失效占位。' + (syncState.readonly ? '同步前可撤销。' : '删除后无法撤销。');
  if (!confirm(prompt)) return;
  call(syncState.readonly ? 'outboxDelete' : 'delete', { id: current.id, revision: current.revision,
    metadataVersion: current.metadataVersion, impact: current.impact });
  patchKnowledge(current.id, call('noteAfterDelete', { journal: false, id: current.id }).note, current);
  backDetail();
});
$('image').onchange = attempt(async () => {
  const files = [...$('image').files];
  $('image').value = '';
  if (editor) await editor.insertFiles(files);
});
$('review-knowledge').onclick = attempt(() => {
  reviewedKnowledge = confirmedKnowledge = undefined;
  $('knowledge-version').hidden = true;
  $('knowledge-review-status').textContent = '';
  let snapshot;
  try { snapshot = call('outboxReview', { id: current.id }); }
  catch (error) { $('knowledge-review-status').textContent = error.message + '。手机原稿仍保留。'; return; }
  const panel = $('knowledge-version');
  const tree = new Map(snapshot.tags.map(tag => [tag.id, tag]));
  const paths = snapshot.tagIds.map(id => tagPath(tree.get(id), tree).path);
  panel.querySelector('h3').textContent = label(snapshot);
  panel.querySelector('.meta').textContent = '电脑端标签：' + (paths.join('、') || '无标签');
  panel.querySelector('article').innerHTML = renderPersonalDocument(snapshot.document,
    name => '/api/knowledge-review/' + snapshot.id + '/assets/' + name);
  panel.hidden = false;
  reviewedKnowledge = snapshot;
});
$('knowledge-version').querySelector('article').onclick = event => { if (event.target.closest('a')) event.preventDefault(); };
$('confirm-knowledge').onclick = () => {
  if (!reviewedKnowledge) return;
  confirmedKnowledge = reviewedKnowledge;
  $('knowledge-review-status').textContent = '已确认此版本，保存后将排队提交手机上修改的字段。';
};
$('save').onclick = attempt(async () => {
  if (screen === 'journal') return journal.submit();
  if (saving) return;
  if (editor.pending()) throw new Error('请等待图片处理完成');
  const draft = draftValue(editor.documentForSave());
  const original = JSON.parse(baseline);
  const changes = new Set(current.changes ?? []);
  for (const key of ['title', 'document', 'tagIds']) {
    if (JSON.stringify(original[key]) !== JSON.stringify(draft[key])) changes.add(key);
  }
  if ((!current.metadataVersion || changes.has('document')) && !hasBody(draft.document)) throw new Error('请填写知识正文');
  validatePersonalDocument(draft.document, name => granted.get(name));
  saving = $('save').disabled = true;
  editor.setEditable(false);
  try {
    const input = { ...draft, id: current.id, revision: current.revision, changes: [...changes] };
    if (syncState.readonly && current.metadataVersion) {
      if (!$('knowledge-conflict').hidden && !confirmedKnowledge) {
        $('knowledge-review-status').textContent = '请先查看并确认电脑端版本。';
        $('knowledge-conflict').scrollIntoView({ block: 'center' });
        return;
      }
      if (!changes.size) call('outboxClose');
      else call('outboxUpdate', { ...input, metadataVersion: current.metadataVersion,
        confirmedRevision: confirmedKnowledge?.revision, confirmedMetadata: confirmedKnowledge?.metadataVersion });
    } else call(syncState.readonly ? 'outboxSave' : 'save', input);
    editor.destroy();
    editor = undefined;
    const previous = current.revision ? current : null;
    read(current.id);
    patchKnowledge(current.id, current, previous);
  } finally {
    saving = $('save').disabled = false;
    editor?.setEditable(true);
  }
});
$('backup').onclick = attempt(() => call('backup'));
$('backup-outbox').onclick = attempt(() => {
  $('library-menu').open = false;
  call('outboxBackup');
});
$('import').onclick = attempt(() => {
  $('library-menu').open = false;
  call('import');
});
$('backup').addEventListener('click', () => { $('library-menu').open = false; });
for (const button of document.querySelectorAll('[data-page]')) button.onclick = attempt(async () => {
  if (journal.editing() && !await journal.cancel()) return;
  if (screen === 'sync' && syncBusy) return;
  if (screen === 'draft' && !closeDraft()) return;
  if (Object.hasOwn(pages, screen)) positions.set(screen, content.scrollTop);
  page = button.dataset.page;
  history.length = 0;
  view(page);
});
window.chronicleBack = () => {
  if (workEditor.back()) return true;
  const picker = document.querySelector('.draft-tags[open]');
  if (picker) { picker.close(); return true; }
  if ($('tag-dialog').open) { $('tag-dialog').dispatchEvent(new Event('cancel', { cancelable: true })); return true; }
  if (filterDialog.open) { filterDialog.close('cancel'); return true; }
  if (screen === 'sync') {
    if (!syncBusy) view(page);
    return true;
  }
  if ($('library-menu').open) { $('library-menu').open = false; return true; }
  if (screen === 'journal') {
    const back = journal.back();
    if (back instanceof Promise) void back.catch(report);
    if (back) return true;
  }
  if (Object.hasOwn(pages, screen)) return false;
  try {
    if (screen === 'draft') closeDraft();
    else backDetail();
  } catch (error) { report(error); }
  return true;
};
window.chronicleBackupResult = ok => {
  status.textContent = ok ? '导出成功' : '导出失败，资料保持原样';
};
function refreshSync() {
  syncState = call('syncStatus');
  if (screen === 'works') $('new').hidden = !syncState.readonly;
  renderSyncButton();
  $('sync-info').textContent = (syncState.readonly ? '可离线管理作品、笔记与知识关联。知识和随记均可离线新增、编辑、删除和管理标签，重连后可提交。' : '当前为独立本地库。') +
    (syncState.paired ? ' 电脑已配对。' : ' 尚未配对。') +
    (syncState.last ? ' 上次成功 ' + new Date(syncState.last).toLocaleString() + '。手机发送 ' +
      syncState.upload.toLocaleString() + ' 字节，收到 ' + syncState.download.toLocaleString() + ' 字节，耗时 ' +
      syncState.milliseconds + ' 毫秒。提交并同步时，两项数字包含提交和快照两个阶段的传输正文。' : '');
  $('sync-pair').disabled = $('sync-back').disabled = syncBusy;
  $('sync-now').disabled = syncBusy || !syncState.paired;
  $('sync-upload').hidden = !syncState.readonly;
  $('sync-upload').disabled = syncBusy || !syncState.paired;
}

const pendingCount = () => journalPending + pendingTags + works.filter(work => work.queueStatus).length +
  (catalogLoaded ? knowledgePages.pending() : notes.filter(note => note.queueStatus).length);
function renderSyncButton() {
  const button = $('sync-quick');
  const count = pendingCount();
  const text = syncBusy ? '同步中' : syncTone === 'success' ? '已同步' : syncTone === 'error' ? '重试' : '同步';
  button.disabled = syncBusy;
  button.dataset.state = syncBusy ? 'busy' : syncTone;
  button.setAttribute('aria-label', [
    syncState.paired ? text : '同步，尚未配对',
    count ? `${count} 条待处理` : '',
  ].filter(Boolean).join('，'));
  $('sync-icon').textContent = syncBusy ? '↻' : syncTone === 'success' ? '✓' : syncState.paired ? '↻' : '⛓';
  $('sync-label').textContent = text;
  $('sync-count').hidden = !count;
  $('sync-count').textContent = count;
}

function renderSyncFeedback() {
  const host = $('sync-feedback');
  const last = syncState.last ? '上次同步 ' + new Date(syncState.last).toLocaleString() : '';
  const count = pendingCount();
  const pending = count ? `${count} 条待同步` : '';
  const text = (feedback ? [feedback, !syncBusy && syncTone === 'error' ? last : ''] : [pending, last])
    .filter(Boolean).join(' · ');
  host.hidden = !text || screen === 'journal' && journalPane !== 'list' || document.body.classList.contains('editing') || !(Object.hasOwn(pages, screen) || screen === 'sync');
  host.dataset.state = syncTone;
  host.replaceChildren(text);
  if (feedback && syncTone === 'error' && screen !== 'sync') {
    host.append(action('同步设置', openSyncSettings));
  }
}

function setSyncFeedback(text, tone = '') {
  feedback = text;
  syncTone = tone;
  renderSyncButton();
  renderSyncFeedback();
}

function openSyncSettings() {
  if (journal.editing()) throw new Error('请先处理未保存随记');
  positions.set(screen, content.scrollTop);
  refreshSync();
  view('sync');
}
$('sync-open').onclick = attempt(openSyncSettings);
$('sync-quick').onclick = attempt(() => {
  if (!syncState.paired) openSyncSettings();
  else beginSync(syncState.readonly ? 'syncUpload' : 'syncStart');
});
$('sync-back').onclick = attempt(() => { if (!syncBusy) view(page); });
function beginSync(operation, payload) {
  if (syncBusy) return;
  if (editor || journal.editing() || $('work-dialog').open) throw new Error('请先处理未保存草稿');
  try { call(operation, payload); }
  catch (error) { setSyncFeedback(error.message, 'error'); return; }
  syncBusy = true;
  refreshSync();
  setSyncFeedback('正在连接电脑…');
}
$('sync-pair').onclick = attempt(() => {
  beginSync('syncPair', { address: $('sync-address').value, port: Number($('sync-port').value),
    pin: $('sync-pin').value, code: $('sync-code').value });
  $('sync-code').value = $('sync-pin').value = '';
});
$('sync-now').onclick = attempt(() => beginSync('syncStart'));
$('sync-upload').onclick = attempt(() => beginSync('syncUpload'));
window.chronicleSyncError = message => {
  syncBusy = false;
  refreshSync();
  refreshAfterSync();
  void refreshJournal().catch(report);
  const pending = syncState.readonly ? call('queueStatuses').rows : [];
  const uploaded = pending.some(note => note.queueStatus === 'uploaded');
  const unknown = pending.some(note => note.queueStatus === 'unknown');
  const detail = uploaded ? '已有资料上传，手机副本尚待更新。' :
    unknown ? '部分提交仍待电脑确认。' : '';
  setSyncFeedback(message + (detail ? ' ' + detail : ''), 'error');
};
window.chronicleSyncProgress = message => { setSyncFeedback(message); };
window.chronicleSyncResult = async result => {
  try {
    if (result === 'ready') {
      if (editor || journal.editing() || $('work-dialog').open) throw new Error('有未保存草稿，无法替换资料');
      await validateStaged('syncNext');
      call('syncCommit');
    }
    syncBusy = false;
    refreshSync();
    if (result === 'paired') { setSyncFeedback('配对成功，可以开始同步'); return; }
    await refreshJournal();
    if (screen === 'journal') journal.showList();
    const detailRemoved = refreshAfterSync();
    const remaining = pendingCount();
    const time = syncState.last ? new Date(syncState.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const message = remaining ? `手机资料已核对，仍有 ${remaining} 条待处理` :
      ['同步完成', time, result === 'unchanged' ? '资料无变化' : ''].filter(Boolean).join(' · ');
    setSyncFeedback(message + (detailRemoved ? '。原条目已不存在，已返回列表。' : ''), remaining ? 'error' : 'success');
  } catch (error) {
    call('syncCancel');
    window.chronicleSyncError(error.message);
  }
};

function refreshAfterSync() {
  const scroll = content.scrollTop;
  refresh();
  if (screen === 'reader' || screen === 'work-reader') {
    const knowledge = screen === 'reader';
    if (knowledge && !notes.some(note => note.id === activeId)) knowledgePages.complete();
    if (!(knowledge ? notes : works).some(row => row.id === activeId)) {
      history.length = 0;
      view(page);
      return true;
    }
    if (knowledge) read(activeId);
    else readWork(activeId);
  }
  content.scrollTop = scroll;
  return false;
}

async function validateStaged(operation) {
  let after = '';
  for (let count = 0; ; count++) {
    const { done, id, document, assets } = call(operation, { after });
    if (done) break;
    const { attachments } = validatePersonalDocument(document, name => Object.hasOwn(assets, name) ? assets[name] : undefined);
    if (attachments.size !== Object.keys(assets).length) throw new Error('快照图片授权不一致');
    after = id;
    if (count % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
}
window.chronicleImportReady = async ready => {
  if (!ready) {
    status.textContent = '无法读取或校验快照。请选择桌面导出的 SQLite 备份。手机资料保持原样。';
    return;
  }
  try {
    status.textContent = '正在校验正文和图片授权…';
    await validateStaged('importNext');
    if (screen === 'draft' || journal.editing()) throw new Error('请先退出编辑，再导入备份');
    if (!confirm('将桌面快照导入当前空库？手机更改不会写回电脑。')) {
      call('importCancel');
      status.textContent = '已取消导入';
      return;
    }
    call('importCommit');
    journalLoaded = false;
    refresh();
    history.length = 0;
    page = 'works';
    view(page);
    status.textContent = '桌面快照已导入';
  } catch (error) {
    call('importCancel');
    report(error);
  }
};
try {
  ({ works, notes, journalPending } = call('listWorks'));
  refreshSync();
  renderWorks();
  view(page);
} catch (error) { report(error); }
