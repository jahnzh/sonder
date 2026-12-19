package no.pecori.sonder;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.MessageHandler;
import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.util.Collections;
import org.json.JSONObject;

/** Replace Capacitor's message listener with a native live-session allowlist. */
public final class BetaRestrictedBridge {
    private BetaRestrictedBridge() {}

    public static final class Installation implements AutoCloseable {
        private final BetaLiveApi api;
        private final BetaLiveRequestRegistry requests;
        private Installation(BetaLiveApi api, BetaLiveRequestRegistry requests) { this.api = api; this.requests = requests; }
        boolean register(String id, java.net.HttpURLConnection connection) { return requests.register(id, connection); }
        boolean active(String id, java.net.HttpURLConnection connection) { return requests.active(id, connection); }
        void finish(String id, java.net.HttpURLConnection connection) { requests.finish(id, connection); }
        @Override public void close() { api.close(); requests.close(); }
    }

    public static Installation install(Context context, Bridge bridge, WebView view, BetaLiveSessionConfig session) {
        if (!BetaBridgeGate.ready(bridge, view) || !BetaApplication.isIsolated(session)) return null;
        BetaLiveRequestRegistry requests = new BetaLiveRequestRegistry();
        BetaLiveApi api = new BetaLiveApi(session, view, requests);
        try {
            Field handlerField = Bridge.class.getDeclaredField("msgHandler");
            handlerField.setAccessible(true);
            Object value = handlerField.get(bridge);
            if (!(value instanceof MessageHandler)) { api.close(); return null; }
            MessageHandler handler = (MessageHandler) value;
            Field replyField = MessageHandler.class.getDeclaredField("javaScriptReplyProxy");
            if (!JavaScriptReplyProxy.class.equals(replyField.getType())) { api.close(); return null; }
            replyField.setAccessible(true);
            // Nothing from the live server is loaded until the replacement is
            // registered and a real bridge call plus a denial probe succeeds.
            WebViewCompat.removeWebMessageListener(view, "androidBridge");
            view.removeJavascriptInterface("CapacitorHttpAndroidInterface");
            view.removeJavascriptInterface("CapacitorCookiesAndroidInterface");
            if (session.fixtureBridgeFailure) {
                try (FileOutputStream output = new FileOutputStream(new File(context.getFilesDir(), "sonder-beta-live-gate-fixture"))) {
                    output.write(1);
                }
                throw new IllegalStateException();
            }
            WebViewCompat.addWebMessageListener(view, "androidBridge", Collections.singleton("https://localhost"),
                (messageView, message, sourceOrigin, mainFrame, reply) -> {
                    if (messageView != view || !mainFrame || !trusted(sourceOrigin)) return;
                    try {
                        String raw = message.getData();
                        if (raw == null || raw.length() > 131072) return;
                        JSONObject data = new JSONObject(raw);
                        String plugin = data.optString("pluginId", "");
                        String method = data.optString("methodName", "");
                        String callback = data.optString("callbackId", "");
                        if (plugin.length() > 100 || method.length() > 100 || callback.length() > 100) return;
                        JSONObject options = data.optJSONObject("options");
                        if (!data.has("type") && plugin.equals("SonderBetaApi") && method.equals("request")) {
                            api.request(options, reply, callback, plugin, method);
                            return;
                        }
                        if (!data.has("type") && plugin.equals("SonderBetaApi") && method.equals("cancel")) {
                            api.cancel(options, reply, callback, plugin, method);
                            return;
                        }
                        String url = options == null ? null : options.optString("url", null);
                        String artwork = options == null ? null : options.optString("artworkUrl", null);
                        if (data.has("type") || !BetaLiveNetworkPolicy.allows(plugin, method, url, artwork,
                                context.getFilesDir(), context.getCacheDir())) {
                            deny(reply, callback, plugin, method);
                            return;
                        }
                        replyField.set(handler, reply);
                        handler.postMessage(raw);
                    } catch (Exception | LinkageError ignored) {
                        // Malformed or unverifiable calls are never forwarded.
                    }
                });
            return new Installation(api, requests);
        } catch (Exception | LinkageError error) {
            api.close();
            return null;
        }
    }

    private static boolean trusted(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) && "localhost".equals(uri.getHost())
            && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
    }

    private static void deny(JavaScriptReplyProxy reply, String callback, String plugin, String method) {
        try {
            JSONObject result = new JSONObject();
            result.put("save", false);
            result.put("callbackId", callback);
            result.put("pluginId", plugin);
            result.put("methodName", method);
            result.put("success", false);
            result.put("error", new JSONObject().put("message", "Unavailable during private live editing").put("code", "SONDER_LIVE_DENIED"));
            reply.postMessage(result.toString());
        } catch (Exception ignored) { /* fail closed */ }
    }
}
