package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.media3.common.MediaItem;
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
        return player(type, playWhenReady, positionMs, null);
    }

    private static Object player(Class<?> type, boolean playWhenReady, long positionMs, MediaItem item) {
        return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, (proxy, method, args) -> {
            switch (method.getName()) {
                case "getPlayWhenReady": return playWhenReady;
                case "getCurrentPosition": return positionMs;
                case "getDuration": return 600_000L;
                case "getBufferedPosition": return 200_000L;
                case "getPlaybackState": return Player.STATE_READY;
                case "getPlaybackParameters": return new PlaybackParameters(1f);
                case "getCurrentMediaItem": return item;
                default: throw new AssertionError("Unexpected Player method: " + method.getName());
            }
        });
    }

    @Test
    public void bridgeSeekRequiresBothTheExpectedItemAndGeneration() throws Exception {
        Field active = SonderAudioService.class.getDeclaredField("activeService");
        active.setAccessible(true);
        Object previous = active.get(null);
        Field generation = SonderAudioService.class.getDeclaredField("seekGeneration");
        generation.setAccessible(true);
        long previousGeneration = generation.getLong(null);
        try {
            MediaItem oldItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("old-load").build();
            MediaItem newItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("new-load").build();
            final MediaItem[] current = { oldItem };
            final long[] position = { 95_000L };
            ExoPlayer player = (ExoPlayer) Proxy.newProxyInstance(ExoPlayer.class.getClassLoader(),
                new Class<?>[]{ExoPlayer.class}, (proxy, method, args) -> {
                    if (method.getName().equals("getCurrentMediaItem")) return current[0];
                    if (method.getName().equals("seekTo")) { position[0] = (long) args[0]; return null; }
                    throw new AssertionError("Unexpected Player method: " + method.getName());
                });
            SonderAudioService service = new SonderAudioService();
            Field servicePlayer = SonderAudioService.class.getDeclaredField("player");
            servicePlayer.setAccessible(true);
            servicePlayer.set(service, player);
            active.set(null, service);

            generation.setLong(null, 7);
            assertFalse(SonderAudioService.seekFromBridge(7, 160_000, "new-load"));
            assertEquals(95_000L, position[0]);
            current[0] = newItem;
            generation.setLong(null, 8); // A newer external seek executed before the bridge command.
            assertFalse(SonderAudioService.seekFromBridge(7, 160_000, "new-load"));
            assertEquals(95_000L, position[0]);
            assertTrue(SonderAudioService.seekFromBridge(8, 220_000, "new-load"));
            assertEquals(220_000L, position[0]);
            SonderAudioService.invalidateBridgeSeeks();
            assertFalse(SonderAudioService.seekFromBridge(8, 160_000, "new-load"));
            assertEquals(220_000L, position[0]);
            assertTrue(SonderAudioService.seekFromBridge(9, 250_000, "new-load"));
            assertEquals(250_000L, position[0]);
        } finally {
            generation.setLong(null, previousGeneration);
            active.set(null, previous);
        }
    }

    @Test
    public void maskedSeekWaitsForTheRequestedServiceItemAndPosition() throws Exception {
        Field active = SonderAudioService.class.getDeclaredField("activeService");
        active.setAccessible(true);
        Object previous = active.get(null);
        try {
            MediaItem oldItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("old-load").build();
            MediaItem newItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("new-load").build();
            SonderAudioService service = new SonderAudioService();
            Field player = SonderAudioService.class.getDeclaredField("player");
            player.setAccessible(true);
            player.set(service, player(ExoPlayer.class, false, 160_000, oldItem));
            active.set(null, service);

            SonderAudioPlugin plugin = new SonderAudioPlugin();
            Field correlated = SonderAudioPlugin.class.getDeclaredField("correlatedSeeks");
            correlated.setAccessible(true);
            correlated.setBoolean(plugin, true);
            Field inFlight = SonderAudioPlugin.class.getDeclaredField("seekInFlight");
            inFlight.setAccessible(true);
            inFlight.setBoolean(plugin, true);
            Field loadId = SonderAudioPlugin.class.getDeclaredField("maskedSeekLoadId");
            loadId.setAccessible(true);
            loadId.set(plugin, "new-load");
            Field target = SonderAudioPlugin.class.getDeclaredField("maskedSeekTargetMs");
            target.setAccessible(true);
            target.set(plugin, 160_000L);
            Field generation = SonderAudioPlugin.class.getDeclaredField("maskedSeekGeneration");
            generation.setAccessible(true);
            generation.setLong(plugin, SonderAudioService.getSeekGeneration());

            Method status = SonderAudioPlugin.class.getDeclaredMethod("buildStatus", Player.class);
            status.setAccessible(true);
            Player controller = (Player) player(Player.class, false, 160_000, newItem);
            JSObject previousItem = (JSObject) status.invoke(plugin, controller);
            assertTrue(previousItem.getBool("seeking"));
            assertEquals("old-load", previousItem.getString("loadId"));

            player.set(service, player(ExoPlayer.class, false, 0, newItem));
            JSObject initialPlace = (JSObject) status.invoke(plugin, controller);
            assertTrue(initialPlace.getBool("seeking"));
            assertFalse(initialPlace.getBool("seekConfirmed"));

            player.set(service, player(ExoPlayer.class, false, 160_000, newItem));
            generation.setLong(plugin, SonderAudioService.getSeekGeneration() - 1);
            JSObject superseded = (JSObject) status.invoke(plugin, controller);
            assertTrue(superseded.getBool("seeking"));
            assertFalse(superseded.getBool("seekConfirmed"));

            generation.setLong(plugin, SonderAudioService.getSeekGeneration());
            JSObject landed = (JSObject) status.invoke(plugin, controller);
            assertEquals("service", landed.getString("positionSource"));
            assertFalse(landed.getBool("seeking"));
            assertTrue(landed.getBool("seekConfirmed"));
            assertEquals(160.0, landed.getDouble("currentTime"), 0.001);

            // A seek past the known end is confirmed at the actual duration.
            inFlight.setBoolean(plugin, true);
            loadId.set(plugin, "new-load");
            target.set(plugin, 700_000L);
            player.set(service, player(ExoPlayer.class, false, 600_000, newItem));
            JSObject clamped = (JSObject) status.invoke(plugin, controller);
            assertFalse(clamped.getBool("seeking"));
            assertTrue(clamped.getBool("seekConfirmed"));
            assertEquals(600.0, clamped.getDouble("currentTime"), 0.001);
        } finally {
            active.set(null, previous);
        }
    }

    @Test
    public void correlatedStatusIdentifiesTheItemThatSuppliedItsPosition() throws Exception {
        Field active = SonderAudioService.class.getDeclaredField("activeService");
        active.setAccessible(true);
        Object previous = active.get(null);
        try {
            MediaItem oldItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("old-load").build();
            MediaItem newItem = new MediaItem.Builder().setUri("https://example.test/track")
                .setMediaId("new-load").build();
            SonderAudioService service = new SonderAudioService();
            Field player = SonderAudioService.class.getDeclaredField("player");
            player.setAccessible(true);
            player.set(service, player(ExoPlayer.class, false, 30_000, oldItem));
            active.set(null, service);

            SonderAudioPlugin plugin = new SonderAudioPlugin();
            Field correlated = SonderAudioPlugin.class.getDeclaredField("correlatedSeeks");
            correlated.setAccessible(true);
            correlated.setBoolean(plugin, true);
            Method status = SonderAudioPlugin.class.getDeclaredMethod("buildStatus", Player.class);
            status.setAccessible(true);

            Player controller = (Player) player(Player.class, false, 160_000, newItem);
            JSObject stale = (JSObject) status.invoke(plugin, controller);
            assertEquals("old-load", stale.getString("loadId"));
            assertEquals(30.0, stale.getDouble("currentTime"), 0.001);

            player.set(service, player(ExoPlayer.class, false, 160_000, newItem));
            JSObject current = (JSObject) status.invoke(plugin, controller);
            assertEquals("new-load", current.getString("loadId"));
            assertEquals(160.0, current.getDouble("currentTime"), 0.001);
        } finally {
            active.set(null, previous);
        }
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
