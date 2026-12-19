package no.pecori.sonder;

import android.content.Context;
import android.util.AttributeSet;
import com.getcapacitor.CapacitorWebView;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/** Tracks Capacitor's unrestricted legacy fallback before enabling live content. */
public final class TrackedBridgeWebView extends CapacitorWebView {
    private static final AtomicBoolean HOLD_NEXT = new AtomicBoolean(false);
    private boolean legacyBridgeAdded;
    private boolean holdingInitialLoad = HOLD_NEXT.getAndSet(false);

    public TrackedBridgeWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override
    public void addJavascriptInterface(Object object, String name) {
        if ("androidBridge".equals(name)) legacyBridgeAdded = true;
        super.addJavascriptInterface(object, name);
    }

    public boolean hasLegacyBridge() {
        return legacyBridgeAdded;
    }

    public static void holdNextInitialLoad() { HOLD_NEXT.set(true); }

    public void releaseInitialLoad() { holdingInitialLoad = false; }

    @Override
    public void loadUrl(String url) {
        if (!holdingInitialLoad) super.loadUrl(url);
    }

    @Override
    public void loadUrl(String url, Map<String, String> headers) {
        if (!holdingInitialLoad) super.loadUrl(url, headers);
    }
}
