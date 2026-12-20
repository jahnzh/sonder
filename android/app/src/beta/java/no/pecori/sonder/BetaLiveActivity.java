package no.pecori.sonder;

import android.os.Bundle;
import android.content.SharedPreferences;
import java.io.File;
import com.capacitorjs.plugins.app.AppPlugin;
import com.capacitorjs.plugins.statusbar.StatusBarPlugin;
import com.getcapacitor.BridgeActivity;
import java.util.Arrays;

/** The live process uses its own preferences, files and audio service. */
public final class BetaLiveActivity extends BridgeActivity {
    private boolean isolated;
    private BetaLiveSessionConfig session;
    private BetaLiveClient client;

    @Override
    public void onCreate(Bundle state) {
        session = BetaLiveSessionConfig.read(this);
        isolated = BetaApplication.isIsolated(session);
        if (isolated) TrackedBridgeWebView.holdNextInitialLoad();
        try { super.onCreate(state); }
        catch (RuntimeException | LinkageError error) { BetaLiveLauncherActivity.returnToBundle(this); return; }
        if (isolated) {
            if (getBridge() != null) BetaWindowInsets.install(getBridge().getWebView());
            if (getBridge() != null) client = BetaLiveClient.installIfConfigured(this, getBridge(), session);
            if (client == null) BetaLiveLauncherActivity.returnToBundle(this);
        }
    }

    @Override
    public SharedPreferences getSharedPreferences(String name, int mode) {
        return BetaLiveMemoryPreferences.named(name);
    }

    @Override public File getFilesDir() { return BetaApplication.liveFiles(); }
    @Override public File getCacheDir() { return BetaApplication.liveCache(); }

    @Override
    public void setContentView(int layout) {
        super.setContentView(isolated ? layout : android.R.layout.simple_list_item_1);
    }

    @Override
    protected void load() {
        if (!isolated) { BetaLiveLauncherActivity.returnToBundle(this); return; }
        bridgeBuilder.setPlugins(Arrays.asList(AppPlugin.class, StatusBarPlugin.class, BetaSessionPreferences.class,
                BetaLiveFilesystemPlugin.class, BetaLiveAudioPlugin.class));
        super.load();
    }

    @Override
    public void onDestroy() {
        if (client != null) client.close();
        super.onDestroy();
    }
}
