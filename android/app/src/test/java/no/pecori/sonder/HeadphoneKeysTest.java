package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.net.Uri;
import android.os.Looper;
import android.view.KeyEvent;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaSession;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/** The keys of headphones, and what the lock screen and Bluetooth are offered. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
@UnstableApi
public class HeadphoneKeysTest extends HeadphoneTest {
    @Test public void nextJumps30SecondsForward() {
        assertEquals(330_000, after(300_000, KeyEvent.KEYCODE_MEDIA_NEXT));
    }

    @Test public void previousJumps30SecondsBack() {
        assertEquals(270_000, after(300_000, KeyEvent.KEYCODE_MEDIA_PREVIOUS));
    }

    @Test public void fastForwardJumps30SecondsForward() {
        assertEquals(330_000, after(300_000, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD));
    }

    @Test public void rewindJumps30SecondsBack() {
        assertEquals(270_000, after(300_000, KeyEvent.KEYCODE_MEDIA_REWIND));
    }

    @Test public void quickPressesAddUp() {
        int next = KeyEvent.KEYCODE_MEDIA_NEXT, previous = KeyEvent.KEYCODE_MEDIA_PREVIOUS;
        assertEquals(390_000, after(300_000, next, next, next));
        assertEquals(240_000, after(300_000, previous, previous, previous, next));
    }

    @Test public void aHeldKeyMakesOneJump() {
        for (int key : new int[]{KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND}) {
            boolean ahead = key == KeyEvent.KEYCODE_MEDIA_NEXT || key == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD;
            after(300_000);
            hold(key, 5);
            assertEquals("key " + key, ahead ? 330_000 : 270_000, player.getCurrentPosition());
            press(key);
            assertEquals("the next press of key " + key, ahead ? 360_000 : 240_000, player.getCurrentPosition());
        }
    }

    @Test public void playAndPauseStayAsTheyWere() {
        assertEquals(300_000, after(300_000, KeyEvent.KEYCODE_MEDIA_PLAY));
        assertTrue(player.getPlayWhenReady());
        press(KeyEvent.KEYCODE_MEDIA_PAUSE);
        assertEquals(false, player.getPlayWhenReady());
    }

    @Test public void withoutThePageAJumpStopsAtTheFilesEdgesAndItsPlaceIsKept() {
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        assertNull(NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication()));
        assertEquals(330_000, after(300_000, KeyEvent.KEYCODE_MEDIA_NEXT));
        JSObject kept = NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication());
        assertNotNull(kept);
        assertEquals("book", kept.optString("recordingId"));
        assertEquals(330.0, kept.optDouble("position"), 0.001);
        assertEquals(0, after(10_000, KeyEvent.KEYCODE_MEDIA_PREVIOUS));
        // The player holds a seek to the end one millisecond before it.
        assertEquals(MINUTES_10 - 1, after(590_000, KeyEvent.KEYCODE_MEDIA_NEXT));
    }

    @Test public void theLockScreenAndBluetoothAreOfferedBothJumps() {
        MediaSession session = controller.get().onGetSession(null);
        for (int command : new int[]{Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_FORWARD, Player.COMMAND_SEEK_BACK})
            assertTrue("command " + command, session.getPlayer().isCommandAvailable(command));
        List<Player.Commands> told = new ArrayList<>();
        Player.Listener listener = new Player.Listener() {
            @Override public void onAvailableCommandsChanged(Player.Commands commands) { told.add(commands); }
        };
        session.getPlayer().addListener(listener);
        player.setMediaItem(new MediaItem.Builder().setUri(Uri.fromFile(audio)).setMediaId("load-2").build());
        shadowOf(Looper.getMainLooper()).idle();
        assertTrue(!told.isEmpty());
        for (Player.Commands commands : told) assertTrue(commands.contains(Player.COMMAND_SEEK_TO_NEXT));
        int before = told.size();
        session.getPlayer().removeListener(listener);
        player.clearMediaItems();
        shadowOf(Looper.getMainLooper()).idle();
        assertEquals(before, told.size());
    }
}
