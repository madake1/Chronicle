import { createTagManager, tagPath, tagsWithPaths } from './tag-manager.mjs';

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

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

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

export function mountJournal(host, { api, createRichEditor, render, desktopPages, onChange = () => {}, mobile }) {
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
      <header class="knowledge-page-head">
        <nav class="knowledge-subnav" aria-label="随记板块">
          <a class="nav-link" aria-current="page" href="/journal">随记记录</a>
        </nav>
        <div class="knowledge-page-actions">
          <input id="knowledge-search" type="search" aria-label="搜索标题、正文或标签" placeholder="搜索标题、正文或标签">
          <button type="button" data-action="new" class="primary">＋ 记录随记</button>
        </div>
      </header>
      <div class="knowledge-layout">
        <aside class="knowledge-index" aria-label="标签索引">
          <div class="knowledge-actions record-navigation">
            <button type="button" data-action="all">全部随记</button>
            <button type="button" data-action="untagged">无标签随记</button>
          </div>
          <details id="tag-index" open>
            <summary>标签索引</summary><div id="tag-tree"></div>
            <button id="manage-tags" type="button" data-action="tags">管理标签</button>
          </details>
        </aside>
        <section class="knowledge-results" aria-label="随记列表">
          <div class="knowledge-list-heading"><div>
            <h1 id="list-heading" tabindex="-1">全部随记</h1><span id="list-count" class="meta" aria-live="polite"></span>
          </div></div>
          <div id="knowledge-list" class="journal-results"></div>
        </section>
      </div>`}
      ${mobile ? '<ul class="catalog journal-results"></ul>' : ''}
    </div>
    ${mobile ? `<section class="journal-reader" hidden>
      <h2></h2><p class="meta"></p><article class="note-preview"></article>
    </section>` : `<section id="reader" class="journal-reader reader-paper" aria-label="随记详情" hidden>
      <header class="reader-heading">
        <div class="reader-title-row">
          <h2 tabindex="-1"></h2>
          <div class="reader-actions">
            <button type="button" data-action="edit">编辑</button>
            <button type="button" data-action="delete">删除</button>
          </div>
        </div>
        <div class="reader-meta entry-meta"></div>
      </header>
      <button type="button" class="reader-collapse" data-action="back" aria-label="收起随记"></button>
      <article class="note-preview"></article>
    </section>`}
    <form class="journal-draft" hidden>
      ${mobile ? `
        <div class="mobile-draft-tools">
          <div class="mobile-draft-row">
            <input name="title" maxlength="180" aria-label="标题（可选）" placeholder="标题（可选）">
            <button type="button" class="mobile-draft-toggle" aria-expanded="false" aria-controls="journal-format" hidden>正文格式 ▾</button>
          </div>
          <div id="journal-format" class="mobile-draft-format"></div>
        </div>
        <section class="journal-conflict" hidden>
          <p>电脑端随记已变更，你的草稿仍保留。</p>
          <button type="button" data-action="review-version">查看电脑端版本</button>
          <div class="journal-conflict-version" hidden>
            <h3></h3><p class="meta"></p><p class="review-tags"></p><article class="note-preview"></article>
            <button type="button" data-action="confirm-version">已核对，允许覆盖此版本</button>
          </div>
          <p class="journal-conflict-status" role="status"></p>
        </section>
        <div class="journal-editor"></div>
        <label>随记日期 <input type="date" required></label>
        <dialog class="draft-tags" aria-label="选择标签"><div class="journal-tag-choices draft-tag-list"></div></dialog>` : `
        <header class="knowledge-editor-bar">
          <h1 tabindex="-1"></h1>
          <div class="note-actions">
            <button type="button" data-action="cancel">取消</button>
            <button type="submit" class="primary">保存随记</button>
          </div>
        </header>
        <div class="knowledge-editor-layout">
          <div class="knowledge-writing">
            <label class="note-edit-title">标题（可选）<input name="title" maxlength="180"></label>
            <div class="journal-editor"></div>
          </div>
          <fieldset data-note-fields>
            <label>随记日期 <input type="date" required></label>
            <details open><summary>标签</summary>
              <input class="journal-tag-search" type="search" aria-label="搜索标签" placeholder="搜索标签">
              <div class="knowledge-choices journal-tag-choices"></div>
            </details>
          </fieldset>
        </div>`}
      <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple>
    </form>
    <button type="button" data-action="clear-tags" hidden>清除被拒绝的标签操作</button>
    <p class="journal-status" role="status"></p>${tagDialog}`;
  const find = selector => host.querySelector(selector);
  const search = find('input[type=search]');
  const selection = mobile ? find('select') : null;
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
  const params = mobile ? null : new URL(location.href).searchParams;
  let selectedTag = params?.get('tag') ?? '';
  const expandedTags = new Set();
  if (params) search.value = params.get('q') ?? '';

  function desktopUrl() {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      q: search.value.trim(), tag: selectedTag, note: reader.hidden ? null : current?.id,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    history.replaceState(null, '', url);
  }

  function placeReader() {
    const old = reader.closest('[data-note-id]');
    const row = reader.hidden ? null : results.querySelector('[data-note-id="' + CSS.escape(current.id) + '"]');
    for (const item of new Set([old, row])) {
      if (!item) continue;
      item.classList.toggle('knowledge-row-open', item === row);
      const entry = item.querySelector('.knowledge-entry');
      entry.hidden = item === row;
      entry.setAttribute('aria-expanded', String(item === row));
    }
    if (row) row.append(reader);
    else results.after(reader);
  }

  function closeDesktopReader() {
    ++readerVersion;
    const previous = current?.id;
    show(list);
    results.querySelector(`[data-note-id="${CSS.escape(previous ?? '')}"] .knowledge-entry`)?.focus();
  }

  function revealTag() {
    for (let parent = tags.find(item => item.id === selectedTag)?.parentId; parent;) {
      expandedTags.add(parent);
      parent = tags.find(item => item.id === parent)?.parentId;
    }
  }

  function browse(tag) {
    selectedTag = tag;
    if (!tag) search.value = '';
    revealTag();
    pages.filter();
  }

  function desktopTree(parent = null) {
    const branch = element('ul');
    for (const tag of tags.filter(item => item.parentId === parent)) {
      const item = element('li');
      const line = element('div', '', 'tag-line');
      const select = element('button', tag.name, 'tag-filter');
      select.type = 'button';
      select.dataset.tagControl = 'select-' + tag.id;
      select.setAttribute('aria-pressed', String(tag.id === selectedTag));
      select.append(element('span', tag.count, 'tag-count'));
      select.onclick = () => browse(tag.id);
      item.append(line);
      if (tags.some(child => child.parentId === tag.id)) {
        const children = desktopTree(tag.id);
        children.id = 'tag-group-' + tag.id;
        const toggle = element('button', '', 'tag-toggle');
        toggle.type = 'button';
        toggle.setAttribute('aria-controls', children.id);
        const update = () => {
          const open = expandedTags.has(tag.id);
          children.hidden = !open;
          toggle.textContent = open ? '▾' : '▸';
          toggle.setAttribute('aria-expanded', String(open));
          toggle.setAttribute('aria-label', (open ? '折叠' : '展开') + tag.name);
        };
        toggle.onclick = () => {
          if (expandedTags.has(tag.id)) expandedTags.delete(tag.id);
          else expandedTags.add(tag.id);
          update();
        };
        update();
        line.append(toggle);
        item.append(children);
      }
      line.append(select);
      branch.append(item);
    }
    return branch;
  }

  function desktopMeta(note, interactive = false) {
    const items = note.tagIds.flatMap(id => {
      const tag = tags.find(tag => tag.id === id);
      if (!tag) return [];
      const chip = element(interactive ? 'button' : 'span', tag.name, 'knowledge-tag');
      if (interactive) {
        chip.type = 'button';
        chip.onclick = () => browse(id);
      }
      return [chip];
    });
    const date = element('time', note.date);
    date.dateTime = note.date;
    return [...items, date];
  }
  const readerActions = note => ({
    edit: !['unknown', 'uploaded'].includes(note.queueStatus) && note.kind !== 'journal-delete',
    remove: !['unknown', 'uploaded'].includes(note.queueStatus) &&
      (note.kind !== 'journal-delete' || ['draft', 'rejected'].includes(note.queueStatus)),
    removeLabel: note.kind === 'journal-delete' ? '撤销待同步删除' : '删除',
  });

  let listScroll = 0;
  const show = pane => {
    if (!mobile) {
      if (pane === draft) listScroll = window.scrollY;
      const returning = list.hidden && pane !== draft;
      list.hidden = pane === draft;
      draft.hidden = pane !== draft;
      reader.hidden = pane !== reader;
      if (pane === draft) draft.querySelector('.knowledge-editor-bar').append(status);
      else list.querySelector('.knowledge-page-head').after(status);
      placeReader();
      if (returning) window.scrollTo(0, listScroll);
      desktopUrl();
      return;
    }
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
  const dialog = find('#tag-dialog');
  if (mobile) document.body.append(dialog);
  const manager = createTagManager(dialog, {
    paths() {
      if (!mobile) return tags;
      mobile.pages.complete();
      return tagsWithPaths(tags, notes);
    },
    itemLabel: '随记',
    async changeTag(id, method, payload) {
      const result = await api.tag(id, method, payload);
      await refresh();
      return result;
    },
  });

  mobile?.bindTagManager?.(manager);

  function desktopRow(note) {
    const row = element('article', '', 'knowledge-row');
    row.dataset.noteId = note.id;
    const button = element('button', '', 'knowledge-entry');
    button.type = 'button';
    button.setAttribute('aria-controls', 'reader');
    button.setAttribute('aria-expanded', 'false');
    const text = element('span', '', 'knowledge-entry-text');
    text.append(element('strong', note.title || '无标题随记'));
    if (note.text) text.append(element('span', note.text, 'knowledge-excerpt'));
    const footer = element('span', '', 'entry-meta');
    footer.append(...desktopMeta(note));
    text.append(footer);
    button.append(text);
    button.onclick = safe(() => read(note.id));
    row.append(button);
    return row;
  }

  const pages = mobile ? null : desktopPages({
    results, placeReader, search, tag: () => selectedTag, tags: () => tags, row: desktopRow,
    report: error => { status.textContent = error.message; },
    active: () => reader.hidden ? null : current?.id,
    editing: () => busy || Boolean(editor), managing: () => dialog.open,
    reopen: id => read(id, undefined, false),
    apply(state, anchor, included) {
      notes = state.notes;
      tags = state.tags.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN') || a.id.localeCompare(b.id));
      if (selectedTag !== 'untagged' && !tags.some(tag => tag.id === selectedTag)) selectedTag = '';
      if (!reader.hidden && !notes.some(item => item.id === current.id) && !(current.id === anchor && included)) {
        reader.hidden = true;
      }
      revealTag();
      draw();
    },
  });

  function draw(reset = true, change) {
    if (mobile) {
      const { rows, filterCount } = mobile.results(notes, tags, search.value, selection.value, change);
      control('filter').textContent = filterCount ? `筛选 · ${filterCount}` : '筛选';
      mobile.pages.show(results, rows, note =>
        mobile.card(note, tags, stateLabel(note), safe(() => read(note.id))),
        search.value.trim() || filterCount ? '没有匹配的随记' : '暂无随记', reset);
      find('.journal-summary').textContent = (filterCount ? '筛选结果' : '全部随记') + ' · ' + mobile.pages.count() + ' 条';
      return;
    }
    results.after(reader);
    const tree = find('#tag-tree');
    const focusedTag = document.activeElement?.dataset.tagControl;
    tree.replaceChildren(tags.length ? desktopTree() : element('p', '还没有标签', 'meta'));
    if (focusedTag) tree.querySelector(`[data-tag-control="${CSS.escape(focusedTag)}"]`)?.focus({ preventScroll: true });
    control('all').setAttribute('aria-pressed', String(!selectedTag && !search.value.trim()));
    control('untagged').setAttribute('aria-pressed', String(selectedTag === 'untagged'));
    find('#list-heading').textContent = selectedTag === 'untagged' ? '无标签随记' :
      tags.find(tag => tag.id === selectedTag)?.name ?? '全部随记';
    results.replaceChildren(...notes.map(desktopRow));
    placeReader();
    desktopUrl();
  }

  let pendingTags = 0;
  function pendingCount() {
    return mobile.pages.pending() + pendingTags;
  }
  function patchMobile(id, detail, previous) {
    const row = mobile.pages.replace(id, detail, previous);
    draw(false, { id, row });
    onChange(pendingCount());
  }

  async function refresh() {
    if (pages) return pages.load();
    const state = await api.list();
    notes = state.notes;
    tags = tagsWithPaths(state.tags, notes);
    available = !state.upgradeRequired;
    control('filter').disabled = !available;
    if (!list.hidden) mobile.show('list', current, { available });
    control('clear-tags').hidden = !state.rejectedTags;
    if (state.upgradeRequired) status.textContent = '请先同步新版电脑资料库。';
    else if (status.textContent === '请先同步新版电脑资料库。') status.textContent = '';
    draw();
    pendingTags = state.pendingTags ?? 0;
    const pending = pendingCount();
    onChange(pending);
    return pending;
  }

  let readerVersion = 0;
  async function read(id, supplied, focus = true) {
    const version = ++readerVersion, generation = pages?.version();
    const note = supplied ?? await api.get(id);
    if (pages && (version !== readerVersion || generation !== pages.version() || editor)) return;
    current = note;
    const actions = readerActions(current);
    const meta = reader.querySelector(mobile ? '.meta' : '.reader-meta');
    if (mobile) {
      mobile.readerMeta(meta, current, tags, stateLabel(current));
    } else {
      control('edit').hidden = !actions.edit;
      control('delete').hidden = !actions.remove;
      control('delete').textContent = actions.removeLabel;
      meta.replaceChildren(...desktopMeta(current, true));
    }
    reader.querySelector('h2').textContent = mobile ? label(current) : current.title || '无标题随记';
    reader.querySelector('article').innerHTML = render(current, name => api.assets(id) + '/' + name);
    show(reader);
    if (!mobile && focus) reader.querySelector('h2').focus();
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
      label.append(check, ' ', mobile ? tag.name : tag.path);
      return label;
    }));
    if (!mobile) {
      draft.querySelector('h1').textContent = note.revision ? '编辑随记' : '记录随记';
      draft.querySelector('.journal-tag-search').value = '';
    }
    show(draft);
    editor = createRichEditor(find('.journal-editor'), {
      assetsUrl: () => api.assets(note.id), markdownImport: false,
      upload: file => api.upload(note.id, file), discard: async name => api.discard(note.id, name),
      pickImage: () => file.click(), onError: error => { status.textContent = error.message; },
    });
    editor.setDocument(note.document);
    format?.mount(find('.journal-editor .rich-toolbar'));
    baseline = JSON.stringify(value());
    if (!mobile) draft.querySelector('h1').focus();
  }
  const hasUnsavedChanges = () => Boolean(editor &&
    (editor.pending() || JSON.stringify(value()) !== baseline));
  if (!mobile) {
    list.querySelector('.knowledge-page-head').after(status);
    window.addEventListener('beforeunload', event => {
      if (!hasUnsavedChanges()) return;
      event.preventDefault();
      event.returnValue = '';
    });
  }
  async function cancel() {
    if (!editor) return true;
    if (busy) return false;
    if (hasUnsavedChanges() && !confirm('放弃尚未保存的随记？')) return false;
    editor.destroy();
    editor = undefined;
    await api.close?.();
    if (pages) {
      show(list);
      const id = current.revision ? current.id : null;
      if (await pages.check(id) && id && !editor) await read(id);
    } else if (current.revision) await read(current.id);
    else show(list);
    return true;
  }
  let timer;
  search.oninput = mobile ? () => {
    clearTimeout(timer);
    timer = setTimeout(() => draw(), 180);
  } : () => pages.filter(160);
  if (selection) selection.onchange = draw;
  else {
    control('all').onclick = () => browse('');
    control('untagged').onclick = () => browse('untagged');
    const tagSearch = draft.querySelector('.journal-tag-search');
    tagSearch.oninput = () => {
      const query = tagSearch.value.trim().toLowerCase();
      for (const choice of draft.querySelectorAll('.journal-tag-choices label')) {
        choice.hidden = !choice.textContent.toLowerCase().includes(query);
      }
    };
  }
  if (mobile) control('filter').onclick = () => mobile.openFilter(tags);
  else control('tags').onclick = () => manager.open();
  control('clear-tags').onclick = safe(async () => {
    if (!confirm('清除未能同步的标签操作？')) return;
    await api.clearTags();
    await refresh();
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
    const removed = await api.remove(current);
    if (pages) {
      show(list);
      await pages.patch(current, removed);
      return;
    }
    patchMobile(current.id, api.afterDelete(current.id), current);
    show(list);
  });
  if (!mobile) {
    control('new').onclick = create;
    control('back').onclick = closeDesktopReader;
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
      const input = { ...value(), id: current.id, revision: current.revision, confirmedRevision };
      if (pages) input.query = search.value.trim();
      const saved = await api.save(input);
      editor.destroy();
      editor = undefined;
      if (pages) {
        show(list);
        if (await pages.patch(current, saved)) await read(current.id, saved);
        return;
      }
      const previous = current.revision ? current : null;
      await read(current.id);
      patchMobile(current.id, current, previous);
    } finally { editor?.setEditable(true); }
  });
  async function restoreDesktop() {
    const id = params.get('note');
    if (await pages.load(false, id) && id) await read(id);
  }
  return { refresh, restoreDesktop, draw, create, edit: editCurrent, remove, manageTags: () => manager.open(),
    cancel, submit: () => draft.requestSubmit(), editing: () => Boolean(editor), back() {
    if (dialog.open) {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      return true;
    }
    if (editor) return cancel();
    if (!reader.hidden) { show(list); return true; }
    return false;
  }, showList: () => show(list) };
}
