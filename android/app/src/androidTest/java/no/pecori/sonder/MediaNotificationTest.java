package no.pecori.sonder;

import static org.junit.Assert.*;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.UiAutomation;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.webkit.WebView;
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
import com.getcapacitor.BridgeActivity;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** A tap on the media card while the book plays in the background, on a disposable emulator without a connection. */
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

    private static String evaluate(WebView web, String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> value = new AtomicReference<>();
        main(() -> { web.evaluateJavascript(script, result -> { value.set(result); done.countDown(); }); return null; });
        assertTrue("JavaScript evaluation completed", done.await(5, TimeUnit.SECONDS));
        return value.get();
    }

    /** Opens the shade and taps the media card's title, as a finger does. */
    private static void tapCard(String title) throws Exception {
        UiAutomation automation = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        // The shade is seldom the active window, and the card's title is marked as not important for accessibility.
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        automation.setServiceInfo(info);
        shell("cmd statusbar expand-settings");
        Rect at = new Rect();
        eventually("the media card is in the shade", 15000, () -> {
            for (AccessibilityWindowInfo window : automation.getWindows()) {
                AccessibilityNodeInfo root = window.getRoot();
                if (root == null) continue;
                for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(title)) {
                    if (!node.isVisibleToUser() || !title.contentEquals(node.getText() == null ? "" : node.getText())) continue;
                    Rect before = new Rect(at);
                    node.getBoundsInScreen(at);
                    // Tapped once the shade has come to rest.
                    if (!at.isEmpty() && at.equals(before)) return true;
                }
            }
            return false;
        });
        shell("input tap " + at.centerX() + " " + at.centerY());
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

    @Test public void aTapOnTheCardOpensTheAppAtTheBookThatPlays() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        context.startActivity(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        eventually("the app is open", 10000, () -> main(() -> ActivityLifecycleMonitorRegistry.getInstance()
            .getActivitiesInStage(Stage.RESUMED).stream().anyMatch(activity -> activity instanceof MainActivity)));
        Activity original = main(() -> ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
            .stream().filter(activity -> activity instanceof MainActivity).findFirst().orElse(null));
        assertNotNull(original);
        WebView web = main(() -> ((BridgeActivity) original).getBridge().getWebView());
        File audio = new File(context.getCacheDir(), "notification-fixture.wav");
        writeAudio(audio);
        SessionToken token = new SessionToken(context, new ComponentName(context, SonderAudioService.class));
        ListenableFuture<MediaController> future = main(() -> new MediaController.Builder(context, token).buildAsync());
        MediaController controller = future.get(20, TimeUnit.SECONDS);
        try {
            Player player = main(SonderAudioService::getActivePlayer);
            assertNotNull(player);
            main(() -> {
                SonderSleepTimer.INSTANCE.setProgressContext("fixture-recording", "fixture-track", 1, "https://fixture.invalid", 0);
                Bundle extras = new Bundle();
                extras.putString(SonderSleepTimer.TRACK_ID_EXTRA, "fixture-track");
                MediaItem item = new MediaItem.Builder().setMediaId("notification-fixture")
                    .setRequestMetadata(new MediaItem.RequestMetadata.Builder().setExtras(extras).build())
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

            tapCard("Sonder fixture");
            eventually("the same app activity resumes", 10000, () -> main(() ->
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).contains(original)));
            evaluate(web, "Capacitor.nativeCallback('SonderAudio','addListener',{eventName:'openPlaying'},tap=>{window.__tap=tap;})");
            eventually("the page is told which recording plays", 5000, () -> evaluate(web, "JSON.stringify(window.__tap||null)")
                .replace("\\", "").equals("\"{\"recordingId\":\"fixture-recording\",\"playing\":true}\""));
            assertSame("the service keeps its player", player, main(SonderAudioService::getActivePlayer));
            assertEquals("notification-fixture", main(() -> player.getCurrentMediaItem().mediaId));
            eventually("playback continues", 5000, () -> main(player::isPlaying) && main(player::getCurrentPosition) > before + 300);
            main(() -> { controller.pause(); return null; });
            eventually("media controls still pause", 5000, () -> !main(player::getPlayWhenReady));
            main(() -> { controller.play(); return null; });
            eventually("media controls still resume", 5000, () -> main(player::isPlaying));
        } finally {
            shell("cmd statusbar collapse");
            main(() -> { controller.pause(); controller.release(); original.finish(); return null; });
            context.stopService(new Intent(context, SonderAudioService.class));
            audio.delete();
        }
    }
}
