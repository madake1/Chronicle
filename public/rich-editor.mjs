import { Editor } from '@tiptap/core';
import { documentExtensions, renderPersonalDocument } from '../personal-document-schema.mjs';
import { documentMarkdownExport, fencedCode, markdownDocument } from '../personal-document.mjs';

const actions = [
  ['粗体', 'toggleBold'], ['斜体', 'toggleItalic'], ['下划线', 'toggleUnderline'], ['删除线', 'toggleStrike'],
  ['项目列表', 'toggleBulletList'], ['编号列表', 'toggleOrderedList'], ['引用', 'toggleBlockquote'],
  ['分割线', 'setHorizontalRule'], ['行内代码', 'toggleCode'], ['代码块', 'toggleCodeBlock'],
  ['插入表格', 'insertTable', { rows: 3, cols: 3, withHeaderRow: true }],
  ['加行', 'addRowAfter'], ['删行', 'deleteRow'], ['加列', 'addColumnAfter'], ['删列', 'deleteColumn'],
  ['撤销', 'undo'], ['重做', 'redo'],
];

const empty = { type: 'doc', content: [{ type: 'paragraph' }] };
const attachmentName = /^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/;
const copyType = 'application/x-chronicle-image+json';

export function createRichEditor(host, { assetsUrl, upload, discard, pickImage, markdownImport = true, markdownSource = false, onUpdate = () => {}, onError }) {
  const toolbar = document.createElement('div');
  toolbar.className = 'rich-toolbar';
  toolbar.setAttribute('role', 'group');
  toolbar.setAttribute('aria-label', '正文格式');
  const body = document.createElement('div');
  body.className = 'rich-body';
  const source = document.createElement('textarea');
  source.className = 'rich-source';
  source.setAttribute('aria-label', 'Markdown 源码');
  source.spellcheck = false;
  source.hidden = true;
  host.replaceChildren(toolbar, body);
  const controls = markdownSource ? document.createElement('div') : toolbar;
  if (markdownSource) {
    controls.className = 'rich-formatting';
    toolbar.append(controls);
    host.append(source);
  }
  let originalSource = '';
  let sourceButton;

  function resolveImages(value, forEditor) {
    const doc = structuredClone(value ?? empty);
    function visit(node) {
      if (node.type === 'image') {
        if (node.attrs.attachmentId && attachmentName.test(node.attrs.name)) {
          node.attrs.src = forEditor ? assetsUrl() + '/' + node.attrs.name : null;
        } else if (forEditor) {
          // Imported external addresses stay inert in the editor.
          node.attrs.src = null;
        }
      }
      node.content?.forEach(visit);
    }
    visit(doc);
    return doc;
  }

  function handleFiles(event, files, position) {
    if (!files.length) return false;
    event.preventDefault();
    void insertFiles(files, position).catch(onError);
    return true;
  }

  const editor = new Editor({
    element: body,
    extensions: documentExtensions,
    content: empty,
    injectCSS: false,
    onUpdate,
    editorProps: {
      attributes: { 'aria-label': '富文本正文', role: 'textbox', 'aria-multiline': 'true' },
      transformPastedHTML(html) {
        const pasted = new DOMParser().parseFromString(html, 'text/html');
        for (const image of pasted.querySelectorAll('img')) image.replaceWith(image.alt || '');
        return pasted.body.innerHTML;
      },
      handlePaste(_view, event) {
        const items = event.clipboardData;
        if (!items) return false;
        const copied = items.getData(copyType);
        if (copied) {
          event.preventDefault();
          const active = generation;
          pending++;
          void (async () => {
            const { url, alt } = JSON.parse(copied);
            const source = new URL(url, location.origin);
            if (source.origin !== location.origin || !/^\/api\/(works|knowledge|topics)\/.+\/assets\//.test(source.pathname) ||
                !attachmentName.test(source.pathname.split('/').at(-1))) {
              throw new Error('无法复制该图片');
            }
            const response = await fetch(source);
            if (!response.ok) throw new Error('无法读取原图片');
            const bytes = await response.blob();
            if (generation !== active || editor.isDestroyed) return;
            await insertFiles([new File([bytes], alt || '插图', { type: response.headers.get('Content-Type') })]);
          })().catch(onError).finally(() => { pending--; });
          return true;
        }
        return handleFiles(event, [...items.files].filter(file => file.type.startsWith('image/')));
      },
      handleDrop(view, event, _slice, moved) {
        if (moved || !event.dataTransfer) return false;
        const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        return handleFiles(event, [...event.dataTransfer.files].filter(file => file.type.startsWith('image/')), position);
      },
      handleDOMEvents: {
        copy(view, event) {
          const node = view.state.selection.node;
          if (node?.type.name !== 'image' || !node.attrs.attachmentId || !event.clipboardData) return false;
          event.preventDefault();
          event.clipboardData.setData(copyType, JSON.stringify({ url: node.attrs.src, alt: node.attrs.alt }));
          event.clipboardData.setData('text/plain', node.attrs.alt ?? '');
          return true;
        },
      },
    },
  });

  function group() {
    const node = document.createElement('div');
    node.className = 'rich-group';
    controls.append(node);
    return node;
  }
  function menu(label, parent) {
    const details = document.createElement('details');
    details.className = 'rich-menu';
    const summary = document.createElement('summary');
    summary.textContent = label;
    const panel = document.createElement('div');
    panel.className = 'rich-menu-panel';
    details.append(summary, panel);
    details.addEventListener('toggle', () => {
      if (!details.open) return;
      for (const other of toolbar.querySelectorAll('details[open]')) if (other !== details) other.open = false;
    });
    details.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !details.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      summary.focus();
    });
    parent.append(details);
    return panel;
  }
  toolbar.addEventListener('focusout', event => {
    if (!toolbar.contains(event.relatedTarget)) {
      for (const details of toolbar.querySelectorAll('details[open]')) details.open = false;
    }
  });
  function button(label, action, parent, visibleLabel = label) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = visibleLabel;
    element.title = label;
    element.setAttribute('aria-label', label);
    element.addEventListener('mousedown', event => event.preventDefault());
    element.onclick = () => {
      const details = element.closest('details');
      if (details) details.open = false;
      action();
    };
    parent.append(element);
    return element;
  }
  const markdownFile = document.createElement('input');
  markdownFile.type = 'file';
  markdownFile.accept = '.md,.markdown,text/markdown,text/plain';
  markdownFile.hidden = true;
  controls.append(markdownFile);
  markdownFile.onchange = async () => {
    const file = markdownFile.files[0];
    markdownFile.value = '';
    if (!file || !editor.isEditable) return;
    const active = generation;
    pending++;
    try {
      const response = await fetch('/api/content/import.md', { method: 'POST', body: file });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '无法导入 Markdown');
      if (generation === active && !editor.isDestroyed) {
        editor.chain().focus().insertContent(resolveImages(result.document, true).content).run();
      }
    } catch (error) { onError(error); }
    finally { pending--; }
  };
  const style = menu('正文', group());
  const formatting = group();
  const lists = group();
  const insertion = group();
  const history = group();
  const insertMore = menu('插入', insertion);
  const color = menu('颜色', formatting);
  const more = menu('更多', controls);
  more.parentElement.classList.add('rich-overflow');
  const narrow = matchMedia('(max-width: 600px)');
  const adaptive = [];
  const tableTools = group();
  tableTools.hidden = true;
  if (markdownImport) button('导入 Markdown', () => markdownFile.click(), insertMore);
  const levels = ['一级标题', '二级标题', '三级标题', '四级标题', '五级标题', '六级标题'];
  const paragraph = button('正文', () => editor.chain().focus().setParagraph().run(), style);
  const headings = levels.slice(0, 3).map((label, index) =>
    button(label, () => editor.chain().focus().setHeading({ level: index + 1 }).run(), style));
  const styleLabel = style.parentElement.querySelector('summary');
  const primary = { 粗体: 'B', 斜体: 'I', 下划线: 'U' };
  for (const [label, command, options] of actions) {
    if (markdownSource && command === 'toggleCodeBlock') continue;
    let parent = insertMore;
    if (Object.hasOwn(primary, label)) parent = formatting;
    else if (['项目列表', '编号列表'].includes(label)) parent = lists;
    else if (['加行', '删行', '加列', '删列'].includes(label)) parent = tableTools;
    else if (['撤销', '重做'].includes(label)) parent = history;
    const control = button(label, () => editor.chain().focus()[command](options).run(), parent,
      primary[label] ?? ({ 撤销: '↶', 重做: '↷' })[label] ?? label);
    if (parent === lists || parent === history) adaptive.push({ control, parent });
  }
  for (const label of Object.keys(primary)) {
    const control = formatting.querySelector('[aria-label="' + label + '"]');
    formatting.insertBefore(control, color.parentElement);
    control.classList.add('rich-mark');
  }
  function resizeToolbar() {
    for (const { control, parent } of adaptive) (narrow.matches ? more : parent).append(control);
    more.parentElement.hidden = !narrow.matches;
    lists.hidden = history.hidden = narrow.matches;
  }
  narrow.addEventListener('change', resizeToolbar);
  resizeToolbar();
  for (const [label, mark, initial] of [['文字颜色', 'textColor', '#1565c0'], ['高亮', 'highlight', '#ffcc80']]) {
    const picker = document.createElement('input');
    picker.type = 'color';
    picker.value = initial;
    picker.setAttribute('aria-label', label);
    picker.onchange = () => editor.chain().focus().setMark(mark, { color: picker.value }).run();
    const group = document.createElement('label');
    group.textContent = label;
    group.append(picker);
    color.append(group);
    button('清除' + label, () => editor.chain().focus().unsetMark(mark).run(), color);
  }
  button('链接', () => {
    const url = prompt('链接地址，留空可移除链接', editor.getAttributes('link').href ?? '');
    if (url === null) return;
    const chain = editor.chain().focus().extendMarkRange('link');
    if (!url.trim()) chain.unsetLink().run();
    else if (/^(https?:\/\/|mailto:)/i.test(url.trim())) chain.setLink({ href: url.trim() }).run();
    else onError(new Error('请输入有效的 HTTPS、HTTP 或邮件链接'));
  }, insertion);
  insertion.insertBefore(insertion.lastChild, insertMore.parentElement);
  if (pickImage) {
    const image = button('插入图片', pickImage, insertion, '图片');
    insertion.insertBefore(image, insertMore.parentElement);
  }
  const imageTools = group();
  imageTools.hidden = true;
  button('图片宽度', () => {
    if (editor.state.selection.node?.type.name !== 'image') {
      onError(new Error('请先选中图片'));
      return;
    }
    const answer = prompt('图片宽度（像素），留空恢复原宽度', editor.getAttributes('image').width ?? '');
    if (answer === null) return;
    const width = answer.trim() ? Number(answer) : null;
    if (width !== null && (!Number.isInteger(width) || width < 1 || width > 10000)) {
      onError(new Error('请输入 1 至 10000 的整数'));
      return;
    }
    editor.chain().focus().updateAttributes('image', { width, height: null }).run();
  }, imageTools);

  function toggleCodeBlock() {
    if (!source.hidden) {
      const { value, selectionStart, selectionEnd } = source;
      const start = value.slice(0, selectionStart).lastIndexOf('\n') + 1;
      const next = value.indexOf('\n', selectionEnd > selectionStart && value[selectionEnd - 1] === '\n' ? selectionEnd - 1 : selectionEnd);
      const end = next < 0 ? source.value.length : next;
      const code = source.value.slice(start, end);
      source.setRangeText((start ? '\n' : '') + fencedCode(code) + (next < 0 ? '' : '\n'), start, end, 'end');
      source.focus();
      return;
    }
    const { selection, schema, doc } = editor.state;
    if (selection.empty || editor.isActive('codeBlock')) {
      editor.chain().focus().toggleCodeBlock().run();
      return;
    }
    const { $from, $to } = selection;
    let textOnly = $from.depth === 1 && $to.depth === 1 &&
      $from.parent.isTextblock && $to.parent.isTextblock;
    doc.nodesBetween(selection.from, selection.to, node => {
      if (!node.isInline && !node.isTextblock) textOnly = false;
      if (node.isAtom && !node.isText && !['softBreak', 'hardBreak'].includes(node.type.name)) textOnly = false;
    });
    if (!textOnly) throw new Error('请只选中要转换的文本');
    const code = doc.textBetween(selection.from, selection.to, '\n', '\n');
    const block = schema.nodes.codeBlock.create(null, code ? schema.text(code) : null);
    const transaction = editor.state.tr.replaceSelectionWith(block, false);
    if (!transaction.docChanged) throw new Error('无法在当前选区插入代码块');
    editor.view.dispatch(transaction.scrollIntoView());
    editor.commands.focus();
  }

  function sourceChanged() {
    return !source.hidden && source.value !== originalSource;
  }

  function showSource(show) {
    body.hidden = controls.hidden = show;
    source.hidden = !show;
    sourceButton?.setAttribute('aria-pressed', String(show));
  }

  function documentForSave() {
    const document = resolveImages(editor.getJSON(), false);
    if (!sourceChanged()) return document;
    const attachments = new Map();
    editor.state.doc.descendants(node => {
      if (node.type.name === 'image' && node.attrs.attachmentId) attachments.set(node.attrs.name, node.attrs.attachmentId);
    });
    const parse = value => markdownDocument(value, name => attachments.get(name));
    const updated = parse(source.value);
    const render = value => renderPersonalDocument(value, name => name)
      .replace(/\n*(?=<\/code><\/pre>)/g, '');
    if (render(document) !== render(parse(originalSource)) &&
        !confirm('应用 Markdown 修改可能移除颜色、图片尺寸或其他无法往返转换的格式。继续应用吗？')) {
      throw new DOMException('已保留 Markdown 草稿', 'AbortError');
    }
    return updated;
  }

  if (markdownSource) {
    const mode = document.createElement('div');
    mode.className = 'rich-group';
    const report = action => () => {
      try { action(); } catch (error) { if (error.name !== 'AbortError') onError(error); }
    };
    const code = button('代码块', report(toggleCodeBlock), mode);
    sourceButton = button('Markdown 源码', report(() => {
      if (pending) throw new Error('请等待图片上传或 Markdown 导入完成');
      if (source.hidden) {
        source.value = originalSource = documentMarkdownExport(resolveImages(editor.getJSON(), false));
        showSource(true);
        source.focus();
      } else {
        if (sourceChanged()) editor.commands.setContent(resolveImages(documentForSave(), true));
        showSource(false);
        editor.commands.focus();
      }
    }), mode);
    code.title = '代码块（可选中多行文本后转换）';
    toolbar.append(mode);
    showSource(false);
  }
  function updateTools() {
    const level = editor.getAttributes('heading').level;
    styleLabel.textContent = levels[level - 1] ?? '正文';
    paragraph.setAttribute('aria-pressed', String(editor.isActive('paragraph')));
    headings.forEach((control, index) => control.setAttribute('aria-pressed', String(level === index + 1)));
    tableTools.hidden = !editor.isActive('table');
    imageTools.hidden = editor.state.selection.node?.type.name !== 'image';
  }
  editor.on('transaction', updateTools);
  updateTools();

  let generation = 0;
  let pending = 0;
  const drafts = new Set();
  function release(name) { void discard?.(name).catch(() => {}); }
  function releaseDrafts() {
    for (const name of drafts) release(name);
    drafts.clear();
  }
  async function insertFiles(files, position = editor.state.selection.from) {
    if (!editor.isEditable || !source.hidden || !files.length) return;
    const active = generation;
    pending++;
    const nodes = [];
    try {
      for (const file of files) {
        const attrs = await upload(file);
        if (generation !== active || editor.isDestroyed) {
          release(attrs.name);
          return;
        }
        drafts.add(attrs.name);
        nodes.push({ type: 'image', attrs: {
          attachmentId: attrs.attachmentId, name: attrs.name, src: assetsUrl() + '/' + attrs.name,
          alt: file.name.replace(/\.[^.]+$/, '').trim() || '插图',
        } });
      }
      if (!editor.chain().focus().insertContentAt(Math.min(editor.state.doc.content.size, position), nodes).run()) {
        throw new Error('无法插入图片');
      }
    } catch (error) {
      for (const { attrs } of nodes) {
        if (drafts.delete(attrs.name)) release(attrs.name);
      }
      throw error;
    } finally {
      pending--;
    }
  }

  return {
    setDocument(value) {
      generation++;
      releaseDrafts();
      if (markdownSource) showSource(false);
      editor.commands.setContent(resolveImages(value, true), { emitUpdate: false });
    },
    getDocument() { return resolveImages(editor.getJSON(), false); },
    documentForSave,
    sourceChanged,
    setEditable(editable) { editor.setEditable(editable, false); toolbar.inert = !editable; source.readOnly = !editable; },
    focus() { if (source.hidden) editor.commands.focus(); else source.focus(); },
    pending: () => pending > 0,
    insertFiles,
    destroy() { narrow.removeEventListener('change', resizeToolbar); generation++; releaseDrafts(); editor.destroy(); },
  };
}
