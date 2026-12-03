import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openLibrary } from '../personal-library.mjs';
import { savePersonalBackup } from '../personal-maintenance.mjs';
import { personalStore, knowledgeDocument, workDocument } from '../personal-store.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
const text = (value, image) => ({ type: 'doc', content: [{ type: 'paragraph', content: [
  { type: 'text', text: value },
  ...(image ? [{ type: 'image', attrs: { attachmentId: image.attachmentId, name: image.name, src: null } }] : []),
] }] });

export async function generateSnapshot(destination, { extensions = true } = {}) {
  const source = await mkdtemp(join(tmpdir(), 'chronicle-alpha2-desktop-'));
  try {
    const db = await openLibrary(join(source, 'chronicle.sqlite'), { mode: 'formal', initialize: true });
    const work = 'qa-work', note = randomUUID(), topic = randomUUID(), parent = randomUUID(), child = randomUUID();
    try {
      const store = personalStore(db);
      store.writeWorks([
        { id: work, title: '合成跨纪元作品：' + '长标题验收'.repeat(12), type: '小说', synopsis: '合成简介',
          notes: '合成简评', experience: { startedOn: '2026-10-20' },
          segments: [{ id: 'cross-era', kind: 'range', start: -2, end: 2, confidence: '确定' },
            { id: 'unknown', longitude: 100, latitude: 30 }] },
        ...Array.from({ length: 10 }, (_, index) => ({ id: 'qa-dense-' + index, title: '密集标注 ' + index, type: '游戏',
          segments: [{ kind: 'point', start: 1, confidence: '确定' }] })),
      ], true);
      const workImage = store.uploadDocumentImage(workDocument(work), png, 'image/png');
      store.saveWorkNote(work, text('合成作品笔记', workImage), null);
      const knowledgeImage = store.uploadDocumentImage(knowledgeDocument(note), png, 'image/png');
      store.writeKnowledge({ notes: [{ id: note, title: '合成知识', createdAt: '2026-12-01T00:00:00Z',
        tagIds: [child], annotations: [{ id: 'dated', kind: 'point', start: 0, confidence: '确定' }] }],
        tags: [{ id: parent, name: '合成上级', parentId: null }, { id: child, name: '合成子级', parentId: parent }],
        relations: [[knowledgeDocument(note), 'work:' + work]] },
      { id: note, source: text('可搜索的合成正文', knowledgeImage) });
      store.writeTopics([{ id: topic, title: '合成专题', overviewDocument: text('合成专题简介'), workIds: [work],
        articles: [{ id: randomUUID(), title: '合成文章',
          blocks: [{ id: randomUUID(), type: 'knowledge', knowledgeId: note, hint: '合成知识' }] }] }], topic);
      if (extensions) db.exec("CREATE TABLE synthetic_extension (value TEXT NOT NULL); INSERT INTO synthetic_extension VALUES ('preserve')");
      await savePersonalBackup({ data: source, mode: 'formal', destination });
    } finally { db.close(); }
    return { work, note, topic, child };
  } finally { await rm(source, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const lan = args[0] === '--lan';
  if (lan) args.shift();
  if (args.length !== 1) throw new Error('用法：node android/synthetic-snapshot.mjs [--lan] <新快照路径>');
  await generateSnapshot(resolve(args[0]), { extensions: !lan });
  process.stdout.write('合成快照已生成\n');
}
