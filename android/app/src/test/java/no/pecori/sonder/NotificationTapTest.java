package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.PendingIntent;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Looper;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaSession;
import com.getcapacitor.JSObject;
import java.lang.reflect.Field;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/** A tap on the media notification: what it starts, and what the app's page is told. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
@UnstableApi
public class NotificationTapTest extends HeadphoneTest {
    /** The plugin as a page has it, with what the page is told. */
    private static final class Page extends SonderAudioPlugin {
        final List<String> told = new ArrayList<>();
        @Override protected void notifyListeners(String event, JSObject data, boolean retain) {
            assertTrue("held until the page listens", retain);
            told.add(event + " " + data);
        }
        void opened(Intent intent) { handleOnNewIntent(intent); }
    }

    private Intent tap() {
        MediaSession session = controller.get().onGetSession(null);
        assertNotNull(session);
        PendingIntent open = session.getSessionActivity();
        assertNotNull("a tap on the notification opens something", open);
        return new Intent(shadowOf(open).getSavedIntent());
    }

    private void playing() throws Exception {
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        player.seekTo(300_000);
        player.setPlayWhenReady(true);
        plays();
    }

    /** The player's own thread works in steps of the simulated clock. */
    private void plays() throws Exception {
        eventually("it plays", () -> {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(10));
            return player.isPlaying();
        });
    }

    private void at(long time) { SonderSleepTimer.INSTANCE.wallClock = () -> time; }

    /** What a page that holds no book takes over after a tap at `time`: the moment the place was reached. */
    private long keptAfterATapAt(long time) {
        shadowOf(Looper.getMainLooper()).idle();
        at(time);
        new Page().opened(tap());
        JSObject kept = NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication());
        assertNotNull(kept);
        assertTrue(kept.optDouble("position") >= 300);
        return kept.optLong("updatedAt");
    }

    // Another device may have gone on since the pause: a place as new as the tap would replace its place.
    @Test public void aPausedPlaceIsAsOldAsThePauseAndAPlayingOneIsNew() throws Exception {
        playing();
        assertEquals(1_000, keptAfterATapAt(1_000));
        at(2_000);
        controller.get().onGetSession(null).getPlayer().pause();
        assertEquals(2_000, keptAfterATapAt(9_000));
        assertEquals("a second tap changes nothing", 2_000, keptAfterATapAt(10_000));
        player.play();
        plays();
        assertEquals(11_000, keptAfterATapAt(11_000));
    }

    @Test public void aSeekWhilePausedIsAsOldAsTheSeek() throws Exception {
        playing();
        at(2_000);
        player.pause();
        shadowOf(Looper.getMainLooper()).idle();
        at(3_000);
        controller.get().onGetSession(null).getPlayer().seekTo(400_000);
        assertEquals(3_000, keptAfterATapAt(9_000));
    }

    @Test public void theSoundLostToAnotherAppAndUnpluggedHeadphonesCountAsAPause() throws Exception {
        AudioManager sound = RuntimeEnvironment.getApplication().getSystemService(AudioManager.class);
        for (int loss : new int[]{AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT}) {
            playing();
            at(2_000 - loss);
            shadowOf(sound).getLastAudioFocusRequest().listener.onAudioFocusChange(loss);
            eventually("the other app has the sound", () -> !player.isPlaying());
            assertEquals(2_000 - loss, keptAfterATapAt(9_000));
            player.pause();
        }
        at(9_000);
        playing();
        at(10_000);
        RuntimeEnvironment.getApplication().sendBroadcast(new Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        eventually("the headphones are out", () -> !player.isPlaying());
        assertEquals(10_000, keptAfterATapAt(20_000));
    }

    // The page opens a paused book at its saved place, and saves its own moves: neither is a newer place.
    @Test public void aPlaceThePageLoadedOrSavedKeepsItsOwnTime() {
        at(5_000);
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 700);
        assertTrue(SonderAudioService.seekFromBridge(SonderAudioService.getSeekGeneration(), 300_000, "load-1"));
        assertEquals(700, keptAfterATapAt(9_000));
        SonderSleepTimer.INSTANCE.noteProgress(6_000);
        assertEquals(6_000, keptAfterATapAt(9_500));
    }

    // The last save can carry the time of a clock ahead of this one: the place reached after it is still the newer.
    @Test public void aPauseAfterASaveFromAFasterClockIsNewer() throws Exception {
        playing();
        SonderSleepTimer.INSTANCE.noteProgress(50_000);
        at(2_000);
        player.pause();
        assertEquals(50_001, keptAfterATapAt(9_000));
    }

    @Test public void aTapOpensTheAppAtTheBookThatPlays() throws Exception {
        playing();
        Intent tap = tap();
        assertEquals(MainActivity.class.getName(), tap.getComponent().getClassName());
        Page page = new Page();
        page.opened(tap);
        assertEquals(List.of("openPlaying {\"recordingId\":\"book\",\"playing\":true}"), page.told);
        page.opened(tap);
        assertEquals("one tap is told once", 1, page.told.size());
    }

    @Test public void aPageThatHoldsNoBookIsGivenThePlaceAndAnotherKeepsItsOwn() throws Exception {
        playing();
        Page holding = new Page();
        Field loadId = SonderAudioPlugin.class.getDeclaredField("currentLoadId");
        loadId.setAccessible(true);
        loadId.set(holding, "load-1");
        holding.opened(tap());
        assertEquals(1, holding.told.size());
        assertNull(NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication()));
        new Page().opened(tap());
        JSObject kept = NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication());
        assertNotNull(kept);
        assertEquals("book", kept.optString("recordingId"));
        assertTrue(kept.optDouble("position") >= 300);
    }

    @Test public void aPausedBookIsToldAsPaused() throws Exception {
        playing();
        player.pause();
        Page page = new Page();
        page.opened(tap());
        assertEquals(List.of("openPlaying {\"recordingId\":\"book\",\"playing\":false}"), page.told);
    }

    @Test public void openingTheAppInAnotherWayTellsNothing() throws Exception {
        playing();
        Page page = new Page();
        page.opened(new Intent(Intent.ACTION_MAIN));
        // The app opened again from Recent apps gets the intent it was first opened with.
        page.opened(tap().addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY));
        assertEquals(List.of(), page.told);
        assertFalse("nothing in the player, nothing to open", toldWithoutBook());
    }

    private boolean toldWithoutBook() {
        Intent tap = tap();
        player.clearMediaItems();
        Page page = new Page();
        page.opened(tap);
        return !page.told.isEmpty();
    }
}
