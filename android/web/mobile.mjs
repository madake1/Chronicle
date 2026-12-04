import { createRichEditor } from '../../public/rich-editor.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../../personal-document-schema.mjs';
import { describe } from '../../public/chronology.mjs';
import { mobileTimelineRows, mountTimeline } from './timeline.mjs';
import { filterKnowledge, matchesText, tagRoot } from './catalog.mjs';

const $ = id => document.getElementById(id);
const status = $('status');
const report = error => { status.textContent = error.message; };
let notes = [];
let tags = [];
let topics = [];
let tagIndex = new Map();
let memberships = new Map();
let works = [];
let relations = [];
let current;
let editor;
let granted;
let baseline;
const pages = { works: '作品库', timeline: '时间轴', catalog: '知识库' };
const positions = new Map();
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
let filterPage;

function call(operation, value = {}) {
  const response = JSON.parse(Chronicle.request(operation, JSON.stringify(value)));
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
function view(name) {
  screen = name;
  for (const section of [...Object.keys(pages), 'work-reader', 'reader', 'draft', 'sync']) $(section).hidden = section !== name;
  $('new').hidden = name !== 'catalog';
  $('sync-quick').hidden = !Object.hasOwn(pages, name);
  $('back').hidden = name !== 'reader' && name !== 'draft';
  $('reader-actions').hidden = name !== 'reader' || Boolean(syncState.readonly && !editablePending(current));
  $('draft-actions').hidden = name !== 'draft';
  $('import').hidden = Boolean(syncState.readonly);
  $('backup-outbox').hidden = !syncState.readonly;
  $('tag-create').hidden = Boolean(syncState.readonly);
  $('library-menu').hidden = !Object.hasOwn(pages, name);
  $('library-menu').open = false;
  $('page-title').textContent = name === 'draft' ? (current.revision ? '编辑知识' : '新增知识') :
    name === 'sync' ? '连接' : name === 'reader' ? '知识详情' : pages[page];
  renderSyncFeedback();
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  document.body.classList.toggle('editing', name === 'draft');
  status.textContent = '';
  content.scrollTop = positions.get(name) ?? 0;
  if (name === 'timeline') timeline.render();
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
const queueLabel = note => ({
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

function refresh() {
  let topicReferences;
  ({ notes, tags, works, relations, topics = [], topicReferences = [] } = call('list'));
  tagIndex = new Map(tags.map(tag => [tag.id, tag]));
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
  renderWorks();
  timeline.update(mobileTimelineRows(works, notes, tags));
}
function renderList() {
  const query = $('search').value;
  const visible = filterKnowledge(notes, { query, sort: $('knowledge-sort').value,
    selected: knowledgeFilters, tags: tagIndex, memberships });
  const active = updateFilterButton('knowledge-filter', knowledgeFilters);
  $('knowledge-summary').textContent = `${active ? '筛选结果' : '全部知识'} · ${visible.length} 条`;
  $('notes').replaceChildren(...(visible.length ? visible.map(knowledgeCard) :
    [el('li', query.trim() || active ? '没有匹配的知识' : '暂无知识')]));
}

function knowledgeCard(note) {
  const item = listEntry(note.title?.trim() || (note.text ? '' : label(note)), [],
    () => openDetail('knowledge', note.id));
  const button = item.firstChild;
  if (note.text) {
    const excerpt = el('span', note.text.replace(/\s+/g, ' ').slice(0, 300));
    excerpt.className = note.title?.trim() ? 'card-excerpt' : 'card-excerpt untitled';
    button.append(excerpt);
  }
  const chips = el('span');
  chips.className = 'tag-chips';
  for (const id of note.tagIds ?? []) {
    const tag = tagIndex.get(id);
    if (!tag) continue;
    let hash = 0;
    for (const char of tagRoot(tag, tagIndex)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    const chip = el('span', tag.name);
    chip.className = 'tag-chip';
    chip.dataset.tone = hash % 4;
    chips.append(chip);
  }
  const date = (note.updatedAt || note.createdAt)?.slice(0, 10);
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
  const topicTitles = (memberships.get(note.id) ?? []).map(topic => topic.title).filter(Boolean);
  if (topicTitles.length) button.append(el('small', topicTitles.join(' · ')));
  if (note.queueStatus) {
    const queue = el('small', queueLabel(note));
    queue.className = 'queue-label';
    button.append(queue);
  }
  return item;
}
function tagNames(ids = []) {
  return ids.map(id => tags.find(tag => tag.id === id)?.name).filter(Boolean).join(' · ');
}

const experienceDate = work => work.experience?.endedOn ?? work.experience?.startedOn ?? '';
function experienceText(work) {
  const { startedOn, endedOn, lastExperiencedOn, durationMinutes } = work.experience ?? {};
  return [
    startedOn && endedOn ? startedOn + ' — ' + endedOn : startedOn || endedOn || lastExperiencedOn,
    Number.isInteger(durationMinutes) ? durationMinutes + ' 分钟' : '',
  ].filter(Boolean).join(' · ');
}

function renderWorks() {
  const query = $('work-search').value;
  const visible = works.filter(work => (!workFilters.types.size || workFilters.types.has(work.type)) &&
    matchesText(query, [work.title, work.type, work.synopsis, work.notes]));
  const active = updateFilterButton('work-filter', workFilters);
  $('work-summary').textContent = `${active ? '筛选结果' : '全部作品'} · ${visible.length} 项`;
  visible.sort((a, b) => experienceDate(b).localeCompare(experienceDate(a)));
  $('work-list').replaceChildren(...(visible.length
    ? visible.map(work => listEntry(work.title,
      [[work.type, experienceText(work)].filter(Boolean).join(' · '), work.notes],
      () => openDetail('work', work.id)))
    : [el('li', query.trim() || active ? '没有匹配的作品' : '暂无作品')]));
}

function related(host, keys) {
  const targets = new Set(relations.flatMap(([first, second]) =>
    keys.includes(first) ? [second] : keys.includes(second) ? [first] : []));
  const actions = new Map();
  for (const target of targets) {
    const [type, id] = target.split(':');
    const kind = type === 'work-note' ? 'work' : type;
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
  $('work-title').textContent = work.title;
  const fields = [['分类', [work.type, work.status].filter(Boolean).join(' · ')],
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
  $('read-tags').textContent = [tagNames(current.tagIds), queueLabel(current)].filter(Boolean).join(' · ');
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
function filterOption(group, id, name) {
  const input = el('input');
  input.type = 'checkbox';
  input.name = group;
  input.value = id;
  input.checked = (filterPage === 'works' ? workFilters : knowledgeFilters)[group].has(id);
  const label = el('label');
  label.append(input, name);
  return label;
}

function tagFilterTree(parent) {
  const list = el('ul');
  for (const tag of tags.filter(tag => tag.parentId === parent)) {
    const item = el('li');
    const option = filterOption('tags', tag.id, tag.name);
    const children = tagFilterTree(tag.id);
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
  if (name === 'works') {
    const types = [...new Set(works.map(work => work.type).filter(Boolean))].sort();
    fields.replaceChildren(el('h3', '作品类型'),
      ...types.map(type => filterOption('types', type, type)));
  } else {
    const quick = el('div');
    quick.className = 'quick-filters';
    quick.append(filterOption('tags', '', '无标签知识'),
      filterOption('topics', '', '未收录专题的知识'));
    fields.replaceChildren(quick, el('h3', '标签树'), tagFilterTree(null));
  }
  filterDialog.showModal();
}

$('filter-reset').onclick = () => {
  for (const input of filterDialog.querySelectorAll('input:checked')) input.checked = false;
};
filterDialog.onclose = () => {
  if (filterDialog.returnValue !== 'apply') return;
  const filters = filterPage === 'works' ? workFilters : knowledgeFilters;
  const values = new FormData(filterDialog.querySelector('form'));
  for (const group of Object.keys(filters)) filters[group] = new Set(values.getAll(group));
  if (filterPage === 'works') renderWorks();
  else renderList();
  content.scrollTop = 0;
};
$('knowledge-filter').onclick = () => openFilters('catalog');
$('work-filter').onclick = () => openFilters('works');
$('knowledge-sort').onchange = () => { renderList(); content.scrollTop = 0; };
const selected = () => [...$('tags').querySelectorAll('input:checked')].map(input => input.value);
function renderTags(values) {
  const rows = tagRows();
  $('tag-parent').replaceChildren(new Option('无上级', ''), ...rows.map(tag => new Option(tag.path, tag.id)));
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
function draftValue() {
  return { title: $('title').value, tagIds: selected(), document: editor.getDocument() };
}

const draftTools = $('draft-tools');
const compactTools = $('draft-tools-compact');
const formatTools = $('draft-format');
const formatToggle = $('draft-tools-toggle');
const draftTitle = $('title');
let draftToolsOpen = false;
let draftViewportWidth = 0;
let draftViewportHeight = 0;

function updateDraftTools() {
  if (screen !== 'draft') return;
  if (innerWidth !== draftViewportWidth) {
    draftViewportWidth = innerWidth;
    draftViewportHeight = innerHeight;
  }
  draftViewportHeight = Math.max(draftViewportHeight, innerHeight);
  const keyboardOpen = draftViewportHeight - innerHeight > 100;
  const passedTitle = content.scrollTop > 0 &&
    draftTitle.parentElement.getBoundingClientRect().bottom <= content.getBoundingClientRect().top;
  const compact = keyboardOpen || passedTitle;
  if (!compact) draftToolsOpen = false;
  draftTools.toggleAttribute('data-compact', compact);
  compactTools.hidden = !compact;
  $('draft-tools-title').hidden = !passedTitle;
  formatTools.hidden = compact && !draftToolsOpen;
  formatToggle.setAttribute('aria-expanded', String(draftToolsOpen));
  formatToggle.textContent = draftToolsOpen ? '正文格式 ▴' : '正文格式 ▾';
}

function updateDraftToolsTitle() {
  $('draft-tools-title').textContent = draftTitle.value.trim() || '无标题知识';
}

content.addEventListener('scroll', updateDraftTools, { passive: true });
window.addEventListener('resize', updateDraftTools);
draftTitle.addEventListener('input', updateDraftToolsTitle);
formatToggle.addEventListener('pointerdown', event => event.preventDefault());
formatToggle.onclick = () => {
  draftToolsOpen = !draftToolsOpen;
  updateDraftTools();
};
$('editor').addEventListener('beforeinput', () => {
  if (!draftToolsOpen) return;
  draftToolsOpen = false;
  updateDraftTools();
});

function openDraft(note) {
  if (syncBusy || syncState.readonly && note.revision && !editablePending(note)) throw new Error('同步副本或等待确认的知识只读');
  positions.set(screen, content.scrollTop);
  positions.delete('draft');
  current = note;
  const id = note.id;
  if (syncState.readonly) call('outboxBegin', { id });
  granted = new Map(Object.entries(note.assets ?? {}));
  $('title').value = note.title ?? '';
  $('tag-name').value = '';
  renderTags(note.tagIds ?? []);
  view('draft');
  const authorization = granted;
  editor = createRichEditor($('editor'), {
    assetsUrl: () => assetPath(id),
    markdownImport: false,
    pickImage: () => $('image').click(),
    discard: async name => { call(syncState.readonly ? 'outboxDiscard' : 'discard', { id, name }); authorization.delete(name); },
    async upload(file) {
      if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('无法读取图片'));
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(file);
      });
      const image = call(syncState.readonly ? 'outboxUpload' : 'upload', { id, mime: file.type, data });
      authorization.set(image.name, image.attachmentId);
      return image;
    },
    onError: report,
  });
  editor.setDocument(note.document);
  formatTools.replaceChildren($('editor').querySelector('.rich-toolbar'));
  draftToolsOpen = false;
  updateDraftToolsTitle();
  updateDraftTools();
  baseline = JSON.stringify(draftValue());
}
function closeDraft() {
  if (saving) return false;
  if ((editor.pending() || JSON.stringify(draftValue()) !== baseline) &&
      !confirm('有未保存的内容。放弃修改？')) return false;
  editor.destroy();
  editor = undefined;
  if (syncState.readonly) call('outboxClose');
  if (current.revision) read(current.id);
  else view('catalog');
  return true;
}
function hasBody(node) {
  return node.type === 'image' || Boolean(node.text?.trim()) || node.content?.some(hasBody);
}

$('new').onclick = attempt(() => openDraft({ id: crypto.randomUUID(), revision: null }));
$('search').oninput = renderList;
$('work-search').oninput = renderWorks;
for (const pane of [$('body'), $('work-note')]) pane.onclick = event => {
  if (event.target.closest('a')) event.preventDefault();
};
$('back').onclick = attempt(() => screen === 'draft' ? closeDraft() : backDetail());
$('work-back').onclick = attempt(backDetail);
$('edit').onclick = attempt(() => openDraft(current));
$('cancel').onclick = attempt(closeDraft);
$('remove').onclick = attempt(() => {
  if (!confirm('删除这条知识？')) return;
  call(syncState.readonly ? 'outboxDelete' : 'delete', { id: current.id, revision: current.revision });
  refresh();
  backDetail();
});
$('image').onchange = attempt(async () => {
  const files = [...$('image').files];
  $('image').value = '';
  if (editor) await editor.insertFiles(files);
});
$('tag-add').onclick = attempt(() => {
  const values = selected();
  const tag = call('tag', { name: $('tag-name').value, parentId: $('tag-parent').value || null });
  refresh();
  renderTags([...values, tag.id]);
  $('tag-name').value = '';
});
$('save').onclick = attempt(async () => {
  if (saving) return;
  if (editor.pending()) throw new Error('请等待图片处理完成');
  const draft = draftValue();
  if (!hasBody(draft.document)) throw new Error('请填写知识正文');
  validatePersonalDocument(draft.document, name => granted.get(name));
  saving = $('save').disabled = true;
  editor.setEditable(false);
  try {
    call(syncState.readonly ? 'outboxSave' : 'save', { ...draft, id: current.id, revision: current.revision });
    editor.destroy();
    editor = undefined;
    refresh();
    read(current.id);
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
for (const button of document.querySelectorAll('[data-page]')) button.onclick = attempt(() => {
  if (screen === 'sync' && syncBusy) return;
  if (screen === 'draft' && !closeDraft()) return;
  if (Object.hasOwn(pages, screen)) positions.set(screen, content.scrollTop);
  page = button.dataset.page;
  history.length = 0;
  view(page);
});
window.chronicleBack = () => {
  if (filterDialog.open) { filterDialog.close('cancel'); return true; }
  if (screen === 'sync') {
    if (!syncBusy) view(page);
    return true;
  }
  if ($('library-menu').open) { $('library-menu').open = false; return true; }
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
  renderSyncButton();
  $('sync-info').textContent = (syncState.readonly ? '可离线阅读已同步资料。电脑上的已有记录在手机上只读，离线新稿可编辑并稍后提交。' : '当前为独立本地库。') +
    (syncState.paired ? ' 电脑已配对。' : ' 尚未配对。') +
    (syncState.last ? ' 上次成功 ' + new Date(syncState.last).toLocaleString() + '。手机发送 ' +
      syncState.upload.toLocaleString() + ' 字节，收到 ' + syncState.download.toLocaleString() + ' 字节，耗时 ' +
      syncState.milliseconds + ' 毫秒。提交并同步时，两项数字包含提交和快照两个阶段的传输正文。' : '');
  $('sync-pair').disabled = $('sync-back').disabled = syncBusy;
  $('sync-now').disabled = syncBusy || !syncState.paired;
  $('sync-upload').hidden = !syncState.readonly;
  $('sync-upload').disabled = syncBusy || !syncState.paired;
}

const pendingCount = () => notes.filter(note => note.queueStatus).length;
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
  host.hidden = !text || !(Object.hasOwn(pages, screen) || screen === 'sync');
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
  if (editor) throw new Error('请先处理未保存草稿');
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
  const uploaded = notes.some(note => note.queueStatus === 'uploaded');
  const unknown = notes.some(note => note.queueStatus === 'unknown');
  const detail = uploaded ? '已有知识上传，手机副本尚待更新。' :
    unknown ? '部分提交仍待电脑确认。' : '';
  setSyncFeedback(message + (detail ? ' ' + detail : ''), 'error');
};
window.chronicleSyncProgress = message => { setSyncFeedback(message); };
window.chronicleSyncResult = async result => {
  try {
    if (result === 'ready') {
      if (editor) throw new Error('有未保存草稿，无法替换资料');
      await validateStaged('syncNext');
      call('syncCommit');
    }
    syncBusy = false;
    refreshSync();
    if (result === 'paired') { setSyncFeedback('配对成功，可以开始同步'); return; }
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
    if (screen === 'draft') throw new Error('请先退出编辑，再导入备份');
    if (!confirm('将桌面快照导入当前空库？手机更改不会写回电脑。')) {
      call('importCancel');
      status.textContent = '已取消导入';
      return;
    }
    call('importCommit');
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
try { refreshSync(); refresh(); view(page); } catch (error) { report(error); }
