package no.pecori.sonder;

import static org.junit.Assert.*;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.app.KeyguardManager;
import android.media.AudioManager;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.PluginCall;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Real Media3 playback and service gain on an isolated emulator, including a locked screen. */
@RunWith(AndroidJUnit4.class)
@UnstableApi
public class SleepTimerPlaybackTest {
    private static final float INTENDED_VOLUME = 0.75f;
    private Context context;
    private MediaController controller;
    private Player player;
    private SonderAudioPlugin plugin;
    private Call sleepEnded;
    private File audio;

    private static final class Call extends PluginCall {
        final CountDownLatch completed = new CountDownLatch(1);
        volatile JSObject result;
        volatile String error;
        Call(String method, JSObject options) { super(null, "SonderAudio", "test", method, options); }
        @Override public void resolve() { completed.countDown(); }
        @Override public void resolve(JSObject data) { result = data; completed.countDown(); }
        @Override public void reject(String message) { error = message; completed.countDown(); }
    }

    private static JSObject invoke(String method, Consumer<PluginCall> action, JSObject options) throws Exception {
        Call call = new Call(method, options);
        action.accept(call);
        assertTrue(method + " completed", call.completed.await(10, TimeUnit.SECONDS));
        assertNull(method + " rejected", call.error);
        return call.result;
    }

    private void setClock(long deadline, double seconds) throws Exception {
        invoke("setSleep", plugin::setSleep, new JSObject().put("kind", "clock").put("deadline", deadline)
            .put("fade", true).put("fadeSeconds", seconds).put("sleepId", "instrumented-timer"));
    }

    private void cancelSleep() throws Exception {
        invoke("setSleep", plugin::setSleep, new JSObject().put("kind", "off"));
    }

    private static <T> T main(Callable<T> action) throws Exception {
        FutureTask<T> task = new FutureTask<>(action);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(task);
        return task.get(5, TimeUnit.SECONDS);
    }

    private interface Condition { boolean check() throws Exception; }

    private static void eventually(String description, long timeoutMs, Condition condition) throws Exception {
        long until = SystemClock.elapsedRealtime() + timeoutMs;
        while (SystemClock.elapsedRealtime() < until) {
            if (condition.check()) return;
            SystemClock.sleep(100);
        }
        assertTrue(description, condition.check());
    }

    private static void shell(String command) throws Exception {
        ParcelFileDescriptor descriptor = InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command);
        try (InputStream output = new ParcelFileDescriptor.AutoCloseInputStream(descriptor)) { while (output.read() != -1) {} }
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
            for (int i = 0; i < samples; i++) little16(out, (int) (6000 * Math.sin(2 * Math.PI * 220 * i / rate)));
        }
    }

    @Before public void setUp() throws Exception {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        audio = new File(context.getCacheDir(), "sleep-fade-instrumentation.wav");
        writeAudio(audio);
        SessionToken token = new SessionToken(context, new ComponentName(context, SonderAudioService.class));
        ListenableFuture<MediaController> future = main(() -> new MediaController.Builder(context, token).buildAsync());
        controller = future.get(20, TimeUnit.SECONDS);
        player = main(SonderAudioService::getActivePlayer);
        assertNotNull(player);
        main(() -> {
            plugin = new SonderAudioPlugin() {
                @Override public Context getContext() { return context; }
            };
            plugin.load();
            Field field = SonderAudioPlugin.class.getDeclaredField("controller");
            field.setAccessible(true);
            field.set(plugin, controller);
            sleepEnded = new Call("addListener", new JSObject().put("eventName", "sleepended"));
            plugin.addListener(sleepEnded);
            return null;
        });
        JSObject checkpoint = new JSObject().put("recordingId", "fade-test-book").put("trackId", "fade-test-track")
            .put("userId", 1).put("serverOrigin", "https://fixture.invalid").put("updatedAt", 0);
        invoke("load", plugin::load, new JSObject().put("url", Uri.fromFile(audio).toString())
            .put("loadId", "first-load").put("trackId", "fade-test-track").put("checkpoint", checkpoint));
        main(() -> { controller.setVolume(INTENDED_VOLUME); return null; });
        invoke("play", plugin::play, new JSObject());
        eventually("the real player starts", 10000, () -> main(player::isPlaying));
        eventually("the requested player volume is applied", 5000,
            () -> Math.abs(main(player::getVolume) - INTENDED_VOLUME) < 0.02f);
    }

    @After public void tearDown() throws Exception {
        shell("input keyevent KEYCODE_WAKEUP");
        shell("wm dismiss-keyguard");
        if (controller != null) main(() -> {
            SonderSleepTimer.INSTANCE.clear();
            controller.pause();
            if (plugin != null) plugin.handleOnDestroy();
            controller.release();
            return null;
        });
        if (context != null) {
            context.stopService(new Intent(context, SonderAudioService.class));
            context.getSharedPreferences("sonder-native-sleep", Context.MODE_PRIVATE).edit().clear().commit();
        }
        if (audio != null) audio.delete();
    }

    @Test public void lockedPlaybackFadesStopsAfterSeekAndRestoresVolumeOnResume() throws Exception {
        AudioManager systemAudio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        PowerManager power = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        KeyguardManager keyguard = (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
        int systemVolume = systemAudio.getStreamVolume(AudioManager.STREAM_MUSIC);
        long generation = main(SonderAudioService::getSeekGeneration);
        JSObject seek = invoke("seek", plugin::seek, new JSObject().put("position", 12).put("seekId", "bridge-seek")
            .put("seekGeneration", (int) generation));
        assertFalse(seek.optBoolean("seekRejected"));
        assertEquals("bridge-seek", seek.getString("seekId"));
        main(() -> { controller.seekTo(20_000); return null; });
        eventually("the external seek lands", 5000, () -> main(player::getCurrentPosition) >= 20_000);
        assertTrue(main(SonderAudioService::getSeekGeneration) > generation);
        long deadline = System.currentTimeMillis() + 12_000;
        long progressTime = System.currentTimeMillis() + 30_000;
        invoke("noteProgress", plugin::noteProgress, new JSObject().put("updatedAt", progressTime));
        setClock(deadline, 12);

        shell("input keyevent KEYCODE_SLEEP");
        Log.i("SonderFadeTest", "after sleep interactive=" + power.isInteractive() + ", keyguard=" + keyguard.isKeyguardLocked());
        eventually("screen is off and keyguard is locked", 5000, () -> !power.isInteractive() && keyguard.isKeyguardLocked());
        eventually("gain begins to fade", 5000, () -> main(player::getVolume) < INTENDED_VOLUME * 0.85f);
        float first = main(player::getVolume);
        eventually("gain continues declining", 2500, () -> main(player::getVolume) < first - 0.08f);
        float second = main(player::getVolume);
        float changedVolume = 0.62f;
        main(() -> { controller.setVolume(changedVolume); return null; });
        eventually("a volume change is scaled by the fade", 1500,
            () -> main(player::getVolume) < changedVolume * 0.9f);
        eventually("timer pauses the service", 14_000, () -> !main(player::getPlayWhenReady));
        long stoppedAtWallTime = System.currentTimeMillis();
        assertTrue("pause is on schedule", stoppedAtWallTime >= deadline - 200 && stoppedAtWallTime < deadline + 1500);
        assertTrue("the bridge emits sleepended", sleepEnded.completed.await(3, TimeUnit.SECONDS));
        assertEquals("instrumented-timer", sleepEnded.result.getString("sleepId"));
        assertEquals(changedVolume, main(player::getVolume), 0.02);
        assertEquals(systemVolume, systemAudio.getStreamVolume(AudioManager.STREAM_MUSIC));
        JSObject checkpoint = NativeSleepCheckpoint.read(context);
        assertNotNull(checkpoint);
        assertEquals("fade-test-track", checkpoint.getString("trackId"));
        assertTrue("the stop keeps the external seek", checkpoint.getDouble("position") >= 20);
        assertTrue("the stop is near the timer expiry", checkpoint.getDouble("position") < 35);
        assertTrue("the checkpoint follows the latest acknowledged progress", checkpoint.getLong("updatedAt") > progressTime);
        Log.i("SonderFadeTest", "locked gain=" + first + " then " + second + ", restored=" +
            main(player::getVolume) + ", checkpoint=" + checkpoint.getDouble("position") + ", system=" + systemVolume +
            ", stop delay ms=" + (stoppedAtWallTime - deadline));

        shell("input keyevent KEYCODE_WAKEUP");
        shell("wm dismiss-keyguard");
        long stoppedAt = main(player::getCurrentPosition);
        invoke("play", plugin::play, new JSObject());
        eventually("the next play resumes at full intended volume", 5000,
            () -> main(player::isPlaying) && main(player::getCurrentPosition) > stoppedAt + 300);
        assertEquals(changedVolume, main(player::getVolume), 0.02);
        invoke("clearCheckpoint", plugin::clearCheckpoint, checkpoint);
        assertNull("a checkpoint with a long timestamp can be cleared", NativeSleepCheckpoint.read(context));
    }

    @Test public void cancelAndExtendRestoreGainWithoutStoppingPlayback() throws Exception {
        setClock(System.currentTimeMillis() + 2000, 2);
        eventually("the cancel test starts fading", 2500, () -> main(player::getVolume) < INTENDED_VOLUME * 0.8f);
        cancelSleep();
        eventually("cancel restores gain", 2500, () -> main(player::getVolume) >= INTENDED_VOLUME - 0.02f);
        SystemClock.sleep(1800);
        assertTrue("the cancelled deadline does not pause", main(player::getPlayWhenReady));

        long originalDeadline = System.currentTimeMillis() + 2000;
        setClock(originalDeadline, 2);
        eventually("the extension test starts fading", 2500, () -> main(player::getVolume) < INTENDED_VOLUME * 0.8f);
        setClock(System.currentTimeMillis() + 5000, 2);
        eventually("extension restores gain", 2500, () -> main(player::getVolume) >= INTENDED_VOLUME - 0.02f);
        while (System.currentTimeMillis() < originalDeadline + 300) SystemClock.sleep(100);
        assertTrue("the original deadline no longer pauses", main(player::getPlayWhenReady));
        Log.i("SonderFadeTest", "cancel and extension both kept playback running and restored gain=" + main(player::getVolume));
    }

    @Test public void sameUrlReloadKeepsNewIdentityAndExternalSeekThroughPause() throws Exception {
        String url = Uri.fromFile(audio).toString();
        long generation = main(SonderAudioService::getSeekGeneration);
        invoke("seek", plugin::seek, new JSObject().put("position", 5).put("seekId", "before-reload")
            .put("seekGeneration", (int) generation));
        invoke("pause", plugin::pause, new JSObject());
        eventually("the first load pauses", 5000, () -> !main(player::getPlayWhenReady));
        JSObject checkpoint = new JSObject().put("recordingId", "fade-test-book").put("trackId", "fade-test-track")
            .put("userId", 1).put("serverOrigin", "https://fixture.invalid").put("updatedAt", 0);
        invoke("load", plugin::load, new JSObject().put("url", url).put("loadId", "second-load")
            .put("trackId", "fade-test-track").put("position", 12).put("checkpoint", checkpoint));
        // Issue skips immediately after the reload, before waiting for the service item to catch up.
        invoke("seek", plugin::seek, new JSObject().put("position", 16));
        invoke("seek", plugin::seek, new JSObject().put("position", 19));
        eventually("the service uses the new load identity", 5000, () ->
            "second-load".equals(main(() -> player.getCurrentMediaItem().mediaId)));
        JSObject status = invoke("getStatus", plugin::getStatus, new JSObject());
        assertEquals("second-load", status.getString("loadId"));
        invoke("play", plugin::play, new JSObject());
        eventually("the reloaded source plays", 5000, () -> main(player::isPlaying));
        main(() -> { controller.seekTo(25_000); return null; });
        eventually("the external seek lands on the reloaded source", 5000,
            () -> main(player::getCurrentPosition) >= 25_000);
        invoke("pause", plugin::pause, new JSObject());
        eventually("pause preserves the external seek", 5000,
            () -> !main(player::getPlayWhenReady) && main(player::getCurrentPosition) >= 25_000);
        invoke("play", plugin::play, new JSObject());
        eventually("resume advances from that seek", 5000,
            () -> main(player::isPlaying) && main(player::getCurrentPosition) > 25_300);
        setClock(System.currentTimeMillis() + 1500, 1.5);
        eventually("the timer pauses the reloaded source", 4000, () -> !main(player::getPlayWhenReady));
        JSObject saved = NativeSleepCheckpoint.read(context);
        assertNotNull(saved);
        assertEquals("fade-test-track", saved.getString("trackId"));
        assertTrue("the checkpoint preserves the later seek", saved.getDouble("position") >= 25);
        Log.i("SonderFadeTest", "same URL reloaded as second-load; early skips and external seek/pause/resume preserved " + saved.getDouble("position"));
    }

    @Test public void chapterTimerUsesTrackIdentityRatherThanLoadIdentity() throws Exception {
        main(() -> { controller.seekTo(10_000); return null; });
        eventually("the chapter seek lands", 5000, () -> main(player::getCurrentPosition) >= 10_000);
        JSArray boundaries = new JSArray();
        boundaries.put(13);
        invoke("setSleep", plugin::setSleep, new JSObject().put("kind", "chapter")
            .put("trackId", "fade-test-track").put("duration", 45).put("boundaries", boundaries)
            .put("fade", true).put("fadeSeconds", 3));
        eventually("the chapter timer pauses at the marker", 6000, () -> !main(player::getPlayWhenReady));
        JSObject saved = NativeSleepCheckpoint.read(context);
        assertNotNull(saved);
        assertEquals("fade-test-track", saved.getString("trackId"));
        assertEquals(13, saved.getDouble("position"), 0.15);
        Log.i("SonderFadeTest", "chapter boundary preserved track identity at " + saved.getDouble("position"));
    }

    @Test public void sleepStopInvalidatesAnEarlierQueuedBridgeSeek() throws Exception {
        main(() -> { controller.seekTo(10_000); return null; });
        eventually("the actual playback position is established", 5000,
            () -> main(player::getCurrentPosition) >= 10_000);
        long beforeSleep = main(SonderAudioService::getSeekGeneration);
        setClock(System.currentTimeMillis() + 1500, 1.5);
        assertTrue("the real timer emits sleepended", sleepEnded.completed.await(5, TimeUnit.SECONDS));
        JSObject checkpoint = NativeSleepCheckpoint.read(context);
        assertNotNull(checkpoint);
        assertTrue("the checkpoint is the stopped position", checkpoint.getDouble("position") >= 10);
        assertTrue("the stopped player is paused", !main(player::getPlayWhenReady));
        assertEquals("first-load", sleepEnded.result.getString("loadId"));
        assertEquals("service", sleepEnded.result.getString("positionSource"));
        assertTrue("sleep advances the native command generation",
            sleepEnded.result.getLong("seekGeneration") > beforeSleep);

        // This command was issued before sleep but reaches the session after its stop.
        JSObject stale = invoke("seek", plugin::seek, new JSObject().put("position", 30)
            .put("seekId", "before-sleep").put("loadId", "first-load")
            .put("seekGeneration", (int) beforeSleep));
        assertTrue("the older seek cannot execute after the sleep stop", stale.optBoolean("seekRejected"));
        assertEquals(checkpoint.getDouble("position"), main(player::getCurrentPosition) / 1000.0, 0.25);
        Log.i("SonderFadeTest", "sleep stop rejected an older bridge seek; checkpoint=" + checkpoint.getDouble("position"));
    }
}
