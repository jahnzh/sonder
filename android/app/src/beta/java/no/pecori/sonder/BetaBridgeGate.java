package no.pecori.sonder;

import android.webkit.WebView;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.Collections;

/** Refuse live content unless Capacitor installed both restricted mechanisms. */
public final class BetaBridgeGate {
    private BetaBridgeGate() {}

    public static boolean ready(Bridge bridge, WebView webView) {
        try {
            if (bridge == null || !(webView instanceof TrackedBridgeWebView)) return false;
            if (((TrackedBridgeWebView) webView).hasLegacyBridge()) return false;
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                    || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return false;
            if (!Collections.singleton("https://localhost").equals(bridge.getAllowedOriginRules())) return false;
            // Capacitor's local server keeps an HTML injector only when its document-start
            // registration was unavailable or threw. Its public probe returns the original
            // stream only when that fallback injector is absent.
            ByteArrayInputStream probe = new ByteArrayInputStream(new byte[0]);
            InputStream result = bridge.getLocalServer().getJavaScriptInjectedStream(probe);
            return result == probe;
        } catch (RuntimeException | LinkageError error) {
            return false;
        }
    }
}
