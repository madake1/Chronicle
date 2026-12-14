import { createTagManager } from './tag-manager.mjs';

const tagDialog = `  <dialog id="tag-dialog" aria-labelledby="tag-heading" data-pane="tree">
    <div class="dialog-head">
      <h2 id="tag-heading">管理标签</h2><button id="tag-management-close" type="button" aria-label="关闭">×</button>
    </div>
    <div class="tag-manager-toolbar">
      <input id="tag-management-search" type="search" aria-label="搜索标签名称或路径" placeholder="搜索标签名称或路径">
      <button id="new-root-tag" type="button">＋ 新建顶级标签</button>
    </div>
    <div class="tag-manager-panes">
      <section class="tag-manager-tree-pane" aria-labelledby="tag-tree-heading">
        <h3 id="tag-tree-heading">标签树</h3>
        <p class="meta">随记数量含下级并去重</p>
        <div id="tag-management-tree" tabindex="0"></div>
      </section>
      <section class="tag-manager-detail-pane" aria-label="标签详情">
        <button id="tag-management-back" type="button">← 返回标签树</button>
        <p id="tag-management-empty" class="meta">从标签树选择一个标签，或在上方新建顶级标签。</p>
        <div id="tag-management-actions" hidden>
          <h3 id="tag-management-selection"></h3>
          <p id="tag-management-path" class="meta"></p>
          <p id="tag-management-count" class="meta"></p>
          <div class="tag-selected-actions" role="group" aria-label="选中标签的操作">
            <button type="button" data-tag-action="child">添加子标签</button>
            <button type="button" data-tag-action="rename">重命名</button>
            <button type="button" data-tag-action="move">移动</button>
            <button type="button" data-tag-action="delete">删除</button>
          </div>
        </div>
        <div id="tag-management-editor"></div>
      </section>
    </div>
    <p id="tag-management-status" role="status"></p>
  </dialog>
`;

const label = note => note.title || '无标题随记';
const stateLabel = note => ({
  draft: '待同步', unknown: '等待电脑确认', uploaded: '已上传，待更新副本',
  rejected: note.receipt?.code === 'journal-revision-conflict' ? '电脑端已修改' : '提交被拒绝',
})[note.queueStatus];

export function filterJournal(notes, tags, query, filter) {
  const byId = new Map(tags.map(tag => [tag.id, tag]));
  const matches = note => note.tagIds.some(id => {
    for (let tag = byId.get(id); tag; tag = byId.get(tag.parentId)) {
      if (tag.id === filter) return true;
    }
    return false;
  });
  const needle = query.trim().toLowerCase();
  return notes.filter(note => {
    if (filter === 'untagged' ? note.tagIds.length : filter && !matches(note)) return false;
    return [note.title, note.text, ...note.tagIds.map(id => byId.get(id)?.path)]
      .some(value => value?.toLowerCase().includes(needle));
  }).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

export function mountJournal(host, { api, createRichEditor, render, onChange = () => {}, mobile }) {
  host.innerHTML = `
    <div class="journal-list">
      ${mobile ? `
      <div class="search-row">
        <input type="search" aria-label="搜索标题、正文或标签" placeholder="搜索随记…">
        <button type="button" data-action="filter">筛选</button>
      </div>
      <div class="list-summary"><span class="journal-summary"></span>
        <select aria-label="随记排序"><option value="date">随记日期</option><option value="updatedAt">最近更新</option></select>
      </div>` : `
      <div class="knowledge-page-actions search-row">
        <input type="search" aria-label="搜索随记" placeholder="搜索标题、正文或标签">
        <select aria-label="按随记标签筛选"></select>
        <button type="button" data-action="tags">管理标签</button>
        <button type="button" data-action="new" class="primary">＋ 记录随记</button>
      </div>`}
      <ul class="catalog journal-results"></ul>
    </div>
    <section class="journal-reader" hidden>
      ${mobile ? '' : `<div class="journal-actions"><button type="button" data-action="back">返回</button>
        <button type="button" data-action="edit">编辑</button><button type="button" data-action="delete">删除</button></div>`}
      <h2></h2><p class="meta"></p><article class="note-preview"></article>
    </section>
    <form class="journal-draft" hidden>
      ${mobile ? `
        <div class="mobile-draft-tools">
          <div class="mobile-draft-row">
            <input name="title" maxlength="180" aria-label="标题（可选）" placeholder="标题（可选）">
            <button type="button" class="mobile-draft-toggle" aria-expanded="false" aria-controls="journal-format" hidden>正文格式 ▾</button>
          </div>
          <div id="journal-format" class="mobile-draft-format"></div>
        </div>` : `
        <div class="journal-actions"><button type="button" data-action="cancel">取消</button>
          <button type="submit" class="primary">保存随记</button></div>
        <label>随记日期 <input type="date" required></label>
        <label>标题（可选） <input name="title" maxlength="180"></label>`}
      ${mobile ? `<section class="journal-conflict" hidden>
        <p>电脑端随记已变更，你的草稿仍保留。</p>
        <button type="button" data-action="review-version">查看电脑端版本</button>
        <div class="journal-conflict-version" hidden>
          <h3></h3><p class="meta"></p><p class="review-tags"></p><article class="note-preview"></article>
          <button type="button" data-action="confirm-version">已核对，允许覆盖此版本</button>
        </div>
        <p class="journal-conflict-status" role="status"></p>
      </section>` : ''}
      <div class="journal-editor"></div>
      ${mobile ? '<label>随记日期 <input type="date" required></label>' : ''}
      <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple>
      ${mobile ? '<dialog class="draft-tags" aria-label="选择标签"><div class="journal-tag-choices draft-tag-list"></div></dialog>'
        : '<details><summary>标签</summary><div class="journal-tag-choices"></div></details>'}
    </form>
    <button type="button" data-action="clear-tags" hidden>清除被拒绝的标签操作</button>
    <p class="journal-status" role="status"></p>${tagDialog}`;
  const find = selector => host.querySelector(selector);
  const search = find('input[type=search]');
  const selection = find('select');
  const draft = find('form');
  const date = find('input[type=date]');
  const title = find('input[name=title]');
  const file = find('input[type=file]');
  const format = mobile?.bind(draft);
  const list = find('.journal-list');
  const reader = find('.journal-reader');
  const status = find('.journal-status');
  const results = find('.journal-results');
  const control = name => find('[data-action=' + name + ']');
  let notes = [], tags = [], current, editor, baseline, busy = false;
  let available = true;
  let reviewed, confirmedRevision;
  const conflict = find('.journal-conflict');
  const conflictVersion = find('.journal-conflict-version');
  const conflictStatus = find('.journal-conflict-status');
  const readerActions = note => ({
    edit: !['unknown', 'uploaded'].includes(note.queueStatus) && note.kind !== 'journal-delete',
    remove: !['unknown', 'uploaded'].includes(note.queueStatus) &&
      (note.kind !== 'journal-delete' || ['draft', 'rejected'].includes(note.queueStatus)),
    removeLabel: note.kind === 'journal-delete' ? '撤销待同步删除' : '删除',
  });

  const show = pane => {
    for (const section of [list, reader, draft]) section.hidden = section !== pane;
    mobile?.show(pane === draft ? 'draft' : pane === reader ? 'reader' : 'list', current,
      pane === reader ? readerActions(current) : { available });
  };
  const safe = action => async event => {
    event?.preventDefault();
    if (busy) return;
    status.textContent = '';
    busy = true;
    try { await action(); } catch (error) { status.textContent = error.message; }
    finally { busy = false; }
  };
  const tagPath = (row, index) => {
    const names = [row.name];
    for (let tag = index.get(row.parentId); tag; tag = index.get(tag.parentId)) names.unshift(tag.name);
    return { path: names.join(' / '), depth: names.length - 1 };
  };
  const withPaths = rows => {
    const index = new Map(rows.map(row => [row.id, row]));
    const descendants = new Map(rows.map(row => [row.id, new Set()]));
    for (const note of notes) for (const id of note.tagIds) {
      for (let tag = index.get(id); tag; tag = index.get(tag.parentId)) descendants.get(tag.id).add(note.id);
    }
    return rows.map(row => {
      const { path, depth } = tagPath(row, index);
      return { ...row, path, depth, count: descendants.get(row.id).size,
        directCount: notes.filter(note => note.tagIds.includes(row.id)).length };
    }).sort((a, b) => a.path.localeCompare(b.path, 'zh-CN') || a.id.localeCompare(b.id));
  };
  const manager = createTagManager(find('#tag-dialog'), {
    paths: () => tags, itemLabel: '随记',
    async changeTag(id, method, payload) {
      const result = await api.tag(id, method, payload);
      await refresh();
      onChange();
      return result;
    },
  });

  function draw() {
    if (mobile) {
      const { rows, filterCount } = mobile.results(notes, tags, search.value, selection.value);
      control('filter').textContent = filterCount ? `筛选 · ${filterCount}` : '筛选';
      find('.journal-summary').textContent = `${filterCount ? '筛选结果' : '全部随记'} · ${rows.length} 条`;
      results.replaceChildren(...(rows.length ? rows.map(note =>
        mobile.card(note, tags, stateLabel(note), safe(() => read(note.id)))) :
        [Object.assign(document.createElement('li'), { textContent: search.value.trim() || filterCount ? '没有匹配的随记' : '暂无随记' })]));
      return;
    }
    const matches = filterJournal(notes, tags, search.value, selection.value);
    results.replaceChildren(...matches.map(note => {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label(note);
      const detail = document.createElement('small');
      detail.textContent = [note.date, note.kind === 'journal-delete' ? '删除' : '', stateLabel(note),
        ...note.tagIds.map(id => tags.find(tag => tag.id === id)?.name)].filter(Boolean).join(' · ');
      button.append(detail);
      if (note.text) {
        const excerpt = document.createElement('small');
        excerpt.textContent = note.text.replace(/\s+/g, ' ').slice(0, 120);
        button.append(excerpt);
      }
      button.onclick = safe(() => read(note.id));
      li.append(button);
      return li;
    }));
    if (!matches.length) results.textContent = search.value || selection.value ? '没有匹配的随记' : '暂无随记';
  }

  async function refresh() {
    const state = await api.list();
    notes = state.notes;
    tags = withPaths(state.tags);
    available = !state.upgradeRequired;
    if (mobile) {
      control('filter').disabled = !available;
      if (!list.hidden) mobile.show('list', current, { available });
    } else {
      const previous = selection.value;
      selection.replaceChildren(new Option('全部标签', ''), new Option('无标签', 'untagged'),
        ...tags.map(tag => new Option(tag.path, tag.id)));
      if ([...selection.options].some(option => option.value === previous)) selection.value = previous;
      control('new').disabled = control('tags').disabled = !available;
    }
    control('clear-tags').hidden = !state.rejectedTags;
    if (state.upgradeRequired) status.textContent = '请先同步新版电脑资料库。';
    else if (status.textContent === '请先同步新版电脑资料库。') status.textContent = '';
    draw();
    return notes.filter(note => note.queueStatus).length + (state.pendingTags ?? 0);
  }

  async function read(id) {
    current = await api.get(id);
    const actions = readerActions(current);
    const meta = reader.querySelector('.meta');
    if (mobile) {
      mobile.readerMeta(meta, current, tags, stateLabel(current));
    } else {
      control('edit').hidden = !actions.edit;
      control('delete').hidden = !actions.remove;
      control('delete').textContent = actions.removeLabel;
      meta.textContent = [current.date, stateLabel(current),
        ...current.tagIds.map(id => tags.find(tag => tag.id === id)?.name)].filter(Boolean).join(' · ');
    }
    reader.querySelector('h2').textContent = label(current);
    reader.querySelector('article').innerHTML = render(current, name => api.assets(id) + '/' + name);
    show(reader);
  }
  reader.querySelector('article').addEventListener('click', event => {
    if (api.local && event.target.closest('a')) event.preventDefault();
  });
  const value = () => ({ title: title.value, date: date.value, document: editor.getDocument(),
    tagIds: [...draft.querySelectorAll('.journal-tag-choices input:checked')].map(input => input.value) });
  async function edit(note) {
    await api.begin?.(note.id);
    current = note;
    reviewed = confirmedRevision = undefined;
    if (conflict) {
      conflict.hidden = note.receipt?.code !== 'journal-revision-conflict';
      conflictVersion.hidden = true;
      conflictStatus.textContent = '';
    }
    date.value = note.date;
    title.value = note.title;
    find('.journal-tag-choices').replaceChildren(...tags.map(tag => {
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.value = tag.id;
      check.checked = note.tagIds.includes(tag.id);
      label.style.paddingInlineStart = Math.min(tag.depth, 8) + 'rem';
      label.append(check, ' ', tag.name);
      return label;
    }));
    show(draft);
    editor = createRichEditor(find('.journal-editor'), {
      assetsUrl: () => api.assets(note.id), markdownImport: false,
      upload: file => api.upload(note.id, file), discard: async name => api.discard(note.id, name),
      pickImage: () => file.click(), onError: error => { status.textContent = error.message; },
    });
    editor.setDocument(note.document);
    format?.mount(find('.journal-editor .rich-toolbar'));
    baseline = JSON.stringify(value());
  }
  async function cancel() {
    if (!editor) return true;
    if (busy) return false;
    if ((editor.pending() || JSON.stringify(value()) !== baseline) && !confirm('放弃尚未保存的随记？')) return false;
    editor.destroy();
    editor = undefined;
    await api.close?.();
    if (current.revision) await read(current.id);
    else show(list);
    return true;
  }
  search.oninput = selection.onchange = draw;
  if (mobile) control('filter').onclick = () => mobile.openFilter(tags);
  else control('tags').onclick = () => manager.open();
  control('clear-tags').onclick = safe(async () => {
    if (!confirm('清除未能同步的标签操作？')) return;
    await api.clearTags();
    await refresh();
    onChange();
  });
  const create = safe(() => {
    if (!available) return;
    const today = new Date();
    const localDate = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    return edit({ id: crypto.randomUUID(), title: '', date: localDate, tagIds: [], revision: null,
      document: { type: 'doc', content: [{ type: 'paragraph' }] } });
  });
  const editCurrent = safe(() => edit(current));
  const remove = safe(async () => {
    if (!confirm(current.kind === 'journal-delete' ? '撤销待同步删除？' : '删除这条随记？')) return;
    await api.remove(current);
    await refresh();
    onChange();
    show(list);
  });
  if (!mobile) {
    control('new').onclick = create;
    control('back').onclick = () => show(list);
    control('edit').onclick = editCurrent;
    control('delete').onclick = remove;
    control('cancel').onclick = () => void cancel().catch(error => { status.textContent = error.message; });
  }
  if (mobile) {
    control('review-version').onclick = safe(async () => {
      reviewed = confirmedRevision = undefined;
      conflictVersion.hidden = true;
      conflictStatus.textContent = '';
      try {
        const snapshot = await api.review(current.id);
        const tree = new Map(snapshot.tags.map(tag => [tag.id, tag]));
        const paths = snapshot.tagIds.map(id => tagPath(tree.get(id), tree).path);
        conflictVersion.querySelector('.review-tags').textContent = '电脑端标签：' + (paths.join('、') || '无标签');
        conflictVersion.querySelector('h3').textContent = label(snapshot);
        conflictVersion.querySelector('.meta').textContent = snapshot.date;
        conflictVersion.querySelector('article').innerHTML = render(snapshot,
          name => api.reviewAssets(current.id) + '/' + name);
        reviewed = snapshot;
        conflictVersion.hidden = false;
      } catch (error) {
        conflictStatus.textContent = error.message;
      }
    });
    control('confirm-version').onclick = () => {
      if (!reviewed) return;
      confirmedRevision = reviewed.revision;
      conflictStatus.textContent = '已核对该版本。保存后，手机草稿将排队覆盖该版本。';
    };
    conflictVersion.querySelector('article').onclick = event => {
      if (event.target.closest('a')) event.preventDefault();
    };
  }
  file.onchange = safe(async () => {
    const files = [...file.files];
    file.value = '';
    await editor?.insertFiles(files);
  });
  draft.onsubmit = safe(async () => {
    if (editor.pending()) throw new Error('请等待图片处理完成');
    if (current.receipt?.code === 'journal-revision-conflict' && !confirmedRevision) {
      conflictStatus.textContent = '请先查看并确认要覆盖的电脑端版本。';
      conflict.scrollIntoView({ block: 'nearest' });
      return;
    }
    editor.setEditable(false);
    try {
      await api.save({ ...value(), id: current.id, revision: current.revision, confirmedRevision });
      editor.destroy();
      editor = undefined;
      await refresh();
      onChange();
      await read(current.id);
    } finally { editor?.setEditable(true); }
  });
  return { refresh, draw, create, edit: editCurrent, remove, manageTags: () => manager.open(), cancel, submit: () => draft.requestSubmit(), editing: () => Boolean(editor), back() {
    const dialog = find('#tag-dialog');
    if (dialog.open) {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      return true;
    }
    if (editor) return cancel();
    if (!reader.hidden) { show(list); return true; }
    return false;
  }, showList: () => show(list) };
}
