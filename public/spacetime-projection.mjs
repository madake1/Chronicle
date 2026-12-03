export function projectSpacetimeRows(works, notes, tags, workAnnotations) {
  const rows = [];
  function add(type, entity, annotations) {
    const entityId = `${type}:${entity.id}`;
    for (const annotation of annotations) {
      if (annotation.start === undefined && annotation.longitude === undefined) continue;
      rows.push({ ...annotation, key: `${entityId}:${annotation.id}`, entityId,
        entityType: type, title: entity.title, summary: entity.synopsis, workType: entity.type,
        tagIds: entity.tagIds, href: type === 'work' ? `/?work=${encodeURIComponent(entity.id)}` :
          `/knowledge?note=${encodeURIComponent(entity.id)}` });
    }
  }
  for (const work of works) add('work', work, workAnnotations(work));
  for (const note of notes) add('knowledge', note, note.annotations ?? []);
  return { rows, tags };
}
