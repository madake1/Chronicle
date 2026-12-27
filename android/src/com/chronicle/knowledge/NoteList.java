package com.chronicle.knowledge;

import java.text.Normalizer;
import java.util.LinkedHashSet;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

// The WebView owns sort order and filters. Only a page's IDs cross back for
// excerpts. A search batch returns booleans for terms still missing from metadata.
final class NoteList {
    interface Consumer { void accept(String id, String body) throws Exception; }

    static JSONObject page(Library library, Outbox outbox, String key, JSONObject input) throws Exception {
        boolean journal = input.getBoolean("journal");
        JSONArray requested = input.getJSONArray("ids");
        JSONObject terms = input.optJSONObject("terms");
        var ids = new LinkedHashSet<String>();
        for (int i = 0; i < requested.length(); i++) ids.add(requested.getString(i));
        JSONObject result = new JSONObject();
        Consumer consume = (id, body) -> {
            StringBuilder plain = new StringBuilder();
            Library.text(new JSONObject(body), plain);
            String text = plain.toString();
            if (terms != null) {
                String normalized = Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.getDefault());
                JSONArray words = terms.getJSONArray(id);
                boolean match = true;
                for (int i = 0; i < words.length(); i++) {
                    if (!normalized.contains(words.getString(i))) { match = false; break; }
                }
                result.put(id, match);
            } else {
                String excerpt = text.trim().replaceAll("\\s+", " ");
                int end = Math.min(excerpt.length(), 300);
                if (end > 0 && Character.isHighSurrogate(excerpt.charAt(end - 1))) end--;
                result.put(id, excerpt.substring(0, end));
            }
        };
        if (key != null) outbox.bodies(key, journal, ids, consume);
        if (!ids.isEmpty()) {
            String sql = journal ? "SELECT id,body FROM journal WHERE id IN (SELECT value FROM json_each(?))" :
                    "SELECT knowledge_id,body FROM documents WHERE id IN (SELECT 'knowledge:' || value FROM json_each(?))";
            try (var rows = library.getReadableDatabase().rawQuery(sql, new String[]{new JSONArray(ids).toString()})) {
                while (rows.moveToNext()) consume.accept(rows.getString(0), rows.getString(1));
            }
        }
        return result;
    }

    // Overlay queued rows before LIMIT. Pending deletes remain visible until
    // acknowledged, including when their original has disappeared on desktop.
    static JSONObject window(Library library, Outbox outbox, String key, boolean journal, int offset) throws Exception {
        var db = library.getReadableDatabase();
        if (journal && db.getVersion() < 4) {
            return new JSONObject().put("notes", new JSONArray()).put("tags", new JSONArray()).put("upgradeRequired", true);
        }
        var pending = key == null ? new java.util.LinkedHashMap<String, JSONObject>() : outbox.summaries(key, journal);
        String overlay = new JSONObject(pending).toString();
        String table = journal ? "journal" : "knowledge";
        String date = journal ? "date" : "json_extract(metadata,'$.createdAt')";
        String order = journal ? "json_extract(value,'$.date')" : "coalesce(json_extract(value,'$.createdAt'),'')";
        String sql = "WITH queued AS (SELECT key AS id,value FROM json_each(?)) " +
                "SELECT id,0 AS priority," + date + " AS ordering FROM " + table +
                " WHERE id NOT IN (SELECT id FROM queued) UNION ALL SELECT id," + (journal ? "0" : "1") +
                "," + order + " FROM queued ORDER BY priority DESC,ordering DESC,id LIMIT 40 OFFSET ?";
        JSONArray ids = new JSONArray();
        try (var rows = db.rawQuery(sql, new String[]{overlay, Integer.toString(offset)})) {
            while (rows.moveToNext()) ids.put(rows.getString(0));
        }
        var byId = new java.util.HashMap<String, JSONObject>();
        String[] args = {ids.toString()};
        String page = " IN (SELECT value FROM json_each(?))";
        String metadata = journal ? "json_object('title',title,'date',date,'createdAt',created_at,'updatedAt',updated_at)" : "metadata";
        try (var rows = db.rawQuery("SELECT id," + metadata + " FROM " + table + " WHERE id" + page, args)) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                byId.put(id, new JSONObject(rows.getString(1)).put("id", id).put("tagIds", new JSONArray()));
            }
        }
        String links = journal ? "entry_id,tag_id FROM journal_entry_tags WHERE entry_id" :
                "knowledge_id,tag_id FROM knowledge_tags WHERE knowledge_id";
        try (var rows = db.rawQuery("SELECT " + links + page + " ORDER BY position", args)) {
            while (rows.moveToNext()) byId.get(rows.getString(0)).getJSONArray("tagIds").put(rows.getString(1));
        }
        byId.putAll(pending);
        JSONArray notes = new JSONArray();
        for (int i = 0; i < ids.length(); i++) notes.put(byId.get(ids.getString(i)));
        JSONArray tags = journal ? new Journal(library).tags() : library.knowledgeTags();
        JSONObject listing = !journal && offset == 0 ? library.catalog(notes, tags) :
                new JSONObject().put("notes", notes).put("tags", tags);
        if (key != null) {
            String prefix = journal ? "journal-tag:" : "knowledge-tag:";
            Outbox.projectTags(listing, outbox.projectionItems(key, prefix), prefix);
            if (!journal && offset == 0) WorkBridge.project(listing, outbox.projectionItems(key, "work:"));
        }
        if (offset != 0) return new JSONObject().put("notes", notes);
        long total = android.database.DatabaseUtils.longForQuery(db, "SELECT count(*) FROM " + table, null);
        if (!pending.isEmpty()) total += android.database.DatabaseUtils.longForQuery(db,
                "SELECT count(*) FROM json_each(?) WHERE key NOT IN (SELECT id FROM " + table + ")", new String[]{overlay});
        return listing.put("total", total).put("pendingNotes", pending.size());
    }

    static JSONObject merge(JSONObject listing, Outbox outbox, String key, boolean journal) throws Exception {
        var pending = outbox.summaries(key, journal);
        JSONArray notes = new JSONArray(pending.values());
        JSONArray originals = listing.getJSONArray("notes");
        for (int i = 0; i < originals.length(); i++) {
            JSONObject row = originals.getJSONObject(i);
            if (!pending.containsKey(row.getString("id"))) notes.put(row);
        }
        String prefix = journal ? "journal-tag:" : "knowledge-tag:";
        return Outbox.projectTags(listing.put("notes", notes), outbox.projectionItems(key, prefix), prefix);
    }
}
