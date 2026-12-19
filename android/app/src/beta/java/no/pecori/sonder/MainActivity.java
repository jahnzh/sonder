package no.pecori.sonder;

import android.os.Bundle;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private BetaLiveClient liveClient;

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
        liveClient = BetaLiveClient.installIfConfigured(this, getBridge());
    }

    @Override
    public void onDestroy() {
        if (liveClient != null) liveClient.close();
        super.onDestroy();
    }
}
