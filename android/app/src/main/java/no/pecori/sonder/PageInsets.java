package no.pecori.sonder;

import android.os.Build;
import android.view.View;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

/**
 * Keeps the page clear of the status and navigation bars, the camera cutout and the keyboard, on every Android version.
 *
 * From Android 15 the window always fills the screen. Before that the StatusBar plugin lays it out behind the status
 * bar, which also stops Android from making it smaller for the keyboard (adjustResize). Either way the app has to make
 * the room itself. It is made once, here, in the view around the page: the insets go no further, so neither Capacitor
 * (`adjustMarginsForEdgeToEdge` is off) nor the page's own `env(safe-area-inset-*)` adds them again.
 *
 * The page is told while the keyboard is open (`data-keyboard` on its root): the little room left is for the field and
 * its results, so the tab bar and the mini player go (shell.css) instead of moving up above the keyboard.
 */
final class PageInsets {
    private PageInsets() { }

    /** Call it once, after the activity made its page. */
    static void install(WebView page) {
        View frame = (View) page.getParent();
        boolean[] told = { false };
        ViewCompat.setOnApplyWindowInsetsListener(frame, (view, insets) -> {
            // The largest at each side: the keyboard covers the navigation bar, so the two are not added up.
            int bars = WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout();
            Insets room = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? insets.getInsets(bars | WindowInsetsCompat.Type.ime())
                // Before Android 11 the height of a keyboard lower than the navigation bar is reported with that bar,
                // which the window has already left out. The window's own insets hold the keyboard without it.
                : Insets.max(insets.getInsets(bars), insets.getSystemWindowInsets());
            // By its height: a floating keyboard, or one over the other app of a split screen, is visible and takes no room.
            boolean keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom > 0;
            if (keyboard != told[0]) {
                told[0] = keyboard;
                page.evaluateJavascript("document.documentElement.toggleAttribute('data-keyboard'," + keyboard + ")", null);
            }
            view.setPadding(room.left, room.top, room.right, room.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(frame);
    }
}
