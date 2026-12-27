// Counts are global unless a topic or filing scope is active. A note assigned
// to both a child and its parent contributes just once to their shared ancestors.
function ancestors(ids, tags) {
  const result = new Set();
  for (let id of ids) {
    while (id && !result.has(id)) {
      result.add(id);
      id = tags.get(id)?.parentId;
    }
  }
  return result;
}

export function listDelta(tags, previous, saved, { tag, topic, collection, related, query }) {
  const index = new Map(tags.map(item => [item.id, item]));
  const old = previous?.tagIds ?? [];
  const next = saved?.tagIds ?? [];
  const parents = ancestors(next, index);
  // An existing row in the list already passed the filing scope. Saving
  // knowledge never changes article membership. A new entry starts unfiled.
  const visible = Boolean(saved &&
    (previous || (!topic && collection !== 'filed')) &&
    (!tag || (tag === 'untagged' ? !next.length : parents.has(tag))) &&
    (!related || saved.related.some(item => item.type + ':' + item.id === related)) &&
    (!query || saved.bodyMatches || saved.title.toLowerCase().includes(query) ||
      next.some(id => {
        const path = [];
        for (let item = index.get(id); item; item = index.get(item.parentId)) path.unshift(item.name);
        return path.join(' / ').toLowerCase().includes(query);
      })));
  const changed = new Set();
  function adjust(ids, by) {
    for (const id of ids) if (index.has(id)) index.get(id).directCount += by;
    for (const id of ancestors(ids, index)) {
      const item = index.get(id);
      if (item) {
        item.count += by;
        changed.add(item);
      }
    }
  }
  adjust(old, -1);
  if (visible || (!topic && !collection)) adjust(next, 1);
  return { visible, changed, difference: Number(visible) - Number(Boolean(previous)) };
}
