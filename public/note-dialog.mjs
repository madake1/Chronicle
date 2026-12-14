export async function noteRequest(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || '操作失败，请重试');
  }
  return response;
}

export async function saveNoteDownload(filename, extension, request) {
  const mime = extension === 'zip' ? 'application/zip' : extension === 'html' ? 'text/html' : extension === 'pdf' ? 'application/pdf' : 'text/markdown';
  let file;
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      file = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ accept: { [mime]: [`.${extension}`] } }],
      });
    } catch (error) {
      if (error.name !== 'SecurityError' && error.name !== 'NotSupportedError') throw error;
    }
  }
  const blob = await (await request()).blob();
  if (file) {
    const stream = await file.createWritable();
    try {
      await stream.write(blob);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  } else {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

export function createNoteDialog(dialog, { entity = '笔记', untitledFile = 'note', onVisibility } = {}) {
  const inline = Boolean(onVisibility);
  const isOpen = () => inline ? !dialog.hidden : dialog.open;
  const title = dialog.querySelector('.note-header h2, [id="note-title"]');
  const editorHost = dialog.querySelector('.note-editor');
  let editor;
  const preview = dialog.querySelector('.note-preview');
  const status = dialog.querySelector('.note-status');
  const image = dialog.querySelector('input[type=file]');
  const controls = Object.fromEntries([...dialog.querySelectorAll('[data-note-action]')]
    .map(button => [button.dataset.noteAction, button]));
  const related = dialog.querySelector('[data-note-related]');
  const fields = dialog.querySelector('[data-note-fields]');
  const editTitle = dialog.querySelector('.note-edit-title');
  controls.close?.setAttribute('aria-label', `关闭${entity}`);
  if (controls.edit) controls.edit.textContent = `编辑${entity}`;
  controls.save.textContent = `保存${entity}`;
  let current;

  function dirty() {
    return isOpen() && current?.editing && (editor?.sourceChanged() ||
      JSON.stringify(editor?.getDocument()) !== current.baseline || current.metadata?.dirty());
  }

  function refresh() {
    const { editing, busy, loaded, revision } = current;
    editorHost.hidden = !loaded || !editing;
    if (fields) {
      fields.hidden = !loaded || !editing;
      fields.disabled = fields.inert = busy;
    }
    if (preview) preview.hidden = !loaded || editing;
    if (controls.edit) controls.edit.hidden = !loaded || editing;
    controls.save.hidden = !loaded || !editing;
    controls.cancel.hidden = !inline && (!loaded || !editing);
    if (editTitle) {
      editTitle.hidden = !loaded || !editing;
      editTitle.querySelector('input').disabled = busy;
    }
    if (!inline) controls.zip.hidden = controls.pdf.hidden = controls.html.hidden = controls.markdown.hidden = !loaded || revision === null;
    for (const button of Object.values(controls)) button.disabled = busy;
    editor?.setEditable(loaded && editing && !busy);
  }

  async function run(action, message = '') {
    if (!current || current.busy) return;
    current.busy = true;
    status.textContent = message;
    refresh();
    try {
      await action();
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = error.message;
    } finally {
      current.busy = false;
      refresh();
    }
  }

  function showEditor() {
    current.editing = true;
    refresh();
    editor.focus();
  }

  function showPreview(html) {
    preview.innerHTML = html; // The server renders validated document nodes.
    if (!preview.hasChildNodes()) preview.textContent = `${entity}正文为空。`;
  }

  function close() {
    if (!current || current.busy) return;
    if (dirty() && !confirm(`${entity}还没保存。要放弃这次修改吗？`)) return;
    if (inline) closeInline();
    else dialog.close();
  }

  function cleanup() {
    window.removeEventListener('beforeunload', warnBeforeUnload);
    editor?.destroy();
    editor = undefined;
  }

  function closeInline() {
    dialog.hidden = true;
    cleanup();
    onVisibility(false);
  }

  async function loadEditor(document) {
    const { createRichEditor } = await import('/rich-editor.js');
    editor?.destroy();
    const assetsUrl = current.url + '/assets';
    editor = createRichEditor(editorHost, {
      markdownSource: entity === '知识',
      discard: name => noteRequest(assetsUrl + '/' + name, { method: 'DELETE', keepalive: true }),
      assetsUrl: () => assetsUrl,
      pickImage: () => image.click(),
      async upload(file) {
        if (file.size > 8 * 1024 * 1024) throw new Error('每张图片最多 8 MB');
        const response = await noteRequest(assetsUrl, {
          method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
        });
        return response.json();
      },
      onError(error) { status.textContent = error.message; },
    });
    editor.setDocument(document);
    current.baseline = JSON.stringify(editor.getDocument());
  }

  function open({ title: noteTitle, heading, url, onSaved, draft = false, relatedUrl, metadata, edit = false }) {
    if (isOpen()) return;
    current = { onSaved, url, noteTitle, metadata,
      baseline: '', revision: null, editing: false, busy: false, loaded: false };
    title.textContent = heading ?? (noteTitle ? `${noteTitle} · ${entity}` : `无标题${entity}`);
    editor?.destroy();
    editor = undefined;
    preview?.replaceChildren();
    image.value = '';
    if (related) {
      related.hidden = !relatedUrl;
      if (relatedUrl) related.href = relatedUrl;
    }
    refresh();
    if (inline) {
      dialog.hidden = false;
      onVisibility(true);
      title.focus({ preventScroll: true });
    } else dialog.showModal();
    window.addEventListener('beforeunload', warnBeforeUnload);
    void run(async () => {
      const note = draft ? { revision: null, html: '' } :
        await (await noteRequest(current.url + '/document')).json();
      await loadEditor(note.document);
      current.revision = note.revision;
      metadata?.load(draft ? null : note);
      current.loaded = true;
      if (preview) showPreview(note.html);
      if (inline || note.revision === null || edit) showEditor();
      else title.focus();
      status.textContent = '';
    }, `正在打开${entity}…`);
  }

  controls.cancel.onclick = close;
  if (!inline) {
    controls.edit.onclick = showEditor;
    controls.close.onclick = close;
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener('close', () => { if (!isOpen()) cleanup(); });
  }
  function warnBeforeUnload(event) {
    if (!dirty()) return;
    event.preventDefault();
    event.returnValue = '';
  }

  controls.save.onclick = () => run(async () => {
    if (editor.pending()) throw new Error('请等待图片上传或 Markdown 导入完成');
    if (current.metadata?.pending()) throw new Error('请等待标签创建完成');
    const metadata = current.metadata?.value();
    const note = await (await noteRequest(current.url + '/document', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: editor.documentForSave(), revision: current.revision, metadata }),
    })).json();
    if (inline) {
      closeInline();
      current.onSaved?.(note);
      return;
    }
    editor.setDocument(note.document);
    current.baseline = JSON.stringify(editor.getDocument());
    current.revision = note.revision;
    if (typeof note.title === 'string') {
      current.noteTitle = note.title;
      title.textContent = note.title ? `${note.title} · ${entity}` : `无标题${entity}`;
    }
    current.metadata?.load(note);
    current.editing = false;
    showPreview(note.html);
    current.onSaved?.(note);
    title.focus();
    status.textContent = `${entity}已保存`;
  }, `正在保存${entity}…`);

  image.onchange = () => {
    const file = image.files[0];
    image.value = '';
    if (!file) return;
    void editor.insertFiles([file]).catch(error => { status.textContent = error.message; });
  };

  function download(extension) {
    if (dirty()) {
      status.textContent = '请先保存编辑内容，再导出笔记';
      return;
    }
    const name = (current.noteTitle ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100) || untitledFile;
    void run(async () => {
      await saveNoteDownload(`${name}.${extension}`, extension,
        () => noteRequest(`${current.url}/export.${extension}`));
      status.textContent = `已导出${entity}`;
    });
  }

  if (!inline) {
    controls.markdown.onclick = () => download('md');
    controls.zip.onclick = () => download('zip');
    controls.html.onclick = () => download('html');
    controls.pdf.onclick = () => download('pdf');
  }
  return { open };
}
