package no.pecori.sonder;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;

/** Refuse to construct a live WebView unless the process has an isolated profile. */
public final class BetaLiveLauncherActivity extends Activity {
    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        BetaLiveSessionConfig session = BetaLiveSessionConfig.read(this);
        if (!BetaApplication.isIsolated(session)) { returnToBundle(this); return; }
        try { startActivity(new Intent(this, BetaLiveActivity.class)); finish(); }
        catch (RuntimeException error) { returnToBundle(this); }
    }

    public static void returnToBundle(Activity activity) {
        Intent intent = new Intent(activity, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        activity.startActivity(intent);
        activity.finish();
        new Handler(Looper.getMainLooper()).postDelayed(() -> Process.killProcess(Process.myPid()), 1000);
    }
}
