package no.pecori.sonder;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Looper;
import android.os.Process;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import java.util.List;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@UnstableApi
public class BetaLiveAudioService extends MediaSessionService {

    private static final ConcurrentHashMap<String, String> REQUEST_HEADERS = new ConcurrentHashMap<>();
    private static volatile DefaultHttpDataSource.Factory activeHttpFactory;
    private static long seekGeneration = 0;
    private static long sleepStopGeneration = -1;
    @Nullable private static BetaLiveAudioService activeService;
    @Nullable private static ExternalSeekListener externalSeekListener;

    interface ExternalSeekListener {
        void onExternalSeek(@NonNull Player player);
    }

    static void setExternalSeekListener(@Nullable ExternalSeekListener listener) {
        externalSeekListener = listener;
    }

    static void clearExternalSeekListener(@NonNull ExternalSeekListener listener) {
        if (externalSeekListener == listener) externalSeekListener = null;
    }

    static long getSeekGeneration() {
        return seekGeneration;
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

    /** These methods touch only the player in this process; they are never exposed over Binder. */
    @Nullable
    private static BetaLiveAudioService bridgeService() {
        BetaLiveAudioService service = activeService;
        if (Looper.myLooper() != Looper.getMainLooper() || service == null || service.player == null
                || !BetaApplication.isIsolated(BetaLiveSessionConfig.read(service))) return null;
        return service;
    }

    static boolean loadFromBridge(@NonNull MediaItem item, long positionMs) {
        BetaLiveAudioService service = bridgeService();
        if (service == null || positionMs < 0 || item.localConfiguration == null) return false;
        BetaLiveSessionConfig config = BetaLiveSessionConfig.read(service);
        if (!BetaApplication.isIsolated(config) || !BetaLiveAudioAccess.mediaUri(
                BetaApplication.liveFiles(), item.localConfiguration.uri.toString(), config.relayPort)) return false;
        service.player.setPlayWhenReady(false);
        service.player.setMediaItem(item);
        if (positionMs > 0) service.player.seekTo(positionMs);
        service.player.prepare();
        return true;
    }

    static boolean replaceMetadataFromBridge(@NonNull MediaMetadata metadata) {
        BetaLiveAudioService service = bridgeService();
        if (service == null) return false;
        MediaItem current = service.player.getCurrentMediaItem();
        if (current == null) return true;
        BetaLiveSessionConfig config = BetaLiveSessionConfig.read(service);
        if (!BetaApplication.isIsolated(config) || current.localConfiguration == null || !BetaLiveAudioAccess.mediaUri(
                BetaApplication.liveFiles(), current.localConfiguration.uri.toString(), config.relayPort)) return false;
        service.player.replaceMediaItem(service.player.getCurrentMediaItemIndex(), current.buildUpon().setMediaMetadata(metadata).build());
        return true;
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
    private final class SessionPlayer extends ForwardingPlayer {
        SessionPlayer(@NonNull Player player) { super(player); }

        private void sessionSeek(@NonNull Runnable action) {
            // Every MediaSession controller is external to the bridge's direct process-local path.
            seekGeneration++;
            action.run();
            if (externalSeekListener != null && player != null) {
                externalSeekListener.onExternalSeek(player);
            }
        }

        @Override public void seekTo(long positionMs) { sessionSeek(() -> super.seekTo(positionMs)); }
        @Override public void seekTo(int index, long positionMs) { sessionSeek(() -> super.seekTo(index, positionMs)); }
        @Override public void seekToDefaultPosition() { sessionSeek(() -> super.seekToDefaultPosition()); }
        @Override public void seekToDefaultPosition(int index) { sessionSeek(() -> super.seekToDefaultPosition(index)); }
        @Override public void seekBack() { sessionSeek(() -> super.seekBack()); }
        @Override public void seekForward() { sessionSeek(() -> super.seekForward()); }
        @Override public void seekToPrevious() { sessionSeek(() -> super.seekToPrevious()); }
        @Override public void seekToPreviousMediaItem() { sessionSeek(() -> super.seekToPreviousMediaItem()); }
        @Override public void seekToNext() { sessionSeek(() -> super.seekToNext()); }
        @Override public void seekToNextMediaItem() { sessionSeek(() -> super.seekToNextMediaItem()); }
    }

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

        BetaLiveSessionConfig config = BetaLiveSessionConfig.read(this);
        if (!BetaApplication.isIsolated(config)) { stopSelf(); return; }
        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(false)
            .setUserAgent("SonderAndroid/1.0");
        if (!REQUEST_HEADERS.isEmpty()) {
            httpFactory.setDefaultRequestProperties(new HashMap<>(REQUEST_HEADERS));
        }
        activeHttpFactory = httpFactory;

        DefaultDataSource.Factory delegate = new DefaultDataSource.Factory(this, httpFactory);
        DataSource.Factory dataSourceFactory = () -> new BetaLiveDataSource(delegate.createDataSource(), BetaApplication.liveFiles(), config.relayPort);
        AudioAttributes audioAttributes = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
            .build();

        player = new ExoPlayer.Builder(this)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
            .setAudioAttributes(audioAttributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setSeekBackIncrementMs(15_000L)
            .setSeekForwardIncrementMs(30_000L)
            .build();

        MediaSession.Callback callback = new MediaSession.Callback() {
            @NonNull @Override
            public MediaSession.ConnectionResult onConnect(@NonNull MediaSession session, @NonNull MediaSession.ControllerInfo controller) {
                int uid = controller.getUid();
                if (!BetaLiveAudioAccess.accepts(uid, Process.myUid(), controller.isTrusted())) return MediaSession.ConnectionResult.reject();
                MediaSession.ConnectionResult.AcceptedResultBuilder result = new MediaSession.ConnectionResult.AcceptedResultBuilder(session);
                if (!BetaLiveAudioAccess.mayLoad(uid, Process.myUid(), false)) {
                    result.setAvailablePlayerCommands(MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS.buildUpon()
                            .remove(Player.COMMAND_SET_MEDIA_ITEM).remove(Player.COMMAND_CHANGE_MEDIA_ITEMS).build());
                }
                return result.build();
            }

            @NonNull @Override
            public ListenableFuture<List<MediaItem>> onAddMediaItems(@NonNull MediaSession session,
                    @NonNull MediaSession.ControllerInfo controller, @NonNull List<MediaItem> items) {
                return Futures.immediateFailedFuture(new SecurityException("Live playlists are restricted to the in-process bridge"));
            }
        };
        Intent openApp = new Intent(this, BetaLiveActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent sessionActivity = PendingIntent.getActivity(this, 0, openApp,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        mediaSession = new MediaSession.Builder(this, new SessionPlayer(player))
            .setCallback(callback).setSessionActivity(sessionActivity).build();
        BetaLiveSleepTimer.INSTANCE.attach(player, this);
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
        activeHttpFactory = null;
        if (activeService == this) activeService = null;
        if (mediaSession != null) {
            mediaSession.release();
            mediaSession = null;
        }
        BetaLiveSleepTimer.INSTANCE.detach();
        if (player != null) {
            player.release();
            player = null;
        }
        super.onDestroy();
    }
}
