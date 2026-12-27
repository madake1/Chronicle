package com.chronicle.knowledge;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Bundle;
import org.json.JSONArray;
import org.json.JSONObject;
import android.database.sqlite.SQLiteDatabase;
import java.io.File;
import java.io.IOException;
import java.util.UUID;

public final class LibraryCheck extends Instrumentation {
    private Bundle arguments;
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        this.arguments = arguments;
        start();
    }

    @Override public void onStart() {
        Bundle output = new Bundle();
        try {
            if (arguments != null && arguments.containsKey("pages")) {
                output.putString("stream", "\n" + ListCheck.run(getTargetContext()) + "\n");
            } else if (arguments != null && arguments.containsKey("webCase")) {
                new JournalWebCheck(this).verify(null, null);
                output.putString("stream", "\nChronicle real WebView contract checks passed\n");
            } else if (arguments != null && arguments.containsKey("lanCase")) {
                output.putString("stream", "\n" + verifyLan() + "\n");
            } else {
                verify();
                output.putString("stream", "\nChronicle native SQLite checks passed\n");
            }
            finish(Activity.RESULT_OK, output);
        } catch (Exception | AssertionError error) {
            output.putString("stream", "\nFAILED: " + error.getClass().getSimpleName() + " — " + error.getMessage() + "\n");
            finish(Activity.RESULT_CANCELED, output);
        }
    }

    static boolean isIsolatedQa(Context context) {
        return context.getPackageName().matches("com\\.chronicle\\.knowledge\\.spaceqa(\\.[a-z][a-z0-9]{0,24})?");
    }

    private static void check(boolean result, String step) {
        if (!result) throw new AssertionError(step);
    }

    private JSONObject verifyLan() throws Exception {
        Context target = getTargetContext();
        String key = arguments.getString("lab", "");
        check(key.matches("[a-f0-9]{16}"), "isolated LAN test lab name");
        File directory = new File(target.getCacheDir(), "chronicle-lan-qa-" + key);
        check(directory.isDirectory() || directory.mkdir(), "create isolated test directory");
        Context context = new ContextWrapper(target) {
            @Override public File getDatabasePath(String name) { return new File(directory, name); }
            @Override public File getNoBackupFilesDir() { return directory; }
            @Override public android.database.sqlite.SQLiteDatabase openOrCreateDatabase(String name, int flags,
                    android.database.sqlite.SQLiteDatabase.CursorFactory factory,
                    android.database.DatabaseErrorHandler handler) {
                return android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(getDatabasePath(name).getAbsolutePath(), factory, handler);
            }
        };
        String operation = arguments.getString("lanCase");
        if (operation.equals("pages-web")) {
            check(isIsolatedQa(context), "isolated package required");
            try (Library library = Library.open(context)) {
                ListCheck.seed(library.getWritableDatabase(), 1000);
            }
            new JournalWebCheck(this).run(key, null, "pages");
            return new JSONObject().put("case", operation).put("passed", true);
        }
        if (operation.startsWith("knowledge-") || operation.startsWith("works-")) return verifyCatalog(context, operation);
        if (operation.startsWith("journal-")) return verifyJournal(context, operation);
        if (operation.startsWith("outbox-")) return verifyOutbox(context, operation);
        if (operation.startsWith("space-")) return verifySpace(context, directory, operation);
        LanSync sync = new LanSync(context);
        if (operation.equals("pair") || operation.equals("bad-pin") || operation.equals("bad-code")) {
            JSONObject input = new JSONObject().put("address", arguments.getString("address"))
                    .put("port", Integer.parseInt(arguments.getString("port")))
                    .put("pin", arguments.getString("pin")).put("code", arguments.getString("code"));
            try {
                JSONObject status = sync.pair(input);
                check(operation.equals("pair"), "bad pairing accepted");
                return status.put("case", operation);
            } catch (javax.net.ssl.SSLException error) {
                check(operation.equals("bad-pin"), "unexpected TLS failure");
                return new JSONObject().put("case", operation).put("rejected", true);
            } catch (Library.UserError error) {
                check(operation.equals("bad-code") && error.getMessage().contains("403"), "unexpected pairing rejection");
                return new JSONObject().put("case", operation).put("rejected", true);
            }
        }
        try (Library old = sync.openActive()) {
            int count = old.list().getJSONArray("notes").length();
            if (operation.equals("local-protection")) {
                check(!sync.isReplica(), "protection test requires independent library");
                if (count == 0) {
                    JSONObject paragraph = new JSONObject().put("type", "paragraph").put("content", new JSONArray()
                            .put(new JSONObject().put("type", "text").put("text", "未同步的合成知识")));
                    old.save(new JSONObject().put("id", UUID.randomUUID()).put("revision", JSONObject.NULL)
                            .put("title", "合成本地资料").put("tagIds", new JSONArray())
                            .put("document", new JSONObject().put("type", "doc").put("content", new JSONArray().put(paragraph))));
                }
                try {
                    sync.prepare(old, ignored -> {});
                    throw new AssertionError("nonempty library accepted");
                } catch (Library.UserError error) {
                    check(error.getMessage().contains("已有内容"), "wrong nonempty rejection");
                    check(firstText(old)
                            .equals("未同步的合成知识"), "legacy content lost");
                    return new JSONObject().put("case", operation).put("rejected", true);
                }
            }
            if (operation.equals("local-replica-change")) {
                check(sync.isReplica(), "test requires an isolated synced replica");
                var state = new android.util.AtomicFile(new File(directory, "lan-sync.json"));
                var slot = new JSONObject(new String(state.readFully(), java.nio.charset.StandardCharsets.UTF_8)).getString("slot");
                check(slot.matches("chronicle-sync-[a-f0-9-]{36}\\.sqlite"), "expected synthetic replica name");
                File file = context.getDatabasePath(slot);
                byte[] original = java.nio.file.Files.readAllBytes(file.toPath());
                old.close();
                try {
                    try (var changed = android.database.sqlite.SQLiteDatabase.openDatabase(file.getAbsolutePath(), null,
                            android.database.sqlite.SQLiteDatabase.OPEN_READWRITE | android.database.sqlite.SQLiteDatabase.NO_LOCALIZED_COLLATORS)) {
                        changed.execSQL("UPDATE works SET metadata=json_set(metadata,'$.synopsis','合成外部改动') WHERE id='qa-work'");
                    }
                    try {
                        sync.prepare(old, ignored -> {});
                        throw new AssertionError("locally changed replica accepted");
                    } catch (Library.UserError error) {
                        check(error.getMessage().contains("本地变更"), "wrong locally changed replica rejection");
                        check(Library.scalar(old.getReadableDatabase(), "SELECT json_extract(metadata,'$.synopsis') FROM works WHERE id='qa-work'")
                                .equals("合成外部改动"), "local change was silently replaced");
                    }
                    return new JSONObject().put("case", operation).put("rejected", true);
                } finally {
                    old.close();
                    java.nio.file.Files.write(file.toPath(), original);
                }
            }
            if (operation.equals("offline")) return deviceContents(old, sync.status().put("case", operation));
            try (LanSync.Pending pending = sync.prepare(old, progress -> {
                if (operation.equals("connection-loss") && progress.equals("读取压缩结构")) pause("before-structure");
            })) {
                check(!operation.equals("revoked"), "revoked device accepted");
                if (pending == null) return deviceContents(old, sync.status().put("case", operation).put("unchanged", true));
                long staged = pending.snapshot.file.length();
                if (operation.equals("abort")) {
                    check(old.list().getJSONArray("notes").length() == count, "old library changed before commit");
                    return sync.status().put("case", operation).put("staged", staged);
                }
                if (operation.equals("force-stop")) pause("before-commit");
                check(!operation.equals("connection-loss"), "server was not stopped during transfer");
                try (Library active = sync.commit(old, pending)) {
                    return deviceContents(active, sync.status().put("case", operation).put("staged", staged));
                }
            } catch (Library.UserError error) {
                check(operation.equals("revoked") && error.getMessage().contains("401"), "unexpected sync rejection");
                return deviceContents(old, sync.status().put("case", operation).put("rejected", true));
            } catch (java.io.IOException error) {
                if (!operation.equals("connection-loss")) throw error;
                return deviceContents(old, sync.status().put("case", operation).put("rejected", true));
            }
        }
    }

    private JSONObject verifyCatalog(Context context, String operation) throws Exception {
        check(isIsolatedQa(context), "isolated QA package required");
        String id = arguments.getString("knowledgeId");
        if (operation.startsWith("knowledge-web-") || operation.startsWith("works-web-")) {
            new JournalWebCheck(this).run(arguments.getString("lab"), null, operation);
        }
        LanSync sync = new LanSync(context);
        String key = sync.libraryId();
        try (Outbox outbox = new Outbox(context); Library old = sync.openActive()) {
            if (operation.equals("knowledge-sync") || operation.equals("knowledge-fail")) {
                try (LanSync.Pending pending = sync.prepare(old, outbox, ignored -> {})) {
                    check(!operation.equals("knowledge-fail"), "expected injected transfer failure");
                    if (pending != null) {
                        try (Library next = sync.commit(old, pending)) {
                            sync.reconcileOutbox(next, outbox, true);
                        }
                    } else sync.reconcileOutbox(old, outbox, true);
                } catch (IOException | Library.UserError e) {
                    if (!operation.equals("knowledge-fail")) throw e;
                    sync.reconcileOutbox(old, outbox);
                }
            }
            if (operation.equals("knowledge-tags")) {
                JSONObject empty = KnowledgeBridge.snapshot(old, id).put("changes", new JSONArray().put("document"))
                        .put("document", new JSONObject().put("type", "doc"));
                outbox.beginEdit(key, id);
                try {
                    outbox.saveKnowledge(key, empty, old, false);
                    throw new AssertionError("blank knowledge body accepted");
                } catch (Library.UserError expected) {
                    check(expected.getMessage().contains("请填写知识正文") && outbox.find(key, id) == null, "blank edit left a draft");
                } finally { outbox.stopEdit(); }
                String tag = arguments.getString("tag"), parent = arguments.getString("parent");
                for (boolean deleting : new boolean[]{false, true}) {
                    JSONObject listing = Outbox.projectTags(old.list(), outbox.items(key), "knowledge-tag:");
                    outbox.queueTag(key, new JSONObject().put("id", tag).put("parentId", parent)
                            .put("name", "Moved").put("deleted", deleting),
                            listing.getJSONArray("tags"), listing.getJSONArray("notes"), null);
                }
            }
            Outbox.Item item = outbox.find(key, id);
            JSONObject result = new JSONObject().put("status", item == null ? "cleared" : item.status())
                    .put("queued", outbox.items(key).size());
            if (item != null && item.receipt() != null) result.put("receipt", new JSONObject(item.receipt()));
            return result;
        }
    }

    private JSONObject verifyJournal(Context context, String operation) throws Exception {
        check(isIsolatedQa(context), "isolated journal QA package required");
        LanSync sync = new LanSync(context);
        String libraryId = sync.libraryId(), id = arguments.getString("knowledgeId");
        String owner = Library.journalOwner(id);
        try (Outbox outbox = new Outbox(context); Library old = sync.openActive()) {
            Journal journal = new Journal(old);
            if (operation.equals("journal-review-deleted")) {
                JournalBridge bridge = new JournalBridge(old, outbox, sync);
                JSONObject input = new JSONObject().put("id", id);
                Outbox.Item before = outbox.find(libraryId, owner);
                try {
                    bridge.review(input);
                    throw new AssertionError("deleted desktop entry was reviewable");
                } catch (Library.UserError expected) {}
                check(bridge.get(input).getString("title").equals("Edited offline") &&
                        before.hash().equals(outbox.find(libraryId, owner).hash()), "deleted desktop entry preserves phone draft");
            }
            if (operation.equals("journal-web-confirm")) {
                JSONObject snapshot = journal.get(id);
                JSONArray ids = snapshot.getJSONArray("tagIds");
                if (ids.length() > 0) {
                    outbox.queueTag(libraryId, new JSONObject().put("id", ids.getString(0))
                            .put("name", "Pending phone name"), journal.tags());
                }
                new JournalWebCheck(this).verify(arguments.getString("lab"),
                        ids.length() == 0 ? "无标签" : "Synthetic journal tag / Desktop child");
                Outbox.Item saved = outbox.find(libraryId, owner);
                check(snapshot.getString("revision").equals(Outbox.Operation.decode(saved).expectedRevision()),
                        "confirmed revision must match preview");
            }
            if (operation.equals("journal-create")) {
                JSONObject tag = outbox.queueTag(libraryId, new JSONObject().put("id", JSONObject.NULL)
                        .put("name", "Synthetic journal tag").put("parentId", JSONObject.NULL), journal.list().getJSONArray("tags"));
                outbox.beginEdit(libraryId, owner);
                JSONObject image = outbox.upload(libraryId, new JSONObject().put("id", owner)
                        .put("mime", "image/png").put("data", arguments.getString("newImage")));
                JSONObject document = new JSONObject().put("type", "doc").put("content", new JSONArray()
                        .put(new JSONObject().put("type", "paragraph").put("content", new JSONArray()
                                .put(new JSONObject().put("type", "image").put("attrs", image)))));
                outbox.saveJournal(libraryId, new JSONObject().put("id", owner).put("revision", JSONObject.NULL)
                        .put("date", "1988-02-29").put("title", "").put("tagIds", new JSONArray().put(tag.getString("id")))
                        .put("document", document), old, false);
            }
            if (operation.equals("journal-edit") || operation.equals("journal-delete") || operation.equals("journal-confirm")) {
                boolean deleting = operation.equals("journal-delete");
                JSONObject entry = journal.get(id).put("id", owner).put("title", "Edited offline");
                Outbox.Item previous = outbox.find(libraryId, owner);
                if (deleting) {
                    entry.put("document", new JSONObject().put("type", "doc")).put("tagIds", new JSONArray());
                } else outbox.beginEdit(libraryId, owner);
                if (operation.equals("journal-confirm")) {
                    JSONObject reviewed = new JournalBridge(old, outbox, sync).review(new JSONObject().put("id", id));
                    check(reviewed.getString("title").equals("Desktop revision"), "user sees the desktop revision");
                    entry.put("revision", previous.op());
                    try {
                        outbox.saveJournal(libraryId, entry, old, false);
                        throw new AssertionError("unconfirmed revision accepted");
                    } catch (Library.UserError expected) {}
                    entry.put("confirmedRevision", "0".repeat(64));
                    try {
                        outbox.saveJournal(libraryId, entry, old, false);
                        throw new AssertionError("unseen revision accepted");
                    } catch (Library.UserError expected) {}
                    check(outbox.find(libraryId, owner).hash().equals(previous.hash()), "failed review keeps the original draft");
                    entry.put("confirmedRevision", reviewed.getString("revision"));
                }
                outbox.saveJournal(libraryId, entry, old, deleting);
            }
            if (operation.equals("journal-undo-delete")) {
                Outbox.Item pending = outbox.find(libraryId, owner);
                new JournalBridge(old, outbox, sync).write("journalDelete", new JSONObject().put("id", id)
                        .put("revision", pending.op()));
            }
            if (operation.equals("journal-drop-receipt")) {
                try {
                    sync.upload(outbox, ignored -> {});
                    throw new AssertionError("lost receipt was not injected");
                } catch (IOException | Library.UserError expected) {}
            }
            if (operation.equals("journal-download-failure")) {
                sync.upload(outbox, ignored -> {});
                try (LanSync.Pending pending = sync.prepare(old, ignored -> {})) {
                    throw new AssertionError("injected snapshot failure was not observed");
                } catch (IOException | Library.UserError expected) {}
                sync.reconcileOutbox(old, outbox);
                check(outbox.find(libraryId, owner).status().equals("uploaded"), "uninstalled journal operation remains queued");
            }
            if (operation.equals("journal-sync")) {
                try (LanSync.Pending pending = sync.prepare(old, outbox, ignored -> {})) {
                    if (pending != null) {
                        try (Library next = sync.commit(old, pending)) {
                            sync.reconcileOutbox(next, outbox, true);
                            return journalState(next, outbox, libraryId, id);
                        }
                    }
                    sync.reconcileOutbox(old, outbox, true);
                }
            }
            return journalState(old, outbox, libraryId, id);
        }
    }

    private JSONObject journalState(Library library, Outbox outbox, String libraryId, String id) throws Exception {
        JSONObject result = new JSONObject();
        Outbox.Item pending = outbox.find(libraryId, Library.journalOwner(id));
        result.put("status", pending == null ? "cleared" : pending.status());
        if (pending != null && pending.receipt() != null) result.put("receipt", new JSONObject(pending.receipt()));
        if (Library.scalar(library.getReadableDatabase(), "SELECT id FROM journal WHERE id=?", id) != null) {
            JSONObject entry = new Journal(library).get(id);
            JSONObject assets = entry.getJSONObject("assets");
            if (assets.length() > 0) {
                check(library.journalImage(id, assets.keys().next()).bytes().length > 0, "synced journal image is readable");
            }
            result.put("entry", entry);
        }
        return result;
    }

    private JSONObject verifyOutbox(Context context, String operation) throws Exception {
        check(isIsolatedQa(context), "isolated outbox QA package required");
        LanSync sync = new LanSync(context);
        String library = sync.libraryId();
        try (Outbox outbox = new Outbox(context); Library old = sync.openActive()) {
            String id = arguments.getString("knowledgeId");
            String tag = arguments.getString("tag");
            if (operation.equals("outbox-save") || operation.equals("outbox-fix") || operation.equals("outbox-delete-test")) {
                outbox.beginEdit(library, id);
                JSONArray body = new JSONArray().put(new JSONObject().put("type", "text").put("text", "Synthetic offline note"));
                for (String key : new String[]{"fixtureImage", "newImage"}) {
                    String data = arguments.getString(key);
                    if (data != null) {
                        JSONObject asset = outbox.upload(library, new JSONObject().put("id", id)
                                .put("mime", "image/png").put("data", data)).put("src", JSONObject.NULL);
                        body.put(new JSONObject().put("type", "image").put("attrs", asset));
                    }
                }
                JSONObject document = new JSONObject().put("type", "doc").put("content", new JSONArray()
                        .put(new JSONObject().put("type", "paragraph").put("content", body)));
                JSONObject draft = new JSONObject().put("id", id).put("title", "Synthetic outbox")
                        .put("tagIds", tag == null ? new JSONArray() : new JSONArray().put(tag)).put("document", document);
                outbox.save(library, draft, old);
                if (operation.equals("outbox-delete-test")) {
                    String first = outbox.find(library, id).op();
                    outbox.beginEdit(library, id);
                    outbox.save(library, draft.put("title", "Synthetic revised outbox"), old);
                    check(!first.equals(outbox.find(library, id).op()), "local revision not saved");
                    outbox.delete(library, id);
                    check(outbox.find(library, id) == null, "local delete did not clear draft");
                    return new JSONObject().put("deleted", true);
                }
            }
            Outbox.Item before = outbox.find(library, id);
            if (operation.equals("outbox-lock")) {
                check(before != null && before.status().equals("unknown"), "operation is not frozen after restart");
                try {
                    outbox.beginEdit(library, id);
                    throw new AssertionError("frozen operation editable");
                } catch (Library.UserError expected) {}
                try {
                    outbox.delete(library, id);
                    throw new AssertionError("frozen operation deletable");
                } catch (Library.UserError expected) {}
            }
            if (operation.equals("outbox-upload")) {
                sync.upload(outbox, ignored -> {});
            }
            if (operation.equals("outbox-expect-upload-error")) {
                try {
                    sync.upload(outbox, ignored -> {});
                    throw new AssertionError("injected upload failure not observed");
                } catch (IOException | Library.UserError expected) {}
            }
            if (operation.equals("outbox-download-failure")) {
                sync.upload(outbox, ignored -> {});
                try (LanSync.Pending pending = sync.prepare(old, ignored -> {})) {
                    throw new AssertionError("injected download failure not observed");
                } catch (IOException | Library.UserError expected) {}
                check(Library.scalar(old.getReadableDatabase(), "SELECT id FROM knowledge WHERE id=?", id) == null,
                        "failed download replaced old replica");
            }
            if (operation.equals("outbox-refresh")) {
                try (LanSync.Pending pending = sync.prepare(old, ignored -> {})) {
                    check(pending != null, "expected changed snapshot after upload");
                    try (Library next = sync.commit(old, pending)) {
                        check("ok".equals(Library.scalar(next.getReadableDatabase(), "PRAGMA integrity_check")), "new replica integrity");
                        check(Library.scalar(next.getReadableDatabase(), "PRAGMA foreign_key_check") == null, "new replica foreign keys");
                        sync.reconcileOutbox(next, outbox);
                        check(outbox.find(library, id) == null, "installed operation not reconciled");
                        check(next.get(id).getString("title").equals("Synthetic outbox"), "replica did not contain uploaded knowledge");
                    }
                }
            }
            Outbox.Item after = outbox.find(library, id);
            JSONObject result = new JSONObject().put("id", id).put("status", after == null ? "cleared" : after.status());
            if (after != null) {
                result.put("op", after.op()).put("hash", after.hash());
                if (after.receipt() != null) result.put("receipt", new JSONObject(after.receipt()));
                if (operation.equals("outbox-save")) {
                    JSONObject view = outbox.view(after);
                    result.put("images", view.getJSONObject("assets").length());
                    if (view.getJSONObject("assets").length() > 0) {
                        String name = view.getJSONObject("assets").keys().next();
                        check(outbox.image(library, id, name).bytes().length > 0, "offline image not readable");
                    }
                    var export = new java.io.ByteArrayOutputStream();
                    outbox.export(export);
                    try (var zip = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(export.toByteArray()))) {
                        int assets = 0;
                        boolean original = false;
                        java.util.zip.ZipEntry entry;
                        while ((entry = zip.getNextEntry()) != null) {
                            if (entry.getName().equals("operations/" + after.op() + ".json")) {
                                JSONObject exported = new JSONObject(new String(zip.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8));
                                check(after.payload().equals(exported.getString("payload")), "export changed frozen payload");
                                original = true;
                            }
                            if (entry.getName().startsWith("images/")) assets++;
                        }
                        check(original && assets >= view.getJSONObject("assets").length(), "outbox export incomplete");
                    }
                }
            }
            return result;
        }
    }

    private JSONObject verifySpace(Context context, File directory, String operation) throws Exception {
        check(isIsolatedQa(context), "isolated space QA package required");
        JSONArray samples = new JSONArray();
        String oldSlot = slot(directory);
        JSONObject oldState = storedState(directory);
        String oldDigest = oldState.optString("digest");
        LanSync sync = new LanSync(context, new LanSync.SpaceProbe() {
            @Override public long available(File path) {
                return operation.equals("space-preflight") ? 1 : path.getUsableSpace();
            }
            @Override public void observe(String phase, File staging, SQLiteDatabase database) throws IOException {
                try {
                    samples.put(spaceSample(directory, phase, oldSlot, staging));
                } catch (Exception error) {
                    throw new IOException(error);
                }
                if (phase.equals("staging-open") && operation.equals("space-sqlite-full")) {
                    database.setMaximumSize(1024 * 1024);
                }
                if (phase.equals("write-pointer") && operation.equals("space-pointer-full")) {
                    throw new IOException("injected ENOSPC during pointer write");
                }
            }
        });
        if (operation.equals("space-pair")) {
            return sync.pair(new JSONObject().put("address", arguments.getString("address"))
                    .put("port", Integer.parseInt(arguments.getString("port")))
                    .put("pin", arguments.getString("pin")).put("code", arguments.getString("code")))
                    .put("case", operation);
        }
        boolean success = operation.equals("space-sync");
        JSONObject report = new JSONObject().put("case", operation).put("samples", samples);
        try (Library old = sync.openActive()) {
            samples.put(spaceSample(directory, "entry", oldSlot, null));
            String previousContent = old.list().getJSONArray("notes").optJSONObject(0) == null ? "" :
                    firstText(old);
            try (LanSync.Pending pending = sync.prepare(old, ignored -> {})) {
                check(pending != null, "expected changed snapshot");
                samples.put(spaceSample(directory, "before-switch", oldSlot, pending.snapshot.file));
                try (Library next = sync.commit(old, pending)) {
                    check(success, "expected injected failure");
                    samples.put(spaceSample(directory, "after-switch", slot(directory), null));
                    check(!oldDigest.equals(storedState(directory).optString("digest")), "snapshot revision did not advance");
                    return deviceContents(next, sync.status()).put("space", report);
                }
            } catch (Library.UserError error) {
                check(operation.equals("space-preflight") && error.getMessage().contains("可用 1 字节")
                        || operation.equals("space-sqlite-full") && error.getMessage().contains("无法写入暂存资料库"),
                        "unexpected disk rejection: " + error.getMessage());
            } catch (IOException error) {
                check(operation.equals("space-pointer-full") && error.getMessage().contains("injected ENOSPC"),
                        "unexpected storage failure: " + error.getMessage());
            }
            check(slot(directory).equals(oldSlot), "old pointer changed after failure");
            check(storedState(directory).toString().equals(oldState.toString()), "old persistent state changed");
            check(!new File(directory, "lan-sync.json.new").exists(), "pointer temp leaked");
            samples.put(spaceSample(directory, "after-failure", oldSlot, null));
            check(samples.getJSONObject(samples.length() - 1).getJSONObject("retained").getLong("main") == 0,
                    "failed candidate leaked");
            LanSync reopened = new LanSync(context);
            try (Library active = reopened.openActive()) {
                check(firstText(active).equals(previousContent),
                        "old content changed after failure");
                return deviceContents(active, reopened.status()).put("space", report);
            }
        }
    }

    private static JSONObject storedState(File directory) throws Exception {
        File file = new File(directory, "lan-sync.json");
        return file.exists() ? new JSONObject(new String(new android.util.AtomicFile(file).readFully(),
                java.nio.charset.StandardCharsets.UTF_8)) : new JSONObject();
    }

    private static String slot(File directory) throws Exception {
        return storedState(directory).optString("slot", "chronicle.sqlite");
    }

    private static JSONObject spaceSample(File directory, String phase, String active, File staging) throws Exception {
        File[] retained = directory.listFiles(file -> file.getName().matches("chronicle-sync-[a-f0-9-]{36}\\.sqlite")
                && !file.getName().equals(active) && !file.equals(staging));
        check(retained != null, "list isolated SQLite files");
        return new JSONObject().put("phase", phase).put("staging", sizes(staging == null ? new File[0] : new File[]{staging}))
                .put("active", sizes(new File[]{new File(directory, active)})).put("retained", sizes(retained))
                .put("legacy", sizes(active.equals("chronicle.sqlite") ? new File[0] : new File[]{new File(directory, "chronicle.sqlite")}));
    }

    private static JSONObject sizes(File[] files) throws Exception {
        JSONObject sizes = new JSONObject();
        String[] suffixes = {"", "-wal", "-shm", "-journal"};
        String[] names = {"main", "wal", "shm", "journal"};
        for (int i = 0; i < suffixes.length; i++) {
            long bytes = 0;
            for (File file : files) bytes += new File(file + suffixes[i]).length();
            sizes.put(names[i], bytes);
        }
        return sizes;
    }

    private void pause(String point) {
        Bundle message = new Bundle();
        message.putString("stream", "\nChronicle QA paused " + point + "\n");
        sendStatus(1, message);
        android.os.SystemClock.sleep(12_000);
    }

    private JSONObject deviceContents(Library library, JSONObject result) throws Exception {
        JSONObject listing = library.list();
        var db = library.getReadableDatabase();
        long images = android.database.DatabaseUtils.longForQuery(db, "SELECT count(*) FROM images", null);
        long articles = android.database.DatabaseUtils.longForQuery(db, "SELECT count(*) FROM article_blocks WHERE kind='knowledge'", null);
        check("ok".equals(Library.scalar(db, "PRAGMA integrity_check")), "device SQLite integrity");
        check(Library.scalar(db, "PRAGMA foreign_key_check") == null, "device SQLite foreign keys");
        if (result.optBoolean("readonly")) {
            check(listing.getJSONArray("works").length() == 11, "work list");
            check(listing.getJSONArray("works").getJSONObject(0).getJSONArray("segments")
                    .getJSONObject(0).getInt("start") == -2, "dated cross-era annotation");
            check(listing.getJSONArray("notes").getJSONObject(0).getJSONArray("annotations")
                    .getJSONObject(0).getInt("start") == 0, "knowledge time annotation");
            check(listing.getJSONArray("tags").getJSONObject(0).has("parentId"), "tag hierarchy");
            check(listing.getJSONArray("relations").length() == 1, "work and knowledge relationship");
            check(library.workNote("qa-work").getJSONObject("document").getString("type").equals("doc"), "work note document");
            String image = Library.scalar(db, "SELECT name FROM document_images WHERE document_id='work-note:qa-work'");
            check(image != null && library.workImage("qa-work", image).bytes().length > 0, "work image read");
            check(articles == 1, "topic knowledge reference");
            try {
                library.getWritableDatabase();
                throw new AssertionError("replica database is writable");
            } catch (IllegalStateException expected) {}
        }
        return result.put("works", listing.getJSONArray("works").length()).put("notes", listing.getJSONArray("notes").length())
                .put("tags", listing.getJSONArray("tags").length()).put("images", images).put("references", articles)
                .put("body", listing.getJSONArray("notes").length() == 0 ? "" : firstText(library));
    }

    private void verify() throws Exception {
        Context context = getTargetContext();
        check(BridgeContract.parse("journalTag", "{\"id\":\"\",\"name\":\"兼容\"}").isNull("id"),
                "legacy empty tag id maps to null");
        check(BridgeContract.parse("journalTag", "{\"id\":null,\"name\":\"新标签\"}").isNull("id"),
                "new Android tag contract uses null");
        try {
            BridgeContract.parse("journalTag", "{\"id\":\"not-an-id\",\"name\":\"bad\"}");
            throw new AssertionError("invalid tag ID accepted");
        } catch (Library.UserError expected) {}
        try (var stream = getContext().getAssets().open("bridge-contract-vectors.json")) {
            JSONArray vectors = new JSONArray(new String(stream.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8));
            for (int i = 0; i < vectors.length(); i++) {
                JSONObject vector = vectors.getJSONObject(i);
                String method = vector.getString("method");
                JSONObject input = vector.getJSONObject("input").put("id", vector.get("id"))
                        .put("deleted", method.equals("DELETE"))
                        .put("action", switch (method) {
                            case "POST" -> "create";
                            case "PUT" -> "update";
                            default -> "delete";
                        });
                try {
                    JSONObject result = BridgeContract.parse("journalTag", input.toString());
                    check(!vector.optBoolean("invalid") && result.get("id").equals(vector.get("nativeId")),
                            "tag bridge vector " + i);
                } catch (Library.UserError error) {
                    check(vector.optBoolean("invalid"), "valid tag vector rejected " + i);
                }
            }
        }
        String database = "chronicle-test-" + UUID.randomUUID() + ".sqlite";
        try {
            verifyLibrary(context, database);
        } finally {
            context.deleteDatabase(database);
        }
    }

    private void verifySharedQueue(Context context, Library replica, String png) throws Exception {
        File directory = java.nio.file.Files.createTempDirectory(context.getCacheDir().toPath(), "image-queue-").toFile();
        Context isolated = new ContextWrapper(context) {
            @Override public File getNoBackupFilesDir() { return directory; }
        };
        String library = UUID.randomUUID().toString();
        String a = UUID.randomUUID().toString(), b = UUID.randomUUID().toString();
        String hash = null;
        try (Outbox queue = new Outbox(isolated)) {
            for (String id : new String[]{a, b}) {
                queue.beginEdit(library, id);
                JSONObject asset = queue.upload(library, new JSONObject().put("id", id).put("mime", "image/png").put("data", png));
                hash = asset.getString("attachmentId");
                JSONObject embed = new JSONObject().put("type", "image").put("attrs", asset);
                JSONObject paragraph = new JSONObject().put("type", "paragraph").put("content", new JSONArray().put(embed));
                JSONObject body = new JSONObject().put("type", "doc").put("content", new JSONArray().put(paragraph));
                JSONObject draft = new JSONObject().put("id", id).put("title", "QA").put("tagIds", new JSONArray()).put("document", body);
                queue.save(library, draft, replica);
                queue.beginEdit(library, id);
                queue.save(library, draft.put("title", "Revised"), replica);
            }
            Outbox.Item item = queue.find(library, b);
            queue.freeze(library, item);
            queue.delete(library, a);
            check(queue.bytes(hash) != null, "unknown operation protects shared queue image");
            queue.record(library, item, new JSONObject().put("opId", item.op()).put("knowledgeId", b)
                    .put("libraryId", library).put("hash", item.hash()).put("status", "rejected"));
            queue.delete(library, b);
            check(queue.bytes(hash) == null, "last queued reference removed");
        } finally {
            SQLiteDatabase.deleteDatabase(new File(directory, "chronicle-outbox.sqlite"));
            directory.delete();
        }
    }

    private String firstText(Library library) throws Exception {
        JSONObject first = library.list().getJSONArray("notes").getJSONObject(0);
        check(!first.has("text") && !first.has("document"), "metadata only");
        String id = first.getString("id");
        return NoteList.page(library, null, null, new JSONObject().put("journal", false)
                .put("ids", new JSONArray().put(id))).getString(id);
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
            verifySharedQueue(context, library, png);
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
            JSONObject waiting = library.upload(new JSONObject().put("id", id).put("mime", "image/png").put("data", png));
            revision = library.save(update).getString("revision");
            var dbForImages = library.getReadableDatabase();
            check(Library.scalar(dbForImages, "SELECT image_id FROM draft_images WHERE name=?", waiting.getString("name")) != null,
                    "save preserves another draft");
            library.discard(waiting.put("id", id));
            check(library.image(id, name) != null, "draft discard preserves committed image");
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
            check(firstText(library).equals("移动端合成正文"), "search text");
            Journal journal = new Journal(library);
            String journalTag = journal.changeTag(new JSONObject().put("name", "合成一级")
                    .put("parentId", JSONObject.NULL)).getString("id");
            check(!journalTag.equals(parent), "separate tag namespaces");
            check(library.journalImage(id, name) == null, "knowledge image excluded from journal");
            JSONObject journalImage = library.upload(new JSONObject().put("id", id).put("mime", "image/png").put("data", png), true);
            embed.put("attrs", journalImage);
            library.save(new JSONObject().put("id", id).put("title", "").put("date", "1976-05-04")
                    .put("revision", JSONObject.NULL).put("tagIds", new JSONArray().put(journalTag)).put("document", body), true);
            check(journal.get(id).getString("date").equals("1976-05-04"), "manual journal date");
            check(library.journalImage(id, journalImage.getString("name")) != null, "journal image is readable");
            File file = File.createTempFile("chronicle-test-", ".sqlite", context.getDatabasePath(database).getParentFile());
            try {
                library.snapshot(file);
                check(file.length() > 0, "committed snapshot");
                int version = library.getReadableDatabase().getVersion();
                var structure = SnapshotImport.structure(library.getReadableDatabase());
                try (SnapshotImport pending = new SnapshotImport(file, version, structure)) {
                    check(pending.next("").getString("id").equals("knowledge:" + id), "snapshot document");
                    check(pending.next("knowledge:" + id).getString("id").equals("~journal:" + id), "snapshot journal document");
                    check(pending.next("~journal:" + id).getBoolean("done"), "snapshot cursor completion");
                }
                try {
                    SnapshotImport.install(library, file, context.getDatabasePath(database));
                    throw new AssertionError("nonempty database overwritten");
                } catch (Library.UserError expected) {}
                try (Library target = Library.open(context, targetName)) {
                    SnapshotImport.install(target, file, context.getDatabasePath(targetName));
                    check(target.get(id).getString("revision").equals(revision), "empty import preserves revision");
                    check(target.image(id, name) != null, "empty import preserves image");
                    JSONObject entry = new Journal(target).get(id);
                    check(entry.getString("date").equals("1976-05-04"), "empty import preserves journal date");
                    check(target.journalImage(id, entry.getJSONObject("assets").keys().next()) != null, "empty import preserves journal image");
                }
                java.nio.file.Files.write(file.toPath(), "corrupt".getBytes(java.nio.charset.StandardCharsets.UTF_8));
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
            JSONObject upload = new JSONObject().put("id", id).put("mime", "image/png")
                    .put("data", android.util.Base64.encodeToString(reopened.image(id, name).bytes(), android.util.Base64.NO_WRAP));
            JSONObject noteDraft = reopened.upload(upload).put("id", id);
            JSONObject journalDraft = reopened.upload(upload, true).put("id", id);
            reopened.wipe(KnowledgeBridge.snapshot(reopened, id).put("revision", revision));
            check(reopened.list().getJSONArray("notes").length() == 0, "note deleted");
            check(reopened.image(id, name) == null, "attachment authorization removed");
            Journal journal = new Journal(reopened);
            JSONObject entry = journal.get(id);
            check(reopened.journalImage(id, entry.getJSONObject("assets").keys().next()) != null, "knowledge delete preserves journal image");
            journal.remove(entry);
            check(reopened.image(id, noteDraft.getString("name")) != null, "note delete preserves draft");
            reopened.discard(noteDraft);
            check(reopened.journalImage(id, journalDraft.getString("name")) != null, "journal delete preserves draft");
            reopened.discard(journalDraft, true);
            check(Library.scalar(reopened.getReadableDatabase(), "SELECT id FROM images LIMIT 1") == null, "last image collected");
            check(journal.list().getJSONArray("notes").length() == 0, "journal deleted");
        }
    }
}
