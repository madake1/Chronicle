import { createRichEditor } from '../../public/rich-editor.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../../personal-document-schema.mjs';

const $ = id => document.getElementById(id);
const status = $('status');
const report = error => { status.textContent = error.message; };
let notes = [];
let tags = [];
let current;
let editor;
let granted;
let baseline;
let screen = 'catalog';
let saving = false;

function call(operation, value = {}) {
  const response = JSON.parse(Chronicle.request(operation, JSON.stringify(value)));
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
function view(name) {
  screen = name;
  for (const section of ['catalog', 'reader', 'draft']) $(section).hidden = section !== name;
  for (const action of ['new', 'backup']) $(action).hidden = name !== 'catalog';
  status.textContent = '';
  window.scrollTo(0, 0);
}
function attempt(action) {
  return async event => {
    event?.preventDefault();
    try { await action(); } catch (error) { report(error); }
  };
}
const label = note => note.title || '无标题知识';
const assetPath = id => '/api/knowledge/' + id + '/assets';

function refresh() {
  ({ notes, tags } = call('list'));
  renderList();
}
function renderList() {
  const query = $('search').value.trim().toLocaleLowerCase();
  const visible = notes.filter(note => (note.title + '\n' + note.text).toLocaleLowerCase().includes(query));
  $('notes').replaceChildren(...visible.map(note => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = label(note);
    if (note.text) {
      const excerpt = document.createElement('small');
      excerpt.textContent = note.text.slice(0, 110);
      button.append(excerpt);
    }
    button.onclick = attempt(() => read(note.id));
    li.append(button);
    return li;
  }));
  if (!visible.length) {
    const empty = document.createElement('li');
    empty.textContent = query ? '没有匹配的知识' : '暂无知识';
    $('notes').append(empty);
  }
}
function read(id) {
  current = call('get', { id });
  $('read-title').textContent = label(current);
  $('body').innerHTML = renderPersonalDocument(current.document, name => assetPath(id) + '/' + name);
  view('reader');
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
  current = note;
  const id = note.id;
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
    discard: async name => { call('discard', { id, name }); authorization.delete(name); },
    async upload(file) {
      if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('无法读取图片'));
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(file);
      });
      const image = call('upload', { id, mime: file.type, data });
      authorization.set(image.name, image.attachmentId);
      return image;
    },
    onError: report,
  });
  editor.setDocument(note.document);
  baseline = JSON.stringify(draftValue());
}
function closeDraft() {
  if (saving) return;
  if ((editor.pending() || JSON.stringify(draftValue()) !== baseline) &&
      !confirm('有未保存的内容。放弃修改？')) return;
  editor.destroy();
  editor = undefined;
  if (current.revision) read(current.id);
  else view('catalog');
}
function hasBody(node) {
  return node.type === 'image' || Boolean(node.text?.trim()) || node.content?.some(hasBody);
}

$('new').onclick = attempt(() => openDraft({ id: crypto.randomUUID(), revision: null }));
$('search').oninput = renderList;
$('body').onclick = event => {
  if (event.target.closest('a')) event.preventDefault();
};
$('back').onclick = attempt(() => { refresh(); view('catalog'); });
$('edit').onclick = attempt(() => openDraft(current));
$('cancel').onclick = attempt(closeDraft);
$('remove').onclick = attempt(() => {
  if (!confirm('删除这条知识？')) return;
  call('delete', { id: current.id, revision: current.revision });
  refresh();
  view('catalog');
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
    call('save', { ...draft, id: current.id, revision: current.revision });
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
window.chronicleBack = () => {
  if (screen === 'catalog') return false;
  try {
    if (screen === 'draft') closeDraft();
    else { refresh(); view('catalog'); }
  } catch (error) { report(error); }
  return true;
};
window.chronicleBackupResult = ok => {
  status.textContent = ok ? 'SQLite 备份已导出' : '备份失败，资料保持原样';
};
try { refresh(); } catch (error) { report(error); }
