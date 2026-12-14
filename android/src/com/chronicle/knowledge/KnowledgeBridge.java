package com.chronicle.knowledge;

import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.TreeMap;
import java.util.TreeSet;

final class KnowledgeBridge {
    private KnowledgeBridge() {}

    private static void require(boolean ok, String message) throws Library.UserError {
        if (!ok) throw new Library.UserError(message);
    }

    // Match JSON.stringify in knowledgeMetadataVersion (Android also escapes forward slashes).
    private static String digest(JSONArray data) throws Exception {
        return LanSync.hash(data.toString().replace("\\/", "/").getBytes(StandardCharsets.UTF_8));
    }

    static JSONObject snapshot(Library library, String id) throws Exception {
        JSONObject note = library.get(id);
        var db = library.getReadableDatabase();
        String owner = "knowledge:" + id;
        var links = new TreeSet<String>();
        try (var rows = db.rawQuery("SELECT first,second FROM relations WHERE first=? OR second=?", new String[]{owner, owner})) {
            while (rows.moveToNext()) links.add(rows.getString(owner.equals(rows.getString(0)) ? 1 : 0));
        }
        JSONArray metadata = new JSONArray().put(note.get("title")).put(note.get("tagIds")).put(new JSONArray(links));
        if (!note.isNull("annotations")) metadata.put(note.get("annotations"));
        JSONArray refs = new JSONArray();
        try (var rows = db.rawQuery("SELECT topic_id,article_id,id FROM article_blocks WHERE knowledge_id=? ORDER BY topic_id,article_id,id",
                new String[]{id})) {
            while (rows.moveToNext()) refs.put(new JSONArray().put(rows.getString(0)).put(rows.getString(1)).put(rows.getString(2)));
        }
        return note.put("metadataVersion", digest(metadata)).put("impact", digest(refs))
                .put("referenceCount", refs.length()).put("linkCount", links.size());
    }

    static JSONObject review(Library library, Outbox.Item previous, String id) throws Exception {
        require(conflict(previous) && Outbox.Operation.decode(previous).action() == Outbox.Action.UPDATE, "没有待核对的知识修改");
        return snapshot(library, id).put("tags", library.knowledgeTags());
    }

    private static boolean conflict(Outbox.Item previous) throws Exception {
        return previous != null && previous.status().equals("rejected") && previous.receipt() != null &&
                "knowledge-version-conflict".equals(new JSONObject(previous.receipt()).optString("code"));
    }

    static String prepare(Library library, Outbox.Item previous, JSONObject input, JSONObject fields, boolean deleting) throws Exception {
        String id = input.getString("id");
        JSONObject current = snapshot(library, id);
        boolean reviewing = conflict(previous);
        if (previous != null) {
            require(!deleting && previous.op().equals(input.getString("revision")) &&
                    Outbox.Operation.decode(previous).action() == Outbox.Action.UPDATE, "手机稿已变更，请重新打开");
        }
        String revision = current.getString("revision");
        String metadata = current.getString("metadataVersion");
        if (reviewing) {
            require(revision.equals(input.optString("confirmedRevision")) &&
                    metadata.equals(input.optString("confirmedMetadata")), "请重新查看并确认电脑版本");
        } else if (previous == null) {
            require(revision.equals(input.getString("revision")) && metadata.equals(input.getString("metadataVersion")),
                    "知识已变更，请重新打开");
        } else {
            // Editing a pending draft never rebases it onto a freshly downloaded snapshot.
            JSONObject original = Outbox.Operation.decode(previous).fields();
            revision = original.getString("revision");
            metadata = original.getString("metadataVersion");
        }
        fields.put("metadataVersion", metadata).put("createdAt", current.optString("createdAt"))
                .put("updatedAt", java.time.Instant.now().toString());
        if (deleting) {
            require(current.getString("impact").equals(input.getString("impact")), "专题引用已变更，请重新核对");
            fields.put("impact", input.getString("impact"));
        } else {
            JSONArray changes = input.getJSONArray("changes");
            require(changes.length() > 0 && changes.length() <= 3, "请先修改知识内容");
            for (int i = 0; i < changes.length(); i++) {
                require(java.util.Set.of("document", "title", "tagIds").contains(changes.getString(i)), "知识字段无效");
            }
            fields.put("changes", changes);
        }
        return revision;
    }

    static JSONObject delete(Library library, Outbox outbox, String key, JSONObject input) throws Exception {
        String id = input.getString("id");
        Outbox.Item pending = outbox.find(key, id);
        if (pending != null) {
            require(pending.op().equals(input.getString("revision")), "手机稿已变更，请重新核对");
            outbox.delete(key, id);
            return new JSONObject();
        }
        JSONObject original = library.get(id);
        for (String field : new String[]{"title", "document", "tagIds"}) input.put(field, original.get(field));
        return outbox.saveKnowledge(key, input, library, true);
    }

    static String tagImpact(JSONArray tags, JSONArray notes, String id) throws Exception {
        var children = new TreeMap<String, JSONArray>();
        var assigned = new TreeSet<String>();
        for (int i = 0; i < tags.length(); i++) {
            JSONObject tag = tags.getJSONObject(i);
            if (id.equals(tag.optString("parentId"))) children.put(tag.getString("id"),
                    new JSONArray().put(tag.getString("id")).put(tag.getString("name")));
        }
        for (int i = 0; i < notes.length(); i++) {
            JSONObject note = notes.getJSONObject(i);
            if ("knowledge-delete".equals(note.optString("kind"))) continue;
            JSONArray ids = note.getJSONArray("tagIds");
            for (int j = 0; j < ids.length(); j++) if (id.equals(ids.getString(j))) assigned.add(note.getString("id"));
        }
        return digest(new JSONArray().put(new JSONArray(children.values())).put(new JSONArray(assigned)));
    }

    static JSONObject localTag(Library library, String id, JSONObject before, JSONObject after) throws Exception {
        return library.transaction(db -> {
            if (after != null) {
                db.execSQL("INSERT INTO tags VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name",
                        new Object[]{id, Journal.nullable(after, "parentId"), after.getString("name")});
                return after;
            }
            String parent = Journal.nullable(before, "parentId");
            db.execSQL("UPDATE tags SET parent_id=? WHERE parent_id=?", new Object[]{parent, id});
            db.execSQL("UPDATE knowledge SET metadata=json_set(metadata,'$.updatedAt',?) WHERE id IN " +
                    "(SELECT knowledge_id FROM knowledge_tags WHERE tag_id=?)", new Object[]{java.time.Instant.now().toString(), id});
            if (parent != null) {
                db.execSQL("DELETE FROM knowledge_tags WHERE tag_id=? AND EXISTS (SELECT 1 FROM knowledge_tags other " +
                        "WHERE other.knowledge_id=knowledge_tags.knowledge_id AND other.tag_id=? AND other.position<knowledge_tags.position)",
                        new Object[]{parent, id});
                db.execSQL("UPDATE OR IGNORE knowledge_tags SET tag_id=? WHERE tag_id=?", new Object[]{parent, id});
            }
            db.execSQL("DELETE FROM tags WHERE id=?", new Object[]{id});
            return new JSONObject().put("deleted", true).put("parentId", before.get("parentId"));
        });
    }
}
