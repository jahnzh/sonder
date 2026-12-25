package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.content.Context;
import android.os.Looper;
import android.view.KeyEvent;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.SimpleBasePlayer;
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

/** The app swiped away while the book plays on: what the service keeps, and what the page finds when the icon opens the app. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
@UnstableApi
public class PlaceWithoutPageTest extends HeadphoneTest {
    /** The plugin as a page has it, listening to the service. */
    private static final class Page extends SonderAudioPlugin {
        final List<String> told = new ArrayList<>();
        @Override public Context getContext() { return RuntimeEnvironment.getApplication(); }
        @Override protected void notifyListeners(String event, JSObject data) { told.add(event); }

        private Field field(String name) throws Exception {
            Field field = SonderAudioPlugin.class.getDeclaredField(name);
            field.setAccessible(true);
            return field;
        }
        SonderAudioService.ExternalSeekListener listener() throws Exception {
            return (SonderAudioService.ExternalSeekListener) field("externalSeekListener").get(this);
        }
        void opens(String loadId) throws Exception { field("currentLoadId").set(this, loadId); }
        void gone() { handleOnDestroy(); }

        /** What the page is answered; null when nothing is kept. */
        JSObject checkpoint() { return answer().getJSObject("checkpoint"); }

        void clears(JSObject kept) {
            clearCheckpoint(new PluginCall(null, "SonderAudio", "2", "clearCheckpoint", kept) {
                @Override public void resolve() {}
            });
        }

        JSObject answer() {
            JSObject[] answer = new JSObject[1];
            getCheckpoint(new PluginCall(null, "SonderAudio", "1", "getCheckpoint", new JSObject()) {
                @Override public void resolve(JSObject data) { answer[0] = data; }
            });
            shadowOf(Looper.getMainLooper()).idle();
            assertNotNull("the page is answered", answer[0]);
            return answer[0];
        }
    }

    /** A player that is where the test says. */
    private static final class Told extends SimpleBasePlayer {
        private boolean plays;
        private long place;
        Told() { super(Looper.getMainLooper()); }
        void is(boolean plays, long place) {
            this.plays = plays;
            this.place = place;
            invalidateState();
        }
        @Override protected State getState() {
            return new State.Builder().setAvailableCommands(new Player.Commands.Builder().addAllCommands().build())
                .setPlaylist(List.of(new MediaItemData.Builder("track").setMediaItem(new MediaItem.Builder().setMediaId("track").build())
                    .setDurationUs(MINUTES_10 * 1000).build()))
                .setPlaybackState(Player.STATE_READY).setPlayWhenReady(plays, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
                .setContentPositionMs(() -> place).build();
        }
    }

    /** In the place of the service's own player. */
    private static Told told() {
        Told told = new Told();
        SonderSleepTimer.INSTANCE.attach(told, RuntimeEnvironment.getApplication());
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        return told;
    }

    private JSObject kept() { return NativeSleepCheckpoint.read(RuntimeEnvironment.getApplication()); }
    private void forget() {
        RuntimeEnvironment.getApplication().getSharedPreferences("sonder-native-sleep", Context.MODE_PRIVATE).edit().clear().commit();
    }
    /** Where the player is, in seconds; the simulated sound starts some way past the place it was sent to. */
    private double place() { return player.getCurrentPosition() / 1000.0; }
    private void pass(long ms) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms)); }

    @Test public void theIconOpensTheBookWhereItPlaysNow() {
        Told told = told();
        at(1_000);
        told.is(true, 330_000);
        // What a jump of the headphones keeps.
        SonderSleepTimer.INSTANCE.savePlace();
        assertEquals(330, kept().optDouble("position"), 0.001);
        at(46_000);
        told.is(true, 375_000);
        JSObject found = new Page().checkpoint();
        assertNotNull(found);
        assertEquals("book", found.optString("recordingId"));
        assertEquals(375, found.optDouble("position"), 0.001);
        assertEquals(46_000, found.optLong("updatedAt"));
    }

    @Test public void theIconFindsAPausedPlaceAsOldAsThePause() throws Exception {
        playing();
        at(2_000);
        player.pause();
        pass(0);
        at(9_000);
        JSObject found = new Page().checkpoint();
        assertNotNull(found);
        assertEquals(place(), found.optDouble("position"), 1);
        assertEquals(2_000, found.optLong("updatedAt"));
    }

    @Test public void aPageWithTheBookOpenIsNotGivenItsOwnPlaceBack() throws Exception {
        Page page = new Page();
        page.opens("load-1");
        SonderAudioService.setExternalSeekListener(page.listener());
        try {
            playing();
            assertNull(page.checkpoint());
            pass(150_000);
            player.pause();
            pass(0);
            assertNull("the page saves its places itself", kept());
        } finally { SonderAudioService.clearExternalSeekListener(page.listener()); }
    }

    // Reset in Settings loads the page again in the same activity, with the same plugin.
    @Test public void aPageLoadedAgainHoldsNoBook() throws Exception {
        Page page = new Page();
        page.addListener(new PluginCall(null, "SonderAudio", "1", "addListener", new JSObject().put("eventName", "jump")));
        page.opens("load-1");
        SonderAudioService.setExternalSeekListener(page.listener());
        try {
            playing();
            page.removeAllListeners();
            page.addListener(new PluginCall(null, "SonderAudio", "2", "addListener", new JSObject().put("eventName", "jump")));
            JSObject found = page.checkpoint();
            assertNotNull(found);
            assertEquals(place(), found.optDouble("position"), 1);
            after(590_000, KeyEvent.KEYCODE_MEDIA_NEXT);
            assertFalse("the new page cannot make this jump", page.told.contains("jump"));
        } finally { SonderAudioService.clearExternalSeekListener(page.listener()); }
    }

    // The phone may switch off, or Android end the app, with nobody there to ask for the place.
    @Test public void thePlaceIsKeptEveryMinuteWhileItPlays() throws Exception {
        Told told = told();
        at(5_000);
        told.is(true, 100_000);
        pass(59_000);
        assertNull(kept());
        told.is(true, 160_000);
        pass(1_000);
        assertEquals(5_000, kept().optLong("updatedAt"));
        assertEquals(160, kept().optDouble("position"), 0.001);
        at(65_000);
        told.is(true, 220_000);
        pass(60_000);
        assertEquals(65_000, kept().optLong("updatedAt"));
        assertEquals(220, kept().optDouble("position"), 0.001);
        told.is(false, 230_000);
        pass(0);
        assertEquals(230, kept().optDouble("position"), 0.001);
        forget();
        pass(180_000);
        assertNull("nothing new while it stands still", kept());
    }

    @Test public void thePlaceIsKeptAtAPauseAMoveAndTheEndOfTheFile() throws Exception {
        playing();
        at(2_000);
        controller.get().onGetSession(null).getPlayer().pause();
        pass(0);
        assertEquals(2_000, kept().optLong("updatedAt"));
        at(3_000);
        controller.get().onGetSession(null).getPlayer().seekTo(400_000);
        assertEquals(3_000, kept().optLong("updatedAt"));
        assertEquals(400, kept().optDouble("position"), 0.001);
        player.seekTo(MINUTES_10 - 200);
        player.play();
        at(4_000);
        eventually("the file ends", () -> { pass(10); return player.getPlaybackState() == Player.STATE_ENDED; });
        assertEquals(600, kept().optDouble("position"), 0.05);
        assertEquals(4_000, kept().optLong("updatedAt"));
    }

    @Test public void thePlaceIsKeptWhenAndroidEndsTheService() throws Exception {
        playing();
        forget();
        at(7_000);
        double place = place();
        controller.get().onDestroy();
        assertNotNull(kept());
        assertEquals(7_000, kept().optLong("updatedAt"));
        assertEquals(place, kept().optDouble("position"), 1);
    }

    // The page stood still at the pause and saved nothing, and the app was swiped away.
    @Test public void aPauseThePageDidNotSaveIsKeptWhenTheServiceEnds() throws Exception {
        SonderAudioService.setExternalSeekListener(PAGE_WITH_A_BOOK);
        try {
            Told told = told();
            told.is(true, 100_000);
            at(2_000);
            told.is(false, 200_000);
            pass(0);
            assertNull(kept());
            at(9_000);
            SonderSleepTimer.INSTANCE.detach();
        } finally { SonderAudioService.clearExternalSeekListener(PAGE_WITH_A_BOOK); }
        assertNotNull(kept());
        assertEquals(200, kept().optDouble("position"), 0.001);
        assertEquals(2_000, kept().optLong("updatedAt"));
    }

    // The answer reached the page too late, and it opened the book elsewhere: what is kept next must not replace the place.
    @Test public void aPlaceThePageDidNotTakeIsToldUntilItIsCleared() throws Exception {
        Told told = told();
        at(7_200_000);
        told.is(true, 500_000);
        Page page = new Page();
        JSObject first = page.checkpoint();
        NativeSleepCheckpoint.putAside(RuntimeEnvironment.getApplication());
        assertNull(kept());
        page.opens("load-1");
        at(7_300_000);
        told.is(true, 70_000);
        page.gone();

        Page next = new Page();
        JSObject answer = next.answer();
        assertEquals(70, answer.getJSObject("checkpoint").optDouble("position"), 0.001);
        assertEquals(1, answer.getJSONArray("left").length());
        assertEquals(500, answer.getJSONArray("left").getJSONObject(0).optDouble("position"), 0.001);
        next.clears(answer.getJSObject("checkpoint"));
        assertEquals(1, next.answer().getJSONArray("left").length());
        next.clears(first);
        assertFalse(next.answer().has("left"));
    }

    @Test public void nothingIsPutAsideWhenThePageTookThePlaceAndTheNewestFiveStay() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        NativeSleepCheckpoint.putAside(app);
        assertEquals(0, NativeSleepCheckpoint.left(app).length());
        Told told = told();
        for (int i = 1; i <= 7; i++) {
            at(i * 1_000);
            told.is(true, i * 10_000);
            SonderSleepTimer.INSTANCE.savePlace();
            NativeSleepCheckpoint.putAside(app);
        }
        assertEquals(5, NativeSleepCheckpoint.left(app).length());
        assertEquals(30, NativeSleepCheckpoint.left(app).getJSONObject(0).optDouble("position"), 0.001);
        assertEquals(70, NativeSleepCheckpoint.left(app).getJSONObject(4).optDouble("position"), 0.001);
    }

    @Test public void thePlaceIsKeptAsThePageGoes() throws Exception {
        Page page = new Page();
        page.opens("load-1");
        SonderAudioService.setExternalSeekListener(page.listener());
        playing();
        at(8_000);
        assertNull(kept());
        page.gone();
        assertNotNull(kept());
        assertEquals(8_000, kept().optLong("updatedAt"));
    }
}
