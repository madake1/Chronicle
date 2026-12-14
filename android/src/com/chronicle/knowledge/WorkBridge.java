package com.chronicle.knowledge;

import android.database.Cursor;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

final class WorkBridge {
    private static final Set<String> FIELDS = Set.of("title", "type", "status", "region", "period",
            "basis", "rating", "synopsis", "notes", "links", "experience");
    private final Library replica;
    private final Outbox box;
    private final String library;

    WorkBridge(Library replica, Outbox box, String library) {
        this.replica = replica;
        this.box = box;
        this.library = library;
    }

    private static void require(boolean valid, String message) throws Library.UserError {
        if (!valid) throw new Library.UserError(message);
    }

    private static String hash(String text) throws Exception {
        return LanSync.hash(text.getBytes(StandardCharsets.UTF_8));
    }

    // Same ordered inputs as personalStore.workVersion. Read from the installed snapshot only.
    private JSONObject snapshot(String id) throws Exception {
        var db = replica.getReadableDatabase();
        String metadata = Library.scalar(db, "SELECT metadata FROM works WHERE id=?", id);
        if (metadata == null) return null;
        String revision = Library.scalar(db, "SELECT revision FROM documents WHERE work_id=?", id);
        String key = "work:" + id, owner = "work-note:" + id;
        JSONArray pairs = new JSONArray(), topics = new JSONArray(), targets = new JSONArray();
        int noteLinks = 0;
        try (Cursor rows = db.rawQuery("SELECT first,second FROM relations WHERE first IN (?,?) OR second IN (?,?) ORDER BY first,second",
                new String[]{key, owner, key, owner})) {
            while (rows.moveToNext()) {
                String a = rows.getString(0), b = rows.getString(1);
                pairs.put(new JSONArray().put(a).put(b));
                if (b.equals(key) && a.startsWith("knowledge:")) targets.put(a.substring(10));
                if (a.equals(owner) || b.equals(owner)) noteLinks++;
            }
        }
        try (Cursor rows = db.rawQuery("SELECT topic_id FROM topic_works WHERE work_id=? ORDER BY topic_id", new String[]{id})) {
            while (rows.moveToNext()) topics.put(rows.getString(0));
        }
        JSONArray version = new JSONArray().put(hash(metadata)).put(revision == null ? JSONObject.NULL : revision).put(pairs).put(topics);
        return replica.workNote(id).put("work", new JSONObject(metadata).put("id", id).put("hasNote", revision != null))
                .put("revision", hash(version.toString().replace("\\/", "/"))).put("targets", targets)
                .put("noteLinks", noteLinks).put("linksCount", pairs.length()).put("topics", topics);
    }

    JSONObject note(String id) throws Exception {
        Outbox.Item item = box.find(library, "work:" + id);
        if (item != null) {
            JSONObject fields = Outbox.Operation.decode(item).fields();
            if ("save".equals(fields.optString("noteAction"))) {
                JSONObject assets = new JSONObject();
                JSONArray images = fields.getJSONArray("images");
                for (int i = 0; i < images.length(); i++) {
                    JSONObject image = images.getJSONObject(i);
                    assets.put(image.getString("name"), image.getString("hash"));
                }
                return new JSONObject().put("document", fields.getJSONObject("document")).put("assets", assets);
            }
            if ("delete".equals(fields.optString("noteAction"))) return new JSONObject();
        }
        return replica.workNote(id);
    }

    static void project(JSONObject listing, List<Outbox.Item> items) throws Exception {
        JSONArray works = listing.getJSONArray("works"), pairs = listing.optJSONArray("relations");
        if (items.stream().noneMatch(item -> item.id().startsWith("work:"))) return;
        var positions = new java.util.HashMap<String, Integer>();
        for (int i = 0; i < works.length(); i++) positions.put(works.getJSONObject(i).getString("id"), i);
        for (Outbox.Item item : items) {
            if (!item.id().startsWith("work:")) continue;
            var op = Outbox.Operation.decode(item);
            JSONObject fields = op.fields();
            JSONObject work = fields.getJSONObject("work").put("queueStatus", item.status())
                    .put("deleting", op.action() == Outbox.Action.DELETE)
                    .put("deletingNote", "delete".equals(fields.optString("noteAction")));
            works.put(positions.getOrDefault(op.entityId(), works.length()), work);
            if (pairs == null) continue;
            JSONArray targets = fields.optJSONArray("targets");
            boolean removeNote = "delete".equals(fields.optString("noteAction"));
            for (int i = pairs.length() - 1; i >= 0; i--) {
                JSONArray pair = pairs.getJSONArray(i);
                String a = pair.getString(0), b = pair.getString(1), owner = "work-note:" + op.entityId();
                if (targets != null && b.equals(item.id()) && a.startsWith("knowledge:") ||
                        removeNote && (a.equals(owner) || b.equals(owner))) pairs.remove(i);
            }
            if (targets != null) for (int i = 0; i < targets.length(); i++) {
                pairs.put(new JSONArray().put("knowledge:" + targets.getString(i)).put(item.id()));
            }
        }
    }

    JSONObject request(String operation, JSONObject input) throws Exception {
        String id = input.getString("id"), key = "work:" + id;
        switch (operation) {
            case "outboxWorkUpload": return box.upload(library, input.put("id", key));
            case "outboxWorkDiscard": box.discard(key, input.getString("name")); return new JSONObject();
        }
        Outbox.Item item = box.find(library, key);
        var pending = item == null ? null : Outbox.Operation.decode(item);
        JSONObject actual = snapshot(id);
        String version = actual == null ? null : actual.getString("revision");
        String visible = item == null ? version : item.op();
        boolean rejected = item != null && item.status().equals("rejected") &&
                !(pending.action() == Outbox.Action.CREATE && actual == null);
        if (operation.equals("outboxWorkGet") || operation.equals("outboxWorkBegin")) {
            if (operation.endsWith("Begin")) box.beginEdit(library, key);
            if (pending == null) return actual == null ? new JSONObject().put("revision", JSONObject.NULL) : actual;
            JSONObject fields = pending.fields();
            JSONObject state = note(id).put("revision", visible).put("work", fields.getJSONObject("work"))
                    .put("targets", fields.has("targets") ? fields.getJSONArray("targets") :
                            actual == null ? new JSONArray() : actual.getJSONArray("targets"))
                    .put("noteLinks", actual == null ? 0 : actual.getInt("noteLinks"))
                    .put("noteAction", fields.optString("noteAction")).put("rejected", rejected);
            if (rejected) {
                state.put("computer", actual == null ? JSONObject.NULL : actual)
                        .put("metadataChanged", fields.getJSONObject("patch").length() > 0)
                        .put("linksChanged", fields.has("targets"));
            }
            return state;
        }
        require(Objects.equals(visible, Journal.nullable(input, "revision")), "作品已变更，请重新打开核对");
        if (operation.endsWith("Drop")) {
            require(item != null, "没有待提交原稿");
            box.delete(library, key);
            return new JSONObject();
        }
        boolean deleting = operation.endsWith("Delete");
        require(!deleting || pending == null, "请先同步或放弃当前原稿");
        require(pending == null || pending.action() != Outbox.Action.DELETE, "请先撤销删除");
        String base = pending == null ? version : pending.expectedRevision();
        if (rejected) {
            require(version != null && base != null && version.equals(Journal.nullable(input, "confirmedRevision")),
                    "请先核对电脑端作品，确认后再提交");
            base = version;
        } else require(Objects.equals(base, version), "电脑版本已变更，请先同步核对");
        JSONObject old = pending == null ? new JSONObject() : pending.fields();
        JSONObject patch = old.has("patch") ? old.getJSONObject("patch") : new JSONObject();
        JSONObject work = actual == null ? new JSONObject().put("id", id).put("segments", new JSONArray()) : actual.getJSONObject("work");
        JSONObject changes = input.optJSONObject("patch");
        if (!deleting && changes != null) {
            for (var keys = changes.keys(); keys.hasNext();) {
                String field = keys.next();
                require(FIELDS.contains(field) && ("experience".equals(field) ?
                        changes.opt(field) instanceof JSONObject : changes.opt(field) instanceof String),
                        "作品字段无效");
                patch.put(field, changes.get(field));
            }
        }
        for (var keys = patch.keys(); keys.hasNext();) {
            String field = keys.next();
            work.put(field, patch.get(field));
        }
        require(!work.optString("title").trim().isEmpty(), "请输入作品名称");
        if (base == null) {
            require(id.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}") &&
                    work.has("type") && work.has("status"), "新增作品缺少有效标识、类型或状态");
        }
        String action = input.optString("noteAction", old.optString("noteAction", "keep"));
        require(Set.of("save", "keep", "delete").contains(action), "笔记操作无效");
        JSONObject document = new JSONObject().put("type", "doc");
        if ("save".equals(action)) document = input.has("document") ? input.getJSONObject("document") : old.getJSONObject("document");
        if (!"keep".equals(action)) work.put("hasNote", "save".equals(action));
        JSONArray targets = input.has("targets") ? input.getJSONArray("targets") : old.optJSONArray("targets");
        if (targets != null) {
            Set<String> seen = new HashSet<>();
            for (int i = 0; i < targets.length(); i++) {
                String target = targets.getString(i);
                require(seen.add(target) && Library.scalar(replica.getReadableDatabase(),
                        "SELECT id FROM knowledge WHERE id=?", target) != null && box.find(library, target) == null,
                        "关联知识已失效或有待提交修改，请先同步或取消该关联");
            }
        }
        JSONObject fields = new JSONObject().put("work", work).put("patch", patch).put("noteAction", action).put("targets", targets);
        return box.saveWork(library, new JSONObject().put("id", key).put("base", base).put("workFields", fields)
                .put("title", "").put("tagIds", new JSONArray()).put("document", document), replica, deleting);
    }
}
