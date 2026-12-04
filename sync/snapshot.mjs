import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { libraryMigrations, openLibrarySnapshot } from '../personal-library.mjs';
import { validateImage } from '../note-files.mjs';

export const spec = JSON.parse(readFileSync(new URL('./spec.json', import.meta.url), 'utf8'));
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const schema = db => JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY name").all());
const reference = new DatabaseSync(':memory:');
const primary = {};
const expected = new Map();
for (const [index, migration] of libraryMigrations.entries()) {
  reference.exec(migration);
  if (index + 1 >= spec.schema) expected.set(index + 1, schema(reference));
}
for (const name of Object.keys(spec.tables)) {
  primary[name] = reference.prepare('PRAGMA table_info(' + name + ')').all()
    .filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name).join(',');
}
reference.close();

export function snapshot(file) {
  const db = openLibrarySnapshot(file, 'formal');
  try {
    db.exec('BEGIN');
    if (schema(db) !== expected.get(db.prepare('PRAGMA user_version').get().user_version)) {
      throw new Error('unsupported sync schema');
    }
    const tables = {};
    for (const [name, columns] of Object.entries(spec.tables)) {
      const select = name === 'images'
        ? 'SELECT id, mime, length(bytes) AS size FROM images WHERE id IN (SELECT image_id FROM document_images UNION SELECT image_id FROM journal_images) ORDER BY id'
        : 'SELECT ' + columns.join(',') + ' FROM ' + name + ' ORDER BY ' + primary[name];
      tables[name] = db.prepare(select).all().map(row => columns.map(column => row[column]));
    }
    const raw = Buffer.from(JSON.stringify({ protocol: spec.protocol, schema: spec.schema, tables }));
    if (raw.length > spec.structureBytes) throw new Error('structure exceeds protocol limit');
    const authorized = new Map(tables.images.map(([hash, mime, size]) => [hash, { mime, size }]));
    return {
      hash: digest(raw), rawSize: raw.length,
      compress: () => gzipSync(raw),
      image(hash) {
        const entry = authorized.get(hash);
        if (!entry) return null;
        const bytes = Buffer.from(db.prepare('SELECT bytes FROM images WHERE id = ?').get(hash).bytes);
        if (bytes.length !== entry.size || digest(bytes) !== hash) throw new Error('source image hash mismatch');
        validateImage(bytes, entry.mime);
        return { bytes, mime: entry.mime };
      },
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}
