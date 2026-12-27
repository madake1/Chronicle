package com.chronicle.knowledge;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

import java.time.Instant;
import java.util.Objects;
import java.util.UUID;

final class Journal {
    private final Library library;

    Journal(Library library) { this.library = library; }

    static String nullable(JSONObject value, String key) throws Exception {
        return value.isNull(key) ? null : value.getString(key);
    }

    private static void require(boolean condition, String message) throws Library.UserError {
        if (!condition) throw new Library.UserError(message);
    }

    JSONObject get(String id) throws Exception {
        JSONObject result;
        SQLiteDatabase db = library.getReadableDatabase();
        try (Cursor rows = db.rawQuery("SELECT title,date,created_at,updated_at,revision,body FROM journal WHERE id = ?", new String[]{id})) {
            require(rows.moveToFirst(), "找不到随记");
            result = new JSONObject().put("id", id).put("title", rows.getString(0)).put("date", rows.getString(1))
                    .put("createdAt", rows.getString(2)).put("updatedAt", rows.getString(3))
                    .put("revision", rows.getString(4)).put("document", new JSONObject(rows.getString(5)));
        }
        JSONArray tags = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT tag_id FROM journal_entry_tags WHERE entry_id = ? ORDER BY position", new String[]{id})) {
            while (rows.moveToNext()) tags.put(rows.getString(0));
        }
        JSONObject assets = new JSONObject();
        try (Cursor rows = db.rawQuery("SELECT name,image_id FROM journal_images WHERE entry_id = ?", new String[]{id})) {
            while (rows.moveToNext()) assets.put(rows.getString(0), rows.getString(1));
        }
        return result.put("tagIds", tags).put("assets", assets);
    }

    JSONObject list() throws Exception {
        JSONArray notes = new JSONArray();
        SQLiteDatabase db = library.getReadableDatabase();
        var assignments = new java.util.HashMap<String, JSONArray>();
        try (Cursor rows = db.rawQuery("SELECT entry_id, tag_id FROM journal_entry_tags ORDER BY entry_id,position", null)) {
            while (rows.moveToNext()) assignments.computeIfAbsent(rows.getString(0), ignored -> new JSONArray()).put(rows.getString(1));
        }
        try (Cursor rows = db.rawQuery("SELECT id,title,date,created_at,updated_at FROM journal ORDER BY date DESC,id", null)) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                notes.put(new JSONObject().put("id", id).put("title", rows.getString(1)).put("date", rows.getString(2))
                        .put("createdAt", rows.getString(3)).put("updatedAt", rows.getString(4))
                        .put("tagIds", assignments.getOrDefault(id, new JSONArray())));
            }
        }
        return new JSONObject().put("notes", notes).put("tags", tags());
    }

    JSONArray tags() throws Exception {
        JSONArray tags = new JSONArray();
        SQLiteDatabase db = library.getReadableDatabase();
        try (Cursor rows = db.rawQuery("SELECT id,name,parent_id FROM journal_tags ORDER BY id", null)) {
            while (rows.moveToNext()) tags.put(new JSONObject().put("id", rows.getString(0))
                    .put("name", rows.getString(1)).put("parentId", rows.isNull(2) ? JSONObject.NULL : rows.getString(2)));
        }
        return tags;
    }

    JSONObject remove(JSONObject input) throws Exception {
        String id = input.getString("id");
        return library.imageTransaction(Library.journalOwner(id), id, null, db -> {
            require(input.getString("revision").equals(Library.scalar(db, "SELECT revision FROM journal WHERE id = ?", id)),
                    "手记已变更，请重新打开后核对");
            db.execSQL("DELETE FROM journal WHERE id = ?", new Object[]{id});
            return new JSONObject();
        });
    }

    JSONObject changeTag(JSONObject input) throws Exception {
        return library.transaction(db -> {
            boolean creating = input.isNull("id");
            String id = creating ? UUID.randomUUID().toString() : input.getString("id");
            Library.journalOwner(id);
            String previousName = Library.scalar(db, "SELECT name FROM journal_tags WHERE id = ?", id);
            String previousParent = Library.scalar(db, "SELECT parent_id FROM journal_tags WHERE id = ?", id);
            require(creating || previousName != null, "找不到手记标签");
            if (input.optBoolean("deleted")) {
                require(!creating && Library.scalar(db, "SELECT 1 FROM journal_tags child JOIN journal_tags sibling " +
                        "ON sibling.parent_id IS NULLIF(?, '') AND sibling.name = child.name AND sibling.id <> ? WHERE child.parent_id = ?",
                        previousParent == null ? "" : previousParent, id, id) == null, "提升子标签会造成同级重名");
                db.execSQL("UPDATE journal_tags SET parent_id = ? WHERE parent_id = ?", new Object[]{previousParent, id});
                db.execSQL("UPDATE journal SET revision = lower(hex(randomblob(32))), updated_at = ? WHERE id IN " +
                        "(SELECT entry_id FROM journal_entry_tags WHERE tag_id = ?)", new Object[]{Instant.now().toString(), id});
                if (previousParent != null) {
                    db.execSQL("DELETE FROM journal_entry_tags WHERE tag_id = ? AND entry_id IN " +
                            "(SELECT entry_id FROM journal_entry_tags WHERE tag_id = ?)", new Object[]{id, previousParent});
                    db.execSQL("UPDATE journal_entry_tags SET tag_id = ? WHERE tag_id = ?", new Object[]{previousParent, id});
                }
                db.execSQL("DELETE FROM journal_tags WHERE id = ?", new Object[]{id});
                return new JSONObject().put("deleted", true).put("parentId", previousParent == null ? JSONObject.NULL : previousParent);
            }
            String name = input.has("name") ? input.getString("name").trim() : previousName;
            String parentId = input.has("parentId") ? Journal.nullable(input, "parentId") : previousParent;
            require(name != null && !name.isEmpty() && name.length() <= 100, "手记标签名称无效");
            require(parentId == null || Library.scalar(db, "SELECT id FROM journal_tags WHERE id = ?", parentId) != null, "找不到上级标签");
            for (String parent = parentId; parent != null; parent = Library.scalar(db, "SELECT parent_id FROM journal_tags WHERE id = ?", parent)) {
                require(!Objects.equals(parent, id), "不能将标签移到自身或下级");
            }
            require(Library.scalar(db, "SELECT 1 FROM journal_tags WHERE parent_id IS NULLIF(?, '') AND name = ? AND id <> ?", parentId == null ? "" : parentId, name, id) == null,
                    "同级标签已存在");
            db.execSQL("INSERT INTO journal_tags VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name",
                    new Object[]{id, parentId, name});
            return new JSONObject().put("id", id).put("name", name).put("parentId", parentId == null ? JSONObject.NULL : parentId);
        });
    }
}
