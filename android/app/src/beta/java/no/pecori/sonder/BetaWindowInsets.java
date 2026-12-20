package no.pecori.sonder;

import android.os.Build;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

/** Keep the beta WebView above both the system bars and the Android 15 keyboard. */
final class BetaWindowInsets {
    private BetaWindowInsets() { }

    static void install(WebView webView) {
        if (Build.VERSION.SDK_INT < 35) return;
        // Replace Capacitor 7's edge-to-edge listener, which handles bars but omits the IME.
        ViewCompat.setOnApplyWindowInsetsListener(webView, (view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets keyboard = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            int bottom = Math.max(bars.bottom, keyboard.bottom);
            ViewGroup.LayoutParams layout = view.getLayoutParams();
            if (layout instanceof ViewGroup.MarginLayoutParams) {
                ViewGroup.MarginLayoutParams margins = (ViewGroup.MarginLayoutParams) layout;
                if (margins.leftMargin != bars.left || margins.topMargin != bars.top ||
                    margins.rightMargin != bars.right || margins.bottomMargin != bottom) {
                    margins.setMargins(bars.left, bars.top, bars.right, bottom);
                    view.setLayoutParams(margins);
                }
            }
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(webView);
    }
}
