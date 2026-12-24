package no.pecori.sonder;

import android.os.Build;
import android.os.Bundle;
import android.view.View;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SonderAudioPlugin.class);
        super.onCreate(savedInstanceState);
        // The system bars sit on Sonder's dark background (styles.xml), so their icons must be
        // light in the system's light theme too. The StatusBar plugin sets the status bar again
        // once the page loads (native-shell.ts); the navigation bar is only set here.
        WindowInsetsControllerCompat bars =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);
        if (Build.VERSION.SDK_INT < 35) keepPageAboveKeyboard((View) getBridge().getWebView().getParent());
    }

    /**
     * Below Android 15 the StatusBar plugin lays the window out behind the status bar, and Android then no longer
     * makes the window smaller for the keyboard (adjustResize): the page never learned of it, and the keyboard
     * covered the field typed in. The room the keyboard takes is therefore given to it here.
     */
    private static void keepPageAboveKeyboard(View frame) {
        ViewCompat.setOnApplyWindowInsetsListener(frame, (view, insets) -> {
            int keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
            if (view.getPaddingBottom() != keyboard) view.setPadding(0, 0, 0, keyboard);
            return keyboard == 0 ? insets : insets.inset(0, 0, 0, keyboard);
        });
    }
}
