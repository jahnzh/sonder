package no.pecori.sonder;

import android.app.Activity;
import android.content.ComponentName;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/** Copied only into a disposable beta test APK, never into an ordinary app variant. */
@UnstableApi
public final class BetaLiveControllerProbeActivity extends Activity {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private ListenableFuture<MediaController> pending;
    private MediaController controller;
    private boolean finished;

    private void result(String value) {
        if (finished) return;
        finished = true;
        handler.removeCallbacksAndMessages(null);
        try (FileOutputStream out = new FileOutputStream(new File(getFilesDir(), "sonder-controller-fixture-result"))) {
            out.write(value.getBytes(StandardCharsets.US_ASCII));
        } catch (Exception ignored) { }
        if (pending != null) MediaController.releaseFuture(pending);
        finish();
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (BetaLiveAudioService.getActivePlayer() != null) { result("FAIL:process"); return; }
        handler.postDelayed(() -> result("FAIL:timeout"), 15000);
        Bundle forged = new Bundle();
        forged.putBoolean("no.pecori.sonder.audio.bridge", true);
        pending = new MediaController.Builder(this, new SessionToken(this,
                new ComponentName(this, BetaLiveAudioService.class))).setConnectionHints(forged).buildAsync();
        pending.addListener(() -> {
            try {
                controller = pending.get();
                if (controller.isCommandAvailable(Player.COMMAND_SET_MEDIA_ITEM)
                        || controller.isCommandAvailable(Player.COMMAND_CHANGE_MEDIA_ITEMS)
                        || !controller.isCommandAvailable(Player.COMMAND_PLAY_PAUSE)
                        || !controller.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)) {
                    result("FAIL:commands"); return;
                }
                MediaItem current = controller.getCurrentMediaItem();
                if (current == null || controller.getMediaItemCount() != 1) { result("FAIL:missing-media"); return; }
                String original = current.mediaId;
                boolean initiallyPlaying = controller.getPlayWhenReady();
                MediaItem forgedItem = new MediaItem.Builder().setMediaId("synthetic-forgery")
                        .setUri("file:///does-not-exist/synthetic-forgery.wav").build();
                try { controller.setMediaItem(forgedItem); } catch (RuntimeException ignored) { }
                try { controller.addMediaItem(forgedItem); } catch (RuntimeException ignored) { }
                try { controller.removeMediaItem(0); } catch (RuntimeException ignored) { }
                handler.postDelayed(() -> {
                    MediaItem after = controller.getCurrentMediaItem();
                    if (after == null || !original.equals(after.mediaId) || controller.getMediaItemCount() != 1) {
                        result("FAIL:mutation"); return;
                    }
                    controller.pause();
                    handler.postDelayed(() -> {
                        if (controller.getPlayWhenReady()) { result("FAIL:pause"); return; }
                        controller.play();
                        handler.postDelayed(() -> {
                            if (!controller.getPlayWhenReady()) { result("FAIL:play"); return; }
                            if (!initiallyPlaying) controller.pause();
                            result("PASS");
                        }, 1000);
                    }, 1000);
                }, 1000);
            } catch (Exception error) { result("FAIL:connect"); }
        }, getMainExecutor());
    }
}
