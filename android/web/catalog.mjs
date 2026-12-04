export function matchesText(query, fields) {
  const text = fields.filter(Boolean).join('\n').normalize('NFKC').toLocaleLowerCase();
  return query.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/).every(word => text.includes(word));
}

function experienceDate(work) {
  const { endedOn, startedOn, lastExperiencedOn } = work.experience ?? {};
  return endedOn || startedOn || lastExperiencedOn || '';
}

export function filterWorks(works, { query, sort, types }) {
  const visible = works.filter(work => (!types.size || types.has(work.type)) &&
    matchesText(query, [work.title, work.type, work.synopsis, work.notes]));
  if (sort === 'title') return visible.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN', { numeric: true }));
  return visible.sort((a, b) => {
    const first = experienceDate(a), second = experienceDate(b);
    const direction = sort === 'oldest' ? 1 : -1;
    return Number(!first) - Number(!second) || direction * first.localeCompare(second);
  });
}

export function tagRoot(tag, byId) {
  while (tag.parentId && byId.has(tag.parentId)) tag = byId.get(tag.parentId);
  return tag.id;
}

function matchesTags(ids, selected, byId) {
  if (!selected.size) return true;
  if (!ids.length) return selected.has('');
  return ids.some(id => {
    while (id) {
      if (selected.has(id)) return true;
      id = byId.get(id)?.parentId;
    }
    return false;
  });
}

export function filterKnowledge(notes, { query, sort, selected, tags, memberships }) {
  return notes.filter(note => {
    const ids = (note.tagIds ?? []).filter(id => tags.has(id));
    const topics = memberships.get(note.id) ?? [];
    return matchesText(query, [note.title, note.text, ...ids.map(id => tags.get(id)?.name)]) &&
      matchesTags(ids, selected.tags, tags) &&
      (!selected.topics.size || (!topics.length && selected.topics.has('')) ||
        topics.some(topic => selected.topics.has(topic.id)));
  }).sort((a, b) => {
    // Offline drafts have no persisted timestamp. Preserve their existing precedence.
    const date = note => note[sort] || note.createdAt || '';
    return Number(Boolean(b.queueStatus)) - Number(Boolean(a.queueStatus)) ||
      date(b).localeCompare(date(a)) || a.id.localeCompare(b.id);
  });
}
