import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { openLibrary } from '../personal-library.mjs';
import { snapshot } from './snapshot.mjs';

test('LAN snapshot rejects unknown schema and keeps structure, references and bytes in a single read view', async () => {
  const area = await mkdtemp(join(tmpdir(),'chronicle-lan-standard-'));
  const file = join(area,'library.sqlite');
  try {
    await generateSnapshot(file);
    const db = await openLibrary(file,{mode:'formal'});
    try {
      assert.throws(() => snapshot(file), /schema/);
      db.exec('DROP TABLE synthetic_extension');
      const before = snapshot(file);
      try {
        const {tables} = JSON.parse(gunzipSync(before.compress()));
        assert.equal(tables.works.length,11);
        assert.equal(tables.images.length,1);
        assert.equal(tables.images[0].length,3);
        assert.equal(tables.document_images.length,2);
        assert.equal(tables.article_blocks[0][4],'knowledge');
        assert.equal(tables.draft_images,undefined);
        const image = tables.images[0][0];
        const bytes = before.image(image).bytes;
        db.exec("UPDATE knowledge SET metadata=json_set(metadata,'$.title','后来修改')");
        const after = snapshot(file);
        try { assert.notEqual(after.hash,before.hash); } finally { after.close(); }
        assert.deepEqual(before.image(image).bytes,bytes);
        assert.equal(before.image('0'.repeat(64)),null);
      } finally { before.close(); }
    } finally { db.close(); }
  } finally { await rm(area,{recursive:true,force:true}); }
});
