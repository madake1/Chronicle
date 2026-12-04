import { build } from 'esbuild';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { libraryMigrations, mobileSchemaVersion } from '../personal-library.mjs';

const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const [bundle] = await Promise.all([
  build({ entryPoints: ['android/web/mobile.mjs'], outfile: join(output, 'mobile.mjs'), bundle: true,
    format: 'esm', platform: 'browser', target: 'chrome119', metafile: true }),
  copyFile('android/web/index.html', join(output, 'index.html')),
  copyFile('android/web/mobile.css', join(output, 'mobile.css')),
  copyFile('public/journal.css', join(output, 'journal.css')),
  copyFile('public/knowledge.css', join(output, 'knowledge.css')),
  copyFile('public/notes.css', join(output, 'notes.css')),
  copyFile('sync/spec.json', join(output, 'sync-spec.json')),
  writeFile(join(output, 'schema.json'), JSON.stringify({ version: mobileSchemaVersion,
    migrations: libraryMigrations.slice(0, mobileSchemaVersion)
      .map(sql => sql.split(';').map(statement => statement.trim()).filter(Boolean)) })),
]);

const packages = new Set(Object.keys(bundle.metafile.inputs).flatMap(file => {
  const match = file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/);
  return match ? [match[0]] : [];
}));
const notices = await Promise.all([...packages].sort().map(async path => {
  const { name, version, license } = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
  const files = (await readdir(path)).filter(file => /^(licen[sc]es?|notice)(\.|$)/i.test(file));
  const texts = await Promise.all(files.map(file => readFile(join(path, file), 'utf8')));
  return [name + ' ' + version + ' (' + license + ')', ...texts].join('\n');
}));
await writeFile(join(output, 'third-party-notices.txt'), notices.join('\n\n'));
