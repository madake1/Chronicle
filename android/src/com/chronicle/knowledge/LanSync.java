package com.chronicle.knowledge;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteFullException;
import android.os.SystemClock;
import android.util.AtomicFile;
import org.json.JSONArray;
import org.json.JSONObject;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.X509TrustManager;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Iterator;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.zip.GZIPInputStream;

final class LanSync {
    private static final String SHA = "[a-f0-9]{64}";
    private static final String SLOT = "chronicle-sync-[a-f0-9-]{36}\\.sqlite";
    private final Context context;
    private final AtomicFile stateFile;
    private final JSONObject spec;
    private final SpaceProbe space;
    private volatile JSONObject state;

    LanSync(Context context) throws Exception {
        this(context, new SpaceProbe() {});
    }

    interface SpaceProbe {
        default long available(File directory) { return directory.getUsableSpace(); }
        default void observe(String phase, File staging, SQLiteDatabase db) throws IOException {}
    }

    LanSync(Context context, SpaceProbe space) throws Exception {
        this.context = context;
        this.space = space;
        stateFile = new AtomicFile(new File(context.getNoBackupFilesDir(), "lan-sync.json"));
        File base = stateFile.getBaseFile();
        state = base.exists() || new File(base + ".bak").exists()
                ? new JSONObject(new String(stateFile.readFully(), StandardCharsets.UTF_8)) : new JSONObject();
        try (InputStream input = context.getAssets().open("sync-spec.json")) {
            spec = new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
        }
    }

    private void persist(JSONObject next) throws Exception {
        byte[] bytes = next.toString().getBytes(StandardCharsets.UTF_8);
        FileOutputStream output = stateFile.startWrite();
        try {
            if (next.has("slot") && !next.getString("slot").equals(state.optString("slot"))) {
                space.observe("write-pointer", context.getDatabasePath(next.getString("slot")), null);
            }
            output.write(bytes);
            stateFile.finishWrite(output);
        } catch (Exception error) {
            stateFile.failWrite(output);
            throw error;
        }
        if (!java.util.Arrays.equals(bytes, stateFile.readFully())) throw new IOException("同步状态未能持久化");
        state = next;
    }

    private JSONObject update() throws Exception { return new JSONObject(state.toString()); }
    boolean isReplica() { return state.has("slot"); }
    String libraryId() { return state.optString("library"); }

    Library openActive() throws Exception {
        if (!isReplica()) return Library.open(context);
        String slot = state.getString("slot");
        if (!slot.matches(SLOT)) throw new IOException("同步副本状态无效");
        return Library.openReplica(context, slot);
    }

    JSONObject status() throws Exception {
        return new JSONObject().put("paired", state.has("token")).put("readonly", isReplica())
                .put("last", state.optLong("last")).put("download", state.optLong("download"))
                .put("upload", state.optLong("upload")).put("milliseconds", state.optLong("milliseconds"));
    }

    private static boolean privateAddress(String ip) {
        String[] parts = ip.split("\\.", -1);
        if (parts.length != 4) return false;
        int[] values = new int[4];
        for (int i = 0; i < 4; i++) {
            if (!parts[i].matches("0|[1-9][0-9]{0,2}")) return false;
            values[i] = Integer.parseInt(parts[i]);
            if (values[i] > 255) return false;
        }
        return values[0] == 10 || values[0] == 192 && values[1] == 168 ||
                values[0] == 172 && values[1] >= 16 && values[1] <= 31;
    }

    JSONObject pair(JSONObject input) throws Exception {
        String address = input.getString("address").trim();
        int port = input.getInt("port");
        String pin = input.getString("pin").replace(":", "").trim().toLowerCase(java.util.Locale.ROOT);
        String code = input.getString("code").trim();
        if (!privateAddress(address) || port < 1024 || port > 65535 || !pin.matches(SHA) || !code.matches("[0-9]{8}")) {
            throw new Library.UserError("请核对家庭局域网 IPv4、端口、证书指纹和八位配对码");
        }
        Http remote = new Http(address, port, pin, null);
        JSONObject pair = remote.json("POST", "/v1/pair",
                new JSONObject().put("protocol", spec.getInt("protocol")).put("code", code));
        String library = pair.getString("library"), token = pair.getString("token");
        if (pair.getInt("protocol") != spec.getInt("protocol") || !token.matches(SHA) ||
                !library.matches("[a-f0-9-]{36}") || isReplica() && !library.equals(state.getString("library"))) {
            throw new Library.UserError("服务器版本不兼容或属于另一资料库");
        }
        persist(update().put("address", address).put("port", port).put("pin", pin).put("library", library).put("token", token));
        return status();
    }

    private void verifyCurrent(Library current) throws Exception {
        if (!isReplica()) {
            current.requireEmpty();
            return;
        }
        File file = context.getDatabasePath(state.getString("slot"));
        if (new File(file + "-journal").exists() || new File(file + "-wal").length() != 0 ||
                !state.getString("fileHash").equals(fileHash(file))) {
            throw new Library.UserError("手机副本已在本地变更，已阻止替换。请保留资料并检查备份。");
        }
    }

    static final class Pending implements AutoCloseable {
        final String name;
        final String digest;
        final SnapshotImport snapshot;
        final Http remote;
        final long begin;
        boolean installed;
        boolean open = true;
        Pending(String name, String digest, SnapshotImport snapshot, Http remote, long begin) {
            this.name = name;
            this.digest = digest;
            this.snapshot = snapshot;
            this.remote = remote;
            this.begin = begin;
        }
        void closeSnapshot() {
            if (open) {
                snapshot.close();
                open = false;
            }
        }
        @Override public void close() {
            closeSnapshot();
            if (!installed) SnapshotImport.discard(snapshot.file);
        }
    }

    Pending prepare(Library current, Consumer<String> progress) throws Exception {
        return prepare(current, null, progress);
    }

    Pending prepare(Library current, Outbox outbox, Consumer<String> progress) throws Exception {
        verifyCurrent(current);
        String active = state.optString("slot");
        File directory = context.getDatabasePath("chronicle.sqlite").getParentFile();
        long begin = SystemClock.elapsedRealtime();
        Http remote = connected();
        if (outbox != null) upload(outbox, progress, remote);
        String known = state.optString("digest", null);
        JSONObject answer = remote.json("POST", "/v1/snapshot", new JSONObject()
                .put("library", state.getString("library")).put("protocol", spec.getInt("protocol"))
                .put("current", known == null ? JSONObject.NULL : known));
        String digest = answer.getString("digest");
        if (!digest.matches(SHA) || answer.getInt("protocol") != spec.getInt("protocol") ||
                !state.getString("library").equals(answer.getString("library"))) throw new IOException("响应库身份或协议不匹配");
        if (answer.optBoolean("unchanged")) {
            if (!digest.equals(known)) throw new IOException("未变化响应不一致");
            persist(metrics(update(), remote, begin));
            return null;
        }
        String session = answer.getString("session");
        if (!session.matches(SHA)) throw new IOException("无效快照会话");
        String path = "/v1/snapshot/" + session;
        try {
            progress.accept("读取压缩结构");
            int limit = spec.getInt("structureBytes");
            int expected = answer.getInt("size");
            if (expected < 1 || expected > limit) throw new IOException("结构超过限制");
            byte[] zipped = remote.request("GET", path + "/structure", null, limit + 65536, "application/gzip");
            byte[] raw;
            try (InputStream input = new GZIPInputStream(new ByteArrayInputStream(zipped))) {
                raw = bounded(input, expected, ignored -> {});
            }
            if (raw.length != expected || !digest.equals(hash(raw))) throw new IOException("结构校验失败");
            JSONObject structure = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            if (structure.getInt("protocol") != spec.getInt("protocol") || structure.getInt("schema") != spec.getInt("schema")) {
                throw new IOException("结构版本不兼容");
            }
            JSONObject rows = structure.getJSONObject("tables");
            space.observe("before-prune", null, null);
            File[] abandoned = directory.listFiles(file -> file.getName().matches(SLOT) && !file.getName().equals(active));
            if (abandoned != null) for (File file : abandoned) SnapshotImport.discard(file);
            checkStagingSpace(directory, expected, rows.getJSONArray("images"));
            return stage(current, rows, digest, remote, path, progress, begin);
        } catch (SQLiteFullException error) {
            throw new Library.UserError("手机存储空间不足，无法写入暂存资料库。请释放空间后重试。");
        } finally {
            try { remote.json("DELETE", path, null); } catch (Exception ignored) {}
        }
    }

    private void checkStagingSpace(File directory, int structureBytes, JSONArray images) throws Exception {
        long payload = structureBytes;
        for (int i = 0; i < images.length(); i++) {
            int size = images.getJSONArray(i).getInt(2);
            if (size < 1 || size > spec.getInt("imageBytes")) throw new IOException("无效图片大小");
            payload += size;
        }
        // Checkpoint can briefly hold both database pages and WAL frames.
        long required = 2 * payload + 4L * 1024 * 1024;
        long available = space.available(directory);
        if (available < required) {
            throw new Library.UserError("手机存储空间不足：暂存估计需要 " + required
                    + " 字节，可用 " + available + " 字节。请释放空间后重试。");
        }
    }

    private Pending stage(Library current, JSONObject rows, String digest, Http remote, String path,
            Consumer<String> progress, long begin) throws Exception {
        JSONObject tables = spec.getJSONObject("tables");
        if (rows.length() != tables.length()) throw new IOException("结构表不完整");
        String name = "chronicle-sync-" + UUID.randomUUID() + ".sqlite";
        File file = context.getDatabasePath(name);
        boolean complete = false;
        java.util.Map<String, String> expectedStructure;
        try {
            try (Library staging = Library.open(context, name)) {
                SQLiteDatabase db = staging.getWritableDatabase();
                db.beginTransaction();
                try {
                    space.observe("staging-open", file, db);
                    db.execSQL("PRAGMA defer_foreign_keys=ON");
                    db.execSQL("DELETE FROM library");
                    for (Iterator<String> order = tables.keys(); order.hasNext();) {
                        String table = order.next();
                        JSONArray data = rows.getJSONArray(table);
                        JSONArray columns = tables.getJSONArray(table);
                        for (int i = 0; i < data.length(); i++) {
                            JSONArray row = data.getJSONArray(i);
                            if (row.length() != columns.length()) throw new IOException("无效结构行");
                            if ("images".equals(table)) {
                                progress.accept("校验图片 " + (i + 1) + "/" + data.length());
                                addImage(db, isReplica() ? current.getReadableDatabase() : null, remote, path, row);
                                continue;
                            }
                            ContentValues values = new ContentValues();
                            for (int j = 0; j < columns.length(); j++) {
                                String column = columns.getString(j);
                                Object value = row.get(j);
                                if (value == JSONObject.NULL) values.putNull(column);
                                else if (value instanceof String text) values.put(column, text);
                                else if (value instanceof Integer || value instanceof Long) values.put(column, ((Number)value).longValue());
                                else throw new IOException("无效字段类型");
                            }
                            db.insertOrThrow(table, null, values);
                        }
                    }
                    space.observe("before-transaction-end", file, db);
                    db.setTransactionSuccessful();
                } catch (Exception | Error failure) {
                    // SQLITE_FULL may already have rolled back the native transaction.
                    try { db.endTransaction(); } catch (RuntimeException rollback) { failure.addSuppressed(rollback); }
                    throw failure;
                }
                db.endTransaction();
                space.observe("after-transaction-end", file, db);
                expectedStructure = SnapshotImport.structure(db);
                staging.checkpointAndClose();
            }
            SnapshotImport.removeEmptySidecars(file);
            space.observe("after-checkpoint", file, null);
            try (SQLiteDatabase normalizer = SQLiteDatabase.openDatabase(file.getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.NO_LOCALIZED_COLLATORS, ignored -> {})) {
                if (!"delete".equals(Library.scalar(normalizer, "PRAGMA journal_mode=DELETE"))) throw new IOException("临时库仍有 WAL");
            }
            SnapshotImport.removeEmptySidecars(file);
            SnapshotImport check = new SnapshotImport(file, spec.getInt("schema"), expectedStructure);
            complete = true;
            return new Pending(name, digest, check, remote, begin);
        } finally {
            if (!complete) SnapshotImport.discard(file);
        }
    }

    private void addImage(SQLiteDatabase target, SQLiteDatabase existing, Http remote, String path, JSONArray row) throws Exception {
        String id = row.getString(0), mime = row.getString(1);
        int size = row.getInt(2);
        if (!id.matches(SHA) || size < 1 || size > spec.getInt("imageBytes") ||
                !java.util.Set.of("image/png", "image/jpeg", "image/gif", "image/webp").contains(mime)) {
            throw new IOException("无效图片清单");
        }
        byte[] bytes = existing == null ? null : localImage(existing, id, size, mime);
        if (bytes == null || !id.equals(hash(bytes))) bytes = remote.request("GET", path + "/image/" + id, null, size, mime);
        if (bytes.length != size || !id.equals(hash(bytes))) throw new IOException("图片摘要不匹配");
        target.execSQL("INSERT INTO images VALUES (?,?,?)", new Object[]{id,mime,bytes});
    }

    private static byte[] localImage(SQLiteDatabase existing, String id, int size, String mime) {
        if (!Integer.toString(size).equals(Library.scalar(existing, "SELECT length(bytes) FROM images WHERE id=? AND mime=?", id, mime))) return null;
        byte[] bytes = new byte[size];
        for (int offset = 0; offset < size;) {
            int count = Math.min(size - offset, 512 * 1024);
            try (Cursor cursor = existing.rawQuery("SELECT substr(bytes,?,?) FROM images WHERE id=?",
                    new String[]{Integer.toString(offset + 1), Integer.toString(count), id})) {
                if (!cursor.moveToFirst()) return null;
                byte[] chunk = cursor.getBlob(0);
                if (chunk.length != count) return null;
                System.arraycopy(chunk, 0, bytes, offset, count);
            }
            offset += count;
        }
        return bytes;
    }

    Library commit(Library current, Pending pending) throws Exception {
        verifyCurrent(current);
        Library candidate = Library.openReplica(context, pending.name);
        candidate.close();
        String previous = state.optString("slot");
        pending.closeSnapshot();
        SnapshotImport.removeEmptySidecars(pending.snapshot.file);
        try (var channel = java.nio.channels.FileChannel.open(pending.snapshot.file.toPath(),
                java.nio.file.StandardOpenOption.WRITE)) {
            channel.force(true);
        }
        if (isReplica()) {
            current.close();
            SnapshotImport.removeEmptySidecars(context.getDatabasePath(previous));
        } else {
            current.closeForImport();
        }
        String fileHash = fileHash(pending.snapshot.file);
        JSONObject next = metrics(update(), pending.remote, pending.begin).put("slot", pending.name)
                .put("fileHash", fileHash).put("digest", pending.digest);
        persist(next);
        pending.installed = true;
        return candidate;
    }

    void exportReplica(Library current, File target) throws Exception {
        verifyCurrent(current);
        Files.copy(context.getDatabasePath(state.getString("slot")).toPath(), target.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    }

    void reconcileOutbox(Library current, Outbox outbox) throws Exception {
        reconcileOutbox(current, outbox, false);
    }

    void reconcileOutbox(Library current, Outbox outbox, boolean checkedSnapshot) throws Exception {
        if (isReplica()) {
            verifyCurrent(current);
            outbox.reconcile(libraryId(), current, checkedSnapshot);
        }
    }

    void upload(Outbox outbox, Consumer<String> progress) throws Exception {
        if (!isReplica() || !state.has("token")) return;
        upload(outbox, progress, connected());
    }

    private Http connected() throws Exception {
        if (!state.has("token")) throw new Library.UserError("请先完成局域网配对");
        return new Http(state.getString("address"), state.getInt("port"), state.getString("pin"), state.getString("token"));
    }

    private void upload(Outbox outbox, Consumer<String> progress, Http remote) throws Exception {
        if (!isReplica()) return;
        String library = libraryId();
        String base = "/v2/create-operations/";
        java.util.List<Outbox.Item> items = outbox.items(library);
        if (items.stream().noneMatch(item -> item.status().equals("draft") || item.status().equals("unknown"))) return;
        JSONObject capability = remote.json("GET", base + "capabilities", null);
        if (capability.getInt("version") != 1) throw new IOException("上传协议不兼容");
        if (capability.getBoolean("paused")) throw new Library.UserError("电脑从备份恢复后暂停写同步，待提交资料已保留");
        for (Outbox.Item item : items) {
            if (item.status().equals("uploaded") || item.status().equals("rejected")) continue;
            Outbox.Operation operation = Outbox.Operation.decode(item);
            if ((operation.entity() == Outbox.Entity.KNOWLEDGE_TAG ||
                    operation.entity() == Outbox.Entity.KNOWLEDGE && operation.action() != Outbox.Action.CREATE)
                    && !capability.optBoolean("knowledgeCrud")) {
                throw new Library.UserError("请先升级电脑端以同步知识修改和标签，手机原稿已保留");
            }
            if (operation.entity() == Outbox.Entity.WORK && !capability.optBoolean("workCrud")) {
                throw new Library.UserError("请先升级电脑端以同步作品，手机原稿已保留");
            }
            progress.accept("提交离线资料");
            String path = base + item.op();
            JSONObject receipt = null;
            if (item.status().equals("unknown")) receipt = remote.json("GET", path, null).optJSONObject("receipt");
            if (receipt == null) {
                outbox.freeze(library, item);
                JSONObject envelope = new JSONObject().put("payload", item.payload()).put("hash", item.hash());
                JSONObject prepared = remote.json("POST", base + "prepare", envelope);
                receipt = prepared.optJSONObject("receipt");
                if (receipt == null) {
                    String session = prepared.getString("session");
                    JSONArray manifest = Outbox.Operation.decode(item).images();
                    var expected = new java.util.HashSet<String>();
                    for (int i = 0; i < manifest.length(); i++) expected.add(manifest.getJSONObject(i).getString("hash"));
                    JSONArray missing = prepared.getJSONArray("missing");
                    if (!session.matches(SHA) || missing.length() > expected.size()) throw new IOException("附件会话无效");
                    for (int i = 0; i < missing.length(); i++) {
                        String hash = missing.getString(i);
                        if (!expected.remove(hash)) throw new IOException("服务器请求了未授权的附件");
                        Library.Image image = outbox.bytes(hash);
                        if (image == null) throw new IOException("待提交附件缺失");
                        progress.accept("上传缺失图片 " + (i + 1) + "/" + missing.length());
                        remote.request("PUT", path + "/images/" + hash, image.bytes(), image.mime(), session,
                                8192, "application/json");
                    }
                    receipt = remote.json("POST", path + "/commit", envelope.put("session", session)).getJSONObject("receipt");
                }
            }
            outbox.record(library, item, receipt);
        }
    }

    private static JSONObject metrics(JSONObject next, Http remote, long begin) throws Exception {
        return next.put("last", System.currentTimeMillis()).put("upload", remote.upload).put("download", remote.download)
                .put("milliseconds", SystemClock.elapsedRealtime() - begin);
    }

    private static String fileHash(File path) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = Files.newInputStream(path.toPath())) {
            byte[] buffer = new byte[65536];
            for (int n; (n = input.read(buffer)) != -1;) digest.update(buffer, 0, n);
        }
        return Library.hex(digest.digest());
    }

    static String hash(byte[] data) throws Exception {
        return Library.hex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    private static byte[] bounded(InputStream stream, int limit, java.util.function.IntConsumer meter) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[16384];
        for (int n; (n = stream.read(buffer)) != -1;) {
            meter.accept(n);
            if (n > limit - output.size()) throw new IOException("响应超过限制");
            output.write(buffer, 0, n);
        }
        return output.toByteArray();
    }

    private final class Http {
        final String address, token;
        final int port;
        final SSLContext tls;
        long upload, download;
        Http(String address, int port, String pin, String token) throws Exception {
            this.address = address;
            this.port = port;
            this.token = token;
            tls = SSLContext.getInstance("TLS");
            tls.init(null, new X509TrustManager[]{new X509TrustManager() {
                @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                @Override public void checkClientTrusted(X509Certificate[] chain, String method) throws CertificateException {
                    throw new CertificateException("client certificate not supported");
                }
                @Override public void checkServerTrusted(X509Certificate[] chain, String method) throws CertificateException {
                    try {
                        if (chain.length != 1 || !pin.equals(hash(chain[0].getEncoded()))) throw new CertificateException("服务器证书指纹不匹配");
                        chain[0].checkValidity();
                        chain[0].verify(chain[0].getPublicKey());
                    } catch (Exception error) { throw new CertificateException(error); }
                }
            }}, null);
        }

        JSONObject json(String method, String path, JSONObject data) throws Exception {
            return new JSONObject(new String(request(method, path, data, 8192, "application/json"), StandardCharsets.UTF_8));
        }

        byte[] request(String method, String path, JSONObject data, int limit, String type) throws Exception {
            return request(method, path, data == null ? null : data.toString().getBytes(StandardCharsets.UTF_8),
                    "application/json", null, limit, type);
        }

        byte[] request(String method, String path, byte[] bytes, String mime, String session, int limit, String type) throws Exception {
            HttpsURLConnection connection = (HttpsURLConnection)new URL("https", address, port, path)
                    .openConnection(java.net.Proxy.NO_PROXY);
            try {
                connection.setSSLSocketFactory(tls.getSocketFactory());
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(7000);
                connection.setReadTimeout(12000);
                connection.setRequestMethod(method);
                connection.setRequestProperty("Accept-Encoding", "identity");
                connection.setRequestProperty("X-Chronicle-Protocol", spec.getString("protocol"));
                if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
                if (session != null) connection.setRequestProperty("X-Chronicle-Upload", session);
                if (bytes != null) {
                    connection.setDoOutput(true);
                    connection.setFixedLengthStreamingMode(bytes.length);
                    connection.setRequestProperty("Content-Type", mime);
                    try (var output = connection.getOutputStream()) { output.write(bytes); upload += bytes.length; }
                }
                int code = connection.getResponseCode();
                if (code == 423) throw new Library.UserError("电脑从备份恢复后暂停写同步，待提交资料已保留");
                if (code == 404 && path.startsWith("/v2/")) throw new Library.UserError("电脑尚未启用离线上传，待提交资料已保留");
                if (code != 200 || !type.equals(connection.getContentType())) {
                    throw new Library.UserError("服务器拒绝请求或会话过期（" + code + "）");
                }
                if (connection.getContentLengthLong() > limit) throw new IOException("响应超过限制");
                try (InputStream input = connection.getInputStream()) { return bounded(input, limit, n -> download += n); }
            } finally { connection.disconnect(); }
        }
    }
}
