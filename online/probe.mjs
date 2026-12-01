import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accessVerifier } from './access.mjs';

const fixture = '/api/knowledge/00000000-0000-4000-8000-000000000021';
const mime = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const common = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const documentPath = fixture + '/document';
const assetPath = fixture + '/assets';
const imagePath = new RegExp('^' + assetPath + '/[a-f0-9-]{36}\\.(png|jpg|gif|webp)$');
const textDocument = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { ...common, 'Content-Type': type });
  res.end(body);
}

export async function startProbe({ host, port, authenticate }) {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(host ?? '') ||
      !Number.isInteger(port) || port < 0 || port > 65535 || typeof authenticate !== 'function') {
    throw new Error('请配置专用 HTTPS 主机名和 Access 验证');
  }
  const expectedOrigin = 'https://' + host;
  const root = await mkdtemp(join(tmpdir(), 'chronicle-online-'));
  const env = { ...process.env, PORT: '0', CHRONICLE_MODE: 'development', CHRONICLE_INIT: '1',
    CHRONICLE_DATA_DIR: join(root, 'library'), CHRONICLE_ATLAS_DIR: join(root, 'empty-atlas') };
  delete env.CHRONICLE_LOG_DIR;
  const backend = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))],
    { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(backend, 'exit');
  let server;
  async function close() {
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    if (backend.exitCode === null) backend.kill();
    await exited;
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
  try {
    const [line] = await Promise.race([once(backend.stdout, 'data'), exited.then(() => { throw new Error('隔离服务启动失败'); })]);
    const upstream = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!upstream) throw new Error('未取得隔离服务地址');
    const headers = { 'Content-Type': 'application/json' };
    const seeded = await fetch(upstream + documentPath, { method: 'PUT', headers,
      body: JSON.stringify({ revision: null, document: textDocument('Chronicle 合成连通性样本') }) });
    if (!seeded.ok) throw new Error('合成正文初始化失败');
    const [page, script] = await Promise.all(['index.html', 'browser.mjs'].map(file => readFile(new URL(file, import.meta.url))));
    server = createServer({ requestTimeout: 25_000, headersTimeout: 10_000 }, async (req, res) => {
      if (req.headers.host !== host) return send(res, 403, '主机不匹配');
      if (!await authenticate(req.headers['cf-access-jwt-assertion'])) return send(res, 401, '请重新通过 Access 登录');
      const { method, url } = req;
      if (method === 'GET' && url === '/') return send(res, 200, page, 'text/html; charset=utf-8');
      if (method === 'GET' && url === '/probe.mjs') return send(res, 200, script, 'text/javascript; charset=utf-8');
      const read = method === 'GET' && (url === documentPath || imagePath.test(url));
      const save = method === 'PUT' && url === documentPath;
      const upload = method === 'POST' && url === assetPath;
      if (!read && !save && !upload) return send(res, 404, '测试入口未提供此接口');
      const contentType = req.headers['content-type'];
      if (!read && (req.headers.origin !== expectedOrigin || req.headers['sec-fetch-site'] === 'cross-site')) {
        return send(res, 403, '请求来源不匹配');
      }
      if ((save && contentType !== 'application/json') || (upload && !mime.has(contentType))) {
        return send(res, 415, '不支持的内容类型');
      }
      try {
        let body;
        if (save || upload) {
          const max = save ? 512 * 1024 : 8 * 1024 * 1024;
          if (Number(req.headers['content-length']) > max) return send(res, 413, '内容过大');
          const chunks = [];
          let size = 0;
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            size += chunk.length;
            if (size > max) {
              res.setHeader('Connection', 'close');
              return send(res, 413, '内容过大');
            }
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks);
        }
        const result = await fetch(upstream + url, { method, body, redirect: 'error',
          headers: contentType ? { 'Content-Type': contentType } : {}, signal: AbortSignal.timeout(10_000) });
        const bytes = Buffer.from(await result.arrayBuffer());
        send(res, result.status, bytes, result.headers.get('content-type') ?? 'application/json');
      } catch { if (!res.headersSent) send(res, 502, '测试服务暂不可用，请重试'); }
    });
    server.listen({ host: '127.0.0.1', port, exclusive: true });
    await once(server, 'listening');
    return { server, upstream, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const authenticate = accessVerifier({ team: env.CHRONICLE_PROBE_TEAM, audience: env.CHRONICLE_PROBE_AUD,
    emails: env.CHRONICLE_PROBE_EMAILS?.split(',').map(email => email.trim()) });
  const { server, upstream, close } = await startProbe({ host: env.CHRONICLE_PROBE_HOST,
    port: Number(env.CHRONICLE_PROBE_PORT ?? '4181'), authenticate });
  console.log('Access 探针绑定 127.0.0.1:' + server.address().port);
  console.log('同机合成库入口 ' + upstream);
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
}
