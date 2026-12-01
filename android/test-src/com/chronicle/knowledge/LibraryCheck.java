package com.chronicle.knowledge;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.util.UUID;

public final class LibraryCheck extends Instrumentation {
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle output = new Bundle();
        try {
            verify();
            output.putString("stream", "\nChronicle native SQLite checks passed\n");
            finish(Activity.RESULT_OK, output);
        } catch (Exception | AssertionError error) {
            output.putString("stream", "\nFAILED: " + error.getClass().getSimpleName() + " — " + error.getMessage() + "\n");
            finish(Activity.RESULT_CANCELED, output);
        }
    }

    private static void check(boolean result, String step) {
        if (!result) throw new AssertionError(step);
    }

    private void verify() throws Exception {
        Context context = getTargetContext();
        String database = "chronicle-test-" + UUID.randomUUID() + ".sqlite";
        try {
            verifyLibrary(context, database);
        } finally {
            context.deleteDatabase(database);
        }
    }

    private void verifyLibrary(Context context, String database) throws Exception {
        String id = UUID.randomUUID().toString();
        String unrelated = UUID.randomUUID().toString();
        JSONObject update;
        String revision;
        String name;
        String targetName = database + ".import-target";
        try (Library library = Library.open(context, database)) {
            String parent = library.tag(new JSONObject().put("name", "合成一级").put("parentId", JSONObject.NULL)).getString("id");
            String child = library.tag(new JSONObject().put("name", "合成二级").put("parentId", parent)).getString("id");
            String png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=";
            JSONObject image = library.upload(new JSONObject().put("id", id).put("mime", "image/png").put("data", png));
            name = image.getString("name");
            check(image.getString("attachmentId").equals("c2d5e4dd4d7a2b3d05a71b56c87bdba788336d052dc79002b37113c1f26a6e9e"), "image hash");
            check(library.image(unrelated, name) == null, "cross-owner draft image");
            JSONObject text = new JSONObject().put("type", "text").put("text", "移动端合成正文");
            JSONObject embed = new JSONObject().put("type", "image").put("attrs", image);
            JSONObject paragraph = new JSONObject().put("type", "paragraph").put("content", new JSONArray().put(text).put(embed));
            JSONObject body = new JSONObject().put("type", "doc").put("content", new JSONArray().put(paragraph));
            update = new JSONObject().put("id", id).put("title", "合成知识").put("revision", JSONObject.NULL)
                    .put("tagIds", new JSONArray().put(child)).put("document", body);
            revision = library.save(update).getString("revision");
            try {
                library.save(update);
                throw new AssertionError("stale revision accepted");
            } catch (Library.UserError expected) {}
            update.put("revision", revision).put("tagIds", new JSONArray().put(unrelated));
            try {
                library.save(update);
                throw new AssertionError("invalid tag accepted");
            } catch (Library.UserError expected) {}
            check(library.get(id).getString("revision").equals(revision), "failed write rolled back");
            check(library.image(id, name) != null, "committed image is readable");
            check(library.list().getJSONArray("notes").getJSONObject(0).getString("text").equals("移动端合成正文"), "search text");
            File file = File.createTempFile("chronicle-test-", ".sqlite", context.getDatabasePath(database).getParentFile());
            try {
                library.snapshot(file);
                check(file.length() > 0, "committed snapshot");
                int version = library.getReadableDatabase().getVersion();
                var structure = SnapshotImport.structure(library.getReadableDatabase());
                try (SnapshotImport pending = new SnapshotImport(file, version, structure)) {
                    check(pending.next("").getString("id").equals("knowledge:" + id), "snapshot document");
                    check(pending.next("knowledge:" + id).getBoolean("done"), "snapshot cursor completion");
                }
                try {
                    SnapshotImport.install(library, file, context.getDatabasePath(database));
                    throw new AssertionError("nonempty database overwritten");
                } catch (Library.UserError expected) {}
                try (Library target = Library.open(context, targetName)) {
                    SnapshotImport.install(target, file, context.getDatabasePath(targetName));
                    check(target.get(id).getString("revision").equals(revision), "empty import preserves revision");
                    check(target.image(id, name) != null, "empty import preserves image");
                }
                java.nio.file.Files.writeString(file.toPath(), "corrupt");
                try {
                    new SnapshotImport(file, version, structure).close();
                    throw new AssertionError("corrupt import accepted");
                } catch (android.database.sqlite.SQLiteException expected) {}
            } finally {
                SnapshotImport.discard(file);
                context.deleteDatabase(targetName);
            }
        }
        try (Library reopened = Library.open(context, database)) {
            check(reopened.get(id).getString("revision").equals(revision), "reopen preserves revision");
            check(reopened.image(id, name) != null, "reopen preserves image");
            reopened.wipe(new JSONObject().put("id", id).put("revision", revision));
            check(reopened.list().getJSONArray("notes").length() == 0, "note deleted");
            check(reopened.image(id, name) == null, "attachment authorization removed");
        }
    }
}
