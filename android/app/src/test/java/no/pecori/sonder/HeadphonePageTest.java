package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.os.Looper;
import android.view.KeyEvent;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.lang.reflect.Field;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowSystemClock;

/** What a jump from headphones tells the app's page, and the jumps the page makes itself. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
@UnstableApi
public class HeadphonePageTest extends HeadphoneTest {
    /** What the app's page is told: seeks with the place a jump left, and the jumps it has to make itself. */
    private static final class Page implements SonderAudioService.ExternalSeekListener {
        final List<Long> left = new ArrayList<>(), past = new ArrayList<>();
        @Override public void onExternalSeek(Player player, long jumpedFromMs) { left.add(jumpedFromMs); }
        @Override public boolean onJumpPastFile(Player player, long deltaMs) { past.add(deltaMs); return true; }
        public boolean holdsBook() { return true; }
    }

    @Test public void aJumpTellsThePageThePlaceItLeft() {
        Page page = new Page();
        SonderAudioService.setExternalSeekListener(page);
        try {
            after(300_000, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_REWIND);
            assertEquals(List.of(300_000L, 330_000L), page.left);
            assertEquals(List.of(), page.past);
        } finally { SonderAudioService.clearExternalSeekListener(page); }
    }

    @Test public void aJumpPastTheFileIsThePagesAndSoAreThePressesWhileItLoads() {
        Page page = new Page();
        SonderAudioService.setExternalSeekListener(page);
        try {
            long generation = SonderAudioService.getSeekGeneration();
            assertEquals(590_000, after(590_000, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS));
            assertEquals(List.of(30_000L, 30_000L, -30_000L), page.past);
            assertEquals("the page's own seek is still accepted", generation, SonderAudioService.getSeekGeneration());
            // The next file is there, but not yet the place in it the page goes to.
            player.setMediaItem(player.getCurrentMediaItem().buildUpon().setMediaId("load-2").build());
            shadowOf(Looper.getMainLooper()).idle();
            press(KeyEvent.KEYCODE_MEDIA_NEXT);
            assertEquals(4, page.past.size());
            // Later, jumps within the file are made here again.
            ShadowSystemClock.advanceBy(Duration.ofSeconds(6));
            assertEquals(330_000, after(300_000, KeyEvent.KEYCODE_MEDIA_NEXT));
            assertEquals(4, page.past.size());
            after(10_000, KeyEvent.KEYCODE_MEDIA_PREVIOUS);
            assertEquals(5, page.past.size());
        } finally { SonderAudioService.clearExternalSeekListener(page); }
    }

    @Test public void aJumpKeepsItsPlaceAlsoWhenThePageListens() {
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        Page page = new Page();
        SonderAudioService.setExternalSeekListener(page);
        try {
            after(300_000, KeyEvent.KEYCODE_MEDIA_NEXT);
            JSObject kept = NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication());
            assertNotNull(kept);
            assertEquals(330.0, kept.optDouble("position"), 0.001);
            // The page's own save of the jump is at least as new, so it never takes this place over it.
            assertTrue(kept.optDouble("updatedAt") <= System.currentTimeMillis());
            // After a newer save of the page the next jump is newer again.
            long saved = System.currentTimeMillis() + 60_000;
            SonderSleepTimer.INSTANCE.noteProgress(saved);
            press(KeyEvent.KEYCODE_MEDIA_NEXT);
            assertEquals(saved + 1, NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication()).optDouble("updatedAt"), 0);
        } finally { SonderAudioService.clearExternalSeekListener(page); }
    }

    /** The app swiped away while the book plays and opened again: its page listens, but holds no book. */
    @Test public void aPageThatHoldsNoBookIsGivenNoJump() throws Exception {
        List<String> told = new ArrayList<>();
        SonderAudioPlugin plugin = new SonderAudioPlugin() {
            @Override protected void notifyListeners(String event, JSObject data) { told.add(event); }
        };
        plugin.addListener(new PluginCall(null, "SonderAudio", "1", "addListener", new JSObject().put("eventName", "jump")));
        Field listener = SonderAudioPlugin.class.getDeclaredField("externalSeekListener"), loadId = SonderAudioPlugin.class.getDeclaredField("currentLoadId");
        listener.setAccessible(true);
        loadId.setAccessible(true);
        SonderAudioService.ExternalSeekListener page = (SonderAudioService.ExternalSeekListener) listener.get(plugin);
        SonderAudioService.setExternalSeekListener(page);
        try {
            assertEquals(MINUTES_10 - 1, after(590_000, KeyEvent.KEYCODE_MEDIA_NEXT));
            assertEquals("the next press is not lost either", MINUTES_10 - 1 - 30_000, after(MINUTES_10 - 1, KeyEvent.KEYCODE_MEDIA_PREVIOUS));
            assertFalse(told.contains("jump"));
            loadId.set(plugin, "load-1");
            assertEquals(590_000, after(590_000, KeyEvent.KEYCODE_MEDIA_NEXT));
            assertTrue(told.contains("jump"));
        } finally { SonderAudioService.clearExternalSeekListener(page); }
    }
}
