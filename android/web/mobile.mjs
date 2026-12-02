import { createRichEditor } from '../../public/rich-editor.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../../personal-document-schema.mjs';
import { describe } from '../../public/chronology.mjs';
import { mobileTimelineRows, mountTimeline } from './timeline.mjs';

const $ = id => document.getElementById(id);
const status = $('status');
const report = error => { status.textContent = error.message; };
let notes = [];
let tags = [];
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

function call(operation, value = {}) {
  const response = JSON.parse(Chronicle.request(operation, JSON.stringify(value)));
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
function view(name) {
  screen = name;
  for (const section of [...Object.keys(pages), 'work-reader', 'reader', 'draft', 'sync']) $(section).hidden = section !== name;
  $('new').hidden = name !== 'catalog';
  $('edit').hidden = $('remove').hidden = Boolean(syncState.readonly && !editablePending(current));
  $('import').hidden = Boolean(syncState.readonly);
  $('backup-outbox').hidden = !syncState.readonly;
  $('tag-create').hidden = Boolean(syncState.readonly);
  $('library-menu').hidden = !Object.hasOwn(pages, name);
  $('library-menu').open = false;
  $('page-title').textContent = name === 'draft' ? (current.revision ? '编辑知识' : '新增知识') : name === 'sync' ? '连接' : pages[page];
  showReplicaBadge();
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
  draft: '待提交', unknown: '等待服务器确认', uploaded: '已上传，待重新同步',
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
  ({ notes, tags, works, relations } = call('list'));
  renderList();
  renderWorks();
  timeline.update(mobileTimelineRows(works, notes, tags));
}
function renderList() {
  const query = $('search').value.trim().toLocaleLowerCase();
  const visible = notes.filter(note => (note.title + '\n' + note.text).toLocaleLowerCase().includes(query));
  $('notes').replaceChildren(...visible.map(note => listEntry(label(note),
    [note.text.slice(0, 110), tagNames(note.tagIds), queueLabel(note)], () => openDetail('knowledge', note.id))));
  if (!visible.length) {
    const empty = document.createElement('li');
    empty.textContent = query ? '没有匹配的知识' : '暂无知识';
    $('notes').append(empty);
  }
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
  const query = $('work-search').value.trim().toLocaleLowerCase();
  const visible = works.filter(work => [work.title, work.type, work.synopsis, work.notes]
    .some(value => value?.toLocaleLowerCase().includes(query)));
  visible.sort((a, b) => experienceDate(b).localeCompare(experienceDate(a)));
  $('work-list').replaceChildren(...(visible.length
    ? visible.map(work => listEntry(work.title,
      [[work.type, experienceText(work)].filter(Boolean).join(' · '), work.notes],
      () => openDetail('work', work.id)))
    : [el('li', query ? '没有匹配的作品' : '暂无作品。可从右上角导入桌面备份。')]));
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
$('back').onclick = $('work-back').onclick = attempt(backDetail);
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
  if (syncBusy) return;
  if (screen === 'draft' && !closeDraft()) return;
  if (Object.hasOwn(pages, screen)) positions.set(screen, content.scrollTop);
  page = button.dataset.page;
  history.length = 0;
  view(page);
});
window.chronicleBack = () => {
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
  showReplicaBadge();
  $('sync-info').textContent = (syncState.readonly ? '现有同步知识只读。离线新增可在知识库保存，稍后手动提交。' : '当前为独立本地库。') +
    (syncState.paired ? ' 电脑已配对。' : ' 尚未配对。') +
    (syncState.last ? ' 上次成功 ' + new Date(syncState.last).toLocaleString() + '。手机发送 ' +
      syncState.upload.toLocaleString() + ' 字节，收到 ' + syncState.download.toLocaleString() + ' 字节，耗时 ' +
      syncState.milliseconds + ' 毫秒。提交并同步时，两项数字包含提交和快照两个阶段的传输正文。' : '');
  $('sync-pair').disabled = $('sync-back').disabled = syncBusy;
  $('sync-now').disabled = syncBusy || !syncState.paired;
  $('sync-upload').hidden = !syncState.readonly;
  $('sync-upload').disabled = syncBusy || !syncState.paired;
}
function showReplicaBadge() {
  $('replica-mode').hidden = !syncState.readonly || screen === 'draft' || screen === 'reader' && Boolean(current?.queueStatus);
}
$('sync-open').onclick = attempt(() => {
  positions.set(screen, content.scrollTop);
  refreshSync();
  view('sync');
});
$('sync-back').onclick = attempt(() => { if (!syncBusy) view(page); });
function beginSync(operation, payload) {
  if (editor || screen !== 'sync' || syncBusy) throw new Error('请先处理未保存草稿');
  call(operation, payload);
  syncBusy = true;
  refreshSync();
  status.textContent = '正在连接电脑…';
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
  refresh();
  status.textContent = message;
};
window.chronicleSyncProgress = message => { status.textContent = message; };
window.chronicleSyncResult = async result => {
  try {
    if (result === 'ready') {
      if (editor) throw new Error('有未保存草稿，无法替换资料');
      await validateStaged('syncNext');
      call('syncCommit');
      refresh();
      history.length = 0;
    }
    syncBusy = false;
    refreshSync();
    if (result === 'unchanged') refresh();
    status.textContent = { paired: '配对成功', unchanged: '没有变化，保留当前副本', ready: '已更新只读副本' }[result];
  } catch (error) {
    call('syncCancel');
    window.chronicleSyncError(error.message);
  }
};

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
