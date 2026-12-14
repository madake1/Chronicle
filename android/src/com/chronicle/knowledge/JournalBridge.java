package com.chronicle.knowledge;

import org.json.JSONObject;

final class JournalBridge {
    private final Library library;
    private final Outbox outbox;
    private final LanSync lanSync;

    JournalBridge(Library library, Outbox outbox, LanSync lanSync) {
        this.library = library;
        this.outbox = outbox;
        this.lanSync = lanSync;
    }

    JSONObject get(JSONObject input) throws Exception {
        String id = input.getString("id");
        Outbox.Item pending = lanSync.isReplica() ?
                outbox.find(lanSync.libraryId(), Library.journalOwner(id)) : null;
        return pending == null ? new Journal(library).get(id) : outbox.view(pending);
    }

    JSONObject review(JSONObject input) throws Exception {
        String id = input.getString("id");
        Outbox.Item pending = lanSync.isReplica() ?
                outbox.find(lanSync.libraryId(), Library.journalOwner(id)) : null;
        if (pending == null || !pending.status().equals("rejected") || pending.receipt() == null ||
                !"journal-revision-conflict".equals(new JSONObject(pending.receipt()).optString("code"))) {
            throw new Library.UserError("没有需要核对的手记冲突");
        }
        Journal snapshot = new Journal(library);
        // The normal listing overlays pending phone tag edits onto this tree.
        return snapshot.get(id).put("tags", snapshot.tags());
    }

    JSONObject list() throws Exception {
        boolean supported = library.getReadableDatabase().getVersion() >= 4;
        JSONObject listing = supported ? new Journal(library).list() : new JSONObject()
                .put("notes", new org.json.JSONArray()).put("tags", new org.json.JSONArray()).put("upgradeRequired", true);
        if (!lanSync.isReplica()) return listing;
        var pending = new java.util.HashMap<String, JSONObject>();
        for (Outbox.Item item : outbox.items(lanSync.libraryId())) {
            if (!item.id().startsWith("journal:")) continue;
            JSONObject row = outbox.view(item);
            row.remove("document");
            row.remove("images");
            row.remove("assets");
            pending.put(row.getString("id"), row);
        }
        var notes = new org.json.JSONArray();
        var original = listing.getJSONArray("notes");
        for (int i = 0; i < original.length(); i++) {
            JSONObject row = original.getJSONObject(i);
            JSONObject replacement = pending.remove(row.getString("id"));
            notes.put(replacement == null ? row : replacement);
        }
        for (JSONObject row : pending.values()) notes.put(row);
        var tags = new java.util.LinkedHashMap<String, JSONObject>();
        var originalTags = listing.getJSONArray("tags");
        for (int i = 0; i < originalTags.length(); i++) {
            JSONObject tag = originalTags.getJSONObject(i);
            tags.put(tag.getString("id"), tag);
        }
        int pendingTags = 0, rejectedTags = 0;
        for (Outbox.Item item : outbox.items(lanSync.libraryId())) {
            if (!item.id().startsWith("journal-tag:")) continue;
            pendingTags++;
            if (item.status().equals("rejected")) {
                rejectedTags++;
                continue;
            }
            Outbox.Operation operation = Outbox.Operation.decode(item);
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
                .put("pendingTags", pendingTags).put("rejectedTags", rejectedTags);
    }

    JSONObject write(String operation, JSONObject input) throws Exception {
        boolean replica = lanSync.isReplica();
        if (replica && library.getReadableDatabase().getVersion() < 4) {
            throw new Library.UserError("请先同步新版电脑资料库，再记录手记");
        }
        if (operation.equals("journalTag")) {
            if (replica) return outbox.queueTag(lanSync.libraryId(), input, list().getJSONArray("tags"));
            return new Journal(library).changeTag(input);
        }
        if (operation.equals("journalClearTags")) {
            if (replica) outbox.clearRejectedTags(lanSync.libraryId());
            return new JSONObject();
        }
        if (operation.equals("journalClose")) {
            outbox.stopEdit();
            return new JSONObject();
        }
        if (replica) {
            String libraryId = lanSync.libraryId();
            String id = input.getString("id");
            String owner = Library.journalOwner(id);
            input.put("id", owner);
            switch (operation) {
                case "journalBegin" -> outbox.beginEdit(libraryId, owner);
                case "journalSave" -> { return outbox.saveJournal(libraryId, input, library, false); }
                case "journalDelete" -> {
                    Outbox.Item pending = outbox.find(libraryId, owner);
                    if (pending != null && (pending.status().equals("draft") || pending.status().equals("rejected")) &&
                            Outbox.Operation.decode(pending).action() == Outbox.Action.DELETE) {
                        if (!pending.op().equals(input.getString("revision"))) {
                            throw new Library.UserError("手记已变更，请重新打开后核对");
                        }
                        outbox.delete(libraryId, owner);
                        return new JSONObject();
                    }
                    input.put("document", new JSONObject().put("type", "doc"))
                            .put("tagIds", new org.json.JSONArray());
                    return outbox.saveJournal(libraryId, input, library, true);
                }
                case "journalUpload" -> { return outbox.upload(libraryId, input); }
                case "journalDiscard" -> outbox.discard(owner, input.getString("name"));
                default -> throw new Library.UserError("无法识别的手记操作");
            }
            return new JSONObject();
        }
        return switch (operation) {
            case "journalBegin" -> new JSONObject();
            case "journalSave" -> library.save(input, true);
            case "journalDelete" -> new Journal(library).remove(input);
            case "journalUpload" -> library.upload(input, true);
            case "journalDiscard" -> library.discard(input, true);
            default -> throw new Library.UserError("无法识别的手记操作");
        };
    }

}
