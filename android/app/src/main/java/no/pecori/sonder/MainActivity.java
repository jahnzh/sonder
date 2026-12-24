package no.pecori.sonder;

import android.os.Bundle;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SonderAudioPlugin.class);
        super.onCreate(savedInstanceState);
        // Without a WebView on the phone Capacitor shows its own page and has no bridge.
        if (getBridge() != null) PageInsets.install(getBridge().getWebView());
        // The system bars sit on Sonder's dark background (styles.xml), so their icons must be
        // light in the system's light theme too. The StatusBar plugin sets the status bar again
        // once the page loads (native-shell.ts); the navigation bar is only set here.
        WindowInsetsControllerCompat bars =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);
    }
}
