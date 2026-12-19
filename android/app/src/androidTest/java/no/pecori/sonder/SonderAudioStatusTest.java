package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.getcapacitor.JSObject;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
@UnstableApi
public class SonderAudioStatusTest {
    private static Object player(Class<?> type, boolean playWhenReady, long positionMs) {
        return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, (proxy, method, args) -> {
            switch (method.getName()) {
                case "getPlayWhenReady": return playWhenReady;
                case "getCurrentPosition": return positionMs;
                case "getDuration": return 600_000L;
                case "getBufferedPosition": return 200_000L;
                case "getPlaybackState": return Player.STATE_READY;
                case "getPlaybackParameters": return new PlaybackParameters(1f);
                default: throw new AssertionError("Unexpected Player method: " + method.getName());
            }
        });
    }

    @Test
    public void correlatedStatusUsesMaskedTransportButServicePosition() throws Exception {
        Field active = SonderAudioService.class.getDeclaredField("activeService");
        active.setAccessible(true);
        Object previous = active.get(null);
        try {
            SonderAudioService service = new SonderAudioService();
            Field player = SonderAudioService.class.getDeclaredField("player");
            player.setAccessible(true);
            player.set(service, player(ExoPlayer.class, true, 120_000));
            active.set(null, service);

            SonderAudioPlugin plugin = new SonderAudioPlugin();
            Field correlated = SonderAudioPlugin.class.getDeclaredField("correlatedSeeks");
            correlated.setAccessible(true);
            correlated.setBoolean(plugin, true);
            Method status = SonderAudioPlugin.class.getDeclaredMethod("buildStatus", Player.class);
            status.setAccessible(true);

            // Pause is already masked by MediaController while the service still reports playing.
            JSObject paused = (JSObject) status.invoke(plugin, player(Player.class, false, 100_000));
            assertTrue(paused.getBool("paused"));
            assertEquals(120.0, paused.getDouble("currentTime"), 0.001);

            // Play is likewise visible immediately even if the service has not caught up yet.
            player.set(service, player(ExoPlayer.class, false, 120_000));
            JSObject playing = (JSObject) status.invoke(plugin, player(Player.class, true, 100_000));
            assertFalse(playing.getBool("paused"));
            assertEquals(120.0, playing.getDouble("currentTime"), 0.001);
        } finally {
            active.set(null, previous);
        }
    }
}
