import { createHash, randomBytes, randomInt, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { readFile, writeFile, rename, realpath, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { snapshot, spec } from './snapshot.mjs';
import { enableSyncAuthority, syncAuthority } from '../personal-library.mjs';
import { validatePersonalLibrary } from '../personal-maintenance.mjs';
import { createOperations } from './create-operations.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const ipv4 = value => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value) &&
  value.split('.').length === 4 && value.split('.').every(part => /^\d{1,3}$/.test(part) && Number(part) < 256);
const ipNumber = value => value.split('.').reduce((number, octet) => (number << 8) | Number(octet), 0);
const fileIdentity = async path => {
  const { dev, ino, birthtimeMs } = await stat(path, { bigint: true });
  return [dev, ino, birthtimeMs].join(':');
};
const json = (res, status, data) => send(res, status, Buffer.from(JSON.stringify(data)), 'application/json');
function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
async function input(req, limit = 1024) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('invalid request');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new Error('request too large');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export async function startSync({ file, address, port, cert, key, state, persist = async () => {},
  allowPeer, now = Date.now, authority, observeRequest = () => {}, dropResponse = () => false }) {
  let pairing, writing = Promise.resolve();
  const original = await fileIdentity(file);
  if (state.fileIdentity && state.fileIdentity !== original) throw new Error('Database identity changed');
  const operations = authority && await createOperations({ ...authority, now });
  const sessions = new Map();
  const clear = id => {
    sessions.get(id)?.snapshot.close();
    sessions.delete(id);
  };
  const expire = () => {
    for (const [id, session] of sessions) if (session.expires <= now()) clear(id);
  };
  const change = operation => {
    const result = writing.then(operation);
    writing = result.catch(() => {});
    return result;
  };
  const server = createServer({ cert, key, minVersion: 'TLSv1.2', requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      const authority = address + ':' + server.address().port;
      if (req.headers.host !== authority || !allowPeer(req.socket.remoteAddress) || req.headers.origin) {
        return json(res, 403, { error: 'boundary' });
      }
      expire();
      if (req.method === 'POST' && req.url === '/v1/pair') {
        const candidate = await input(req);
        return await change(async () => {
          if (!pairing || pairing.expires <= now() || pairing.attempts <= 0) return json(res, 403, { error: 'pairing unavailable' });
          pairing.attempts--;
          if (candidate.protocol !== spec.protocol || candidate.code !== pairing.code) return json(res, 403, { error: 'pairing rejected' });
          if (Object.keys(state.devices).length >= 16) return json(res, 409, { error: 'device limit' });
          const token = randomBytes(32).toString('hex');
          const id = randomUUID();
          const devices = { ...state.devices, [hash(token)]: id };
          await persist({ ...state, devices });
          state.devices = devices;
          pairing = undefined;
          return json(res, 200, { protocol: spec.protocol, id, token, library: state.library });
        });
      }
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      const id = token && state.devices[hash(token)];
      if (!id) return json(res, 401, { error: 'device unauthorized' });
      observeRequest(req);
      if (req.destroyed) return;
      if (operations && req.url.startsWith('/v2/create-operations/')) {
        if (req.headers['x-chronicle-protocol'] !== String(spec.protocol)) return json(res, 409, { error: 'upgrade required' });
        if (await fileIdentity(file) !== original) return json(res, 409, { error: 'source identity changed' });
        const [status, value] = await operations.route(req, id, state.library, () => state.devices[hash(token)] === id, input);
        if (dropResponse(req, status, value)) return res.destroy();
        if (!res.destroyed) return json(res, status, value);
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/snapshot') {
        const body = await input(req);
        if (body.library !== state.library || body.protocol !== spec.protocol ||
            (body.current !== null && !hex.test(body.current))) return json(res, 409, { error: 'wrong library or protocol' });
        if (await fileIdentity(file) !== original) return json(res, 409, { error: 'source identity changed' });
        clear(id);
        if (sessions.size >= 4) return json(res, 503, { error: 'too many active snapshots' });
        const snap = snapshot(file);
        if (snap.hash === body.current) {
          snap.close();
          return json(res, 200, { unchanged: true, library: state.library, protocol: spec.protocol, digest: snap.hash });
        }
        const session = { key: randomBytes(32).toString('hex'), snapshot: snap, expires: now() + 180_000 };
        sessions.set(id, session);
        return json(res, 200, { library: state.library, protocol: spec.protocol, digest: snap.hash,
          size: snap.rawSize, session: session.key });
      }
      const matched = /^\/v1\/snapshot\/([a-f0-9]{64})(?:\/(structure|image\/([a-f0-9]{64})))?$/.exec(req.url);
      if (!matched) return json(res, 404, { error: 'route unavailable' });
      const session = sessions.get(id);
      if (!session || session.key !== matched[1]) return json(res, 404, { error: 'snapshot unavailable' });
      if (req.method === 'DELETE' && !matched[2]) {
        clear(id);
        return json(res, 200, { closed: true });
      }
      if (req.method === 'GET' && matched[2] === 'structure') {
        return send(res, 200, session.snapshot.compress(), 'application/gzip');
      }
      if (req.method === 'GET' && matched[3]) {
        const image = session.snapshot.image(matched[3]);
        if (image) return send(res, 200, image.bytes, image.mime);
      }
      return json(res, 404, { error: 'route unavailable' });
    } catch {
      if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        json(res, 422, { error: 'sync request could not be completed' });
      }
    }
  });
  server.listen({ host: address, port, exclusive: true });
  try { await once(server, 'listening'); }
  catch (error) { await operations?.close(); throw error; }
  const timer = setInterval(expire, 1000).unref();
  return {
    port: server.address().port,
    pair() {
      pairing = { code: String(randomInt(10000000, 100000000)), attempts: 5, expires: now() + 300_000 };
      return pairing.code;
    },
    devices: () => Object.values(state.devices),
    revoke(id) {
      return change(async () => {
        const devices = Object.fromEntries(Object.entries(state.devices).filter(([, device]) => device !== id && id !== 'all'));
        await persist({ ...state, devices });
        for (const device of Object.values(state.devices)) if (device === id || id === 'all') {
          clear(device);
          operations?.revoke(device);
        }
        state.devices = devices;
      });
    },
    async close() {
      clearInterval(timer);
      for (const id of sessions.keys()) clear(id);
      const closed = once(server, 'close');
      server.close();
      await closed;
      await operations?.close();
    },
  };
}

export async function startConfiguredSync(configPath, authority) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const { address, prefix, port } = config;
  if (!ipv4(address) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !Number.isInteger(prefix) || prefix < 16 || prefix > 30) throw new Error('Configure an explicit private IPv4 interface, port and subnet');
  const mask = ~((2 ** (32 - prefix)) - 1);
  const allowPeer = candidate => ipv4(candidate) && (ipNumber(candidate) & mask) === (ipNumber(address) & mask);
  const file = await realpath(authority ? authority.file : resolve(config.database));
  const stateFile = resolve(config.state);
  const persist = async value => {
    const next = stateFile + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(next, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      await rename(next, stateFile);
    } finally { await rm(next, { force: true }); }
  };
  let state;
  try { state = JSON.parse(await readFile(stateFile, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { file, fileIdentity: await fileIdentity(file),
      library: (authority && syncAuthority(authority.db)?.library_id) ?? randomUUID(), devices: {} };
    await persist(state);
  }
  if (state.file !== file) throw new Error('Pairing state belongs to another database path');
  snapshot(file).close();
  const [cert, key] = await Promise.all([readFile(config.certificate), readFile(config.key)]);
  const certificate = new X509Certificate(cert);
  if (!certificate.checkIP(address)) throw new Error('TLS certificate must contain the selected LAN IP address');
  if (authority) {
    const existing = syncAuthority(authority.db);
    const identity = await fileIdentity(file);
    if (existing && existing.library_id !== state.library ||
        state.fileIdentity !== identity && !existing?.write_paused) throw new Error('权威库身份变化，请核对恢复状态');
    await enableSyncAuthority(authority.db, { library: state.library,
      backupPath: config.migrationBackup && resolve(config.migrationBackup), validate: validatePersonalLibrary });
    if (state.fileIdentity !== identity) {
      state.fileIdentity = identity;
      await persist(state);
    }
  }
  const service = await startSync({ file, address, port, cert, key, state, persist, allowPeer, authority });
  console.log('TLS ' + address + ':' + port);
  console.log('SHA-256 ' + hash(certificate.raw));
  console.log('pair | devices | revoke <id|all> | quit');
  return service;
}

export function syncConsole(service, close) {
  const command = createInterface({ input: process.stdin, terminal: false });
  void (async () => {
    for await (const line of command) {
      const [operation, id] = line.trim().split(/\s+/);
      if (operation === 'quit') break;
      if (operation === 'pair') console.log('一次性配对码（五分钟） ' + service.pair());
      if (operation === 'devices') console.log(service.devices().join('\n'));
      if (operation === 'revoke' && id) await service.revoke(id);
    }
  })().catch(() => { console.error('LAN 控制台操作失败'); }).finally(() => {
    command.close();
    close();
  });
  return command;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await startConfiguredSync(process.argv[2]);
  syncConsole(service, () => void service.close());
}
