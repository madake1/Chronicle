package com.chronicle.knowledge;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;

final class SnapshotImport implements AutoCloseable {
    final File file;
    private final SQLiteDatabase db;

    SnapshotImport(File file, int version, Map<String, String> expected) throws Exception {
        this.file = file;
        db = SQLiteDatabase.openDatabase(file.getAbsolutePath(), null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS, ignored -> {});
        try {
            Library.verify(db);
            if (db.getVersion() != version) throw new Library.UserError("只支持当前版本的桌面正式库快照");
            Map<String, String> actual = structure(db);
            require(expected.entrySet().stream().allMatch(entry -> entry.getValue().equals(actual.get(entry.getKey()))));
            require("ok".equals(Library.scalar(db, "PRAGMA integrity_check")));
            empty("PRAGMA foreign_key_check");
            empty("SELECT name FROM sqlite_master WHERE type IN ('trigger','view') OR upper(sql) LIKE 'CREATE VIRTUAL TABLE%'");
            empty("SELECT id FROM knowledge WHERE NOT EXISTS (SELECT 1 FROM documents WHERE knowledge_id = knowledge.id) " +
                    "UNION ALL SELECT id FROM topics WHERE NOT EXISTS (SELECT 1 FROM documents WHERE topic_id = topics.id AND article_id IS NULL) " +
                    "UNION ALL SELECT id FROM article_blocks WHERE kind = 'markdown' AND NOT EXISTS " +
                    "(SELECT 1 FROM documents WHERE topic_id = article_blocks.topic_id AND article_id = article_blocks.article_id AND block_id = article_blocks.id)");
            empty("SELECT documents.id FROM documents JOIN article_blocks ON documents.topic_id = article_blocks.topic_id " +
                    "AND documents.article_id = article_blocks.article_id AND documents.block_id = article_blocks.id WHERE article_blocks.kind <> 'markdown'");
            empty("SELECT id FROM works WHERE NOT EXISTS (SELECT 1 FROM relation_targets WHERE work_id = works.id AND id = 'work:' || works.id) " +
                    "UNION ALL SELECT id FROM knowledge WHERE NOT EXISTS (SELECT 1 FROM relation_targets WHERE knowledge_id = knowledge.id AND id = 'knowledge:' || knowledge.id) " +
                    "UNION ALL SELECT id FROM documents WHERE work_id IS NOT NULL AND NOT EXISTS " +
                    "(SELECT 1 FROM relation_targets WHERE note_id = documents.id AND id = 'work-note:' || documents.work_id)");
            empty("SELECT id FROM documents WHERE format_version <> 2 OR length(revision) <> 64 OR revision GLOB '*[^0-9a-f]*'");
            validateTags("tags");
            validateTags("journal_tags");
            validateJournal();
            validateImages();
        } catch (Exception error) {
            db.close();
            throw error;
        }
    }

    static Map<String, String> structure(SQLiteDatabase db) {
        Map<String, String> result = new HashMap<>();
        try (Cursor rows = db.rawQuery("SELECT name,sql FROM sqlite_master WHERE type = 'table' " +
                "AND name NOT IN ('android_metadata') AND name NOT GLOB 'sqlite_*'", null)) {
            while (rows.moveToNext()) result.put(rows.getString(0), rows.getString(1).replaceAll("\\s+", " ").trim());
        }
        return result;
    }

    static void install(Library current, File validated, File destination) throws Exception {
        current.closeForImport();
        removeEmptySidecars(validated);
        removeEmptySidecars(destination);
        Files.move(validated.toPath(), destination.toPath(),
                StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }

    static void removeEmptySidecars(File db) throws Exception {
        File wal = new File(db + "-wal");
        File journal = new File(db + "-journal");
        if ((wal.exists() && wal.length() != 0) || journal.exists()) {
            throw new Library.UserError("资料库仍有事务文件，未导入。请重开应用后重试");
        }
        Files.deleteIfExists(wal.toPath());
        Files.deleteIfExists(new File(db + "-shm").toPath());
    }

    static void discard(File db) {
        for (String suffix : new String[]{"", "-wal", "-shm", "-journal"}) new File(db + suffix).delete();
    }

    private static void require(boolean condition) throws Library.UserError {
        if (!condition) throw new Library.UserError("快照结构或内容校验失败，手机资料未更改");
    }

    private void empty(String sql) throws Exception {
        require(Library.scalar(db, sql) == null);
    }

    private void validateTags(String table) throws Exception {
        Map<String, String> parents = new HashMap<>();
        try (Cursor rows = db.rawQuery("SELECT id, parent_id FROM " + table, null)) {
            while (rows.moveToNext()) parents.put(rows.getString(0), rows.getString(1));
        }
        for (String id : parents.keySet()) {
            HashSet<String> visited = new HashSet<>();
            for (String next = id; next != null; next = parents.get(next)) require(parents.containsKey(next) && visited.add(next));
        }
    }

    private void validateJournal() throws Exception {
        try (Cursor rows = db.rawQuery("SELECT id,date,revision FROM journal", null)) {
            while (rows.moveToNext()) {
                Library.journalOwner(rows.getString(0));
                Library.journalDate(new JSONObject().put("date", rows.getString(1)));
                require(rows.getString(2).matches("[a-f0-9]{64}"));
            }
        }
    }

    private void validateImages() throws Exception {
        try (Cursor images = db.rawQuery("SELECT id, mime, length(bytes) FROM images", null)) {
            while (images.moveToNext()) {
                String id = images.getString(0);
                int size = images.getInt(2);
                require(size > 0 && size <= 8 * 1024 * 1024);
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] bytes = new byte[size];
                for (int offset = 0; offset < size;) {
                    int count = Math.min(512 * 1024, size - offset);
                    try (Cursor chunk = db.rawQuery("SELECT substr(bytes, ?, ?) FROM images WHERE id = ?",
                            new String[]{Integer.toString(offset + 1), Integer.toString(count), id})) {
                        require(chunk.moveToFirst());
                        byte[] part = chunk.getBlob(0);
                        require(part.length == count);
                        digest.update(part);
                        System.arraycopy(part, 0, bytes, offset, count);
                    }
                    offset += count;
                }
                android.graphics.BitmapFactory.Options options = new android.graphics.BitmapFactory.Options();
                options.inJustDecodeBounds = true;
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, size, options);
                require(id.equals(Library.hex(digest.digest())) && options.outWidth > 0 &&
                        options.outHeight > 0 && images.getString(1).equals(options.outMimeType));
            }
        }
    }

    JSONObject next(String after) throws Exception {
        try (Cursor rows = db.rawQuery("SELECT id, body FROM (SELECT id, body FROM documents " +
                "UNION ALL SELECT '~journal:' || id, body FROM journal) WHERE id > ? ORDER BY id LIMIT 1", new String[]{after})) {
            if (!rows.moveToFirst()) return new JSONObject().put("done", true);
            String id = rows.getString(0);
            JSONObject assets = new JSONObject();
            boolean journal = id.startsWith("~journal:");
            String sql = journal ? "SELECT name,image_id FROM journal_images WHERE entry_id = ?" :
                    "SELECT name,image_id FROM document_images WHERE document_id = ?";
            try (Cursor links = db.rawQuery(sql, new String[]{journal ? id.substring(9) : id})) {
                while (links.moveToNext()) assets.put(links.getString(0), links.getString(1));
            }
            return new JSONObject().put("id", id).put("document", new JSONObject(rows.getString(1))).put("assets", assets);
        }
    }

    @Override public void close() {
        db.close();
    }
}
