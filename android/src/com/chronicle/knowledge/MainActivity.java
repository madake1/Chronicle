package com.chronicle.knowledge;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String HOME = "https://" + HOST + "/index.html";
    private static final int PICK_IMAGE = 1;
    private static final int SAVE_BACKUP = 2;
    private static final int OPEN_BACKUP = 3;
    private static final int SAVE_OUTBOX = 4;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private static final Object DATA_LOCK = new Object();
    private Library library;
    private LanSync lanSync;
    private Outbox outbox;
    private LanSync.Pending pendingSync;
    private volatile boolean syncBusy;
    private WebView web;
    private ValueCallback<Uri[]> imagePicker;
    private volatile boolean backingUp;
    private volatile boolean importing;
    private SnapshotImport pendingImport;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            lanSync = new LanSync(this);
            library = lanSync.openActive();
            outbox = new Outbox(this);
            if (lanSync.isReplica() && outbox.items(lanSync.libraryId()).stream()
                    .anyMatch(item -> item.status().equals("uploaded"))) {
                // A process exit can happen after the pointer was installed and before queue cleanup.
                // On failure, keep the queue and let the next manual sync retry reconciliation.
                try { lanSync.reconcileOutbox(library, outbox); } catch (Exception ignored) {}
            }
        } catch (Exception error) {
            new AlertDialog.Builder(this).setMessage("无法初始化 Chronicle 资料库")
                    .setPositiveButton("关闭", (dialog, which) -> finish()).show();
            return;
        }
        web = new WebView(this);
        FrameLayout viewport = new FrameLayout(this);
        viewport.addView(web, new FrameLayout.LayoutParams(-1, -1));
        viewport.setOnApplyWindowInsetsListener((view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            Insets keyboard = windowInsets.getInsets(WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            return WindowInsets.CONSUMED;
        });
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return resource(request);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("确定", (dialog, which) -> result.confirm())
                        .setNegativeButton("取消", (dialog, which) -> result.cancel())
                        .setOnCancelListener(dialog -> result.cancel()).show();
                return true;
            }

            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (imagePicker != null) imagePicker.onReceiveValue(null);
                imagePicker = callback;
                Intent picker = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("image/*").putExtra(Intent.EXTRA_MIME_TYPES,
                                new String[]{"image/png", "image/jpeg", "image/gif", "image/webp"});
                try {
                    startActivityForResult(picker, PICK_IMAGE);
                } catch (RuntimeException error) {
                    imagePicker = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "Chronicle");
        setContentView(viewport);
        web.loadUrl(HOME);
    }

    private WebResourceResponse resource(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme()) ||
                !HOST.equals(uri.getEncodedAuthority())) return missing();
        String path = uri.getPath();
        if (path == null) return missing();
        synchronized (DATA_LOCK) {
            try {
                switch (path) {
                    case "/index.html": return asset("index.html", "text/html");
                    case "/mobile.mjs": return asset("mobile.mjs", "text/javascript");
                    case "/mobile.css": return asset("mobile.css", "text/css");
                    case "/journal.css": return asset("journal.css", "text/css");
                    case "/knowledge.css": return asset("knowledge.css", "text/css");
                    case "/notes.css": return asset("notes.css", "text/css");
                    default:
                        String[] parts = path.split("/");
                        if (parts.length == 6 && "api".equals(parts[1]) && "assets".equals(parts[4])) {
                            Library.Image image = switch (parts[2]) {
                                case "knowledge" -> {
                                    Library.Image pending = lanSync.isReplica() ? outbox.image(lanSync.libraryId(), parts[3], parts[5]) : null;
                                    yield pending != null ? pending : library.image(parts[3], parts[5]);
                                }
                                case "journal" -> {
                                    Library.Image pending = lanSync.isReplica() ? outbox.image(lanSync.libraryId(),
                                            Library.journalOwner(parts[3]), parts[5]) : null;
                                    yield pending != null ? pending : library.journalImage(parts[3], parts[5]);
                                }
                                case "works" -> library.workImage(parts[3], parts[5]);
                                default -> null;
                            };
                            if (image != null) return new WebResourceResponse(image.mime(), null, 200, "OK",
                                    Map.of("Cache-Control", "no-store", "X-Content-Type-Options", "nosniff"),
                                    new ByteArrayInputStream(image.bytes()));
                        }
                }
            } catch (Exception ignored) {
                return missing();
            }
        }
        return missing();
    }

    private WebResourceResponse asset(String name, String mime) throws Exception {
        return new WebResourceResponse(mime, "UTF-8", getAssets().open(name));
    }

    private WebResourceResponse missing() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Map.of(),
                new ByteArrayInputStream(new byte[0]));
    }

    private final class Bridge {
        @JavascriptInterface public String request(String operation, String payload) {
            synchronized (DATA_LOCK) {
                try {
                    JSONObject input = new JSONObject(payload);
                    if (operation.startsWith("outbox") && (!lanSync.isReplica() || syncBusy || importing || backingUp)) {
                        throw new Library.UserError("待提交资料需要同步副本，且没有其他资料操作");
                    }
                    if (java.util.Set.of("save", "tag", "upload", "discard", "delete", "import").contains(operation)
                            && (syncBusy || lanSync.isReplica())) {
                        throw new Library.UserError("同步期间或同步副本上禁止编辑");
                    }
                    JSONObject value = switch (operation) {
                        case "list" -> listing();
                        case "listWorks" -> worksListing();
                        case "journalList" -> journalListing();
                        case "journalGet" -> {
                            String id = input.getString("id");
                            Outbox.Item pending = lanSync.isReplica() ?
                                    outbox.find(lanSync.libraryId(), Library.journalOwner(id)) : null;
                            yield pending == null ? new Journal(library).get(id) : outbox.view(pending);
                        }
                        case "journalBegin", "journalClose", "journalSave", "journalDelete",
                                "journalUpload", "journalDiscard", "journalTag", "journalClearTags" -> journalWrite(operation, input);
                        case "get" -> {
                            String id = input.getString("id");
                            Outbox.Item pending = lanSync.isReplica() ? outbox.find(lanSync.libraryId(), id) : null;
                            yield pending == null ? library.get(id) : outbox.view(pending);
                        }
                        case "workNote" -> library.workNote(input.getString("id"));
                        case "syncStatus" -> lanSync.status();
                        case "syncPair", "syncStart", "syncUpload" -> {
                            if (syncBusy || importing || backingUp) throw new Library.UserError("已有资料操作正在进行");
                            syncBusy = true;
                            io.execute(() -> syncAction(operation, input));
                            yield new JSONObject();
                        }
                        case "syncNext" -> pendingSync.snapshot.next(input.getString("after"));
                        case "syncCommit" -> {
                            if (pendingSync == null) throw new Library.UserError("没有可安装的同步快照");
                            try {
                                library = lanSync.commit(library, pendingSync);
                                lanSync.reconcileOutbox(library, outbox, true);
                            }
                            finally { clearSync(); }
                            yield lanSync.status();
                        }
                        case "syncCancel" -> {
                            clearSync();
                            yield lanSync.status();
                        }
                        case "import" -> {
                            library.requireEmpty();
                            runOnUiThread(MainActivity.this::chooseImport);
                            yield new JSONObject();
                        }
                        case "importNext" -> pendingImport.next(input.getString("after"));
                        case "importCommit" -> {
                            commitImport();
                            yield new JSONObject();
                        }
                        case "importCancel" -> {
                            discardImport();
                            yield new JSONObject();
                        }
                        case "tag" -> library.tag(input);
                        case "upload" -> library.upload(input);
                        case "discard" -> library.discard(input);
                        case "save" -> library.save(input);
                        case "delete" -> library.wipe(input);
                        case "outboxBegin" -> {
                            outbox.beginEdit(lanSync.libraryId(), input.getString("id"));
                            yield new JSONObject();
                        }
                        case "outboxClose" -> {
                            outbox.stopEdit();
                            yield new JSONObject();
                        }
                        case "outboxSave" -> outbox.save(lanSync.libraryId(), input);
                        case "outboxUpload" -> outbox.upload(lanSync.libraryId(), input);
                        case "outboxDiscard" -> {
                            outbox.discard(input.getString("id"), input.getString("name"));
                            yield new JSONObject();
                        }
                        case "outboxDelete" -> {
                            outbox.delete(lanSync.libraryId(), input.getString("id"));
                            yield new JSONObject();
                        }
                        case "backup", "outboxBackup" -> {
                            runOnUiThread(() -> chooseBackup(operation.equals("outboxBackup")));
                            yield new JSONObject();
                        }
                        default -> throw new Library.UserError("无法识别的操作");
                    };
                    return new JSONObject().put("ok", true).put("value", value).toString();
                } catch (Library.UserError error) {
                    return "{\"ok\":false,\"error\":" + JSONObject.quote(error.getMessage()) + "}";
                } catch (Exception error) {
                    return "{\"ok\":false,\"error\":\"无法读取或保存本地资料，请重试\"}";
                }
            }
        }
    }

    private JSONObject listing() throws Exception {
        JSONObject value = library.list();
        if (!lanSync.isReplica()) return value;
        var original = value.getJSONArray("notes");
        var notes = new org.json.JSONArray();
        var ids = new java.util.HashSet<String>();
        for (Outbox.Item pending : outbox.items(lanSync.libraryId())) {
            if (pending.id().startsWith("journal:") || pending.id().startsWith("journal-tag:")) continue;
            JSONObject row = outbox.view(pending);
            row.remove("document");
            row.remove("images");
            row.remove("assets");
            notes.put(row);
            ids.add(pending.id());
        }
        for (int i = 0; i < original.length(); i++) {
            JSONObject row = original.getJSONObject(i);
            if (!ids.contains(row.getString("id"))) notes.put(row);
        }
        return value.put("notes", notes);
    }

    private JSONObject worksListing() throws Exception {
        var pending = new org.json.JSONArray();
        int journalPending = 0;
        if (lanSync.isReplica()) {
            for (Outbox.Item item : outbox.items(lanSync.libraryId())) {
                if (item.id().startsWith("journal:") || item.id().startsWith("journal-tag:")) journalPending++;
                else pending.put(new JSONObject().put("queueStatus", item.status()));
            }
        }
        return new JSONObject().put("works", library.listWorks()).put("notes", pending).put("journalPending", journalPending);
    }

    private JSONObject journalListing() throws Exception {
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
            JSONObject op = new JSONObject(item.payload());
            String id = op.getString("knowledgeId");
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

    private JSONObject journalWrite(String operation, JSONObject input) throws Exception {
        if (syncBusy || importing || backingUp) throw new Library.UserError("已有资料操作正在进行");
        boolean replica = lanSync.isReplica();
        if (replica && library.getReadableDatabase().getVersion() < 4) {
            throw new Library.UserError("请先同步新版电脑资料库，再记录手记");
        }
        if (operation.equals("journalTag")) {
            if (replica) return outbox.queueTag(lanSync.libraryId(), input, journalListing().getJSONArray("tags"));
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
                case "journalSave" -> { return outbox.save(libraryId, input, library); }
                case "journalDelete" -> {
                    var status = input.optString("queueStatus");
                    if ((status.equals("draft") || status.equals("rejected")) && "journal-delete".equals(input.optString("kind"))) {
                        outbox.delete(libraryId, owner);
                        return new JSONObject();
                    }
                    input.put("deleted", true).put("document", new JSONObject().put("type", "doc"))
                            .put("tagIds", new org.json.JSONArray());
                    return outbox.save(libraryId, input, library);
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

    private void syncMessage(String name, String value) {
        runOnUiThread(() -> {
            if (!isDestroyed()) web.evaluateJavascript("window." + name + "?.(" + JSONObject.quote(value) + ")", null);
        });
    }

    private void syncAction(String operation, JSONObject input) {
        try {
            if ("syncPair".equals(operation)) {
                lanSync.pair(input);
                syncBusy = false;
                syncMessage("chronicleSyncResult", "paired");
                return;
            }
            boolean submit = "syncUpload".equals(operation);
            if (submit) {
                synchronized (DATA_LOCK) { lanSync.reconcileOutbox(library, outbox); }
            }
            LanSync.Pending next = lanSync.prepare(library, submit ? outbox : null,
                    progress -> syncMessage("chronicleSyncProgress", progress));
            synchronized (DATA_LOCK) { pendingSync = next; }
            if (next == null) {
                synchronized (DATA_LOCK) { lanSync.reconcileOutbox(library, outbox, true); }
                syncBusy = false;
            }
            syncMessage("chronicleSyncResult", next == null ? "unchanged" : "ready");
        } catch (Exception error) {
            syncBusy = false;
            String message = error instanceof Library.UserError ? error.getMessage() :
                    error instanceof javax.net.ssl.SSLException ? "服务器证书或地址校验失败，请在电脑上核对指纹" :
                    error instanceof java.net.SocketTimeoutException ? "连接电脑超时。请确认手机与电脑在同一家庭网络，然后重试。" :
                    error instanceof java.net.ConnectException || error instanceof java.net.NoRouteToHostException
                            ? "连不到电脑。请确认电脑端局域网同步服务已启动，然后重试。" :
                    "同步未完成，请核对网络、剩余空间或协议。原资料仍保留。";
            syncMessage("chronicleSyncError", message);
        }
    }

    private void clearSync() {
        if (pendingSync != null) pendingSync.close();
        pendingSync = null;
        syncBusy = false;
    }

    private void chooseImport() {
        if (importing || backingUp || syncBusy) return;
        importing = true;
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        try {
            startActivityForResult(picker, OPEN_BACKUP);
        } catch (RuntimeException error) {
            importResult(false);
        }
    }

    private void stageImport(Uri uri) {
        File temp = null;
        boolean ready = false;
        try {
            int version;
            Map<String, String> structure;
            synchronized (DATA_LOCK) {
                library.requireEmpty();
                version = library.getReadableDatabase().getVersion();
                structure = SnapshotImport.structure(library.getReadableDatabase());
            }
            File directory = getDatabasePath("chronicle.sqlite").getParentFile();
            temp = File.createTempFile("chronicle-import-", ".sqlite", directory);
            try (InputStream input = getContentResolver().openInputStream(uri);
                    FileOutputStream output = new FileOutputStream(temp)) {
                if (input == null) throw new IllegalStateException("无法读取快照");
                input.transferTo(output);
                output.getFD().sync();
            }
            SnapshotImport snapshot = new SnapshotImport(temp, version, structure);
            synchronized (DATA_LOCK) { pendingImport = snapshot; }
            ready = true;
        } catch (Exception ignored) {
            if (temp != null) SnapshotImport.discard(temp);
        }
        boolean validated = ready;
        runOnUiThread(() -> importResult(validated));
    }

    private void importResult(boolean ready) {
        if (!ready) importing = false;
        if (!isDestroyed()) web.evaluateJavascript("window.chronicleImportReady?.(" + ready + ")", null);
    }

    private void discardImport() {
        if (pendingImport != null) {
            pendingImport.close();
            SnapshotImport.discard(pendingImport.file);
            pendingImport = null;
        }
        runOnUiThread(() -> importing = false);
    }

    private void commitImport() throws Exception {
        if (pendingImport == null) throw new Library.UserError("快照已失效");
        File imported = pendingImport.file;
        File target = getDatabasePath("chronicle.sqlite");
        try {
            pendingImport.close();
            pendingImport = null;
            SnapshotImport.install(library, imported, target);
        } finally {
            discardImport();
            SnapshotImport.discard(imported);
        }
    }

    private void chooseBackup(boolean pending) {
        if (backingUp || importing || syncBusy) return;
        backingUp = true;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(pending ? "application/zip" : "application/vnd.sqlite3")
                .putExtra(Intent.EXTRA_TITLE, pending ? "chronicle-outbox.zip" : "chronicle-backup.sqlite");
        try {
            startActivityForResult(intent, pending ? SAVE_OUTBOX : SAVE_BACKUP);
        } catch (RuntimeException error) {
            backupResult(false);
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        Uri uri = result == RESULT_OK && data != null ? data.getData() : null;
        if (uri != null && !"content".equals(uri.getScheme())) uri = null;
        if (request == PICK_IMAGE && imagePicker != null) {
            ValueCallback<Uri[]> callback = imagePicker;
            imagePicker = null;
            callback.onReceiveValue(uri == null ? null : new Uri[]{uri});
        }
        if (request == SAVE_BACKUP || request == SAVE_OUTBOX) {
            if (uri == null) backingUp = false;
            else {
                Uri output = uri;
                io.execute(() -> backup(output, request == SAVE_OUTBOX));
            }
        }
        if (request == OPEN_BACKUP) {
            if (uri == null) importing = false;
            else {
                Uri input = uri;
                io.execute(() -> stageImport(input));
            }
        }
    }

    private void backup(Uri uri, boolean pending) {
        boolean ok = false;
        File temp = null;
        try {
            if (pending) {
                try (OutputStream output = getContentResolver().openOutputStream(uri, "wt")) {
                    if (output == null) throw new IllegalStateException("无法写入目标");
                    synchronized (DATA_LOCK) { outbox.export(output); }
                }
                ok = true;
                return;
            }
            temp = File.createTempFile("chronicle-snapshot-", ".sqlite", getCacheDir());
            synchronized (DATA_LOCK) {
                if (lanSync.isReplica()) lanSync.exportReplica(library, temp);
                else library.snapshot(temp);
            }
            try (InputStream input = Files.newInputStream(temp.toPath());
                    OutputStream output = getContentResolver().openOutputStream(uri, "wt")) {
                if (output == null) throw new IllegalStateException("无法写入目标");
                input.transferTo(output);
            }
            ok = true;
        } catch (Exception ignored) {
            // Return only operation status. Paths and personal contents stay on the device.
        } finally {
            if (temp != null) temp.delete();
            boolean saved = ok;
            runOnUiThread(() -> backupResult(saved));
        }
    }

    private void backupResult(boolean ok) {
        backingUp = false;
        if (!isDestroyed()) web.evaluateJavascript("window.chronicleBackupResult?.(" + ok + ")", null);
    }

    @Override public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("window.chronicleBack?.()", result -> {
            if (!"true".equals(result)) finish();
        });
    }

    @Override protected void onDestroy() {
        super.onDestroy();
        if (web != null) {
            web.removeJavascriptInterface("Chronicle");
            web.destroy();
        }
        if (library != null) io.execute(() -> {
            synchronized (DATA_LOCK) {
                discardImport();
                clearSync();
                library.close();
                if (outbox != null) outbox.close();
            }
        });
        io.shutdown();
    }
}
