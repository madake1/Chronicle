package com.chronicle.knowledge;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

final class Outbox implements AutoCloseable {
    static final int MAX_BYTES = 32 * 1024 * 1024;
    record Item(String id, String op, String status, String payload, String hash, String receipt) {}
    enum Entity { WORK, KNOWLEDGE, KNOWLEDGE_TAG, JOURNAL, JOURNAL_TAG }
    enum Action { CREATE, UPDATE, DELETE, CHANGE }

    record Operation(Entity entity, Action action, String entityId, String opId,
            String libraryId, String expectedRevision, JSONObject fields, JSONArray images) {
        static Operation decode(Item item) throws Exception {
            JSONObject data = new JSONObject(item.payload);
            String revision = Journal.nullable(data, "revision");
            Entity entity;
            Action action;
            if (data.getInt("version") == 1) {
                entity = Entity.KNOWLEDGE;
                action = Action.CREATE;
            } else if (data.getInt("version") == 2) {
                String kind = data.getString("kind");
                entity = switch (kind) {
                    case "work-save", "work-delete" -> Entity.WORK;
                    case "knowledge-tag" -> Entity.KNOWLEDGE_TAG;
                    case "knowledge-update", "knowledge-delete" -> Entity.KNOWLEDGE;
                    case "journal-tag" -> Entity.JOURNAL_TAG;
                    default -> Entity.JOURNAL;
                };
                action = switch (kind) {
                    case "journal-tag", "knowledge-tag" -> Action.CHANGE;
                    case "knowledge-update" -> Action.UPDATE;
                    case "work-delete", "knowledge-delete" -> Action.DELETE;
                    case "journal-delete" -> Action.DELETE;
                    case "work-save", "journal-save" -> revision == null ? Action.CREATE : Action.UPDATE;
                    default -> throw new Library.UserError("无法识别的待提交操作");
                };
            } else throw new Library.UserError("无法识别的待提交格式");
            return new Operation(entity, action, data.getString("knowledgeId"), data.getString("opId"),
                    data.getString("libraryId"), revision, data, data.getJSONArray("images"));
        }

        JSONObject encode() throws Exception {
            boolean legacy = entity == Entity.KNOWLEDGE && action == Action.CREATE;
            fields.put("version", legacy ? 1 : 2).put("opId", opId)
                    .put("knowledgeId", entityId).put("libraryId", libraryId).put("images", images);
            if (!legacy) {
                String kind = entity == Entity.WORK ? (action == Action.DELETE ? "work-delete" : "work-save") : switch (action) {
                    case CHANGE -> entity == Entity.KNOWLEDGE_TAG ? "knowledge-tag" : "journal-tag";
                    case DELETE -> entity == Entity.KNOWLEDGE ? "knowledge-delete" : "journal-delete";
                    case CREATE, UPDATE -> entity == Entity.KNOWLEDGE ? "knowledge-update" : "journal-save";
                };
                fields.put("kind", kind).put("revision", expectedRevision == null ? JSONObject.NULL : expectedRevision);
            }
            return fields;
        }
    }
    private final SQLiteDatabase db;
    private final Map<String, Library.Upload> draftImages = new LinkedHashMap<>();
    private String editing;

    Outbox(Context context) throws Exception {
        File file = new File(context.getNoBackupFilesDir(), "chronicle-outbox.sqlite");
        db = SQLiteDatabase.openOrCreateDatabase(file, null);
        try {
            db.setForeignKeyConstraintsEnabled(true);
            db.enableWriteAheadLogging();
            db.execSQL("PRAGMA synchronous=FULL");
            if (db.getVersion() > 2) throw new Library.UserError("待提交资料的格式需要更新的 Chronicle");
            if (db.getVersion() == 0) {
                db.beginTransaction();
                try {
                    db.execSQL("CREATE TABLE pending (library TEXT, id TEXT, op TEXT NOT NULL UNIQUE, status TEXT NOT NULL " +
                            "CHECK (status IN ('draft','unknown','rejected','uploaded')), payload TEXT NOT NULL, " +
                            "hash TEXT NOT NULL, receipt TEXT, PRIMARY KEY (library,id))");
                    db.execSQL("CREATE TABLE image (hash TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL)");
                    db.execSQL("CREATE TABLE attachment (library TEXT,id TEXT,name TEXT,hash TEXT NOT NULL REFERENCES image(hash), " +
                            "PRIMARY KEY (library,id,name), FOREIGN KEY (library,id) REFERENCES pending(library,id) ON DELETE CASCADE)");
                    db.setVersion(2);
                    db.setTransactionSuccessful();
                } finally { db.endTransaction(); }
            } else if (db.getVersion() == 1) {
                // The tables are unchanged, but older apps cannot interpret journal operations.
                db.setVersion(2);
            }
        } catch (Exception error) { db.close(); throw error; }
    }

    private static void require(boolean valid, String message) throws Library.UserError {
        if (!valid) throw new Library.UserError(message);
    }

    private static boolean uuid(String value) {
        return value != null && value.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}");
    }

    Item find(String library, String id) {
        try (Cursor cursor = db.rawQuery("SELECT id,op,status,payload,hash,receipt FROM pending WHERE library=? AND id=?",
                new String[]{library, id})) {
            return cursor.moveToFirst() ? item(cursor) : null;
        }
    }

    private static Item item(Cursor cursor) {
        return new Item(cursor.getString(0), cursor.getString(1), cursor.getString(2), cursor.getString(3),
                cursor.getString(4), cursor.getString(5));
    }

    List<Item> items(String library) {
        List<Item> values = new ArrayList<>();
        try (Cursor cursor = db.rawQuery("SELECT id,op,status,payload,hash,receipt FROM pending " +
                (library == null ? "" : "WHERE library=? ") + "ORDER BY rowid",
                library == null ? null : new String[]{library})) {
            while (cursor.moveToNext()) values.add(item(cursor));
        }
        return values;
    }

    // Only tag and work operations need their complete payload for projection.
    List<Item> projectionItems(String library, String prefix) {
        List<Item> values = new ArrayList<>();
        try (Cursor cursor = db.rawQuery("SELECT id,op,status,payload,hash,receipt FROM pending " +
                "WHERE library=? AND id GLOB ? ORDER BY rowid", new String[]{library, prefix + "*"})) {
            while (cursor.moveToNext()) values.add(item(cursor));
        }
        return values;
    }

    boolean hasUploaded(String library) {
        return Library.scalar(db, "SELECT id FROM pending WHERE library=? AND status='uploaded' LIMIT 1", library) != null;
    }

    JSONArray statuses(String library) throws Exception {
        JSONArray rows = new JSONArray();
        try (Cursor cursor = db.rawQuery("SELECT id,status FROM pending WHERE library=?", new String[]{library})) {
            while (cursor.moveToNext()) rows.put(new JSONObject().put("id", cursor.getString(0)).put("queueStatus", cursor.getString(1)));
        }
        return rows;
    }

    Map<String, JSONObject> summaries(String library, boolean journal) throws Exception {
        var rows = new LinkedHashMap<String, JSONObject>();
        String where = journal ? "id GLOB 'journal:*'" : "instr(id,':')=0";
        try (Cursor c = db.rawQuery("SELECT status,receipt,json_extract(payload,'$.knowledgeId','$.title','$.tagIds'," +
                "'$.kind','$.date','$.createdAt','$.updatedAt') FROM pending WHERE library=? AND " + where +
                " ORDER BY rowid", new String[]{library})) {
            while (c.moveToNext()) {
                JSONArray fields = new JSONArray(c.getString(2));
                JSONObject row = new JSONObject().put("queueStatus", c.getString(0));
                if (!c.isNull(1)) row.put("receipt", new JSONObject(c.getString(1)));
                String[] names = {"id", "title", "tagIds", "kind", "date", "createdAt", "updatedAt"};
                for (int i = 0; i < names.length; i++) if (!fields.isNull(i)) row.put(names[i], fields.get(i));
                rows.put(row.getString("id"), row);
            }
        }
        return rows;
    }

    void bodies(String library, boolean journal, java.util.Set<String> ids, NoteList.Consumer consume) throws Exception {
        JSONArray keys = new JSONArray();
        for (String id : ids) keys.put(journal ? "journal:" + id : id);
        try (Cursor c = db.rawQuery("SELECT id,json_extract(payload,'$.document') FROM pending " +
                "WHERE library=? AND id IN (SELECT value FROM json_each(?))", new String[]{library, keys.toString()})) {
            while (c.moveToNext()) {
                String id = journal ? c.getString(0).substring(8) : c.getString(0);
                ids.remove(id);
                consume.accept(id, c.getString(1));
            }
        }
    }

    JSONObject view(Item item) throws Exception {
        Operation operation = Operation.decode(item);
        JSONObject data = operation.fields;
        JSONObject assets = new JSONObject();
        JSONArray images = operation.images;
        for (int i = 0; i < images.length(); i++) {
            JSONObject image = images.getJSONObject(i);
            assets.put(image.getString("name"), image.getString("hash"));
        }
        StringBuilder plain = new StringBuilder();
        Library.text(data.getJSONObject("document"), plain);
        data.put("id", data.getString("knowledgeId")).put("queueStatus", item.status).put("revision", item.op)
                .put("assets", assets).put("text", plain.toString().trim());
        if (item.receipt != null) data.put("receipt", new JSONObject(item.receipt));
        return data;
    }

    private void editable(String library, String id) throws Exception {
        require((id.startsWith("journal:") ? uuid(id.substring(8)) : id.matches("(work:)?[a-zA-Z0-9_-]{1,100}")) && uuid(library), "待提交资料缺少有效资料库或知识标识");
        Item current = find(library, id);
        require(current == null || current.status.equals("draft") || current.status.equals("rejected"),
                "此条目正在等待服务器确认或同步，原稿已锁定");
    }

    void beginEdit(String library, String id) throws Exception {
        editable(library, id);
        stopEdit();
        editing = id;
    }

    void stopEdit() {
        editing = null;
        draftImages.clear();
    }

    JSONObject upload(String library, JSONObject input) throws Exception {
        String id = input.getString("id");
        editable(library, id);
        require(id.equals(editing), "草稿已关闭");
        Library.Upload image = Library.decodeUpload(input);
        require(draftImages.size() < 32 && image.bytes().length + draftImages.values().stream()
                .mapToLong(other -> other.bytes().length).sum() <= MAX_BYTES, "草稿图片超过上限");
        draftImages.put(image.name(), image);
        return image.response();
    }

    void discard(String id, String name) {
        if (id.equals(editing)) draftImages.remove(name);
    }

    private static final String SYNC_TAGS = "标签删除待同步，请先同步标签，再重新打开这条知识。";

    JSONObject knowledgeDetail(String library, Library replica, String id) throws Exception {
        Item pending = find(library, id);
        JSONObject note = pending == null ? KnowledgeBridge.snapshot(replica, id) : view(pending);
        // Only project the displayed assignments. The snapshot's version and review stay authoritative.
        JSONArray raw = note.getJSONArray("tagIds");
        JSONObject one = new JSONObject().put("tags", replica.knowledgeTags()).put("notes", new JSONArray().put(note));
        projectTags(one, projectionItems(library, "knowledge-tag:"), "knowledge-tag:");
        if (!raw.toString().equals(note.getJSONArray("tagIds").toString())) note.put("pendingTagRemoval", true);
        return note;
    }

    private boolean deletionAfter(String library, Item previous) throws Exception {
        return Library.scalar(db, "SELECT id FROM pending WHERE library=? AND id GLOB 'knowledge-tag:*' " +
                "AND status!='rejected' AND rowid>(SELECT rowid FROM pending WHERE op=?) " +
                "AND json_extract(payload,'$.after') IS NULL LIMIT 1", library, previous.op) != null;
    }

    JSONObject save(String library, JSONObject input, Library replica) throws Exception {
        return save(library, input, Entity.KNOWLEDGE, replica, false, false);
    }

    JSONObject saveKnowledge(String library, JSONObject input, Library replica, boolean deleting) throws Exception {
        return save(library, input, Entity.KNOWLEDGE, replica, deleting, true);
    }

    JSONObject saveJournal(String library, JSONObject input, Library journal, boolean deleting) throws Exception {
        return save(library, input, Entity.JOURNAL, journal, deleting, false);
    }

    JSONObject saveWork(String library, JSONObject input, Library replica, boolean deleting) throws Exception {
        return save(library, input, Entity.WORK, replica, deleting, false);
    }

    private JSONObject save(String library, JSONObject input, Entity entity, Library replica, boolean deleting, boolean knowledgeEdit) throws Exception {
        String id = input.getString("id");
        boolean journalEntry = entity == Entity.JOURNAL;
        boolean work = entity == Entity.WORK;
        String entryId = work ? id.substring(5) : journalEntry ? id.substring("journal:".length()) : id;
        Item previous = find(library, id);
        editable(library, id);
        require(deleting || id.equals(editing), "草稿已关闭");
        String title = input.getString("title").trim();
        JSONObject document = input.getJSONObject("document");
        JSONArray tags = input.getJSONArray("tagIds");
        require(title.length() <= 180 && tags.length() <= 128, "标题或标签超出长度限制");
        Set<String> tagIds = new HashSet<>();
        for (int i = 0; i < tags.length(); i++) {
            String tag = tags.getString(i);
            require(tag.matches("[a-zA-Z0-9_-]{1,100}") && tagIds.add(tag), "标签无效");
        }
        boolean moveToTail = false;
        if (!journalEntry && previous == null && knowledgeEdit) {
            require(!knowledgeDetail(library, replica, id).optBoolean("pendingTagRemoval"), SYNC_TAGS);
        } else if (!work && !journalEntry && previous != null) {
            // An earlier draft is part of the impact confirmed for a later tag deletion.
            // Keep its original assignment and position when the user only edits content.
            JSONArray visible = knowledgeDetail(library, replica, id).getJSONArray("tagIds");
            boolean same = visible.length() == tagIds.size();
            for (int i = 0; same && i < visible.length(); i++) same = tagIds.contains(visible.getString(i));
            if (same) tags = Operation.decode(previous).fields.getJSONArray("tagIds");
            else {
                require(!deletionAfter(library, previous), SYNC_TAGS);
                moveToTail = true; // The new selection may depend on a newly created tag.
            }
        }
        require("doc".equals(document.optString("type")) &&
                document.toString().getBytes(StandardCharsets.UTF_8).length <= 512 * 1024, "无效正文或正文超过 512 KB");
        Map<String, String> aliases = new LinkedHashMap<>();
        if (!deleting) collect(document, aliases, 0);
        require(aliases.size() <= 32, "请减少图片数量");
        if (!work && !journalEntry && !deleting && (!knowledgeEdit || Library.writesKnowledgeBody(input))) {
            Library.requireKnowledgeBody(document, !aliases.isEmpty());
        }
        JSONArray images = new JSONArray();
        Map<String, Library.Upload> existingImages = new LinkedHashMap<>();
        Set<String> hashes = new HashSet<>();
        long total = 0;
        for (var alias : aliases.entrySet()) {
            String name = alias.getKey();
            String hash = alias.getValue();
            Library.Upload fresh = draftImages.get(name);
            String mime;
            int size;
            if (fresh != null) {
                require(fresh.hash().equals(hash), "附件校验失败");
                mime = fresh.mime();
                size = fresh.bytes().length;
            } else {
                try (Cursor cursor = db.rawQuery("SELECT mime,length(bytes) FROM attachment JOIN image USING(hash) " +
                        "WHERE library=? AND id=? AND name=? AND hash=?", new String[]{library, id, name, hash})) {
                    if (cursor.moveToFirst()) {
                        mime = cursor.getString(0);
                        size = cursor.getInt(1);
                    } else {
                        Library.Image original = journalEntry ? replica.journalImage(entryId, name) :
                                work ? replica.workImage(entryId, name) : knowledgeEdit ? replica.image(entryId, name) : null;
                        require(original != null && hash.equals(LanSync.hash(original.bytes())), "附件不属于当前条目");
                        mime = original.mime();
                        size = original.bytes().length;
                        existingImages.put(name, new Library.Upload(name, hash, mime, original.bytes()));
                    }
                }
            }
            if (hashes.add(hash)) total += size;
            images.put(new JSONObject().put("name", name).put("hash", hash).put("mime", mime).put("size", size));
        }
        require(total <= MAX_BYTES, "每条资料的图片合计不得超过 32 MB");
        String op = UUID.randomUUID().toString();
        JSONObject fields = new JSONObject().put("title", title).put("tagIds", tags).put("document", document);
        String base = null;
        if (work) {
            base = Journal.nullable(input, "base");
            fields = input.getJSONObject("workFields").put("document", document);
        } else if (journalEntry) {
            String actual = Library.scalar(replica.getReadableDatabase(), "SELECT revision FROM journal WHERE id = ?", entryId);
            require(java.util.Objects.equals(Journal.nullable(input, "revision"),
                    previous == null ? actual : previous.op), "手记已变更，请重新打开后核对");
            base = previous == null ? actual : Operation.decode(previous).expectedRevision;
            String confirmed = Journal.nullable(input, "confirmedRevision");
            boolean conflict = previous != null && previous.status.equals("rejected") && previous.receipt != null &&
                    "journal-revision-conflict".equals(new JSONObject(previous.receipt).optString("code"));
            if (!deleting && conflict) require(confirmed != null, "请先核对电脑端随记");
            if (confirmed != null) {
                require(!deleting && conflict && confirmed.equals(actual), "确认的电脑端随记已变更，请重新核对");
                base = confirmed;
            }
            if (deleting && base == null) {
                delete(library, id);
                return new JSONObject().put("id", entryId);
            }
            fields.put("date", Library.journalDate(input));
        } else if (knowledgeEdit) {
            base = KnowledgeBridge.prepare(replica, previous, input, fields, deleting);
        }
        Action action = deleting ? Action.DELETE : base == null ? Action.CREATE : Action.UPDATE;
        String payload = new Operation(entity, action, entryId, op, library, base, fields, images).encode().toString();
        byte[] encoded = payload.getBytes(StandardCharsets.UTF_8);
        // Leave room for the other pending columns in Android's cursor window.
        require(!work || encoded.length <= 1536 * 1024, "作品内容过长，请缩短简介或笔记");
        String hash = LanSync.hash(encoded);
        db.beginTransaction();
        try {
            if (moveToTail) db.execSQL("UPDATE pending SET rowid=(SELECT max(rowid)+1 FROM pending) WHERE op=?",
                    new Object[]{previous.op});
            db.execSQL("INSERT INTO pending VALUES (?, ?, ?, 'draft', ?, ?, NULL) " +
                    "ON CONFLICT(library,id) DO UPDATE SET op=excluded.op,status='draft',payload=excluded.payload," +
                    "hash=excluded.hash,receipt=NULL", new Object[]{library, id, op, payload, hash});
            Set<String> candidates = new HashSet<>();
            rememberImages(candidates, library, id);
            db.execSQL("DELETE FROM attachment WHERE library=? AND id=?", new Object[]{library, id});
            for (var alias : aliases.entrySet()) {
                Library.Upload fresh = draftImages.get(alias.getKey());
                if (fresh == null) fresh = existingImages.get(alias.getKey());
                if (fresh != null) db.execSQL("INSERT OR IGNORE INTO image VALUES (?, ?, ?)",
                        new Object[]{fresh.hash(), fresh.mime(), fresh.bytes()});
                db.execSQL("INSERT INTO attachment VALUES (?, ?, ?, ?)",
                        new Object[]{library, id, alias.getKey(), alias.getValue()});
            }
            candidates.removeAll(hashes); // Reattached by this draft, possibly under another name.
            collectImages(candidates);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        stopEdit();
        return new JSONObject().put("id", entryId);
    }

    static JSONObject projectTags(JSONObject listing, List<Item> items, String prefix) throws Exception {
        var notes = listing.getJSONArray("notes");
        var tags = new java.util.LinkedHashMap<String, JSONObject>();
        var originalTags = listing.getJSONArray("tags");
        for (int i = 0; i < originalTags.length(); i++) {
            JSONObject tag = originalTags.getJSONObject(i);
            tags.put(tag.getString("id"), tag);
        }
        int pendingTags = 0;
        JSONArray rejected = new JSONArray();
        for (Item item : items) {
            if (!item.id().startsWith(prefix)) continue;
            pendingTags++;
            if (item.status().equals("rejected")) {
                JSONObject failed = Operation.decode(item).fields();
                JSONObject after = failed.optJSONObject("after");
                JSONObject before = failed.optJSONObject("before");
                rejected.put(after == null ? "删除「" + before.getString("name") + "」" :
                        (before == null ? "新建" : "修改") + "「" + after.getString("name") + "」");
                continue;
            }
            Operation operation = Operation.decode(item);
            JSONObject op = operation.fields();
            String id = operation.entityId();
            JSONObject after = op.optJSONObject("after");
            if (after != null) {
                String parent = Journal.nullable(after, "parentId");
                // A newer replica may have moved the parent or removed it while this operation is pending.
                var seen = new java.util.HashSet<String>();
                seen.add(id);
                for (String ancestor = parent; ancestor != null;) {
                    JSONObject tag = tags.get(ancestor);
                    if (tag == null || !seen.add(ancestor)) { parent = null; break; }
                    ancestor = Journal.nullable(tag, "parentId");
                }
                after.put("parentId", parent == null ? JSONObject.NULL : parent);
                tags.put(id, after);
                continue;
            }
            JSONObject before = tags.remove(id);
            if (before == null) continue;
            Object parent = before.get("parentId");
            for (JSONObject tag : tags.values()) if (id.equals(tag.optString("parentId"))) tag.put("parentId", parent);
            for (int i = 0; i < notes.length(); i++) {
                JSONObject note = notes.getJSONObject(i);
                var values = note.getJSONArray("tagIds");
                var ids = new java.util.LinkedHashSet<String>();
                for (int j = 0; j < values.length(); j++) {
                    String value = values.getString(j);
                    if (!id.equals(value)) ids.add(value);
                    else if (parent instanceof String tagId) ids.add(tagId);
                }
                note.put("tagIds", new org.json.JSONArray(ids));
            }
        }
        return listing.put("notes", notes).put("tags", new org.json.JSONArray(tags.values()))
                .put("pendingTags", pendingTags).put("rejectedTags", rejected.length()).put("rejectedTagActions", rejected);
    }

    JSONObject queueTag(String library, JSONObject input, JSONArray tags) throws Exception {
        return queueTag(library, input, tags, null, null);
    }

    JSONObject queueTag(String library, JSONObject input, JSONArray tags, JSONArray notes, Library local) throws Exception {
        boolean knowledge = notes != null;
        boolean creating = input.isNull("id");
        String id = creating ? UUID.randomUUID().toString() : input.getString("id");
        require(knowledge ? id.matches("[a-zA-Z0-9_-]{1,100}") : uuid(id), "标签标识无效");
        // Preserve the offline order of multiple changes to the same knowledge tag.
        String op = UUID.randomUUID().toString();
        String key = knowledge ? "knowledge-tag:" + op : "journal-tag:" + id;
        Item pending = find(library, key);
        require(pending == null || pending.status.equals("rejected"), "此标签已有待同步操作");
        Map<String, JSONObject> index = new LinkedHashMap<>();
        for (int n = 0; n < tags.length(); n++) {
            JSONObject tag = tags.getJSONObject(n);
            index.put(tag.getString("id"), tag);
        }
        JSONObject before = index.get(id), after = null;
        require(creating || before != null, "找不到标签");
        boolean deleting = input.optBoolean("deleted");
        String oldParent = before == null ? null : Journal.nullable(before, "parentId");
        if (deleting) {
            require(before != null, "找不到手记标签");
            Set<String> siblings = new HashSet<>();
            for (JSONObject tag : index.values()) {
                if (!id.equals(tag.getString("id")) && java.util.Objects.equals(oldParent, Journal.nullable(tag, "parentId"))) {
                    siblings.add(tag.getString("name"));
                }
            }
            for (JSONObject tag : index.values()) if (id.equals(tag.optString("parentId"))) {
                require(siblings.add(tag.getString("name")), "提升子标签会造成同级重名");
            }
        } else {
            String name = input.has("name") ? input.getString("name").trim() : before.getString("name");
            String parent = input.has("parentId") ? Journal.nullable(input, "parentId") : oldParent;
            require(!name.isEmpty() && name.length() <= 100, "标签名称无效");
            for (String ancestor = parent; ancestor != null;) {
                JSONObject tag = index.get(ancestor);
                require(tag != null && !ancestor.equals(id), "上级标签无效");
                ancestor = Journal.nullable(tag, "parentId");
            }
            for (JSONObject tag : index.values()) {
                require(id.equals(tag.getString("id")) || !name.equals(tag.getString("name")) ||
                        !java.util.Objects.equals(parent, Journal.nullable(tag, "parentId")), "同级标签已存在");
            }
            after = new JSONObject().put("id", id).put("name", name)
                    .put("parentId", parent == null ? JSONObject.NULL : parent);
        }
        JSONObject fields = new JSONObject().put("before", before == null ? JSONObject.NULL : before)
                .put("after", after == null ? JSONObject.NULL : after);
        if (local != null) return KnowledgeBridge.localTag(local, id, before, after);
        if (knowledge && deleting) fields.put("impact", KnowledgeBridge.tagImpact(tags, notes, id));
        String payload = new Operation(knowledge ? Entity.KNOWLEDGE_TAG : Entity.JOURNAL_TAG, Action.CHANGE, id, op, library, null,
                fields, new JSONArray()).encode().toString();
        String hash = LanSync.hash(payload.getBytes(StandardCharsets.UTF_8));
        db.execSQL("INSERT INTO pending VALUES (?, ?, ?, 'draft', ?, ?, NULL) ON CONFLICT(library,id) " +
                        "DO UPDATE SET op=excluded.op,status='draft',payload=excluded.payload,hash=excluded.hash,receipt=NULL",
                new Object[]{library, key, op, payload, hash});
        return after != null ? after : new JSONObject().put("deleted", true)
                .put("parentId", oldParent == null ? JSONObject.NULL : oldParent);
    }

    void clearRejectedKnowledgeTags(String library) {
        db.execSQL("DELETE FROM pending WHERE library=? AND id LIKE 'knowledge-tag:%' AND status='rejected'", new Object[]{library});
    }

    void clearRejectedTags(String library) {
        db.execSQL("DELETE FROM pending WHERE library=? AND id LIKE 'journal-tag:%' AND status='rejected'", new Object[]{library});
    }

    private static void collect(JSONObject node, Map<String, String> aliases, int depth) throws Exception {
        require(depth < 128, "正文嵌套过深");
        if ("image".equals(node.optString("type"))) {
            JSONObject attrs = node.getJSONObject("attrs");
            if (attrs.isNull("name") && attrs.isNull("attachmentId")) return; // Legacy Markdown URL, no local BLOB.
            String name = attrs.getString("name"), hash = attrs.getString("attachmentId");
            require(name.matches("[a-f0-9-]{36}\\.(png|jpg|gif|webp)") && hash.matches("[a-f0-9]{64}") &&
                    attrs.isNull("src"), "待提交知识只支持本地图片");
            String previous = aliases.putIfAbsent(name, hash);
            require(previous == null || previous.equals(hash), "附件名称重复");
        }
        JSONArray children = node.optJSONArray("content");
        if (children != null) for (int i = 0; i < children.length(); i++) collect(children.getJSONObject(i), aliases, depth + 1);
    }

    Library.Image image(String library, String id, String name) throws Exception {
        if (id.equals(editing) && draftImages.containsKey(name)) {
            Library.Upload upload = draftImages.get(name);
            return new Library.Image(upload.mime(), upload.bytes());
        }
        try (Cursor cursor = db.rawQuery("SELECT hash FROM attachment WHERE library=? AND id=? AND name=?",
                new String[]{library, id, name})) {
            return cursor.moveToFirst() ? bytes(cursor.getString(0)) : null;
        }
    }

    Library.Image bytes(String hash) throws Exception {
        try (Cursor cursor = db.rawQuery("SELECT mime,length(bytes) FROM image WHERE hash=?", new String[]{hash})) {
            if (!cursor.moveToFirst()) return null;
            byte[] result = new byte[cursor.getInt(1)];
            for (int offset = 0; offset < result.length;) {
                int chunkSize = Math.min(result.length - offset, 512 * 1024);
                try (Cursor part = db.rawQuery("SELECT substr(bytes,?,?) FROM image WHERE hash=?",
                        new String[]{Integer.toString(offset + 1), Integer.toString(chunkSize), hash})) {
                    require(part.moveToFirst(), "找不到待提交附件");
                    byte[] chunk = part.getBlob(0);
                    require(chunk.length == chunkSize, "待提交附件损坏");
                    System.arraycopy(chunk, 0, result, offset, chunkSize);
                }
                offset += chunkSize;
            }
            require(hash.equals(LanSync.hash(result)), "待提交附件校验失败");
            return new Library.Image(cursor.getString(0), result);
        }
    }

    void freeze(String library, Item item) {
        db.execSQL("UPDATE pending SET status='unknown' WHERE library=? AND op=? AND status='draft'",
                new Object[]{library, item.op});
    }

    void record(String library, Item item, JSONObject receipt) throws Exception {
        String status = receipt.getString("status");
        require(item.op.equals(receipt.optString("opId")) && Operation.decode(item).entityId.equals(receipt.optString("knowledgeId")) &&
                library.equals(receipt.optString("libraryId")) && item.hash.equals(receipt.optString("hash")) &&
                (status.equals("rejected") || status.equals("committed") && receipt.optString("revision").matches("[a-f0-9]{64}")),
                "服务器回执与原操作不符");
        db.execSQL("UPDATE pending SET status=?,receipt=? WHERE library=? AND op=? AND status='unknown'",
                new Object[]{status.equals("committed") ? "uploaded" : "rejected", receipt.toString(), library, item.op});
    }

    void reconcile(String library, Library current, boolean checkedSnapshot) throws Exception {
        db.beginTransaction();
        try {
            Set<String> candidates = new HashSet<>();
            for (Item item : items(library)) {
                if (!item.status.equals("uploaded")) continue;
                Operation operation = Operation.decode(item);
                // A confirmed snapshot can supersede a committed update or deletion.
                boolean installed = switch (operation.entity) {
                    case JOURNAL, JOURNAL_TAG, KNOWLEDGE_TAG -> checkedSnapshot;
                    case WORK -> checkedSnapshot && (operation.action == Action.UPDATE ||
                            (Library.scalar(current.getReadableDatabase(), "SELECT id FROM works WHERE id=?", operation.entityId) != null)
                            == (operation.action == Action.CREATE));
                    case KNOWLEDGE -> switch (operation.action) {
                        case CREATE -> Library.scalar(current.getReadableDatabase(),
                                "SELECT id FROM knowledge WHERE id=?", operation.entityId) != null;
                        case UPDATE -> checkedSnapshot;
                        case DELETE -> checkedSnapshot && Library.scalar(current.getReadableDatabase(),
                                "SELECT id FROM knowledge WHERE id=?", operation.entityId) == null;
                        default -> false;
                    };
                };
                if (installed) {
                    rememberImages(candidates, library, item.id);
                    db.execSQL("DELETE FROM pending WHERE library=? AND op=?", new Object[]{library, item.op});
                }
            }
            collectImages(candidates);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    void delete(String library, String id) throws Exception {
        editable(library, id);
        Item previous = find(library, id);
        if (previous != null && !id.contains(":") && previous.status.equals("draft") &&
                Operation.decode(previous).action != Action.DELETE) {
            require(!deletionAfter(library, previous), SYNC_TAGS);
        }
        db.beginTransaction();
        try {
            Set<String> candidates = new HashSet<>();
            rememberImages(candidates, library, id);
            db.execSQL("DELETE FROM pending WHERE library=? AND id=?", new Object[]{library, id});
            collectImages(candidates);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    private void rememberImages(Set<String> candidates, String library, String id) {
        try (Cursor rows = db.rawQuery("SELECT hash FROM attachment WHERE library=? AND id=?", new String[]{library, id})) {
            while (rows.moveToNext()) candidates.add(rows.getString(0));
        }
    }

    private void collectImages(Set<String> candidates) {
        for (String hash : candidates) db.execSQL("DELETE FROM image WHERE hash=? AND NOT EXISTS " +
                "(SELECT 1 FROM attachment WHERE attachment.hash=image.hash)", new Object[]{hash});
    }

    void export(java.io.OutputStream output) throws Exception {
        try (var zip = new java.util.zip.ZipOutputStream(output)) {
            zip.putNextEntry(new java.util.zip.ZipEntry("README.txt"));
            zip.write(("Chronicle alpha.4 待提交原稿备份。包含正文、附件及原提交身份。\n" +
                    "禁止把结果未知的操作当成新操作导入。此版本提供人工恢复材料，未提供自动导入。\n")
                    .getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
            for (Item item : items(null)) {
                zip.putNextEntry(new java.util.zip.ZipEntry("operations/" + item.op + ".json"));
                JSONObject entry = new JSONObject().put("payload", item.payload).put("hash", item.hash)
                        .put("status", item.status).put("receipt", item.receipt == null ? JSONObject.NULL : new JSONObject(item.receipt));
                zip.write(entry.toString().getBytes(StandardCharsets.UTF_8));
                zip.closeEntry();
            }
            try (Cursor cursor = db.rawQuery("SELECT hash FROM image ORDER BY hash", null)) {
                while (cursor.moveToNext()) {
                    String hash = cursor.getString(0);
                    zip.putNextEntry(new java.util.zip.ZipEntry("images/" + hash));
                    zip.write(bytes(hash).bytes());
                    zip.closeEntry();
                }
            }
        }
    }

    @Override public void close() { stopEdit(); db.close(); }
}
