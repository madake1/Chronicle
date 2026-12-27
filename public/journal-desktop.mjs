import { listDelta } from './knowledge-list.mjs';
import { createRichEditor } from '/rich-editor.js';
import { mountJournal } from './journal-ui.mjs';
import { readJson } from './knowledge-reader.mjs';

const endpoint = '/api/journal';
const assets = id => endpoint + '/' + id + '/assets';
const host = document.querySelector('#journal');
const journal = mountJournal(host, {
  createRichEditor, desktopPages,
  render: note => note.html,
  api: {
    assets,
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

// Keep the loaded prefix contiguous. A backdated entry beyond it can be read
// immediately without advancing the next page's offset or skipping a row.
function desktopPages({ results, placeReader, search, tag, tags, apply, row, report, active, reopen, editing, managing }) {
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'quiet';
  more.textContent = '加载更多';
  more.hidden = true;
  results.after(more);
  let notes = [], total = 0, stamp, key, generation = 0, view = 0, timer;
  const query = () => new URLSearchParams({ tag: tag(), q: search.value.trim() });
  const observer = new IntersectionObserver(entries => {
    if (entries.at(-1).isIntersecting && !more.hidden && !more.disabled) more.click();
  }, { rootMargin: '240px' });
  function boundary() {
    host.querySelector('#list-count').textContent = total + ' 条';
    observer.disconnect();
    more.hidden = notes.length >= total;
    more.disabled = false;
    if (!more.hidden) observer.observe(more);
    if (!total) {
      const empty = document.createElement('p');
      empty.className = 'meta';
      empty.textContent = '没有符合条件的随记';
      results.replaceChildren(empty);
    }
  }
  async function load(append = false, anchor = active()) {
    clearTimeout(timer);
    const params = query(), requested = params.toString();
    if (append && (key !== requested || more.disabled || notes.length >= total)) return;
    if (!append) {
      ++view;
      results.inert = true;
    }
    const version = ++generation;
    more.disabled = true;
    params.set('offset', append ? notes.length : 0);
    if (!append && anchor) params.set('anchor', anchor);
    let state;
    try {
      state = await readJson(endpoint + '?' + params);
    } catch (error) {
      if (version === generation) throw error;
      return;
    } finally {
      if (version === generation) results.inert = more.disabled = false;
    }
    if (version !== generation || requested !== query().toString()) return;
    if (append && state.stamp !== stamp) return load();
    const changed = stamp && stamp !== state.stamp;
    stamp = state.stamp;
    total = state.total;
    if (append) {
      notes.push(...state.notes);
      results.append(...state.notes.map(row));
      placeReader();
    } else {
      notes = state.notes;
      apply(state, anchor, state.includesAnchor);
      key = query().toString();
    }
    boundary();
    if (changed && state.includesAnchor && active() === anchor && !editing()) await reopen(anchor);
    return state.includesAnchor;
  }
  more.onclick = () => void load(true).catch(report);
  function filter(delay = 0) {
    clearTimeout(timer);
    ++generation;
    ++view;
    results.inert = more.disabled = true;
    timer = setTimeout(() => void load().catch(report), delay);
  }
  async function check(anchor = active()) {
    if (!stamp || document.hidden || managing() || editing() || more.disabled) return;
    const version = generation;
    const state = await readJson(endpoint + '/stamp');
    if (generation === version && !managing() && !editing() && stamp !== state.stamp) return load(false, anchor);
    return generation === version && Boolean(anchor);
  }
  for (const [target, event] of [[window, 'focus'], [document, 'visibilitychange']]) {
    target.addEventListener(event, () => void check().catch(report));
  }
  async function patch(previous, saved) {
    const id = previous.id;
    const index = notes.findIndex(item => item.id === id);
    if (stamp !== saved.before || key !== query().toString() || (previous.revision && index < 0)) {
      const included = await load(false, id);
      if (included && saved.stamp !== stamp) {
        await reopen(id);
        return false;
      }
      return included;
    }
    ++generation;
    ++view;
    results.inert = false;
    clearTimeout(timer);
    stamp = saved.stamp;
    const next = saved.deleted ? null : saved;
    const delta = listDelta(tags(), previous.revision ? previous : null, next, {
      tag: tag(), query: search.value.trim().toLowerCase(),
    });
    for (const item of delta.changed) {
      const counter = host.querySelector('[data-tag-control="select-' + CSS.escape(item.id) + '"] .tag-count');
      if (counter) counter.textContent = item.count;
    }
    const last = notes.at(-1);
    const compare = (a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id);
    const insert = delta.visible && (notes.length === total || !last || compare(next, last) <= 0);
    if (index >= 0) {
      notes.splice(index, 1);
      results.children[index].remove();
    }
    total += delta.difference;
    if (insert) {
      if (!notes.length) results.replaceChildren();
      const item = { id, title: next.title, tagIds: next.tagIds, text: next.text, date: next.date };
      const at = notes.findIndex(other => compare(item, other) < 0);
      notes.splice(at < 0 ? notes.length : at, 0, item);
      results.insertBefore(row(item), at < 0 ? null : results.children[at]);
    }
    boundary();
    return delta.visible;
  }
  return { load, filter, patch, version: () => view, check };
}
