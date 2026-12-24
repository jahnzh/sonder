package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Looper;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaSession;
import com.getcapacitor.JSObject;
import java.lang.reflect.Field;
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

    private void playing() {
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        player.seekTo(300_000);
        player.setPlayWhenReady(true);
        shadowOf(Looper.getMainLooper()).idle();
    }

    @Test public void aTapOpensTheAppAtTheBookThatPlays() {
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

    @Test public void aPausedBookIsToldAsPaused() {
        playing();
        player.pause();
        Page page = new Page();
        page.opened(tap());
        assertEquals(List.of("openPlaying {\"recordingId\":\"book\",\"playing\":false}"), page.told);
    }

    @Test public void openingTheAppInAnotherWayTellsNothing() {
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
