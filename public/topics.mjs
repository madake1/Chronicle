import { noteRequest } from './note-dialog.mjs';
import { action, closeToolMenu, element, link, readerBar, readJson, restoreReading, toolsMenu } from './knowledge-reader.mjs';

const api = '/api/topics';
export function topicHref(topic, article, block) {
  const params = new URLSearchParams({ section: 'topics' });
  if (topic) params.set('topic', topic);
  if (article) params.set('article', article);
  if (block) params.set('block', block);
  return '/knowledge?' + params;
}

const noteTitle = note => note.title || note.excerpt || '无标题知识';
const labeled = (text, control) => {
  const label = element('label', text);
  label.append(control);
  return label;
};

function dialog(title, canClose = () => true) {
  const pane = element('dialog', null, 'topic-dialog');
  const heading = element('div', null, 'dialog-head');
  const label = element('h2', title);
  label.id = 'dialog-' + crypto.randomUUID();
  pane.setAttribute('aria-labelledby', label.id);
  heading.append(label, action('关闭', () => { if (canClose()) pane.close(); }));
  pane.append(heading);
  pane.addEventListener('cancel', event => { if (!canClose()) event.preventDefault(); });
  pane.addEventListener('close', () => pane.remove(), { once: true });
  document.body.append(pane);
  return pane;
}

function picker(type, onPick, createKnowledge) {
  const knowledge = type === 'knowledge';
  const pane = dialog(knowledge ? '选择知识' : '选择作品');
  const search = element('input');
  search.type = 'search';
  search.placeholder = knowledge ? '搜索标题或正文' : '搜索作品名称';
  search.setAttribute('aria-label', search.placeholder);
  const results = element('div', null, 'topic-picker-results');
  const status = element('p', '', 'meta');
  status.setAttribute('role', 'status');
  let sequence = 0, timer;
  async function load() {
    const revision = ++sequence;
    results.replaceChildren();
    status.textContent = '正在搜索…';
    try {
      const matches = await readJson('/api/knowledge/targets?' + new URLSearchParams({ q: search.value, type }));
      if (revision !== sequence || !pane.open) return;
      status.textContent = matches.length ? (matches.length === 40 ? '显示前 40 项，可输入关键词缩小范围。' : '') : '没有匹配条目';
      results.append(...matches.map(item => action(noteTitle(item), () => { pane.close(); onPick(item); })));
    } catch (error) { if (revision === sequence) status.textContent = error.message; }
  }
  search.oninput = () => { ++sequence; results.replaceChildren(); clearTimeout(timer); timer = setTimeout(load, 140); };
  pane.append(search, status, results);
  if (createKnowledge) pane.append(action('新建并引用知识', () => {
    pane.close();
    createKnowledge(null, onPick);
  }));
  pane.showModal();
  void load();
}

export async function chooseArticle(knowledgeId, onSaved) {
  const pane = dialog('加入专题文章');
  const status = element('p', '', 'meta');
  status.setAttribute('role', 'status');
  const topics = element('select');
  const articles = element('select');
  const save = action('添加引用', async () => {
    save.disabled = true;
    try {
      const result = await readJson(api + '/' + topics.value + '/articles/' + articles.value + '/references', 'POST',
        { knowledgeId, version });
      pane.close();
      onSaved?.(topicHref(topics.value, articles.value, result.id));
    } catch (error) { status.textContent = error.message; }
  });
  save.disabled = true;
  let version, request = 0;
  async function loadArticles() {
    const current = ++request;
    articles.replaceChildren();
    save.disabled = true;
    try {
      const topic = await readJson(api + '/' + topics.value);
      if (current !== request || !pane.open) return;
      articles.replaceChildren(...topic.articles.map(item => new Option(item.title, item.id)));
      version = topic.version;
      save.disabled = !topic.articles.length;
      status.textContent = topic.articles.length ? '' : '该专题还没有文章。';
    } catch (error) { if (current === request) status.textContent = error.message; }
  }
  topics.onchange = loadArticles;
  pane.append(labeled('专题', topics), labeled('文章', articles), save, status);
  pane.showModal();
  try {
    const result = await readJson(api);
    if (!pane.open) return;
    topics.append(...result.topics.map(item => new Option(item.title, item.id)));
    if (result.topics.length) await loadArticles();
    else status.textContent = '请先在知识专题中新建专题与文章。';
  } catch (error) { status.textContent = error.message; }
}

export async function mountTopics(root, params, editKnowledge) {
  const topicId = params.get('topic');
  const articleId = params.get('article');
  const blockId = params.get('block');
  const endpoint = api + (topicId ? '/' + encodeURIComponent(topicId) : '');
  const articleEndpoint = endpoint + '/articles/' + encodeURIComponent(articleId ?? '');
  let topic, dirty = false, busy = false;
  const status = element('p', '', 'topic-status');
  status.setAttribute('role', 'alert');
  const report = error => { status.textContent = error.message; };
  const body = element('div');
  root.append(status, body);
  const backToShelf = () => {
    const control = link('← 返回专题书架', topicHref());
    control.className = 'topic-back';
    return control;
  };

  window.addEventListener('beforeunload', event => {
    if (!dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });

  async function mutate(url, method, data, complete) {
    if (busy) return;
    busy = true;
    status.textContent = '';
    try {
      const result = await readJson(url, method, data);
      await complete(result);
    } catch (error) { report(error); }
    finally { busy = false; }
  }

  const navigate = (topic, article, block) => { dirty = false; location.href = topicHref(topic, article, block); };

  function mountEditor(create, host, document, url, onUpdate, onError, draft = false) {
    const input = element('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/gif,image/webp';
    input.hidden = true;
    const editor = create(host, {
      pickImage: () => input.click(),
      assetsUrl: () => url,
      discard: name => noteRequest(url + '/' + name, { method: 'DELETE', keepalive: true }),
      async upload(file) {
        if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
        const response = await noteRequest(url + (draft ? '?draft=1' : ''), {
          method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
        });
        return response.json();
      },
      onUpdate, onError,
    });
    editor.setDocument(document);
    input.onchange = () => {
      const files = [...input.files];
      input.value = '';
      void editor.insertFiles(files).catch(onError);
    };
    host.append(input);
    return editor;
  }

  async function topicForm(existing) {
    const { createRichEditor } = await import('/rich-editor.js');
    let changed = false;
    let saving = false;
    const pane = dialog(existing ? '编辑专题' : '新建专题',
      () => !saving && (!changed || confirm('放弃未保存的专题修改？')));
    const warn = event => {
      if (!changed) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    pane.addEventListener('close', () => window.removeEventListener('beforeunload', warn), { once: true });
    const title = element('input');
    title.maxLength = 180;
    title.required = true;
    title.value = existing?.title ?? '';
    const overview = element('div');
    const cover = element('select');
    cover.append(new Option('蕨绿','fern'), new Option('石灰','stone'), new Option('赭褐','umber'));
    cover.value = existing?.cover ?? 'fern';
    const works = new Map((existing?.works ?? []).map(item => [item.id, item]));
    const workList = element('div', null, 'topic-tools');
    function renderWorks() {
      workList.replaceChildren(...[...works.values()].map(item => action(
        (item.title || '已删除作品') + ' ×', () => { works.delete(item.id); changed = true; renderWorks(); })));
    }
    const form = element('form', null, 'topic-form');
    const notice = element('p', '', 'topic-status');
    notice.setAttribute('role', 'alert');
    const save = element('button', '保存专题', 'primary');
    const draftId = existing?.id ?? crypto.randomUUID();
    const introduction = mountEditor(createRichEditor, overview, existing?.overviewDocument,
      api + '/' + draftId + '/assets', () => { changed = true; }, error => { notice.textContent = error.message; }, !existing);
    pane.addEventListener('close', () => introduction.destroy(), { once: true });
    form.append(labeled('专题名称', title), element('p', '简介（可选）'), overview, labeled('封面色', cover),
      action('关联作品', () => picker('work', item => { works.set(item.id, item); changed = true; renderWorks(); })), workList, notice, save);
    renderWorks();
    form.oninput = () => { changed = true; };
    form.onsubmit = async event => {
      event.preventDefault();
      if (saving) return;
      if (introduction.pending()) {
        notice.textContent = '请等待图片上传或 Markdown 导入完成';
        return;
      }
      saving = true;
      form.inert = true;
      introduction.setEditable(false);
      notice.textContent = '';
      try {
        const result = await readJson(endpoint, existing ? 'PUT' : 'POST', { id: draftId, title: title.value, overviewDocument: introduction.getDocument(),
          cover: cover.value, workIds: [...works.keys()], version: existing?.version });
        changed = false;
        pane.close();
        navigate(result.id, articleId);
      } catch (error) { notice.textContent = error.message; }
      finally {
        saving = false;
        form.inert = false;
        if (pane.open) introduction.setEditable(true);
      }
    };
    pane.append(form);
    pane.showModal();
  }

  async function shelf() {
    const header = element('div', null, 'topic-heading');
    const search = element('input');
    search.type = 'search';
    search.placeholder = '搜索专题名称或简介';
    search.setAttribute('aria-label', search.placeholder);
    header.append(element('h1', '知识专题'), search, action('＋ 新建专题', () => topicForm().catch(report)));
    const grid = element('div', null, 'topic-shelf');
    body.replaceChildren(header, grid);
    const { topics } = await readJson(api);
    function render() {
      const query = search.value.trim().toLowerCase();
      const matches = topics.filter(item => (item.title + ' ' + item.overview).toLowerCase().includes(query));
      grid.replaceChildren(...matches.map(item => {
        const card = link('', topicHref(item.id));
        card.className = 'topic-card';
        card.dataset.cover = item.cover;
        const cover = element('span', '', 'topic-cover');
        cover.setAttribute('aria-hidden', 'true');
        card.append(cover, element('h2', item.title), element('p', item.overview || '', 'topic-card-overview'),
          element('small', `${item.articles} 篇文章 · ${item.knowledge} 条知识`, 'meta'));
        return card;
      }));
      if (!matches.length) grid.append(element('p', query ? '没有匹配的专题。' : '还没有专题，可以从一篇文章开始。', 'meta'));
    }
    search.oninput = render;
    render();
  }

  function reference(block) {
    const wrapper = element('section', null, 'topic-reference');
    if (block.id) wrapper.id = 'reference-' + block.id;
    const owner = '/knowledge?note=' + encodeURIComponent(block.knowledgeId);
    const label = block.title || block.hint || '无标题知识';
    if (block.deleted) {
      wrapper.append(element('p', '原始知识已删除', 'reference-missing'), element('small', block.hint || '无标题知识', 'meta'));
      return wrapper;
    }
    const open = action(label, () => expand(true));
    open.className = 'reference-toggle';
    open.setAttribute('aria-label', '展开 · ' + label);
    const content = element('div', null, 'reference-reader');
    content.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    const collapse = () => {
      content.hidden = true;
      open.hidden = false;
      open.setAttribute('aria-expanded', 'false');
      restoreReading(open);
    };
    let request = 0;
    async function expand(focus = false) {
      const revision = ++request;
      open.hidden = true;
      open.setAttribute('aria-expanded', 'true');
      content.hidden = false;
      const close = action('收起', () => { ++request; collapse(); });
      const initial = readerBar(label, [close]);
      content.replaceChildren(initial, element('p', '正在读取原始知识…', 'meta'));
      if (focus) close.focus({ preventScroll: true });
      try {
        const note = await readJson('/api/knowledge/' + encodeURIComponent(block.knowledgeId) + '/document');
        if (revision !== request) return;
        open.textContent = noteTitle(note);
        open.setAttribute('aria-label', '展开 · ' + noteTitle(note));
        const bar = readerBar(noteTitle(note), [link('打开原条目', owner),
          action('编辑原知识', () => editKnowledge(note, () => expand())), close]);
        const markdown = element('article', null, 'note-preview');
        markdown.innerHTML = note.html;
        const tagNames = note.tagIds.map(id => topic.tags.find(tag => tag.id === id)?.name).filter(Boolean);
        content.replaceChildren(bar);
        if (tagNames.length) content.append(element('p', tagNames.join(' · '), 'meta'));
        content.append(markdown);
        if (focus) close.focus({ preventScroll: true });
      } catch (error) {
        if (revision !== request) return;
        if (error.status === 404) {
          try {
            await readJson('/api/knowledge/' + encodeURIComponent(block.knowledgeId) + '/topics');
          } catch (lookup) {
            if (revision !== request) return;
            if (lookup.status === 404) {
              content.replaceChildren(initial, element('p', '原始知识已删除', 'reference-missing'));
              return;
            }
          }
        }
        if (revision !== request) return;
        content.replaceChildren(initial, element('p', '原始知识暂时无法读取。', 'meta'), action('重试', () => expand(true)));
      }
    }
    wrapper.append(open, content);
    if (block.id && block.id === blockId) {
      queueMicrotask(() => { wrapper.scrollIntoView({ block: 'start' }); void expand(true); });
    }
    return wrapper;
  }

  async function enterEditor(container, article) {
    const { createRichEditor } = await import('/rich-editor.js');
    if (!container.isConnected || container.classList.contains('topic-editing')) return;
    const units = article.blocks.map(block => block.type === 'markdown'
      ? { id: block.id, type: block.type, document: block.document }
      : { id: block.id, type: block.type, knowledgeId: block.knowledgeId, hint: block.title ?? block.hint, deleted: block.deleted });
    const title = element('input');
    title.value = article.title;
    title.maxLength = 180;
    title.setAttribute('aria-label', '文章标题');
    title.className = 'draft-title';
    const paper = element('div', null, 'draft-paper');
    const state = element('span', '未修改', 'meta');
    state.setAttribute('role', 'status');
    const savedScroll = window.scrollY;
    const views = new Map();
    let saved = false;
    function changed() { dirty = true; state.textContent = '有未保存的修改'; }
    title.oninput = changed;

    function focusUnit(index) {
      const focus = units[index] ? views.get(units[index].id)?.target :
        paper.querySelector('.draft-add summary');
      restoreReading(focus);
    }
    function positionDraftMenu(menu) {
      menu.addEventListener('toggle', () => {
        if (!menu.open) return;
        const panel = menu.querySelector('.topic-menu-items');
        const trigger = menu.querySelector('summary').getBoundingClientRect();
        const frame = container.getBoundingClientRect();
        const ceiling = Math.max(0, frame.top, tools.getBoundingClientRect().bottom);
        const floor = Math.min(window.innerHeight, frame.bottom);
        const above = trigger.top - ceiling - 8;
        const below = floor - trigger.bottom - 8;
        const opensAbove = panel.scrollHeight + 2 > below && above > below;
        menu.classList.toggle('draft-menu-above', opensAbove);
        panel.style.maxHeight = Math.max(0, opensAbove ? above : below) + 'px';
      });
    }
    function makeUnit(block) {
      const unit = element('section', null, 'editor-unit');
      unit.dataset.blockId = block.id;
      const move = direction => {
        const index = units.indexOf(block);
        const next = index + direction;
        [units[index], units[next]] = [units[next], units[index]];
        changed();
        renderBlocks(next);
      };
      const up = action('上移', () => move(-1)), down = action('下移', () => move(1));
      const remove = action('移除', () => {
        const index = units.indexOf(block);
        units.splice(index, 1);
        views.get(block.id)?.editor?.destroy();
        views.delete(block.id);
        changed();
        renderBlocks(Math.min(index, units.length - 1));
      });
      const before = insertionActions(() => units.indexOf(block), '上方');
      const after = insertionActions(() => units.indexOf(block) + 1, '下方');
      const controls = [...before, ...after, up, down, remove];
      let target, editor;
      if (block.type === 'markdown') {
        const host = element('div');
        editor = mountEditor(createRichEditor, host, block.document, articleEndpoint + '/blocks/' + block.id + '/assets',
          changed, report);
        unit.append(host);
        target = host.querySelector('.tiptap');
      } else {
        unit.classList.add('editor-reference');
        const label = element('span');
        function labelReference() {
          label.textContent = block.deleted ? '原始知识已删除 · ' + (block.hint || '无标题知识') : block.hint || '无标题知识';
        }
        labelReference();
        unit.append(label);
        controls.unshift(action('替换引用', () => picker('knowledge', item => {
          if (busy) return;
          Object.assign(block, { knowledgeId: item.id, hint: item.title || '', deleted: false });
          labelReference();
          changed();
          restoreReading(target);
        }, editKnowledge)));
      }
      const menu = toolsMenu('⋯', controls, 'draft-block-menu');
      positionDraftMenu(menu);
      unit.append(menu);
      const trigger = menu.querySelector('summary');
      target ??= trigger;
      return { node: unit, editor, target, menu: trigger, before, up, down };
    }
    function insert(index, block) {
      if (busy) return;
      units.splice(index, 0, { id: crypto.randomUUID(), ...block });
      changed();
      renderBlocks(index);
    }
    function insertionActions(position, direction = '') {
      const prefix = direction ? '在' + direction + '插入' : '添加';
      return [
        action(prefix + '正文', () => insert(position(), { type: 'markdown' })),
        action(prefix + '知识引用', () => {
          const index = position();
          picker('knowledge', item => insert(index, {
            type: 'knowledge', knowledgeId: item.id, hint: item.title || '',
          }), editKnowledge);
        }),
      ];
    }
    const addContent = toolsMenu('＋ 添加内容', insertionActions(() => units.length), 'draft-add');
    positionDraftMenu(addContent);
    function renderBlocks(focusIndex) {
      closeToolMenu();
      const next = [];
      units.forEach((block, index) => {
        if (!views.has(block.id)) views.set(block.id, makeUnit(block));
        const { node, target, menu, before, up, down } = views.get(block.id);
        for (const control of before) control.hidden = index !== 0;
        up.disabled = index === 0;
        down.disabled = index === units.length - 1;
        menu.setAttribute('aria-label', '第 ' + (index + 1) + ' 块操作');
        if (block.type === 'markdown') target.setAttribute('aria-label', '正文块 ' + (index + 1));
        next.push(node);
      });
      next.push(addContent);
      paper.replaceChildren(...next);
      if (focusIndex !== undefined) focusUnit(Math.max(0, focusIndex));
    }

    const tools = element('div', null, 'topic-tools article-edit-tools');
    const save = action('保存文章', async () => {
      if (busy) return;
      if ([...views.values()].some(view => view.editor?.pending())) {
        report(new Error('请等待图片上传或 Markdown 导入完成'));
        return;
      }
      const blocks = units.map(({ deleted, ...block }) => {
        const editor = views.get(block.id).editor;
        return editor ? { ...block, document: editor.getDocument() } : block;
      });
      closeToolMenu();
      save.disabled = cancel.disabled = title.disabled = paper.inert = true;
      for (const view of views.values()) view.editor?.setEditable(false);
      await mutate(articleEndpoint, 'PUT', { version: topic.version, title: title.value, blocks },
        () => {
          saved = true;
          for (const view of views.values()) view.editor?.destroy();
          navigate(topicId, articleId, blockId);
        });
      if (!saved) {
        save.disabled = cancel.disabled = title.disabled = paper.inert = false;
        for (const view of views.values()) view.editor?.setEditable(true);
      }
    });
    save.className = 'primary';
    const cancel = action('取消编辑', () => {
      if (busy) return;
      if (dirty && !confirm('放弃未保存的修改？')) return;
      dirty = false;
      for (const view of views.values()) view.editor?.destroy();
      renderDetail();
      window.scrollTo(0, savedScroll);
    });
    tools.append(state, save, cancel);
    container.classList.add('topic-editing');
    status.textContent = '';
    closeToolMenu();
    tools.append(status);
    container.replaceChildren(tools, title, paper);
    renderBlocks();
    title.focus({ preventScroll: true });
    tools.scrollIntoView({ block: 'nearest' });
  }

  function renderDetail() {
    closeToolMenu();
    root.prepend(status);
    const layout = element('div', null, 'topic-layout');
    const side = element('aside', null, 'topic-index');
    const index = element('nav', null, 'panel topic-directory');
    index.setAttribute('aria-label', '文章目录');
    index.append(element('h2', topic.title));
    const links = element('ol');
    for (const item of topic.articles) {
      const row = element('li');
      const itemLink = link(item.title, topicHref(topic.id, item.id));
      if (item.id === articleId) itemLink.setAttribute('aria-current', 'page');
      row.append(itemLink);
      links.append(row);
    }
    const overviewItem = element('li');
    const overviewLink = link('专题概述', topicHref(topic.id));
    if (!articleId) overviewLink.setAttribute('aria-current', 'page');
    overviewItem.append(overviewLink);
    links.prepend(overviewItem);
    index.append(links);
    index.append(action('＋ 新建文章', () => {
      if (dirty && !confirm('放弃未保存的修改？')) return;
      const pane = dialog('新建文章');
      const form = element('form', null, 'topic-form');
      const title = element('input');
      title.required = true;
      title.maxLength = 180;
      form.append(labeled('文章标题', title), element('button', '创建空文章', 'primary'));
      form.onsubmit = event => {
        event.preventDefault();
        void mutate(endpoint + '/articles', 'POST', { title: title.value, version: topic.version }, result => {
          pane.close();
          navigate(topicId, result.id);
        }).then(() => {
          if (pane.open && status.textContent) {
            const feedback = element('p', status.textContent, 'topic-status');
            pane.append(feedback);
          }
        });
      };
      pane.append(form);
      pane.showModal();
    }));
    side.append(backToShelf(), index);
    const reading = element('section', null, 'panel topic-reading');
    const header = element('header', null, 'reading-heading');
    const toolbar = element('div', null, 'topic-tools reading-tools');
    const scope = new URLSearchParams({ topic: topic.id });
    if (articleId) scope.set('article', articleId);
    const spaceLink = link('在个人时空中查看', '/spacetime?' + scope);
    toolbar.append(spaceLink);
    if (topic.article) {
      const article = topic.article;
      const order = topic.articles.map(item => item.id);
      const at = order.indexOf(article.id);
      function reorder(direction) {
        const updated = [...order];
        [updated[at], updated[at + direction]] = [updated[at + direction], updated[at]];
        void mutate(endpoint + '/order', 'PUT', { version: topic.version, articleIds: updated }, () => navigate(topicId, articleId));
      }
      const earlier = action('目录上移', () => reorder(-1));
      const later = action('目录下移', () => reorder(1));
      earlier.disabled = at === 0;
      later.disabled = at === order.length - 1;
      const deletion = action('删除文章', () => {
        if (confirm('删除这篇文章及其中的引用？原始知识会保留。')) {
          void mutate(articleEndpoint, 'DELETE', { version: topic.version }, () => navigate(topicId));
        }
      });
      deletion.className = 'topic-danger';
      toolbar.append(action('编辑文章', () => enterEditor(reading, article).catch(report)),
        toolsMenu('更多', [link('导出 HTML', articleEndpoint + '/export.html'), link('导出 PDF', articleEndpoint + '/export.pdf'), link('导出 Markdown ZIP', articleEndpoint + '/export.zip'), earlier, later, deletion]));
      header.append(toolbar, element('h1', article.title));
      reading.append(header);
      const text = element('div', null, 'article-text');
      for (const block of article.blocks) {
        if (block.type === 'knowledge') {
          const row = reference(block);
          if (block.deleted) row.append(action('移除或替换引用', () => enterEditor(reading, article).catch(report)));
          text.append(row);
        } else {
          const markdown = element('article', null, 'note-preview article-markdown');
          markdown.innerHTML = block.html;
          text.append(markdown);
        }
      }
      if (!article.blocks.length) text.append(element('p', '这篇文章还是空的。点击「编辑文章」开始写作。', 'meta'));
      reading.append(text);
      if (blockId && !article.blocks.some(block => block.id === blockId)) status.textContent = '该引用已移除。';
    } else {
      const deletion = action('删除专题', () => {
        if (confirm('删除专题及全部文章？原始知识和作品会保留。')) {
          void mutate(endpoint, 'DELETE', { version: topic.version }, () => navigate());
        }
      });
      deletion.className = 'topic-danger';
      toolbar.append(action('编辑专题', () => topicForm(topic).catch(report)), toolsMenu('更多', [deletion]));
      const cover = element('div', null, 'frontispiece');
      cover.dataset.cover = topic.cover;
      cover.append(element('h1', topic.title),
        element('p', `${topic.articles.length} 篇文章 · ${topic.knowledge.length} 条有效收录`, 'meta'));
      header.append(toolbar, cover);
      reading.append(header);
      const overview = element('article', null, 'note-preview article-markdown');
      overview.innerHTML = topic.overviewHtml;
      if (overview.textContent.trim() || overview.querySelector('img, hr, table')) reading.append(overview);
      if (topic.works.length) {
        const works = element('div', null, 'topic-tools overview-works meta');
        works.append(element('span', '关联作品'), ...topic.works.map(item => item.deleted ?
          element('span', '已删除作品', 'meta') : link(item.title, '/?work=' + encodeURIComponent(item.id))));
        reading.append(works);
      }
      const contents = element('section', null, 'contents-list');
      contents.append(element('h2', '目录'));
      if (topic.articles.length) {
        const entries = element('ol');
        for (const item of topic.articles) {
          const entry = element('li');
          entry.append(link(item.title, topicHref(topic.id, item.id)));
          entries.append(entry);
        }
        contents.append(entries);
      } else contents.append(element('p', '还没有文章，可从文章目录新建。', 'meta'));
      reading.append(contents);
    }
    layout.append(side, reading);
    body.replaceChildren(layout);
  }

  try {
    if (!topicId) await shelf();
    else {
      topic = await readJson(endpoint + (articleId ? '?article=' + encodeURIComponent(articleId) : ''));
      renderDetail();
    }
  } catch (error) {
    report(error);
    const recovery = element('nav', null, 'topic-recovery');
    recovery.setAttribute('aria-label', '专题返回');
    recovery.append(backToShelf());
    if (articleId && topicId) recovery.append(link('返回专题概述', topicHref(topicId)));
    body.replaceChildren(recovery);
  }
}
