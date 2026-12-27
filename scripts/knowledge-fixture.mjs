import { randomUUID } from 'node:crypto';
import { openLibrary, transaction } from '../personal-library.mjs';
import { personalStore } from '../personal-store.mjs';
import { documentFormatVersion } from '../personal-document.mjs';
import { syntheticPng } from '../sync/synthetic-png.mjs';

export async function fixture(file, size) {
  const db = await openLibrary(file, { mode: 'demo', initialize: true });
  const store = personalStore(db);
  const ids = Array.from({ length: size }, () => randomUUID());
  const text = '沿长江考察古城与码头，地方志里保存了河道迁移和市镇贸易的记录。'.repeat(60);
  const image = store.uploadDocumentImage('knowledge:' + ids[0], syntheticPng(32), 'image/png');
  const insert = db.prepare('INSERT INTO knowledge VALUES (?,?)');
  const target = db.prepare('INSERT INTO relation_targets VALUES (?,?,NULL,NULL)');
  const body = db.prepare('INSERT INTO documents(id,knowledge_id,revision,format_version,body) VALUES (?,?,?,?,?)');
  const tag = db.prepare('INSERT INTO knowledge_tags VALUES (?,?,?)');
  store.writeWorks([{ id: 'w', title: '作品', segments: [] }], true);
  transaction(db, () => {
    db.exec("INSERT INTO tags VALUES ('a',NULL,'人文'),('b','a','历史'),('c',NULL,'随笔')");
    for (const [i, id] of ids.entries()) {
      const owner = 'knowledge:' + id;
      const createdAt = new Date(1700000000000 + Math.floor(i / 2)).toISOString();
      insert.run(id, JSON.stringify({ title: '记录 ' + i, createdAt, updatedAt: createdAt }));
      target.run(owner, id);
      if (i % 4) tag.run(id, i % 2 ? 'b' : 'c', 0);
      if (i % 4 === 1) tag.run(id, 'a', 1);
      if (i % 5 === 0) db.prepare("INSERT INTO relations VALUES (?,'work:w')").run(owner);
      const content = [{ type: 'text', text: i % 10 ? '短文第' + i + '条' : text + (i ? '' : '深页孤证'),
        marks: [{ type: 'bold' }] }];
      if (i % 20 === 0) {
        content.push({ type: 'image', attrs: { name: image.name, attachmentId: image.attachmentId, src: null } });
      }
      body.run(owner, id, 'a'.repeat(64), documentFormatVersion,
        JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content }] }));
      if (i % 20 === 0) db.prepare('INSERT INTO document_images(document_id,name,image_id) VALUES (?,?,?)')
        .run(owner, image.name, image.attachmentId);
    }
    db.exec("DELETE FROM draft_images; INSERT INTO topics VALUES ('t',0,'{\"title\":\"古城\"}'); INSERT INTO articles VALUES ('t','art',0,'考察')");
    const block = db.prepare("INSERT INTO article_blocks VALUES ('t','art',?,?,'knowledge',?,?,'记录')");
    for (let i = 0; i < size; i += 3) block.run('block-' + i, i, ids[i], ids[i]);
    db.prepare("INSERT INTO documents(id,topic_id,revision,format_version,body) VALUES ('topic:t','t',?,?,?)")
      .run('b'.repeat(64), documentFormatVersion, JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }));
  });
  return { ids, db, store };
}
