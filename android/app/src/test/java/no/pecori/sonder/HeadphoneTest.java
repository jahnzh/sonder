package no.pecori.sonder;

import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Looper;
import android.view.KeyEvent;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import java.io.File;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.time.Duration;
import org.junit.After;
import org.junit.Before;
import org.robolectric.Robolectric;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ServiceController;

/** The real service and player with a file of ten minutes, and keys pressed as Android delivers them. */
@UnstableApi
abstract class HeadphoneTest {
    static final long MINUTES_10 = 600_000;
    ServiceController<SonderAudioService> controller;
    Player player;
    File audio;

    private static File silence(long ms) throws Exception {
        int bytes = (int) (8 * ms);
        ByteBuffer head = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        head.put("RIFF".getBytes()).putInt(36 + bytes).put("WAVEfmt ".getBytes()).putInt(16).putShort((short) 1).putShort((short) 1)
            .putInt(8000).putInt(8000).putShort((short) 1).putShort((short) 8).put("data".getBytes()).putInt(bytes);
        File file = File.createTempFile("headphones", ".wav");
        try (RandomAccessFile out = new RandomAccessFile(file, "rw")) { out.write(head.array()); out.setLength(44 + bytes); }
        return file;
    }

    interface Condition { boolean check(); }

    static void eventually(String what, Condition condition) throws Exception {
        for (long end = System.nanoTime() + 10_000_000_000L; System.nanoTime() < end; Thread.sleep(10)) {
            shadowOf(Looper.getMainLooper()).idle();
            if (condition.check()) return;
        }
        assertTrue(what, condition.check());
    }

    @Before public void setUp() throws Exception {
        // Before every time a test names: a stall of the player while it starts is a place reached, too.
        at(1);
        controller = Robolectric.buildService(SonderAudioService.class).create();
        player = SonderAudioService.getActivePlayer();
        assertNotNull(player);
        audio = silence(MINUTES_10);
        Bundle extras = new Bundle();
        extras.putString(SonderSleepTimer.TRACK_ID_EXTRA, "track");
        player.setMediaItem(new MediaItem.Builder().setUri(Uri.fromFile(audio)).setMediaId("load-1")
            .setRequestMetadata(new MediaItem.RequestMetadata.Builder().setExtras(extras).build()).build());
        player.prepare();
        eventually("the file is ready", () -> {
            PlaybackException error = player.getPlayerError();
            if (error != null) throw new AssertionError(error);
            return player.getPlaybackState() == Player.STATE_READY && player.getDuration() == MINUTES_10;
        });
    }

    @After public void tearDown() {
        controller.destroy();
        SonderSleepTimer.INSTANCE.wallClock = System::currentTimeMillis;
        audio.delete();
        RuntimeEnvironment.getApplication().getSharedPreferences("sonder-native-sleep", Context.MODE_PRIVATE).edit().clear().commit();
    }

    /** One press, the way MediaButtonReceiver and the system hand it to a MediaSessionService. */
    final void press(int key) {
        for (int action : new int[]{KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
            Intent intent = new Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(Intent.EXTRA_KEY_EVENT, new KeyEvent(action, key));
            intent.setClass(RuntimeEnvironment.getApplication(), SonderAudioService.class);
            controller.withIntent(intent).startCommand(0, 1);
            shadowOf(Looper.getMainLooper()).idle();
        }
    }

    /** A key held down, as Android sends it: the first key-down, its repeats, and the key-up. */
    final void hold(int key, int repeats) {
        for (int i = 0; i <= repeats + 1; i++) {
            KeyEvent event = new KeyEvent(0, i * 50L, i > repeats ? KeyEvent.ACTION_UP : KeyEvent.ACTION_DOWN, key, i > repeats ? 0 : i);
            Intent intent = new Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(Intent.EXTRA_KEY_EVENT, event);
            intent.setClass(RuntimeEnvironment.getApplication(), SonderAudioService.class);
            controller.withIntent(intent).startCommand(0, 1);
            shadowOf(Looper.getMainLooper()).idle();
        }
    }

    final long after(long from, int... keys) {
        player.seekTo(from);
        shadowOf(Looper.getMainLooper()).idle();
        for (int key : keys) press(key);
        return player.getCurrentPosition();
    }

    final void playing() throws Exception {
        SonderSleepTimer.INSTANCE.setProgressContext("book", "track", 1, "https://fixture.invalid", 0);
        player.seekTo(300_000);
        player.setPlayWhenReady(true);
        plays();
    }

    /** The player's own thread works in steps of the simulated clock. */
    final void plays() throws Exception {
        eventually("it plays", () -> {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(10));
            return player.isPlaying();
        });
    }

    final void at(long time) { SonderSleepTimer.INSTANCE.wallClock = () -> time; }

    /** A page of the app with a book open. */
    static final SonderAudioService.ExternalSeekListener PAGE_WITH_A_BOOK = new SonderAudioService.ExternalSeekListener() {
        @Override public void onExternalSeek(Player player, long jumpedFromMs) {}
        @Override public boolean onJumpPastFile(Player player, long deltaMs) { return true; }
        public boolean holdsBook() { return true; }
    };
}
