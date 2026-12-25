import { call } from './bridge.mjs';
import { createRichEditor } from '../../public/rich-editor.mjs';
import { experienceError, workTypes } from '../../public/experience.mjs';
import { renderPersonalDocument, validatePersonalDocument } from '../../personal-document-schema.mjs';

const $ = id => document.getElementById('work-' + id);
const fields = ['title', 'type', 'status', 'region', 'period', 'basis', 'rating', 'synopsis', 'notes', 'links'];
const dates = ['startedOn', 'endedOn', 'durationMinutes'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function mountWorkEditor({ imageData, getNotes, changed, report }) {
  const dialog = $('dialog'), form = $('form'), choices = $('targets'), review = $('review');
  form.elements.namedItem('type').replaceChildren(...workTypes.map(type => new Option(type, type)));
  let id, state, editor, initial, selected, notes, granted;
  const error = e => { $('error').textContent = e.message; };
  function handle(fn) {
    return async event => {
      event.preventDefault();
      try { await fn(); } catch (e) { if (dialog.open) error(e); else report(e); }
    };
  }
  function close() {
    editor?.destroy();
    editor = undefined;
    $('editor').replaceChildren();
    call('outboxClose');
    dialog.close();
  }
  function values() {
    return Object.fromEntries(new FormData(form));
  }
  function cancel() {
    const dirty = editor ? editor.pending() || editor.sourceChanged() || !same(editor.getDocument(), initial) :
      !same(values(), initial) || targetsChanged();
    if (!dirty || confirm('放弃未保存的修改？')) close();
  }
  const targetsChanged = () => !same([...selected].sort(), [...(state.targets ?? [])].sort());
  function targetCount() {
    choices.querySelector('summary').textContent = '关联知识 · ' + selected.size;
  }
  function targets() {
    targetCount();
    const query = choices.querySelector('input').value.trim().toLowerCase();
    const list = choices.querySelector('div');
    const index = new Map(notes.map(note => [note.id, note]));
    const ids = new Set([...selected, ...index.keys()]);
    list.replaceChildren();
    let shown = 0;
    for (const key of ids) {
      const note = index.get(key);
      const title = note ? note.title || '无标题知识' : '失效关联，请取消';
      if (!title.toLowerCase().includes(query)) continue;
      if (!selected.has(key) && ++shown > 50) { list.append('请搜索以查看其他知识'); break; }
      const label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(key);
      box.disabled = !box.checked && Boolean(note?.queueStatus);
      box.onchange = () => {
        if (box.checked) selected.add(key);
        else selected.delete(key);
        targetCount();
      };
      label.append(box, title + (note?.queueStatus ? '（待同步）' : ''));
      list.append(label);
    }
    if (!list.childNodes.length) list.append('没有匹配的知识');
  }

  function showConflict() {
    $('conflict').hidden = !state.rejected;
    $('confirm').checked = false;
    review.open = false;
    const pc = state.computer;
    review.hidden = !pc;
    if (!state.rejected) return;
    if (!pc) {
      error(new Error('电脑中已无该作品。请先复制原稿，再放弃修改。'));
      return;
    }
    const work = pc.work;
    const changes = [state.metadataChanged && '作品资料', state.linksChanged && '知识关联',
      state.noteAction === 'save' && '笔记正文和图片', state.noteAction === 'delete' && '删除笔记及其关联'].filter(Boolean);
    review.querySelector('summary').textContent = '核对电脑版本 · 手机修改了' + changes.join('、');
    const titles = pc.targets.map(key => notes.find(note => note.id === key)?.title || key);
    review.querySelector('p').textContent = [work.title, [work.type, work.status, work.region, work.period, work.basis].filter(Boolean).join(' · '),
      work.rating && '评分 ' + work.rating, ...dates.map(key => work.experience?.[key]), work.synopsis, work.notes, work.links,
      '关联知识 ' + (titles.join('、') || '无'), '笔记关联 ' + pc.noteLinks + ' 条，专题引用 ' + pc.topics.length + ' 处',
      state.noteAction === 'delete' && '手机原稿将删除作品笔记及其关联'].filter(Boolean).join('\n');
    review.querySelector('article').innerHTML = pc.document ?
      renderPersonalDocument(pc.document, name => '/api/work-review/' + id + '/assets/' + name) : '电脑端无笔记';
  }
  function open(key, writing = false) {
    notes = getNotes();
    id = key;
    state = call('outboxWorkBegin', { id });
    $('error').textContent = '';
    const work = state.work ?? {};
    $('heading').textContent = writing ? '作品笔记' : state.work ? '编辑作品' : '新增作品';
    $('writing').hidden = !writing;
    form.hidden = writing;
    showConflict();
    dialog.showModal();
    dialog.querySelector('.work-scroll').scrollTop = 0;
    if (writing) {
      const assets = granted = new Map(Object.entries(state.assets ?? {}));
      editor = createRichEditor($('editor'), {
        assetsUrl: () => '/api/works/' + key + '/assets',
        markdownImport: false, markdownSource: true, onError: error,
        pickImage: () => $('image').click(),
        async discard(name) {
          call('outboxWorkDiscard', { id: key, name });
          assets.delete(name);
        },
        async upload(file) {
          if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
          const image = call('outboxWorkUpload', { id: key, mime: file.type, data: await imageData(file) });
          assets.set(image.name, image.attachmentId);
          return image;
        },
      });
      editor.setDocument(state.document);
      initial = editor.getDocument();
    } else {
      form.reset();
      for (const field of fields) if (work[field] != null) form.elements[field].value = work[field];
      for (const field of dates) form.elements[field].value = work.experience?.[field] ?? '';
      selected = new Set(state.targets);
      choices.open = false;
      targets();
      initial = values();
      if (!state.work) form.elements.title.focus();
    }
  }
  function save() {
    const input = { id, revision: state.revision };
    if (state.rejected) {
      if (!$('confirm').checked || !state.computer) throw new Error('请先核对电脑版本并确认覆盖');
      input.confirmedRevision = state.computer.revision;
    }
    if (editor) {
      if (editor.pending()) throw new Error('请等待图片处理完成');
      const document = editor.documentForSave();
      if (!state.document || !same(document, initial)) {
        validatePersonalDocument(document, name => granted.get(name));
        input.noteAction = 'save';
        input.document = document;
      } else if (!state.rejected) return close();
    } else {
      if (!form.reportValidity()) return;
      const data = values();
      data.title = data.title.trim();
      if (!data.title) throw new Error('请输入作品名称');
      input.patch = Object.fromEntries(fields.filter(key => !state.work || data[key] !== initial[key]).map(key => [key, data[key]]));
      if (input.patch.rating) input.patch.rating = String(Number(input.patch.rating));
      if (dates.some(key => data[key] !== initial[key])) {
        const experience = { ...state.work?.experience };
        for (const key of dates) {
          if (!data[key]) delete experience[key];
          else experience[key] = key === 'durationMinutes' ? Number(data[key]) : data[key];
        }
        const message = experienceError(experience);
        if (message) throw new Error(message);
        input.patch.experience = experience;
      }
      if (targetsChanged()) input.targets = [...selected];
      if (!state.rejected && !Object.keys(input.patch).length && !input.targets) return close();
    }
    call('outboxWorkSave', input);
    close();
    changed(id);
  }
  $('image').onchange = handle(async () => {
    const files = [...$('image').files];
    $('image').value = '';
    await editor?.insertFiles(files);
  });
  $('cancel').onclick = dialog.oncancel = handle(cancel);
  $('save').onclick = form.onsubmit = handle(save);
  choices.querySelector('input').oninput = targets;
  review.querySelector('article').onclick = event => event.preventDefault();
  function actions(work, allowed) {
    const { id, queueStatus, deleting, hasNote } = work;
    $('actions').hidden = !allowed || ['uploaded', 'unknown'].includes(queueStatus);
    $('edit').hidden = $('write').hidden = deleting;
    $('unwrite').hidden = !hasNote || deleting || queueStatus === 'rejected';
    $('write').textContent = hasNote ? '编辑笔记' : '写笔记';
    $('remove').textContent = deleting ? '撤销删除' : queueStatus ? '放弃原稿' : '删除作品';
    $('edit').onclick = handle(() => open(id));
    $('write').onclick = handle(() => open(id, true));
    $('unwrite').onclick = handle(() => {
      const { revision, noteLinks } = call('outboxWorkGet', { id });
      if (!confirm('删除笔记和笔记图片？将解除 ' + noteLinks + ' 条笔记关联，保留作品。')) return;
      call('outboxWorkBegin', { id });
      try { call('outboxWorkSave', { id, revision, noteAction: 'delete' }); }
      finally { call('outboxClose'); }
      changed(id);
    });
    $('remove').onclick = handle(() => {
      const data = call('outboxWorkGet', { id });
      const prompt = queueStatus ? deleting ? '撤销待同步删除？' : '放弃这份作品原稿及其待提交笔记和关联修改？' :
        '删除《' + work.title + '》' + (hasNote ? '及其笔记和图片' : '') + '？将解除 ' + data.linksCount +
        ' 条关联，' + data.topics.length + ' 处专题引用将保留失效占位。同步前可撤销。';
      if (!confirm(prompt)) return;
      call(queueStatus ? 'outboxWorkDrop' : 'outboxWorkDelete', { id, revision: data.revision });
      changed(id);
    });
  }
  return { actions, create: () => open(crypto.randomUUID()), back() {
    if (!dialog.open) return false;
    cancel();
    return true;
  } };
}
