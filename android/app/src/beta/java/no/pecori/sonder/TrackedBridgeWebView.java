package no.pecori.sonder;

import android.content.Context;
import android.util.AttributeSet;
import com.getcapacitor.CapacitorWebView;

/** Tracks Capacitor's unrestricted legacy fallback before enabling live content. */
public final class TrackedBridgeWebView extends CapacitorWebView {
    private boolean legacyBridgeAdded;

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
}
