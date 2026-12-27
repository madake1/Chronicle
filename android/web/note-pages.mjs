import { call } from './bridge.mjs';
import { filterKnowledge, noteOrder } from './catalog.mjs';

const size = 40;
const normalize = text => text.normalize('NFKC').toLocaleLowerCase();

// Keep only metadata and loaded excerpts. Replacement also invalidates search
// results for that row. A snapshot refresh supplies entirely new row objects.
function replaceNote(rows, id, detail) {
  const index = rows.findIndex(row => row.id === id);
  if (!detail) {
    if (index >= 0) rows.splice(index, 1);
    return null;
  }
  const { document, assets, images, text, ...metadata } = detail;
  if (index < 0) rows.push(metadata);
  else rows[index] = metadata;
  return metadata;
}

export function notePages(journal, request = call) {
  const matches = new WeakMap();
  let visible = [], shown = 0, nodes = new Map(), host, card;
  let lastQuery, source, total = 0, pending = 0;
  const windowAt = offset => request('noteWindow', { journal, offset });
  function start() {
    const state = windowAt(0);
    source = state.notes;
    total = state.total ?? source.length;
    pending = state.pendingNotes ?? 0;
    return state;
  }

  // Filters, tag management, the timeline and relationship pickers need the
  // complete metadata index. Never pull documents as part of that index.
  function complete() {
    if (!source || source.length === total) return;
    const all = request(journal ? 'journalList' : 'list').notes;
    const loaded = new Set(source.map(row => row.id));
    for (const row of all) if (!loaded.has(row.id)) source.push(row);
    total = source.length;
    visible = source.slice().sort(noteOrder(journal ? 'date' : 'createdAt', journal));
  }

  function replace(id, detail, previous) {
    const before = source.find(row => row.id === id) ?? previous;
    pending += Number(Boolean(detail?.queueStatus)) - Number(Boolean(before?.queueStatus));
    total += Number(Boolean(detail)) - Number(Boolean(before));
    return replaceNote(source, id, detail);
  }
  const count = () => source.length < total ? total : visible.length;
  function filter(rows, options, change) {
    const scoped = options.query.trim() || options.selected.tags.size || options.selected.topics.size ||
      options.sort !== (journal ? 'date' : 'createdAt');
    if (scoped) complete();
    if (change && lastQuery === options.query) {
      const boundary = visible.at(-1);
      const next = change.row && search([change.row], options)[0];
      const old = visible.findIndex(row => row.id === change.id);
      if (old >= 0) visible.splice(old, 1);
      const compare = noteOrder(options.sort, journal);
      if (next && boundary && source.length < total && compare(next, boundary) > 0) {
        // A backdated entry beyond the prefix will come back via the next windows.
        replaceNote(source, next.id, null);
      } else if (next) {
        let lo = 0, hi = visible.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (compare(visible[mid], next) < 0) lo = mid + 1;
          else hi = mid;
        }
        visible.splice(lo, 0, next);
      }
      return visible;
    }
    lastQuery = options.query;
    return search(rows, options);
  }

  function search(rows, options) {
    const query = normalize(options.query).trim();
    const ordered = filterKnowledge(rows, { ...options, query: '', journal });
    if (!query) return ordered;
    const words = [...new Set(query.split(/\s+/))];
    const batch = [];
    function flush() {
      if (!batch.length) return;
      const terms = Object.fromEntries(batch.map(row => [row.id, matches.get(row).missing]));
      const hits = request('notePage', { journal, ids: batch.map(row => row.id), terms });
      for (const row of batch) matches.set(row, { query, hit: hits[row.id] === true });
      batch.length = 0;
    }
    for (const row of ordered) {
      if (matches.get(row)?.query === query) continue;
      const metadata = normalize([row.title, ...(row.tagIds ?? []).map(id => options.tags.get(id)?.name)]
        .filter(Boolean).join('\n'));
      const missing = words.filter(word => !metadata.includes(word));
      if (!missing.length) matches.set(row, { query, hit: true });
      else {
        matches.set(row, { missing });
        batch.push(row);
        if (batch.length === size) flush();
      }
    }
    flush();
    return ordered.filter(row => matches.get(row).hit);
  }

  function cards(rows) {
    const missing = rows.filter(row => row.text === undefined);
    for (let i = 0; i < missing.length; i += size) {
      const page = missing.slice(i, i + size);
      const texts = request('notePage', { journal, ids: page.map(row => row.id) });
      for (const row of page) row.text = texts[row.id] ?? '';
    }
    return rows.map(row => {
      const node = nodes.get(row) ?? card(row);
      nodes.set(row, node);
      return node;
    });
  }

  function appendWindow() {
    const { notes } = windowAt(source.length);
    source.push(...notes);
    visible.push(...notes);
  }

  function show(container, rows, render, empty, reset = true) {
    host = container;
    visible = rows;
    card = render;
    // Repeated deletions must not leave a short list with no scroll event.
    if (rows.length < size && source.length < total) appendWindow();
    shown = Math.min(rows.length, reset ? size : Math.max(size, shown));
    const prefix = rows.slice(0, shown);
    const elements = cards(prefix);
    nodes = new Map(prefix.map((row, i) => [row, elements[i]]));
    if (!shown) {
      host.replaceChildren(Object.assign(document.createElement('li'), { textContent: empty }));
      return;
    }
    // Preserve unaffected cards and scroll anchors when a single entry moves.
    const keep = new Set(elements);
    for (const child of [...host.children]) if (!keep.has(child)) child.remove();
    elements.forEach((node, i) => {
      if (host.children[i] !== node) host.insertBefore(node, host.children[i] ?? null);
    });
  }
  function more() {
    if (source && shown + size > visible.length && source.length < total) appendWindow();
    if (shown >= visible.length) return;
    const page = visible.slice(shown, shown + size);
    host.append(...cards(page));
    shown += page.length;
  }
  return { start, complete, filter, show, more, count, replace, pending: () => pending };
}
