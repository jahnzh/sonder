package no.pecori.sonder;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** The live session's Filesystem surface never opens bundled files or arbitrary URLs. */
@CapacitorPlugin(name = "Filesystem")
public final class BetaLiveFilesystemPlugin extends Plugin {
    private static final int MAX_BRIDGE_BYTES = 4 * 1024 * 1024;
    private static final Set<String> REQUEST_HEADERS = new HashSet<>(Arrays.asList(
            "authorization", "x-sonder-device-id", "x-sonder-user-id", "x-sonder-download"));
    private final ExecutorService transfers = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean closed = new AtomicBoolean(false);

    private File file(PluginCall call) throws Exception {
        if (!"DATA".equals(call.getString("directory"))) throw new IllegalArgumentException();
        String path = call.getString("path");
        if (!BetaLivePathPolicy.relativePath(path)) throw new IllegalArgumentException();
        File root = BetaApplication.liveFiles().getCanonicalFile();
        File current = root;
        for (String part : path.split("/")) {
            current = new File(current, part);
            if (Files.isSymbolicLink(current.toPath())) throw new IllegalArgumentException();
        }
        if (!BetaLivePathPolicy.insideSession(root, current.getAbsolutePath())) throw new IllegalArgumentException();
        return current;
    }

    private void fail(PluginCall call) { call.reject("Unavailable outside this private live session", "SONDER_LIVE_DENIED"); }
    private static JSObject uri(File file) { JSObject result = new JSObject(); result.put("uri", Uri.fromFile(file).toString()); return result; }

    @PluginMethod public void mkdir(PluginCall call) {
        try {
            File target = file(call);
            boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive"));
            if (!(recursive ? target.mkdirs() : target.mkdir())) throw new IllegalStateException();
            call.resolve();
        } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void stat(PluginCall call) {
        try {
            File target = file(call);
            if (!target.exists() || Files.isSymbolicLink(target.toPath())) throw new IllegalStateException();
            JSObject result = uri(target);
            result.put("type", target.isDirectory() ? "directory" : "file");
            result.put("size", target.length()); result.put("mtime", target.lastModified()); result.put("ctime", target.lastModified());
            call.resolve(result);
        } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void getUri(PluginCall call) {
        try { call.resolve(uri(file(call))); } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void deleteFile(PluginCall call) {
        try {
            File target = file(call);
            if (!target.isFile() || !target.delete()) throw new IllegalStateException();
            call.resolve();
        } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void writeFile(PluginCall call) {
        try {
            File target = file(call); String data = call.getString("data"); String encoding = call.getString("encoding");
            if (data == null || data.length() > MAX_BRIDGE_BYTES * 2) throw new IllegalArgumentException();
            byte[] bytes = encoding == null ? Base64.decode(data, Base64.DEFAULT) :
                    "utf8".equalsIgnoreCase(encoding) ? data.getBytes(StandardCharsets.UTF_8) : null;
            if (bytes == null || bytes.length > MAX_BRIDGE_BYTES) throw new IllegalArgumentException();
            File parent = target.getParentFile();
            if (!parent.isDirectory() && !(Boolean.TRUE.equals(call.getBoolean("recursive")) && parent.mkdirs())) throw new IllegalStateException();
            try (FileOutputStream output = new FileOutputStream(target, false)) { output.write(bytes); }
            call.resolve(uri(target));
        } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void readFile(PluginCall call) {
        try {
            File target = file(call); String encoding = call.getString("encoding");
            if (!target.isFile() || target.length() > MAX_BRIDGE_BYTES) throw new IllegalArgumentException();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            try (InputStream input = new FileInputStream(target)) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > MAX_BRIDGE_BYTES) throw new IllegalArgumentException();
                    output.write(buffer, 0, count);
                }
            }
            String data = encoding == null ? Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP) :
                    "utf8".equalsIgnoreCase(encoding) ? new String(output.toByteArray(), StandardCharsets.UTF_8) : null;
            if (data == null) throw new IllegalArgumentException();
            JSObject result = new JSObject(); result.put("data", data); call.resolve(result);
        } catch (Exception error) { fail(call); }
    }

    @PluginMethod public void downloadFile(PluginCall call) {
        try {
            File target = file(call);
            String original = call.getString("url"); String resource = BetaLivePathPolicy.apiResource(original);
            BetaLiveSessionConfig session = BetaLiveSessionConfig.read(getContext());
            if (resource == null || !BetaApplication.isIsolated(session) || closed.get()) throw new IllegalArgumentException();
            JSObject headers = call.getObject("headers", new JSObject());
            transfers.execute(() -> download(call, target, original, resource, session, headers));
        } catch (Exception error) { fail(call); }
    }

    private void download(PluginCall call, File target, String original, String resource,
                          BetaLiveSessionConfig session, JSObject headers) {
        HttpURLConnection connection = null; File temporary = null;
        try {
            File parent = target.getParentFile();
            if (!parent.isDirectory() && !(Boolean.TRUE.equals(call.getBoolean("recursive")) && parent.mkdirs())) throw new IllegalStateException();
            if (!BetaLivePathPolicy.insideSession(BetaApplication.liveFiles(), target.getAbsolutePath())
                    || Files.isSymbolicLink(target.toPath())) throw new IllegalStateException();
            URL url = new URL("http://127.0.0.1:" + session.relayPort + resource);
            connection = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
            connection.setInstanceFollowRedirects(false); connection.setConnectTimeout(3000); connection.setReadTimeout(10000);
            connection.setRequestProperty("X-Sonder-Beta-Session", session.capability);
            Iterator<String> names = headers.keys();
            while (names.hasNext()) {
                String originalName = names.next(); String name = originalName.toLowerCase(Locale.ROOT);
                if (!REQUEST_HEADERS.contains(name)) continue;
                String value = headers.optString(originalName, "");
                if (value.length() > 4096 || value.contains("\r") || value.contains("\n")) throw new IllegalArgumentException();
                connection.setRequestProperty(name, value);
            }
            if (connection.getResponseCode() != 200) throw new IllegalStateException();
            long length = connection.getContentLengthLong(), bytes = 0;
            temporary = File.createTempFile(".sonder-live-", ".part", parent);
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(temporary)) {
                byte[] buffer = new byte[32768]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (closed.get() || Thread.currentThread().isInterrupted()) throw new IllegalStateException();
                    output.write(buffer, 0, count); bytes += count;
                    if (Boolean.TRUE.equals(call.getBoolean("progress"))) {
                        JSObject progress = new JSObject(); progress.put("url", original); progress.put("bytes", bytes);
                        progress.put("contentLength", length < 0 ? 0 : length);
                        main.post(() -> { if (!closed.get()) notifyListeners("progress", progress); });
                    }
                }
                output.getFD().sync();
            }
            if (closed.get() || !BetaLivePathPolicy.insideSession(BetaApplication.liveFiles(), target.getAbsolutePath())
                    || Files.isSymbolicLink(target.toPath())) throw new IllegalStateException();
            Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            temporary = null;
            JSObject result = new JSObject(); result.put("path", Uri.fromFile(target).toString());
            main.post(() -> { if (!closed.get()) call.resolve(result); });
        } catch (Exception error) { main.post(() -> { if (!closed.get()) fail(call); }); }
        finally { if (connection != null) connection.disconnect(); if (temporary != null) temporary.delete(); }
    }

    @Override protected void handleOnDestroy() {
        closed.set(true); transfers.shutdownNow(); main.removeCallbacksAndMessages(null);
        super.handleOnDestroy();
    }
}
