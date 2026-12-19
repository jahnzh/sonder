package no.pecori.sonder;

import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/** Native-only capability injection for the disposable loopback API. */
public final class BetaLiveApi implements AutoCloseable {
    private static final Set<String> HEADERS = new HashSet<>(Arrays.asList("authorization", "content-type", "x-sonder-device-id", "x-sonder-user-id"));
    private final BetaLiveSessionConfig session;
    private final WebView view;
    private final BetaLiveRequestRegistry requests;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean closed = new AtomicBoolean(false);

    public BetaLiveApi(BetaLiveSessionConfig session, WebView view, BetaLiveRequestRegistry requests) {
        this.session = session; this.view = view; this.requests = requests;
    }

    public void cancel(JSONObject options, JavaScriptReplyProxy reply, String callback, String plugin, String method) {
        if (closed.get() || options == null) { respond(reply, callback, plugin, method, null); return; }
        requests.cancel(options.optString("id", ""));
        respond(reply, callback, plugin, method, new JSONObject());
    }

    public void request(JSONObject options, JavaScriptReplyProxy reply, String callback, String plugin, String method) {
        if (closed.get() || options == null) { respond(reply, callback, plugin, method, null); return; }
        try {
            String verb = options.optString("method", "");
            String path = options.optString("path", "");
            String body = options.optString("body", "");
            JSONObject headers = options.optJSONObject("headers");
            if (!BetaLiveApiPolicy.allows(verb, path) || body.getBytes(StandardCharsets.UTF_8).length > 65536) {
                respond(reply, callback, plugin, method, null); return;
            }
            executor.execute(() -> perform(verb, path, body, headers, reply, callback, plugin, method));
        } catch (Exception error) { respond(reply, callback, plugin, method, null); }
    }

    private void perform(String verb, String path, String body, JSONObject headers, JavaScriptReplyProxy reply,
                         String callback, String plugin, String method) {
        HttpURLConnection connection = null;
        try {
            URL target = new URL("http://127.0.0.1:" + session.apiPort + path);
            connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(3000); connection.setReadTimeout(5000);
            connection.setRequestMethod(verb);
            connection.setRequestProperty("X-Sonder-Beta-Session", session.capability);
            if (headers != null) {
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String original = keys.next();
                    String key = original.toLowerCase(java.util.Locale.ROOT);
                    if (!HEADERS.contains(key)) continue;
                    String value = headers.optString(original, "");
                    if (value.length() > 4096 || value.contains("\r") || value.contains("\n")) throw new IllegalArgumentException();
                    connection.setRequestProperty(key, value);
                }
            }
            if (!body.isEmpty() && !verb.equals("GET") && !verb.equals("HEAD")) {
                connection.setDoOutput(true);
                try (java.io.OutputStream output = connection.getOutputStream()) { output.write(body.getBytes(StandardCharsets.UTF_8)); }
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300 && status < 400 || status > 599) throw new IllegalStateException();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (stream != null) try (InputStream input = stream) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > 4 * 1024 * 1024) throw new IllegalStateException();
                    output.write(buffer, 0, count);
                }
            }
            JSONObject result = new JSONObject();
            result.put("status", status);
            result.put("body", new String(output.toByteArray(), StandardCharsets.UTF_8));
            result.put("headers", new JSONObject().put("content-type", "application/json"));
            respond(reply, callback, plugin, method, result);
        } catch (Exception error) { respond(reply, callback, plugin, method, null); }
        finally { if (connection != null) connection.disconnect(); }
    }

    private void respond(JavaScriptReplyProxy reply, String callback, String plugin, String method, JSONObject data) {
        if (closed.get()) return;
        view.post(() -> {
            if (closed.get()) return;
            try {
                JSONObject result = new JSONObject().put("save", false).put("callbackId", callback).put("pluginId", plugin).put("methodName", method);
                if (data == null) result.put("success", false).put("error", new JSONObject().put("message", "Disposable API request failed").put("code", "SONDER_LIVE_API_DENIED"));
                else result.put("success", true).put("data", data);
                reply.postMessage(result.toString());
            } catch (Exception ignored) { }
        });
    }

    @Override public void close() { closed.set(true); executor.shutdownNow(); }
}
