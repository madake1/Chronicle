package com.chronicle.knowledge;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

import java.util.UUID;

// Optional instrumentation, exclusively in the separate spaceqa package.
final class ListCheck {
    static JSONArray run(Context context) throws Exception {
        if (!LibraryCheck.isIsolatedQa(context)) throw new AssertionError("isolated QA package required");
        JSONArray report = new JSONArray();
        for (int count : new int[]{100, 1000, 10000}) {
            String file = "pages-" + UUID.randomUUID() + ".sqlite";
            try (Library library = Library.open(context, file)) {
                seed(library.getWritableDatabase(), count);
                if (count == 100) verifyOverlay(context, library);
                for (boolean journal : new boolean[]{false, true}) {
                    long start = System.nanoTime();
                    JSONObject listing = NoteList.window(library, null, null, journal, 0);
                    JSONArray rows = listing.getJSONArray("notes");
                    if (rows.length() != 40 || listing.getInt("total") != count) throw new AssertionError("missing metadata");
                    JSONArray ids = new JSONArray();
                    for (int i = 0; i < rows.length(); i++) {
                        JSONObject row = rows.getJSONObject(i);
                        if (row.has("text") || row.has("document") || row.has("assets")) throw new AssertionError("eager document");
                        if (i < 40) ids.put(row.getString("id"));
                    }
                    JSONObject input = new JSONObject().put("journal", journal).put("ids", ids);
                    JSONObject texts = NoteList.page(library, null, null, BridgeContract.parse("notePage", input.toString()));
                    int bytes = bytes(listing) + bytes(texts);
                    double ms = (System.nanoTime() - start) / 1e6;
                    if (texts.length() != 40 || texts.getString(ids.getString(0)).length() != 300) throw new AssertionError("page size");
                    JSONObject next = NoteList.window(library, null, null, journal, 40);
                    String nextId = next.getJSONArray("notes").getJSONObject(0).getString("id");
                    if (!nextId.endsWith("000040") || texts.has(nextId)) throw new AssertionError("boundary order");
                    ids.put(nextId);
                    try {
                        BridgeContract.parse("notePage", input.toString());
                        throw new AssertionError("oversize page accepted");
                    } catch (Library.UserError expected) {}
                    listing = journal ? new Journal(library).list() : library.list();
                    long before = System.nanoTime();
                    int oldBytes = bytes(legacy(library, journal, listing));
                    report.put(new JSONObject().put("journal", journal).put("size", count).put("bytes", bytes)
                            .put("ms", ms).put("oldBytes", oldBytes).put("oldMs", (System.nanoTime() - before) / 1e6));
                }
            } finally { context.deleteDatabase(file); }
        }
        return report;
    }

    private static void verifyOverlay(Context context, Library library) throws Exception {
        var directory = java.nio.file.Files.createTempDirectory(context.getCacheDir().toPath(), "pages-").toFile();
        Context isolated = new android.content.ContextWrapper(context) {
            @Override public java.io.File getNoBackupFilesDir() { return directory; }
        };
        String key = UUID.randomUUID().toString();
        try (Outbox queue = new Outbox(isolated)) {
            for (boolean journal : new boolean[]{false, true}) {
                String existing = "00000000-0000-4000-8000-000000000099";
                String added = UUID.randomUUID().toString();
                for (String id : new String[]{existing, added}) {
                    String owner = journal ? "journal:" + id : id;
                    boolean updating = id.equals(existing);
                    JSONObject input = !updating ? new JSONObject().put("revision", JSONObject.NULL) :
                            journal ? new Journal(library).get(id) : KnowledgeBridge.snapshot(library, id);
                    JSONObject text = new JSONObject().put("type", "text").put("text", "手机修改");
                    JSONObject paragraph = new JSONObject().put("type", "paragraph").put("content", new JSONArray().put(text));
                    input.put("id", owner).put("title", "手机").put("date", "2030-01-01").put("tagIds", new JSONArray())
                            .put("changes", new JSONArray().put("document"))
                            .put("document", new JSONObject().put("type", "doc").put("content", new JSONArray().put(paragraph)));
                    queue.beginEdit(key, owner);
                    if (journal) queue.saveJournal(key, input, library, false);
                    else if (updating) queue.saveKnowledge(key, input, library, false);
                    else queue.save(key, input, library);
                }
                var seen = new java.util.HashSet<String>();
                for (int offset : new int[]{0, 40, 80}) {
                    JSONObject page = NoteList.window(library, queue, key, journal, offset);
                    JSONArray rows = page.getJSONArray("notes");
                    if (offset == 0 && (page.getInt("total") != 101 || page.getInt("pendingNotes") != 2 ||
                            !rows.getJSONObject(0).has("queueStatus") || !rows.getJSONObject(1).has("queueStatus"))) {
                        throw new AssertionError("overlay precedence or total");
                    }
                    for (int i = 0; i < rows.length(); i++) {
                        JSONObject row = rows.getJSONObject(i);
                        if (!seen.add(row.getString("id")) || row.has("document") || row.has("text")) {
                            throw new AssertionError("duplicate or eager body");
                        }
                    }
                }
                if (seen.size() != 101 || !seen.contains(added) || !seen.contains(existing)) throw new AssertionError("missing row");
                JSONObject input = new JSONObject().put("journal", journal).put("ids", new JSONArray().put(existing).put(added));
                JSONObject body = NoteList.page(library, queue, key, input);
                if (!"手机修改".equals(body.getString(existing)) || !"手机修改".equals(body.getString(added))) {
                    throw new AssertionError("phone draft lost");
                }
                queue.delete(key, journal ? "journal:" + existing : existing);
                if (!NoteList.page(library, queue, key, input).getString(existing).startsWith("河岸")) {
                    throw new AssertionError("snapshot was not restored");
                }
            }
        } finally {
            SQLiteDatabase.deleteDatabase(new java.io.File(directory, "chronicle-outbox.sqlite"));
            directory.delete();
        }
    }

    private static int bytes(JSONObject result) {
        return result.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
    }

    // Reproduce the old full-text cost. Knowledge reuses tags from the metadata
    // run and therefore omits the original tag and catalog SQL from its timing.
    private static JSONObject legacy(Library library, boolean journal, JSONObject listing) throws Exception {
        var db = library.getReadableDatabase();
        var rows = listing.getJSONArray("notes");
        String sql = journal ? "SELECT id FROM journal ORDER BY date DESC,id" :
                "SELECT knowledge.id,metadata,body FROM knowledge JOIN documents ON documents.knowledge_id=knowledge.id " +
                "ORDER BY json_extract(metadata,'$.createdAt') DESC";
        try (var cursor = db.rawQuery(sql, null)) {
            int index = 0;
            while (cursor.moveToNext()) {
                JSONObject row = journal ? new Journal(library).get(cursor.getString(0)) :
                        new JSONObject(cursor.getString(1)).put("id", cursor.getString(0))
                                .put("tagIds", rows.getJSONObject(index).getJSONArray("tagIds"));
                StringBuilder text = new StringBuilder();
                Library.text(journal ? row.getJSONObject("document") : new JSONObject(cursor.getString(2)), text);
                row.remove("document");
                row.remove("assets");
                rows.put(index++, row.put("text", journal ? text.toString() : text.toString().trim()));
            }
        }
        return listing;
    }

    static void seed(SQLiteDatabase db, int count) throws Exception {
        db.beginTransaction();
        try {
            String revision = "a".repeat(64);
            String date = "2020-01-01T00:00:00.000Z";
            String tag = UUID.randomUUID().toString();
            db.execSQL("INSERT INTO tags VALUES (?,NULL,'读书')", new Object[]{tag});
            db.execSQL("INSERT INTO journal_tags VALUES (?,NULL,'读书')", new Object[]{tag});
            for (int i = 0; i < count; i++) {
                String id = String.format(java.util.Locale.ROOT, "00000000-0000-4000-8000-%012d", i);
                String title = "合成记录 " + i;
                String text = "河岸风景与地方志".repeat(i % 10 == 0 || i == count - 1 ? 200 : 1);
                if (i == count - 1) text += "深页孤证 ＰＡＮＡＭＡ";
                String body = "{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[" +
                        "{\"type\":\"text\",\"text\":\"" + text + "\",\"marks\":[{\"type\":\"bold\"}]}]}]}";
                db.execSQL("INSERT INTO knowledge VALUES (?,?)", new Object[]{id, new JSONObject().put("title", title)
                        .put("createdAt", date).put("updatedAt", date).toString()});
                db.execSQL("INSERT INTO documents(id,knowledge_id,revision,format_version,body) VALUES (?,?,?,2,?)",
                        new Object[]{"knowledge:" + id, id, revision, body});
                db.execSQL("INSERT INTO journal VALUES (?,?,?,?,?,?,?)", new Object[]{id, title, "2020-01-01", date, date, revision, body});
                if (i % 2 == 1) {
                    db.execSQL("INSERT INTO knowledge_tags VALUES (?,?,0)", new Object[]{id, tag});
                    db.execSQL("INSERT INTO journal_entry_tags VALUES (?,?,0)", new Object[]{id, tag});
                }
            }
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }
}
