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

    final long after(long from, int... keys) {
        player.seekTo(from);
        shadowOf(Looper.getMainLooper()).idle();
        for (int key : keys) press(key);
        return player.getCurrentPosition();
    }
}
