package com.chronicle.knowledge;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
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
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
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
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Library library;
    private WebView web;
    private ValueCallback<Uri[]> imagePicker;
    private boolean backingUp;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            library = Library.open(this);
        } catch (Exception error) {
            new AlertDialog.Builder(this).setMessage("无法初始化 Chronicle 资料库")
                    .setPositiveButton("关闭", (dialog, which) -> finish()).show();
            return;
        }
        web = new WebView(this);
        web.setOnApplyWindowInsetsListener((view, windowInsets) -> {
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
        setContentView(web);
        web.loadUrl(HOME);
    }

    private WebResourceResponse resource(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme()) ||
                !HOST.equals(uri.getEncodedAuthority())) return missing();
        String path = uri.getPath();
        if (path == null) return missing();
        try {
            switch (path) {
                case "/index.html": return asset("index.html", "text/html");
                case "/mobile.mjs": return asset("mobile.mjs", "text/javascript");
                case "/mobile.css": return asset("mobile.css", "text/css");
                case "/notes.css": return asset("notes.css", "text/css");
                default:
                    String[] parts = path.split("/");
                    if (parts.length == 6 && "api".equals(parts[1]) && "knowledge".equals(parts[2]) && "assets".equals(parts[4])) {
                        Library.Image image = library.image(parts[3], parts[5]);
                        if (image != null) return new WebResourceResponse(image.mime(), null, 200, "OK",
                                Map.of("Cache-Control", "no-store", "X-Content-Type-Options", "nosniff"),
                                new ByteArrayInputStream(image.bytes()));
                    }
            }
        } catch (Exception ignored) {
            return missing();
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
            try {
                JSONObject input = new JSONObject(payload);
                JSONObject value = switch (operation) {
                    case "list" -> library.list();
                    case "get" -> library.get(input.getString("id"));
                    case "tag" -> library.tag(input);
                    case "upload" -> library.upload(input);
                    case "discard" -> library.discard(input);
                    case "save" -> library.save(input);
                    case "delete" -> library.wipe(input);
                    case "backup" -> {
                        runOnUiThread(MainActivity.this::chooseBackup);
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

    private void chooseBackup() {
        if (backingUp) return;
        backingUp = true;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/vnd.sqlite3").putExtra(Intent.EXTRA_TITLE, "chronicle-backup.sqlite");
        try {
            startActivityForResult(intent, SAVE_BACKUP);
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
        if (request == SAVE_BACKUP) {
            if (uri == null) backingUp = false;
            else {
                Uri output = uri;
                io.execute(() -> backup(output));
            }
        }
    }

    private void backup(Uri uri) {
        boolean ok = false;
        File temp = null;
        try {
            temp = File.createTempFile("chronicle-snapshot-", ".sqlite", getCacheDir());
            library.snapshot(temp);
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
        if (library != null) io.execute(library::close);
        io.shutdown();
    }
}
