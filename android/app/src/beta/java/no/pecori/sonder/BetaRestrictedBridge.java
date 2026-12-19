package no.pecori.sonder;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.MessageHandler;
import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.util.Collections;
import org.json.JSONObject;

/** Replace Capacitor's message listener with a native live-session allowlist. */
public final class BetaRestrictedBridge {
    private BetaRestrictedBridge() {}

    public static boolean install(Context context, Bridge bridge, WebView view, boolean fixtureFailure, Runnable recover) {
        if (!BetaBridgeGate.ready(bridge, view) || recover == null) return false;
        boolean removed = false;
        try {
            Field handlerField = Bridge.class.getDeclaredField("msgHandler");
            handlerField.setAccessible(true);
            Object value = handlerField.get(bridge);
            if (!(value instanceof MessageHandler)) return false;
            MessageHandler handler = (MessageHandler) value;
            Field replyField = MessageHandler.class.getDeclaredField("javaScriptReplyProxy");
            if (!JavaScriptReplyProxy.class.equals(replyField.getType())) return false;
            replyField.setAccessible(true);
            // Nothing from the live server is loaded until the replacement is
            // registered and a real bridge call plus a denial probe succeeds.
            WebViewCompat.removeWebMessageListener(view, "androidBridge");
            removed = true;
            view.removeJavascriptInterface("CapacitorHttpAndroidInterface");
            view.removeJavascriptInterface("CapacitorCookiesAndroidInterface");
            if (fixtureFailure) {
                try (FileOutputStream output = context.openFileOutput("sonder-beta-live-gate-fixture", Context.MODE_PRIVATE)) {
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
            return true;
        } catch (Exception | LinkageError error) {
            if (removed) recover.run();
            return false;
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
