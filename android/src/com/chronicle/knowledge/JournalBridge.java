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
        return Outbox.projectTags(listing.put("notes", notes), outbox.items(lanSync.libraryId()), "journal-tag:");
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
