package no.pecori.sonder;

import android.content.Intent;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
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

public class SonderAudioService extends MediaSessionService {

    private static final ConcurrentHashMap<String, String> REQUEST_HEADERS = new ConcurrentHashMap<>();
    private static volatile DefaultHttpDataSource.Factory activeHttpFactory;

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
            .setSeekBackIncrementMs(15_000L)
            .setSeekForwardIncrementMs(30_000L)
            .build();

        mediaSession = new MediaSession.Builder(this, player).build();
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
        activeHttpFactory = null;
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
