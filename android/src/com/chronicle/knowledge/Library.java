package com.chronicle.knowledge;

import android.content.Context;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.graphics.BitmapFactory;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

final class Library extends SQLiteOpenHelper {
    private static final String ID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
    static final String IMAGE_NAME = ID + "\\.(png|jpg|gif|webp)";
    private static final int APP_ID = 0x4348524e;
    private static final int FORMAT = 2;
    private static final int MAX_IMAGE = 8 * 1024 * 1024;
    private static final long DAY = 86_400_000;
    private static final SecureRandom RANDOM = new SecureRandom();
    private final JSONArray migrations;
    private SQLiteDatabase replica;
    private File replicaFile;

    static Library openReplica(Context context, String name) throws Exception {
        Library reader = open(context, name);
        reader.replicaFile = context.getDatabasePath(name);
        try { verify(reader.getReadableDatabase()); }
        catch (Exception error) { reader.close(); throw error; }
        return reader;
    }

    @Override public synchronized SQLiteDatabase getReadableDatabase() {
        if (replicaFile == null) return super.getReadableDatabase();
        if (replica == null) replica = SQLiteDatabase.openDatabase(replicaFile.getAbsolutePath(), null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS, ignored -> {});
        return replica;
    }

    @Override public synchronized SQLiteDatabase getWritableDatabase() {
        if (replicaFile != null) throw new IllegalStateException("同步副本只读");
        return super.getWritableDatabase();
    }

    @Override public synchronized void close() {
        if (replica != null) {
            replica.close();
            replica = null;
        }
        super.close();
    }

    static Library open(Context context) throws Exception {
        return open(context, "chronicle.sqlite");
    }

    static Library open(Context context, String name) throws Exception {
        try (InputStream stream = context.getAssets().open("schema.json")) {
            JSONObject schema = new JSONObject(new String(stream.readAllBytes(), StandardCharsets.UTF_8));
            return new Library(context, name, schema);
        }
    }

    private Library(Context context, String name, JSONObject schema) throws Exception {
        super(context, name, null, schema.getInt("version"));
        migrations = schema.getJSONArray("migrations");
        setWriteAheadLoggingEnabled(true);
    }

    @Override public void onConfigure(SQLiteDatabase db) {
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        migrate(db, 0, migrations.length());
        db.execSQL("INSERT INTO library (singleton, mode) VALUES (1, 'formal')");
        db.execSQL("PRAGMA application_id = " + APP_ID);
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        verify(db);
        migrate(db, oldVersion, newVersion);
    }

    @Override public void onOpen(SQLiteDatabase db) {
        verify(db);
    }

    static void verify(SQLiteDatabase db) {
        if (DatabaseUtils.longForQuery(db, "PRAGMA application_id", null) != APP_ID ||
                !"formal".equals(scalar(db, "SELECT mode FROM library WHERE singleton = 1"))) {
            throw new IllegalStateException("资料库格式或模式不匹配");
        }
    }

    private void migrate(SQLiteDatabase db, int oldVersion, int newVersion) {
        for (int index = oldVersion; index < newVersion; index++) {
            JSONArray batch = migrations.optJSONArray(index);
            if (batch == null) throw new IllegalStateException("资料库迁移缺失");
            for (int statement = 0; statement < batch.length(); statement++) {
                db.execSQL(batch.optString(statement));
            }
        }
    }

    static String scalar(SQLiteDatabase db, String sql, String... args) {
        try (Cursor cursor = db.rawQuery(sql, args)) {
            return cursor.moveToFirst() ? cursor.getString(0) : null;
        }
    }

    static final class UserError extends Exception {
        UserError(String message) { super(message); }
    }

    private static void require(boolean valid, String error) throws UserError {
        if (!valid) throw new UserError(error);
    }

    private static String owner(String id) throws UserError {
        require(id.matches("[a-zA-Z0-9_-]{1,100}"), "无效的知识 ID");
        return "knowledge:" + id;
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            out.append(Character.forDigit((value & 0xff) >>> 4, 16));
            out.append(Character.forDigit(value & 15, 16));
        }
        return out.toString();
    }

    private static void remember(SQLiteDatabase db, LinkedHashSet<String> ids, String query, String... args) {
        try (Cursor rows = db.rawQuery(query, args)) {
            while (rows.moveToNext()) ids.add(rows.getString(0));
        }
    }

    private static void sweep(SQLiteDatabase db, LinkedHashSet<String> ids) {
        // Use the expiry index to bound the batch. Delete only the aliases actually selected.
        var expired = new java.util.ArrayList<String[]>();
        try (Cursor rows = db.rawQuery("SELECT owner_key,name,image_id FROM draft_images INDEXED BY draft_images_expiry " +
                "WHERE expires_at<=? ORDER BY expires_at LIMIT 128", new String[]{Long.toString(System.currentTimeMillis())})) {
            while (rows.moveToNext()) {
                expired.add(new String[]{rows.getString(0), rows.getString(1)});
                ids.add(rows.getString(2));
            }
        }
        for (String[] key : expired) db.execSQL("DELETE FROM draft_images WHERE owner_key=? AND name=?", key);
        for (String hash : ids) db.execSQL("DELETE FROM images WHERE id=? " +
                "AND NOT EXISTS (SELECT 1 FROM document_images WHERE image_id=images.id) " +
                "AND NOT EXISTS (SELECT 1 FROM journal_images WHERE image_id=images.id) " +
                "AND NOT EXISTS (SELECT 1 FROM draft_images WHERE image_id=images.id)", new Object[]{hash});
    }

    interface Write {
        JSONObject run(SQLiteDatabase db) throws Exception;
    }

    JSONObject transaction(Write action) throws Exception {
        return imageTransaction(null, null, null, action);
    }

    JSONObject imageTransaction(String key, String journalId, String discardName, Write action) throws Exception {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            var ids = new LinkedHashSet<String>();
            if (discardName != null) {
                remember(db, ids, "SELECT image_id FROM draft_images WHERE owner_key=? AND name=?", key, discardName);
            } else if (key != null) {
                if (journalId == null) remember(db, ids, "SELECT image_id FROM document_images WHERE document_id=?", key);
                else remember(db, ids, "SELECT image_id FROM journal_images WHERE entry_id=?", journalId);
                remember(db, ids, "SELECT image_id FROM draft_images WHERE owner_key=?", key);
            }
            JSONObject result = action.run(db);
            sweep(db, ids);
            db.setTransactionSuccessful();
            return result;
        } finally {
            db.endTransaction();
        }
    }

    static void text(JSONObject node, StringBuilder buffer) {
        if (node.has("text")) buffer.append(node.optString("text"));
        JSONArray children = node.optJSONArray("content");
        if (children != null) for (int index = 0; index < children.length(); index++) {
            text(children.optJSONObject(index), buffer);
        }
        switch (node.optString("type")) {
            case "paragraph", "heading", "codeBlock", "hardBreak", "softBreak" -> buffer.append('\n');
        }
    }

    JSONObject list() throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray notes = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT knowledge.id, metadata, body FROM knowledge JOIN documents " +
                "ON documents.knowledge_id = knowledge.id ORDER BY json_extract(metadata, '$.createdAt') DESC", null)) {
            while (cursor.moveToNext()) {
                JSONObject note = new JSONObject(cursor.getString(1));
                StringBuilder plain = new StringBuilder();
                text(new JSONObject(cursor.getString(2)), plain);
                notes.put(note.put("id", cursor.getString(0)).put("text", plain.toString().trim()));
            }
        }
        JSONArray tags = knowledgeTags();
        Map<String, JSONArray> selections = new LinkedHashMap<>();
        try (Cursor cursor = db.rawQuery("SELECT knowledge_id, tag_id FROM knowledge_tags ORDER BY position", null)) {
            while (cursor.moveToNext()) selections.computeIfAbsent(cursor.getString(0), ignored -> new JSONArray()).put(cursor.getString(1));
        }
        for (int index = 0; index < notes.length(); index++) {
            JSONObject note = notes.getJSONObject(index);
            note.put("tagIds", selections.getOrDefault(note.getString("id"), new JSONArray()));
        }
        return catalog(notes, tags);
    }

    JSONArray knowledgeTags() throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray tags = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT id, parent_id, name FROM tags ORDER BY name, id", null)) {
            while (cursor.moveToNext()) tags.put(new JSONObject().put("id", cursor.getString(0))
                    .put("parentId", cursor.isNull(1) ? JSONObject.NULL : cursor.getString(1))
                    .put("name", cursor.getString(2)));
        }
        return tags;
    }

    private JSONObject catalog(JSONArray notes, JSONArray tags) throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray relations = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT first, second FROM relations", null)) {
            while (cursor.moveToNext()) relations.put(new JSONArray().put(cursor.getString(0)).put(cursor.getString(1)));
        }
        JSONArray topics = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT id, metadata FROM topics ORDER BY position", null)) {
            while (cursor.moveToNext()) topics.put(new JSONObject(cursor.getString(1)).put("id", cursor.getString(0)));
        }
        JSONArray topicReferences = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT DISTINCT topic_id, knowledge_id FROM article_blocks " +
                "WHERE knowledge_id IS NOT NULL", null)) {
            while (cursor.moveToNext()) topicReferences.put(new JSONArray().put(cursor.getString(0)).put(cursor.getString(1)));
        }
        return new JSONObject().put("notes", notes).put("tags", tags).put("works", listWorks()).put("relations", relations)
                .put("topics", topics).put("topicReferences", topicReferences);
    }

    JSONArray listWorks() throws Exception {
        JSONArray works = new JSONArray();
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT works.id, metadata, documents.id FROM works LEFT JOIN documents " +
                "ON documents.work_id = works.id ORDER BY works.position", null)) {
            while (cursor.moveToNext()) works.put(new JSONObject(cursor.getString(1))
                    .put("id", cursor.getString(0)).put("hasNote", !cursor.isNull(2)));
        }
        return works;
    }

    JSONObject workNote(String id) throws Exception {
        String body = scalar(getReadableDatabase(), "SELECT body FROM documents WHERE work_id = ?", id);
        return new JSONObject().put("document", body == null ? JSONObject.NULL : new JSONObject(body))
                .put("assets", documentAssets("work-note:" + id));
    }

    private JSONObject documentAssets(String key) throws Exception {
        JSONObject assets = new JSONObject();
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT name, image_id FROM document_images WHERE document_id = ?", new String[]{key})) {
            while (cursor.moveToNext()) assets.put(cursor.getString(0), cursor.getString(1));
        }
        return assets;
    }

    JSONObject get(String id) throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        String key = owner(id);
        JSONObject note;
        try (Cursor cursor = db.rawQuery("SELECT metadata, body, revision FROM knowledge JOIN documents " +
                "ON documents.knowledge_id = knowledge.id WHERE documents.id = ?", new String[]{key})) {
            require(cursor.moveToFirst(), "知识已不存在");
            note = new JSONObject(cursor.getString(0)).put("id", id)
                    .put("document", new JSONObject(cursor.getString(1))).put("revision", cursor.getString(2));
        }
        JSONArray tags = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT tag_id FROM knowledge_tags WHERE knowledge_id = ? ORDER BY position", new String[]{id})) {
            while (cursor.moveToNext()) tags.put(cursor.getString(0));
        }
        return note.put("tagIds", tags).put("assets", documentAssets(key));
    }

    JSONObject tag(JSONObject input) throws Exception {
        String name = input.getString("name").trim();
        String parent = input.isNull("parentId") ? null : input.getString("parentId");
        require(!name.isEmpty() && name.length() <= 100, "请输入有效的标签名称");
        return transaction(db -> {
            if (parent != null) {
                require(scalar(db, "SELECT id FROM tags WHERE id = ?", parent) != null, "上级标签已不存在");
            }
            String duplicate = parent == null
                    ? scalar(db, "SELECT id FROM tags WHERE parent_id IS NULL AND name = ?", name)
                    : scalar(db, "SELECT id FROM tags WHERE parent_id = ? AND name = ?", parent, name);
            require(duplicate == null, "同级已有同名标签");
            String id = UUID.randomUUID().toString();
            db.execSQL("INSERT INTO tags VALUES (?, ?, ?)", new Object[]{id, parent, name});
            return new JSONObject().put("id", id);
        });
    }

    private static void attachments(JSONObject node, Map<String, String> found, int depth) throws Exception {
        require(depth <= 100, "正文层级过深");
        if ("image".equals(node.optString("type"))) {
            JSONObject attrs = node.getJSONObject("attrs");
            if (!attrs.isNull("attachmentId") || !attrs.isNull("name")) {
                String name = attrs.getString("name");
                String hash = attrs.getString("attachmentId");
                require(name.matches(IMAGE_NAME) && hash.matches("[a-f0-9]{64}") && attrs.isNull("src"), "无效的图片引用");
                String previous = found.put(name, hash);
                require(previous == null || previous.equals(hash), "图片引用冲突");
            }
        }
        JSONArray children = node.optJSONArray("content");
        if (children != null) for (int index = 0; index < children.length(); index++) {
            attachments(children.getJSONObject(index), found, depth + 1);
        }
    }

    private static void checkRevision(SQLiteDatabase db, String key, String expected) throws UserError {
        String actual = scalar(db, "SELECT revision FROM documents WHERE id = ?", key);
        require(Objects.equals(actual, expected), "资料已被修改，请保留草稿并重新打开");
    }

    static String journalOwner(String id) throws UserError {
        require(id.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}"), "手记标识无效");
        return "journal:" + id;
    }

    static String journalDate(JSONObject input) throws Exception {
        String date = input.getString("date");
        require(date.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}") && !date.startsWith("0000"), "手记日期无效");
        try { java.time.LocalDate.parse(date); }
        catch (java.time.DateTimeException error) { throw new UserError("手记日期无效"); }
        return date;
    }

    static boolean writesKnowledgeBody(JSONObject input) throws Exception {
        if (input.isNull("revision") || !input.has("changes")) return true;
        JSONArray changes = input.getJSONArray("changes");
        for (int i = 0; i < changes.length(); i++) if ("document".equals(changes.getString(i))) return true;
        return false;
    }

    static void requireKnowledgeBody(JSONObject body, boolean hasImage) throws Exception {
        if (hasImage) return;
        StringBuilder plain = new StringBuilder();
        text(body, plain);
        require(plain.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c) && c != 0xfeff),
                "请填写知识正文");
    }

    JSONObject save(JSONObject input) throws Exception { return save(input, false); }

    JSONObject save(JSONObject input, boolean journal) throws Exception {
        String id = input.getString("id");
        String key = journal ? journalOwner(id) : owner(id);
        String expected = input.isNull("revision") ? null : input.getString("revision");
        String title = input.getString("title").trim();
        JSONObject body = input.getJSONObject("document");
        String encoded = body.toString();
        require(title.length() <= 180 && encoded.getBytes(StandardCharsets.UTF_8).length <= 1_000_000 &&
                "doc".equals(body.optString("type")), "正文或标题无效");
        Map<String, String> images = new LinkedHashMap<>();
        attachments(body, images, 0);
        boolean writeBody = !journal && writesKnowledgeBody(input);
        if (writeBody) requireKnowledgeBody(body, !images.isEmpty());
        JSONArray inputTags = input.getJSONArray("tagIds");
        LinkedHashSet<String> tags = new LinkedHashSet<>();
        for (int index = 0; index < inputTags.length(); index++) tags.add(inputTags.getString(index));
        return imageTransaction(journal || writeBody ? key : null, journal ? id : null, null, db -> {
            if (journal) require(Objects.equals(expected, scalar(db, "SELECT revision FROM journal WHERE id = ?", id)),
                    "手记已变更，请重新打开后核对");
            else checkRevision(db, key, expected);
            for (Map.Entry<String, String> image : images.entrySet()) {
                String grant = scalar(db, imageLinkQuery(journal) +
                        "UNION ALL SELECT image_id FROM draft_images WHERE owner_key = ? AND name = ? AND expires_at > ?",
                        journal ? id : key, image.getKey(), key, image.getKey(), Long.toString(System.currentTimeMillis()));
                require(image.getValue().equals(grant), "正文附件引用与授权不一致");
            }
            String now = Instant.now().toString();
            if (journal) {
                byte[] revision = new byte[32];
                RANDOM.nextBytes(revision);
                String current = hex(revision);
                require(tags.size() == inputTags.length() && tags.size() <= 128, "手记标签无效");
                db.execSQL("INSERT INTO journal VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET " +
                                "title=excluded.title,date=excluded.date,updated_at=excluded.updated_at,revision=excluded.revision,body=excluded.body",
                        new Object[]{id, title, journalDate(input), now, now, current, encoded});
                db.execSQL("DELETE FROM journal_entry_tags WHERE entry_id = ?", new Object[]{id});
                int position = 0;
                for (String tag : tags) db.execSQL("INSERT INTO journal_entry_tags VALUES (?, ?, ?)", new Object[]{id, tag, position++});
                db.execSQL("DELETE FROM journal_images WHERE entry_id = ?", new Object[]{id});
                for (var image : images.entrySet()) db.execSQL("INSERT INTO journal_images VALUES (?, ?, ?)",
                        new Object[]{id, image.getKey(), image.getValue()});
                for (String name : images.keySet()) db.execSQL("DELETE FROM draft_images WHERE owner_key=? AND name=?", new Object[]{key, name});
                return new JSONObject().put("revision", current);
            }
            String previous = scalar(db, "SELECT metadata FROM knowledge WHERE id = ?", id);
            JSONObject metadata = previous == null ? new JSONObject().put("createdAt", now) : new JSONObject(previous);
            metadata.put("updatedAt", now).put("title", title);
            byte[] revision = new byte[32];
            RANDOM.nextBytes(revision);
            String current = writeBody ? hex(revision) : expected;
            db.execSQL("INSERT INTO knowledge VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET metadata = excluded.metadata",
                    new Object[]{id, metadata.toString()});
            db.execSQL("INSERT OR IGNORE INTO relation_targets (id, knowledge_id) VALUES (?, ?)", new Object[]{key, id});
            if (writeBody) db.execSQL("INSERT INTO documents (id, knowledge_id, body, revision, format_version) VALUES (?, ?, ?, ?, ?) " +
                    "ON CONFLICT(id) DO UPDATE SET body = excluded.body, revision = excluded.revision, format_version = excluded.format_version",
                    new Object[]{key, id, encoded, current, FORMAT});
            db.execSQL("DELETE FROM knowledge_tags WHERE knowledge_id = ?", new Object[]{id});
            int position = 0;
            for (String tag : tags) {
                require(scalar(db, "SELECT id FROM tags WHERE id = ?", tag) != null, "标签已不存在");
                db.execSQL("INSERT INTO knowledge_tags VALUES (?, ?, ?)", new Object[]{id, tag, position++});
            }
            if (!writeBody) return new JSONObject().put("revision", current);
            db.execSQL("DELETE FROM document_images WHERE document_id = ?", new Object[]{key});
            for (Map.Entry<String, String> image : images.entrySet()) {
                db.execSQL("INSERT INTO document_images VALUES (?, ?, ?)", new Object[]{key, image.getKey(), image.getValue()});
            }
            for (String name : images.keySet()) db.execSQL("DELETE FROM draft_images WHERE owner_key=? AND name=?", new Object[]{key, name});
            return new JSONObject().put("revision", current);
        });
    }

    JSONObject wipe(JSONObject input) throws Exception {
        String id = input.getString("id");
        String key = owner(id);
        return imageTransaction(key, null, null, db -> {
            checkRevision(db, key, input.getString("revision"));
            JSONObject current = KnowledgeBridge.snapshot(this, id);
            require(current.getString("metadataVersion").equals(input.getString("metadataVersion")) &&
                    current.getString("impact").equals(input.getString("impact")), "知识或引用已变更，请重新确认删除");
            db.execSQL("DELETE FROM knowledge WHERE id = ?", new Object[]{id});
            db.execSQL("DELETE FROM draft_images WHERE owner_key = ?", new Object[]{key});
            return new JSONObject();
        });
    }

    JSONObject upload(JSONObject input) throws Exception { return upload(input, false); }

    JSONObject upload(JSONObject input, boolean journal) throws Exception {
        String key = journal ? journalOwner(input.getString("id")) : owner(input.getString("id"));
        Upload image = decodeUpload(input);
        return transaction(db -> {
            db.execSQL("INSERT OR IGNORE INTO images VALUES (?, ?, ?)", new Object[]{image.hash, image.mime, image.bytes});
            db.execSQL("INSERT INTO draft_images VALUES (?, ?, ?, ?)",
                    new Object[]{key, image.name, image.hash, System.currentTimeMillis() + DAY});
            return image.response();
        });
    }

    record Upload(String name, String hash, String mime, byte[] bytes) {
        JSONObject response() throws Exception { return new JSONObject().put("name", name).put("attachmentId", hash); }
    }

    static Upload decodeUpload(JSONObject input) throws Exception {
        String mime = input.getString("mime");
        String ext = switch (mime) {
            case "image/png" -> "png";
            case "image/jpeg" -> "jpg";
            case "image/gif" -> "gif";
            case "image/webp" -> "webp";
            default -> throw new UserError("只支持 PNG、JPEG、GIF 和 WebP 图片");
        };
        String encoded = input.getString("data");
        require(encoded.length() <= ((MAX_IMAGE + 2) / 3) * 4, "每张图片最多 8 MB");
        byte[] bytes = Base64.decode(encoded, Base64.DEFAULT);
        require(bytes.length > 0 && bytes.length <= MAX_IMAGE, "每张图片最多 8 MB");
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        require(options.outWidth > 0 && options.outHeight > 0 && mime.equals(options.outMimeType), "图片内容不符合文件类型");
        String hash = hex(MessageDigest.getInstance("SHA-256").digest(bytes));
        String name = UUID.randomUUID() + "." + ext;
        return new Upload(name, hash, mime, bytes);
    }

    JSONObject discard(JSONObject input) throws Exception { return discard(input, false); }

    JSONObject discard(JSONObject input, boolean journal) throws Exception {
        String key = journal ? journalOwner(input.getString("id")) : owner(input.getString("id"));
        return imageTransaction(key, null, input.getString("name"), db -> {
            db.execSQL("DELETE FROM draft_images WHERE owner_key = ? AND name = ?", new Object[]{key, input.getString("name")});
            return new JSONObject();
        });
    }

    record Image(String mime, byte[] bytes) {}

    Image image(String id, String name) throws Exception {
        return imageForOwner(owner(id), name);
    }

    Image workImage(String id, String name) throws Exception {
        return imageForOwner("work-note:" + id, name);
    }

    Image journalImage(String id, String name) throws Exception {
        return imageForOwner(journalOwner(id), name, id);
    }

    private static String imageLinkQuery(boolean journal) {
        return journal ? "SELECT image_id FROM journal_images WHERE entry_id = ? AND name = ? " :
                "SELECT image_id FROM document_images WHERE document_id = ? AND name = ? ";
    }

    private Image imageForOwner(String key, String name) throws Exception {
        return imageForOwner(key, name, null);
    }

    private Image imageForOwner(String key, String name, String journalId) throws Exception {
        require(name.matches(IMAGE_NAME), "无效的图片名称");
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery("SELECT id, mime, length(bytes) FROM images " +
                "WHERE id = (" + imageLinkQuery(journalId != null) +
                "UNION ALL SELECT image_id FROM draft_images WHERE owner_key = ? AND name = ? AND expires_at > ? LIMIT 1)",
                new String[]{journalId == null ? key : journalId, name, key, name, Long.toString(System.currentTimeMillis())})) {
            if (!cursor.moveToFirst()) return null;
            String hash = cursor.getString(0);
            String mime = cursor.getString(1);
            byte[] bytes = new byte[cursor.getInt(2)];
            // The platform CursorWindow is smaller than a supported 8 MB attachment.
            for (int offset = 0; offset < bytes.length;) {
                int count = Math.min(512 * 1024, bytes.length - offset);
                try (Cursor chunk = db.rawQuery("SELECT substr(bytes, ?, ?) FROM images WHERE id = ?",
                        new String[]{Integer.toString(offset + 1), Integer.toString(count), hash})) {
                    if (!chunk.moveToFirst()) return null;
                    byte[] value = chunk.getBlob(0);
                    if (value.length != count) return null;
                    System.arraycopy(value, 0, bytes, offset, count);
                }
                offset += count;
            }
            return new Image(mime, bytes);
        }
    }

    void snapshot(File target) {
        // VACUUM INTO reads a consistent SQLite snapshot, including committed WAL writes.
        getWritableDatabase().execSQL("VACUUM INTO ?", new Object[]{target.getAbsolutePath()});
        try (SQLiteDatabase check = SQLiteDatabase.openDatabase(target.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY)) {
            verify(check);
            if (!"ok".equals(scalar(check, "PRAGMA integrity_check")) || scalar(check, "PRAGMA foreign_key_check") != null) {
                throw new IllegalStateException("备份完整性检查失败");
            }
        }
    }

    void requireEmpty() throws UserError {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor tables = db.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table' " +
                "AND name NOT IN ('library','android_metadata') AND name NOT GLOB 'sqlite_*'", null)) {
            while (tables.moveToNext()) {
                String table = tables.getString(0).replace("\"", "\"\"");
                require(scalar(db, "SELECT 1 FROM \"" + table + "\" LIMIT 1") == null,
                        "手机资料库已有内容，无法导入。现有资料已保留。");
            }
        }
    }

    void closeForImport() throws Exception {
        requireEmpty();
        checkpointAndClose();
    }

    void checkpointAndClose() throws Exception {
        try (Cursor cursor = getWritableDatabase().rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null)) {
            require(cursor.moveToFirst() && cursor.getInt(0) == 0 && cursor.getInt(1) == cursor.getInt(2),
                    "资料库正在使用，请稍后重试");
        }
        close();
    }
}
