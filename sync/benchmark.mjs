import assert from 'node:assert/strict';
import { X509Certificate, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, rename } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync, gunzipSync } from 'node:zlib';
import { openLibrary } from '../personal-library.mjs';
import { validatePersonalLibrary } from '../personal-maintenance.mjs';
import { knowledgeDocument, personalStore } from '../personal-store.mjs';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { digest, snapshot, spec } from './snapshot.mjs';
import { startSync } from './server.mjs';

function png() {
  const size = 512, width = size * 4 + 1;
  const pixels = randomBytes(size * width);
  for (let i = 0; i < pixels.length; i += width) pixels[i] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 6;
  const chunk = (type, data) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(content));
    return Buffer.concat([size, content, checksum]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)), chunk('IEND',Buffer.alloc(0))]);
}

const root = await mkdtemp(join(tmpdir(), 'chronicle-lan-bench-'));
const source = join(root, 'desktop.sqlite'), active = join(root, 'mobile.sqlite'), staging = join(root, 'staging.sqlite');
let server, desktop;
try {
  const ids = await generateSnapshot(source, { extensions: false });
  desktop = await openLibrary(source, { mode: 'formal' });
  const store = personalStore(desktop);
  const owner = knowledgeDocument(ids.note);
  const photos = [];
  function attach() { photos.push(store.uploadDocumentImage(owner, png(), 'image/png')); }
  function write(text, images = photos) {
    const state = store.readKnowledge();
    store.writeKnowledge(state, { id: ids.note, revision: randomBytes(32).toString('hex'), source: {
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text },
        ...images.map(({ name, attachmentId }) => ({ type: 'image', attrs: { name, attachmentId, src: null } }))] }],
    } });
  }
  attach(); attach(); write('首次合成同步');
  const certFile = join(root, 'cert.pem'), keyFile = join(root, 'key.pem');
  execFileSync('openssl', ['req','-config',fileURLToPath(new URL('./tls.cnf', import.meta.url)),
    '-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Chronicle fixture',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',keyFile,'-out',certFile], { stdio: 'ignore' });
  const cert = await readFile(certFile), key = await readFile(keyFile);
  let clock = Date.now();
  const library = randomUUID();
  server = await startSync({ file: source, address: '127.0.0.1', port: 0, cert, key,
    state: { library, devices: {} }, allowPeer: peer => peer === '127.0.0.1', now: () => clock });
  const expectedPin = digest(new X509Certificate(cert).raw);
  let token, meter, known = null;
  function call(method, path, value, { pin = expectedPin, credentials = token } = {}) {
    const body = value === undefined ? null : Buffer.from(JSON.stringify(value));
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, method, path, ca: cert, agent: false,
        checkServerIdentity: (_, certificate) => digest(certificate.raw) === pin ? undefined : new Error('bad pin'),
        headers: { ...(credentials ? { Authorization: 'Bearer ' + credentials } : {}),
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) },
      }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) { chunks.push(chunk); if (meter) meter.download += chunk.length; }
          resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(body);
      if (meter && body) meter.upload += body.length;
    });
  }
  const parse = response => JSON.parse(response.bytes);
  let code = server.pair();
  await assert.rejects(call('POST','/v1/pair',{ protocol: 1, code },{pin:'0'.repeat(64)}), /bad pin/);
  clock += 301_000;
  assert.equal((await call('POST','/v1/pair',{ protocol: 1, code })).status,403);
  code = server.pair();
  const invalid = code === '11111111' ? '22222222' : '11111111';
  for (let i = 0; i < 5; i++) assert.equal((await call('POST','/v1/pair',{ protocol: 1, code: invalid })).status,403);
  assert.equal((await call('POST','/v1/pair',{ protocol: 1, code })).status,403);
  code = server.pair();
  token = parse(await call('POST','/v1/pair',{ protocol: 1, code })).token;
  assert.equal((await call('POST','/v1/pair',{ protocol: 1, code })).status,403);
  assert.equal((await call('POST','/v1/snapshot',{ protocol:1, library, current:null },{credentials:'0'.repeat(64)})).status,401);
  assert.equal((await call('POST','/v1/snapshot',{ protocol:1, library:randomUUID(), current:null })).status,409);
  assert.equal((await call('POST','/v1/snapshot',{ protocol:2, library, current:null })).status,409);
  assert.equal((await call('GET','/_chronicle/instance')).status,404);

  const reports = [];
  async function sync(label, afterManifest, failBeforeSwap = false) {
    meter = { case: label, upload: 0, download: 0, images: 0, structure: 0, peakTemp: 0 };
    const started = performance.now();
    const manifest = parse(await call('POST','/v1/snapshot',{ protocol: 1, library, current: known }));
    if (!manifest.unchanged) {
      const session = '/v1/snapshot/' + manifest.session;
      await afterManifest?.();
      const zipped = await call('GET',session + '/structure');
      assert.equal(zipped.status,200);
      meter.structure = zipped.bytes.length;
      const raw = gunzipSync(zipped.bytes,{maxOutputLength:spec.structureBytes});
      assert.throws(() => gunzipSync(zipped.bytes,{maxOutputLength:8}));
      assert.equal(digest(raw), manifest.digest);
      const { tables } = JSON.parse(raw);
      const staged = await openLibrary(staging,{mode:'formal',initialize:true});
      const old = known && new DatabaseSync(active,{readOnly:true});
      try {
        staged.exec('BEGIN; PRAGMA defer_foreign_keys=ON; DELETE FROM library;');
        for (const [table, columns] of Object.entries(spec.tables)) {
          const insert = staged.prepare('INSERT INTO ' + table + ' VALUES(' + columns.map(() => '?').join(',') + ')');
          for (const row of tables[table]) {
            if (table !== 'images') { insert.run(...row); continue; }
            const [hash, mime, size] = row;
            let bytes = old?.prepare?.('SELECT bytes FROM images WHERE id=?').get(hash)?.bytes;
            if (!bytes || digest(bytes) !== hash) {
              const image = await call('GET',session + '/image/' + hash);
              assert.equal(image.status,200);
              bytes = image.bytes;
              meter.images++;
            }
            assert.equal(bytes.length,size);
            assert.equal(digest(bytes),hash);
            insert.run(hash,mime,bytes);
          }
        }
        staged.exec('COMMIT');
        validatePersonalLibrary(staged);
        const sizes = await Promise.all((await readdir(root)).filter(name => name.startsWith('staging.sqlite'))
          .map(async name => (await stat(join(root,name))).size));
        meter.peakTemp = sizes.reduce((a,b)=>a+b,0);
        const rebuilt = personalStore(staged);
        assert.equal(rebuilt.readWorks().length,11);
        assert.equal(rebuilt.readTopics()[0].articles[0].blocks[0].knowledgeId, ids.note);
        assert.equal(rebuilt.readKnowledge().notes[0].annotations[0].start,0);
        assert.equal(rebuilt.readKnowledge().tags.length,2);
      } finally { old?.close?.(); staged.close(); }
      await call('DELETE',session);
      if (failBeforeSwap) {
        await rm(staging);
      } else {
        await rename(staging,active);
        known = manifest.digest;
        const check = snapshot(active);
        try { assert.equal(check.hash,known); } finally { check.close(); }
      }
    }
    meter.elapsedMs = Math.round(performance.now()-started);
    reports.push(meter);
    const result = meter;
    meter = null;
    return result;
  }

  assert.equal((await sync('initial')).images,3);
  assert.equal((await sync('unchanged')).structure,0);
  write('只修改正文');
  assert.equal((await sync('text only')).images,0);
  attach(); write('添加第三张大图');
  assert.equal((await sync('one new image')).images,1);
  write('同一图片多次引用', [...photos, photos[2]]);
  assert.equal((await sync('duplicate image reference')).images,0);
  write('删除两张图片', [photos[0]]);
  assert.equal((await sync('delete images')).images,0);
  write('准备并发快照', [photos[0]]);
  const frozen = snapshot(source);
  const frozenHash = frozen.hash;
  frozen.close();
  await sync('source write during snapshot', () => write('同步期间电脑编辑', []));
  assert.equal(known, frozenHash);
  assert.equal((await sync('observe later source version')).images, 0);
  const original = digest(await readFile(active));
  write('模拟安装中止', []);
  await sync('abort before swap', undefined, true);
  assert.equal(digest(await readFile(active)), original);
  await sync('retry after abort');
  // Hash damage is rejected by the actual HTTP image route.
  const bad = store.uploadDocumentImage(owner,png(),'image/png');
  write('源图损坏场景',[bad]);
  desktop.prepare('UPDATE images SET bytes=? WHERE id=?').run(png(),bad.attachmentId);
  const manifest = parse(await call('POST','/v1/snapshot',{ protocol:1, library, current:known }));
  const structurePath = '/v1/snapshot/'+manifest.session+'/structure';
  assert.deepEqual((await call('GET',structurePath)).bytes,(await call('GET',structurePath)).bytes);
  assert.equal((await call('GET','/v1/snapshot/'+manifest.session+'/image/'+bad.attachmentId)).status,422);
  await call('DELETE','/v1/snapshot/'+manifest.session);
  desktop.exec('CREATE TABLE incompatible (id TEXT)');
  assert.equal((await call('POST','/v1/snapshot',{ protocol:1, library, current:known })).status,422);
  await server.revoke('all');
  assert.equal((await call('POST','/v1/snapshot',{ protocol:1, library, current:known })).status,401);
  console.table(reports);
  console.log('PASS TLS pin, expiry, attempt cap, device revocation, schema, images, snapshot isolation and aborted swap');
} finally {
  if (server) await server.close();
  desktop?.close();
  await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});
}
