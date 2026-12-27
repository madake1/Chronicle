import { randomUUID } from 'node:crypto';
import { openLibrary, transaction } from '../personal-library.mjs';
import { personalStore } from '../personal-store.mjs';
import { syntheticPng } from '../sync/synthetic-png.mjs';

export async function journalFixture(file, size) {
  const db = await openLibrary(file, { mode: 'demo', initialize: true });
  const ids = Array.from({ length: size }, () => randomUUID()).sort();
  const photo = personalStore(db).uploadDocumentImage('journal:' + ids.at(-1), syntheticPng(4), 'image/png');
  const row = db.prepare('INSERT INTO journal VALUES (?,?,?,?,?,?,?)');
  const tag = db.prepare('INSERT INTO journal_entry_tags VALUES (?,?,?)');
  const image = db.prepare('INSERT INTO journal_images VALUES (?,?,?)');
  const now = new Date().toISOString();
  transaction(db, () => {
    db.exec("INSERT INTO journal_tags VALUES ('a',NULL,'生活'),('b','a','读书'),('c',NULL,'旅行')");
    for (const [i, id] of ids.entries()) {
      const text = i === size - 1 ? '旧日时光'.repeat(120) + '深页孤证' :
        i % 10 ? '随记短文' + i : '沿着河岸重访老城，记下今天读到的地方志。'.repeat(90);
      const content = [{ type: 'text', text, marks: [{ type: 'bold' }] }];
      if (i % 20 === 0 || i === size - 1) content.push({ type: 'image',
        attrs: { name: photo.name, attachmentId: photo.attachmentId, src: null } });
      const date = new Date(Date.UTC(2020, 0, 1) - Math.floor(i / 3) * 86400000).toISOString().slice(0, 10);
      row.run(id, '记录 ' + i, date, now, now, 'a'.repeat(64),
        JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content }] }));
      if (i % 4) tag.run(id, i % 2 ? 'b' : 'c', 0);
      if (i % 4 === 1) tag.run(id, 'a', 1);
      if (content.length > 1) image.run(id, photo.name, photo.attachmentId);
    }
    db.prepare('DELETE FROM draft_images WHERE name=?').run(photo.name);
  });
  return { db, ids };
}
