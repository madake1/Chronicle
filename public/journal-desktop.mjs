import { createRichEditor } from '/rich-editor.js';
import { mountJournal } from './journal-ui.mjs';
import { readJson } from './knowledge-reader.mjs';

const endpoint = '/api/journal';
const assets = id => endpoint + '/' + id + '/assets';
const host = document.querySelector('#journal');
const journal = mountJournal(host, {
  createRichEditor,
  render: note => note.html,
  api: {
    assets,
    list: () => readJson(endpoint),
    get: id => readJson(endpoint + '/' + id),
    save: input => readJson(endpoint + '/' + input.id, 'PUT', input),
    remove: note => readJson(endpoint + '/' + note.id, 'DELETE', { revision: note.revision }),
    tag: (id, method, input) => readJson(endpoint + '/tags' + (id ? '/' + id : ''), method, input),
    discard: (id, name) => readJson(assets(id) + '/' + name, 'DELETE'),
    async upload(id, file) {
      const response = await fetch(assets(id), { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    },
  },
});
journal.restoreDesktop().catch(error => { host.querySelector('.journal-status').textContent = error.message; });
