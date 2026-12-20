package no.pecori.sonder;

import static org.junit.Assert.*;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Exercises the media card's session activity and real playback on a disposable emulator. */
@RunWith(AndroidJUnit4.class)
@UnstableApi
public class MediaNotificationTest {
    private static <T> T main(Callable<T> action) throws Exception {
        FutureTask<T> task = new FutureTask<>(action);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(task);
        return task.get(5, TimeUnit.SECONDS);
    }

    private interface Condition { boolean check() throws Exception; }

    private static void eventually(String message, long timeoutMs, Condition condition) throws Exception {
        long end = SystemClock.elapsedRealtime() + timeoutMs;
        while (SystemClock.elapsedRealtime() < end) {
            if (condition.check()) return;
            SystemClock.sleep(100);
        }
        assertTrue(message, condition.check());
    }

    private static void shell(String command) throws Exception {
        ParcelFileDescriptor fd = InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command);
        try (InputStream output = new ParcelFileDescriptor.AutoCloseInputStream(fd)) { while (output.read() != -1) {} }
    }

    private static void little16(DataOutputStream out, int value) throws Exception {
        out.writeByte(value); out.writeByte(value >>> 8);
    }

    private static void little32(DataOutputStream out, int value) throws Exception {
        little16(out, value); little16(out, value >>> 16);
    }

    private static void writeAudio(File path) throws Exception {
        int rate = 8000, samples = rate * 45, bytes = samples * 2;
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(path))) {
            out.writeBytes("RIFF"); little32(out, 36 + bytes); out.writeBytes("WAVEfmt ");
            little32(out, 16); little16(out, 1); little16(out, 1); little32(out, rate);
            little32(out, rate * 2); little16(out, 2); little16(out, 16);
            out.writeBytes("data"); little32(out, bytes);
            for (int i = 0; i < samples; i++) little16(out, 0);
        }
    }

    @Test public void cardReturnsToTheSameAppWithoutRestartingPlayback() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        context.startActivity(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        eventually("the app is open", 10000, () -> main(() -> ActivityLifecycleMonitorRegistry.getInstance()
            .getActivitiesInStage(Stage.RESUMED).stream().anyMatch(activity -> activity instanceof MainActivity)));
        Activity original = main(() -> ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
            .stream().filter(activity -> activity instanceof MainActivity).findFirst().orElse(null));
        assertNotNull(original);
        File audio = new File(context.getCacheDir(), "notification-fixture.wav");
        writeAudio(audio);
        SessionToken token = new SessionToken(context, new ComponentName(context, SonderAudioService.class));
        ListenableFuture<MediaController> future = main(() -> new MediaController.Builder(context, token).buildAsync());
        MediaController controller = future.get(20, TimeUnit.SECONDS);
        try {
            Player player = main(SonderAudioService::getActivePlayer);
            assertNotNull(player);
            main(() -> {
                MediaItem item = new MediaItem.Builder().setMediaId("notification-fixture")
                    .setUri(Uri.fromFile(audio)).setMediaMetadata(new MediaMetadata.Builder().setTitle("Sonder fixture").build()).build();
                controller.setMediaItem(item);
                controller.prepare();
                controller.play();
                return null;
            });
            eventually("the real player starts", 10000, () -> main(player::isPlaying));
            long before = main(player::getCurrentPosition);
            shell("input keyevent KEYCODE_HOME");
            eventually("the app is in the background", 5000, () -> main(() ->
                !ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).contains(original)));

            PendingIntent open = main(controller::getSessionActivity);
            assertNotNull("the media card has an activity", open);
            assertEquals(context.getPackageName(), open.getCreatorPackage());
            open.send();
            eventually("the same app activity resumes", 10000, () -> main(() ->
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).contains(original)));
            assertSame("the service keeps its player", player, main(SonderAudioService::getActivePlayer));
            assertEquals("notification-fixture", main(() -> player.getCurrentMediaItem().mediaId));
            eventually("playback continues", 5000, () -> main(player::isPlaying) && main(player::getCurrentPosition) > before + 300);
            main(() -> { controller.pause(); return null; });
            eventually("media controls still pause", 5000, () -> !main(player::getPlayWhenReady));
            main(() -> { controller.play(); return null; });
            eventually("media controls still resume", 5000, () -> main(player::isPlaying));
        } finally {
            main(() -> { controller.pause(); controller.release(); original.finish(); return null; });
            context.stopService(new Intent(context, SonderAudioService.class));
            audio.delete();
        }
    }
}
