import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { accessVerifier } from './access.mjs';
import { startProbe } from './probe.mjs';

test('isolated Access probe enforces identity, origin, route and same-library writes', async () => {
  const team = 'chronicle-synthetic';
  const audience = 'a'.repeat(64), host = 'chronicle-probe.example.net';
  const email = 'allowed@example.net';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const authenticate = accessVerifier({ team, audience, emails: [email] }, async url => {
    assert.equal(url, 'https://' + team + '.cloudflareaccess.com/cdn-cgi/access/certs');
    return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }] });
  });
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const assertion = (claims = {}, header = {}) => {
    const input = encode({ alg: 'RS256', kid: 'fixture', ...header }) + '.' + encode({
      iss: 'https://' + team + '.cloudflareaccess.com', aud: [audience], type: 'app', email,
      exp: Date.now() / 1000 + 60, ...claims,
    });
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  };
  assert.equal(await authenticate(), false);
  await Promise.all([
    { email: 'denied@example.net' }, { aud: ['different'] }, { iss: 'https://different.example.net' },
    { exp: 0 }, { nbf: Date.now() / 1000 + 120 }, { type: 'service' },
  ].map(async claims => assert.equal(await authenticate(assertion(claims)), false)));
  assert.equal(await authenticate(assertion({}, { alg: 'none' })), false);
  const token = assertion();
  const [head, body, sig] = token.split('.');
  assert.equal(await authenticate([head, body, (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)].join('.')), false);
  const probe = await startProbe({ host, port: 0, authenticate });
  try {
    assert.equal(probe.server.address().address, '127.0.0.1');
    const local = 'http://127.0.0.1:' + probe.server.address().port;
    const call = (path, options = {}) => new Promise((resolve, reject) => {
      const req = request(local + path, { method: options.method, headers: {
        Host: host, 'Cf-Access-Jwt-Assertion': token,
        ...(options.body ? { 'Content-Length': Buffer.byteLength(options.body) } : {}),
        ...options.headers,
      } }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }));
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(options.body);
    });
    assert.equal((await fetch(local)).status, 403);
    assert.equal((await call('/', { headers: { 'Cf-Access-Jwt-Assertion': '' } })).status, 401);
    assert.equal((await call('/', { headers: { 'Cf-Access-Jwt-Assertion': assertion({email:'denied@example.net'}) } })).status, 401);
    assert.match(await (await call('/')).text(), /连接测试/);
    for (const path of ['/_chronicle/instance', '/atlas', '/api/atlas/events', '/api/content/export.zip', '/api/works', '/api/knowledge']) {
      assert.equal((await call(path)).status, 404);
    }
    const root = '/api/knowledge/00000000-0000-4000-8000-000000000021';
    const doc = root + '/document';
    const assets = root + '/assets';
    const text = value => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: value }] }] });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
    const limited = await call(assets, { method: 'POST', headers: { 'Content-Type':'image/png', Origin:'https://' + host },
      body: Buffer.alloc(8 * 1024 * 1024 + 1) });
    assert.equal(limited.status, 413);
    const old = await (await call(doc)).json();
    const payload = JSON.stringify({ revision: old.revision, document: text('电脑写入') });
    const json = { 'Content-Type': 'application/json' };
    const write = headers => call(doc, { method: 'PUT', body: payload, headers: { ...json, ...headers } });
    assert.equal((await write({})).status, 403);
    assert.equal((await write({ Origin: 'https://other.example.net' })).status, 403);
    assert.equal((await write({ Origin: 'https://' + host, 'Cf-Access-Jwt-Assertion': '' })).status, 401);
    assert.equal((await fetch(probe.upstream + doc, { method: 'PUT', headers: json, body: payload })).status, 200);
    assert.equal((await write({ Origin: 'https://' + host })).status, 409);
    const currentResponse = await call(doc);
    assert.equal(currentResponse.headers.get('cache-control'), 'private, no-store');
    const current = await currentResponse.json();
    assert.match(JSON.stringify(current.document), /电脑写入/);
    const upload = headers => call(assets, { method: 'POST', headers: { 'Content-Type': 'image/png', ...headers }, body: png });
    assert.equal((await upload({ Origin: 'https://other.example.net' })).status, 403);
    const staged = await upload({ Origin: 'https://' + host });
    assert.equal(staged.status, 201);
    const { name, attachmentId } = await staged.json();
    const document = text('模拟手机写入');
    document.content[0].content.push({ type: 'image', attrs: { name, attachmentId, src: null } });
    const saved = await call(doc, { method: 'PUT', headers: { ...json, Origin: 'https://' + host },
      body: JSON.stringify({ revision: current.revision, document }) });
    assert.equal(saved.status, 200);
    const image = await call(assets + '/' + name);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal((await call(assets + '/00000000-0000-4000-8000-000000000000.png')).status, 404);
    assert.match(await (await fetch(probe.upstream + doc)).text(), /模拟手机写入/);
  } finally { await probe.close(); }
});
