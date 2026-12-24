package no.pecori.sonder;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Process;
import android.os.SystemClock;
import android.view.KeyEvent;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.IntentCompat;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@UnstableApi
public class SonderAudioService extends MediaSessionService {

    private static final ConcurrentHashMap<String, String> REQUEST_HEADERS = new ConcurrentHashMap<>();
    private static volatile DefaultHttpDataSource.Factory activeHttpFactory;
    static final String BRIDGE_CONTROLLER = "no.pecori.sonder.audio.bridge";
    /** On the intent of a tap on the media notification: the app opens at the book that plays. */
    static final String OPEN_PLAYING_EXTRA = "no.pecori.sonder.openPlaying";
    private static long seekGeneration = 0;
    private static long feedbackTransportGeneration = 0;
    private static long sleepStopGeneration = -1;
    @Nullable private static SonderAudioService activeService;
    @Nullable private static ExternalSeekListener externalSeekListener;
    @Nullable private static Runnable externalTransportListener;

    interface ExternalSeekListener {
        /** `jumpedFromMs` is the place a jump of 30 seconds left, or -1 for any other seek. */
        void onExternalSeek(@NonNull Player player, long jumpedFromMs);
        /** A jump past the start or end of the file, for the app to make; false when nobody there listens. */
        boolean onJumpPastFile(@NonNull Player player, long deltaMs);
        /** Whether the page has a book open, and so saves its places itself. */
        boolean holdsBook();
    }

    static void setExternalSeekListener(@Nullable ExternalSeekListener listener) {
        externalSeekListener = listener;
    }

    static void clearExternalSeekListener(@NonNull ExternalSeekListener listener) {
        if (externalSeekListener == listener) externalSeekListener = null;
    }

    static boolean pageHoldsBook() { return externalSeekListener != null && externalSeekListener.holdsBook(); }

    static long getSeekGeneration() {
        return seekGeneration;
    }

    static long getFeedbackTransportGeneration() { return feedbackTransportGeneration; }
    static void setExternalTransportListener(@Nullable Runnable listener) { externalTransportListener = listener; }
    static void clearExternalTransportListener(@NonNull Runnable listener) {
        if (externalTransportListener == listener) externalTransportListener = null;
    }

    /** The check and resume run on the player looper, so an external command cannot slip between them. */
    static boolean resumeFeedbackFromBridge(long expectedGeneration, long expectedSeekGeneration, @Nullable String expectedLoadId) {
        Player current = getActivePlayer();
        if (current == null || expectedGeneration != feedbackTransportGeneration || expectedSeekGeneration != seekGeneration || current.getPlayWhenReady()) return false;
        MediaItem item = current.getCurrentMediaItem();
        if (expectedLoadId == null || item == null || !expectedLoadId.equals(item.mediaId)) return false;
        current.play();
        return current.getPlayWhenReady();
    }

    /** Invalidates bridge seeks that may still be waiting to execute. */
    static void invalidateBridgeSeeks() {
        seekGeneration++;
    }

    /** A sleep stop wins over bridge seeks that have not reached the player yet. */
    static void invalidateBridgeSeeksForSleep() {
        seekGeneration++;
        sleepStopGeneration = seekGeneration;
    }

    static boolean isSleepStopGeneration() {
        return seekGeneration == sleepStopGeneration;
    }

    @Nullable
    static Player getActivePlayer() {
        return activeService != null ? activeService.player : null;
    }

    /** Runs on the player/application looper, atomically with session commands. */
    static boolean seekFromBridge(long expectedGeneration, long targetMs, @Nullable String expectedLoadId) {
        Player current = getActivePlayer();
        if (current == null || expectedGeneration != seekGeneration) return false;
        MediaItem item = current.getCurrentMediaItem();
        if (expectedLoadId != null && (item == null || !expectedLoadId.equals(item.mediaId))) return false;
        current.seekTo(targetMs);
        return true;
    }

    /** Seeks from other MediaSession controllers supersede any UI commands still in transit. */
    private final class SessionPlayer extends JumpPlayer {
        SessionPlayer(@NonNull Player player) { super(player); }

        private boolean fromBridge() {
            MediaSession.ControllerInfo caller = mediaSession != null
                ? mediaSession.getControllerForCurrentRequest() : null;
            return caller != null && caller.getUid() == Process.myUid()
                && caller.getConnectionHints().getBoolean(BRIDGE_CONTROLLER, false);
        }

        private void sessionTransport(@NonNull Runnable action) {
            if (!fromBridge()) {
                feedbackTransportGeneration++;
                if (externalTransportListener != null) externalTransportListener.run();
            }
            action.run();
        }

        private void sessionSeek(@NonNull Runnable action) { sessionSeek(action, -1); }

        private void sessionSeek(@NonNull Runnable action, long jumpedFromMs) {
            boolean fromBridge = fromBridge();
            if (!fromBridge) seekGeneration++;
            action.run();
            if (!fromBridge) SonderSleepTimer.INSTANCE.placeReached();
            if (!fromBridge && externalSeekListener != null && player != null) {
                externalSeekListener.onExternalSeek(player, jumpedFromMs);
            }
        }

        @Override public void play() { sessionTransport(() -> super.play()); }
        @Override public void pause() { sessionTransport(() -> super.pause()); }
        @Override public void stop() { sessionTransport(() -> super.stop()); }
        @Override public void setPlayWhenReady(boolean ready) { sessionTransport(() -> super.setPlayWhenReady(ready)); }
        @Override public void seekTo(long positionMs) { sessionSeek(() -> super.seekTo(positionMs)); }
        @Override public void seekTo(int index, long positionMs) { sessionSeek(() -> super.seekTo(index, positionMs)); }
        @Override public void seekToDefaultPosition() { sessionSeek(() -> super.seekToDefaultPosition()); }
        @Override public void seekToDefaultPosition(int index) { sessionSeek(() -> super.seekToDefaultPosition(index)); }
        @Override void jumpWithinFile(long targetMs, long fromMs) {
            sessionSeek(() -> super.seekTo(targetMs), fromMs);
            // The app's page may be gone, stand still or hold no book. It takes this place over when its own is older.
            SonderSleepTimer.INSTANCE.savePlace();
        }
        @Override boolean jumpInApp(long deltaMs) {
            return externalSeekListener != null && player != null && externalSeekListener.onJumpPastFile(player, deltaMs);
        }
        @Override long nowMs() { return SystemClock.elapsedRealtime(); }
    }

    /** Media3 acts on every repeat Android sends while a key of wired headphones is held; a jump is one per press. */
    private static final MediaSession.Callback ONE_JUMP_PER_PRESS = new MediaSession.Callback() {
        @Override public boolean onMediaButtonEvent(@NonNull MediaSession session, @NonNull MediaSession.ControllerInfo caller,
                                                    @NonNull Intent intent) {
            KeyEvent key = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_KEY_EVENT, KeyEvent.class);
            if (key == null || key.getRepeatCount() == 0) return false;
            switch (key.getKeyCode()) {
                case KeyEvent.KEYCODE_MEDIA_NEXT:
                case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                case KeyEvent.KEYCODE_MEDIA_REWIND:
                    return true;
                default:
                    return false;
            }
        }
    };

    @Nullable
    private ExoPlayer player;

    @Nullable
    private MediaSession mediaSession;

    /**
     * Updates HTTP request headers (e.g., Authorization: Bearer) used by ExoPlayer for subsequent
     * network requests. Passing null or an empty map clears previously set headers.
     */
    public static void setRequestHeaders(@Nullable Map<String, String> headers) {
        REQUEST_HEADERS.clear();
        if (headers != null && !headers.isEmpty()) {
            REQUEST_HEADERS.putAll(headers);
        }
        DefaultHttpDataSource.Factory factory = activeHttpFactory;
        if (factory != null) {
            factory.setDefaultRequestProperties(
                REQUEST_HEADERS.isEmpty() ? Collections.emptyMap() : new HashMap<>(REQUEST_HEADERS)
            );
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeService = this;
        seekGeneration++;
        feedbackTransportGeneration++;

        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setUserAgent("SonderAndroid/1.0");
        if (!REQUEST_HEADERS.isEmpty()) {
            httpFactory.setDefaultRequestProperties(new HashMap<>(REQUEST_HEADERS));
        }
        activeHttpFactory = httpFactory;

        DefaultDataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, httpFactory);
        AudioAttributes audioAttributes = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
            .build();

        player = new ExoPlayer.Builder(this)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
            .setAudioAttributes(audioAttributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setSeekBackIncrementMs(JumpPlayer.JUMP_MS)
            .setSeekForwardIncrementMs(JumpPlayer.JUMP_MS)
            .build();

        Intent openPlaying = new Intent(this, MainActivity.class).putExtra(OPEN_PLAYING_EXTRA, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        mediaSession = new MediaSession.Builder(this, new SessionPlayer(player))
            .setCallback(ONE_JUMP_PER_PRESS)
            .setSessionActivity(PendingIntent.getActivity(this, 0, openPlaying,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .build();
        SonderSleepTimer.INSTANCE.attach(player, this);
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return mediaSession;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        if (player == null || !player.getPlayWhenReady() || player.getMediaItemCount() == 0) {
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        feedbackTransportGeneration++;
        activeHttpFactory = null;
        if (activeService == this) activeService = null;
        if (mediaSession != null) {
            mediaSession.release();
            mediaSession = null;
        }
        SonderSleepTimer.INSTANCE.detach();
        if (player != null) {
            player.release();
            player = null;
        }
        super.onDestroy();
    }
}
