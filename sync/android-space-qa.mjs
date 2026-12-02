import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateSnapshot } from '../android/synthetic-snapshot.mjs';
import { openLibrary } from '../personal-library.mjs';
import { knowledgeDocument, personalStore } from '../personal-store.mjs';
import { syntheticPng } from './synthetic-png.mjs';
import { startSync } from './server.mjs';
import { digest } from './snapshot.mjs';

const [address, prefixArg] = process.argv.slice(2);
const prefix = Number(prefixArg);
assert(isIPv4(address) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address));
assert(Number.isInteger(prefix) && prefix >= 16 && prefix <= 30, 'Pass the physical LAN IPv4 and prefix');
const mask = (0xffffffff << (32 - prefix)) >>> 0;
const ipNumber = ip => ip.split('.').reduce((number, octet) => (number << 8) | Number(octet), 0);
const packageName = 'com.chronicle.knowledge.spaceqa';
const adb = join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe');
const keytool = join(process.env.JAVA_HOME, 'bin', 'keytool.exe');
const run = promisify(execFile);
const command = (exe, args, env = process.env) => run(exe, args, { env, timeout: 180_000 });
const usb = (...args) => command(adb, ['-d', ...args]);
const packagePath = async () => (await usb('shell', 'pm', 'list', 'packages', packageName)).stdout
  .split(/\r?\n/).includes('package:' + packageName);
assert.equal((await usb('get-state')).stdout.trim(), 'device');
assert.equal(await packagePath(), false, 'QA package already installed');

const root = await mkdtemp(join(tmpdir(), 'chronicle-space-qa-'));
const source = join(root, 'synthetic.sqlite');
const certFile = join(root, 'cert.pem');
const keyFile = join(root, 'tls.pem');
const keystore = join(root, 'qa.p12');
const apkRoot = join(root, 'apk');
const lab = randomBytes(8).toString('hex');
let desktop, server, installAttempted = false;
try {
  const env = { ...process.env, CHRONICLE_ANDROID_SIGNING_PASSWORD: randomBytes(24).toString('hex') };
  await command(keytool, ['-genkeypair', '-alias', 'chronicle-android', '-keyalg', 'RSA',
    '-dname', 'CN=Chronicle Space QA', '-validity', '30', '-keystore', keystore,
    '-storepass:env', 'CHRONICLE_ANDROID_SIGNING_PASSWORD'], env);
  await command('pwsh', ['-NoProfile', '-File', fileURLToPath(new URL('../android/build.ps1', import.meta.url)),
    '-Keystore', keystore, '-DiskQa', '-OutputRoot', apkRoot], env);
  const [build] = await readdir(apkRoot);
  const apkDir = join(apkRoot, build);
  const apk = (await readdir(apkDir)).find(name => name.includes('-diskqa-') && name.endsWith('.apk'));
  assert(apk, 'Isolated APK missing');
  installAttempted = true;
  assert.match((await usb('install', '--no-incremental', join(apkDir, apk))).stdout, /Success/);

  await command(process.env.CHRONICLE_QA_OPENSSL || 'openssl', ['req', '-config',
    fileURLToPath(new URL('./tls.cnf', import.meta.url)), '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=Chronicle Space QA', '-addext', 'subjectAltName=IP:' + address,
    '-keyout', keyFile, '-out', certFile]);
  const ids = await generateSnapshot(source, { extensions: false });
  desktop = await openLibrary(source, { mode: 'formal' });
  const store = personalStore(desktop);
  const owner = knowledgeDocument(ids.note);
  const photos = [];
  const sizes = [];
  function attach() {
    const bytes = syntheticPng(1200);
    photos.push(store.uploadDocumentImage(owner, bytes, 'image/png'));
    sizes.push(bytes.length);
  }
  function write(label) {
    store.writeKnowledge(store.readKnowledge(), { id: ids.note, revision: randomBytes(32).toString('hex'),
      source: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: label },
        ...photos.map(({ name, attachmentId }) => ({ type: 'image', attrs: { name, attachmentId, src: null } }))] }] },
    });
  }
  const cert = await readFile(certFile);
  server = await startSync({ file: source, address, port: 0, cert, key: await readFile(keyFile),
    state: { library: randomUUID(), devices: {} },
    allowPeer: peer => isIPv4(peer) && (ipNumber(peer) & mask) === (ipNumber(address) & mask) });
  async function instrument(operation, extras = []) {
    let stdout;
    try {
      ({ stdout } = await usb('shell', 'am', 'instrument', '-w', '-r', '-e', 'lab', lab, '-e', 'lanCase',
        operation, ...extras, packageName + '/com.chronicle.knowledge.LibraryCheck'));
    } catch {
      throw new Error('USB instrumentation command failed for ' + operation);
    }
    assert.match(stdout, /INSTRUMENTATION_CODE: -1\b/);
    const result = JSON.parse(stdout.split(/\r?\n/).find(line => line.startsWith('{')));
    return result;
  }
  await instrument('space-pair', ['-e', 'address', address, '-e', 'port', String(server.port),
    '-e', 'pin', digest(new X509Certificate(cert).raw), '-e', 'code', server.pair()]);
  attach(); write('synthetic first snapshot');
  const first = await instrument('space-sync');
  attach(); write('synthetic second snapshot');
  const preflight = await instrument('space-preflight');
  const sqliteFull = await instrument('space-sqlite-full');
  const pointerFull = await instrument('space-pointer-full');
  const retry = await instrument('space-sync');
  write('synthetic text-only update');
  const reuse = await instrument('space-sync');
  for (const failed of [preflight, sqliteFull, pointerFull]) assert.equal(failed.images, first.images);
  assert.equal(retry.images, first.images + 1);
  assert.equal(reuse.images, retry.images);
  assert(retry.download > sizes[1] && reuse.download < sizes[1], 'Unexpected image transfer');
  assert.equal(preflight.space.samples.some(sample => sample.phase === 'staging-open'), false);
  console.log(JSON.stringify({ photoBytes: sizes, first, preflight, sqliteFull, pointerFull, retry, reuse }, null, 2));
} finally {
  const cleanup = await Promise.allSettled([
    (async () => { await server?.close(); })(),
    (async () => {
      if (installAttempted && await packagePath()) {
        assert.match((await usb('uninstall', packageName)).stdout, /Success/);
        assert.equal(await packagePath(), false, 'QA package still installed');
      }
    })(),
  ]);
  desktop?.close();
  await rm(root, { recursive: true });
  for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
  console.error('Space QA cleanup verified');
}
