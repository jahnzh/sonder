package no.pecori.sonder;

import android.content.ComponentName;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.common.util.concurrent.ListenableFuture;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

@CapacitorPlugin(name = "SonderAudio")
public class SonderAudioPlugin extends Plugin {

    private static final long TICK_INTERVAL_MS = 250L;
    private final Runnable sleepFinished = () -> notifyListeners("sleepended", new JSObject());

    private static boolean finite(double value) { return !Double.isNaN(value) && !Double.isInfinite(value); }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            MediaController ctrl = controller;
            if (ctrl != null && ctrl.isPlaying()) {
                notifyListeners("timeupdate", buildStatus(ctrl));
                mainHandler.postDelayed(this, TICK_INTERVAL_MS);
            }
        }
    };

    @Nullable
    private ListenableFuture<MediaController> controllerFuture;

    @Nullable
    private MediaController controller;

    @Nullable
    private String currentSrc;

    @Nullable
    private MediaMetadata pendingMetadata;

    private boolean metadataEmittedForCurrentItem = false;
    private boolean loadingItem = false;
    private boolean lastPlayWhenReady = false;
    private boolean seekInFlight = false;

    private interface ControllerTask {
        void run(@NonNull MediaController ctrl);
    }

    private void withController(@Nullable PluginCall call, @NonNull ControllerTask task) {
        mainHandler.post(() -> {
            if (controller != null) {
                task.run(controller);
                return;
            }
            if (controllerFuture == null) {
                SessionToken token = new SessionToken(
                    getContext(),
                    new ComponentName(getContext(), SonderAudioService.class)
                );
                controllerFuture = new MediaController.Builder(getContext(), token).buildAsync();
            }
            ListenableFuture<MediaController> future = controllerFuture;
            future.addListener(
                () -> {
                    try {
                        MediaController ctrl = future.get();
                        if (controller == null) {
                            controller = ctrl;
                            ctrl.addListener(playerListener);
                        }
                        task.run(controller);
                    } catch (Exception e) {
                        controllerFuture = null;
                        if (call != null) {
                            call.reject("Failed to connect to SonderAudioService", e);
                        }
                    }
                },
                ContextCompat.getMainExecutor(getContext())
            );
        });
    }

    private void startTicker() {
        mainHandler.removeCallbacks(ticker);
        mainHandler.postDelayed(ticker, TICK_INTERVAL_MS);
    }

    private void stopTicker() {
        mainHandler.removeCallbacks(ticker);
    }

    private JSObject buildStatus(@NonNull MediaController ctrl) {
        JSObject status = new JSObject();
        long posMs = Math.max(0L, ctrl.getCurrentPosition());
        long durMs = ctrl.getDuration();
        long bufMs = Math.max(0L, ctrl.getBufferedPosition());
        int playbackState = ctrl.getPlaybackState();
        int readyState;
        if (playbackState == Player.STATE_READY || playbackState == Player.STATE_ENDED) {
            readyState = 4;
        } else if (playbackState == Player.STATE_BUFFERING) {
            readyState = 2;
        } else {
            readyState = 0;
        }

        status.put("currentTime", posMs / 1000.0);
        status.put("duration", (durMs != C.TIME_UNSET && durMs > 0) ? (durMs / 1000.0) : 0.0);
        status.put("paused", !ctrl.getPlayWhenReady() || playbackState == Player.STATE_ENDED || playbackState == Player.STATE_IDLE);
        status.put("ended", playbackState == Player.STATE_ENDED);
        status.put("seeking", seekInFlight);
        status.put("readyState", readyState);
        status.put("playbackRate", ctrl.getPlaybackParameters().speed);
        status.put("bufferedEnd", bufMs / 1000.0);
        status.put("src", currentSrc != null ? currentSrc : "");
        return status;
    }

    private MediaMetadata buildMediaMetadata(
        @Nullable String title,
        @Nullable String artist,
        @Nullable String album,
        @Nullable String artworkUrl
    ) {
        MediaMetadata.Builder builder = new MediaMetadata.Builder();
        if (title != null && !title.isEmpty()) builder.setTitle(title);
        if (artist != null && !artist.isEmpty()) builder.setArtist(artist);
        if (album != null && !album.isEmpty()) builder.setAlbumTitle(album);
        if (artworkUrl != null && !artworkUrl.isEmpty()) {
            builder.setArtworkUri(Uri.parse(artworkUrl));
        }
        return builder.build();
    }

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onPlaybackStateChanged(int playbackState) {
            MediaController ctrl = controller;
            if (ctrl == null) return;
            JSObject status = buildStatus(ctrl);
            if (playbackState == Player.STATE_READY) {
                if (!metadataEmittedForCurrentItem) {
                    metadataEmittedForCurrentItem = true;
                    notifyListeners("loadedmetadata", status);
                }
                notifyListeners("canplay", status);
                if (ctrl.isPlaying()) startTicker();
            } else if (playbackState == Player.STATE_BUFFERING) {
                notifyListeners("waiting", status);
            } else if (playbackState == Player.STATE_ENDED) {
                stopTicker();
                notifyListeners("ended", status);
            }
            notifyListeners("state", status);
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            MediaController ctrl = controller;
            if (ctrl == null) return;
            boolean wasPlayWhenReady = lastPlayWhenReady;
            lastPlayWhenReady = playWhenReady;
            JSObject status = buildStatus(ctrl);
            if (!loadingItem && wasPlayWhenReady && !playWhenReady && ctrl.getPlaybackState() != Player.STATE_ENDED) {
                stopTicker();
                notifyListeners("pause", status);
            }
            notifyListeners("state", status);
        }

        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            MediaController ctrl = controller;
            if (ctrl == null) return;
            JSObject status = buildStatus(ctrl);
            if (isPlaying) {
                startTicker();
                notifyListeners("playing", status);
            } else {
                stopTicker();
            }
            notifyListeners("state", status);
        }

        @Override
        public void onPositionDiscontinuity(
            @NonNull Player.PositionInfo oldPosition,
            @NonNull Player.PositionInfo newPosition,
            int reason
        ) {
            MediaController ctrl = controller;
            if (ctrl == null) return;
            if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                seekInFlight = false;
                JSObject status = buildStatus(ctrl);
                notifyListeners("seeked", status);
                notifyListeners("state", status);
            }
        }

        @Override
        public void onPlaybackParametersChanged(@NonNull PlaybackParameters playbackParameters) {
            MediaController ctrl = controller;
            if (ctrl == null) return;
            JSObject status = buildStatus(ctrl);
            notifyListeners("ratechange", status);
            notifyListeners("state", status);
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            stopTicker();
            MediaController ctrl = controller;
            JSObject errObj = ctrl != null ? buildStatus(ctrl) : new JSObject();
            errObj.put("message", error.getMessage() != null ? error.getMessage() : "Playback error");
            notifyListeners("error", errObj);
            if (ctrl != null) {
                notifyListeners("state", buildStatus(ctrl));
            }
        }
    };

    @PluginMethod
    public void load(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("Missing url");
            return;
        }
        String mimeType = call.getString("mimeType");
        String trackId = call.getString("trackId");
        JSObject checkpoint = call.getObject("checkpoint");
        JSObject headersObj = call.getObject("headers");
        Map<String, String> headers = new HashMap<>();
        if (headersObj != null && !url.startsWith("file://")) {
            Iterator<String> keys = headersObj.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String value = headersObj.getString(key);
                if (value != null) headers.put(key, value);
            }
        }
        String title = call.getString("title");
        String artist = call.getString("artist");
        String album = call.getString("album");
        String artworkUrl = call.getString("artworkUrl");
        Double position = call.getDouble("position");

        withController(call, ctrl -> {
            SonderAudioService.setRequestHeaders(headers.isEmpty() ? null : headers);
            if (checkpoint != null && trackId != null && trackId.equals(checkpoint.getString("trackId"))) {
                String recordingId = checkpoint.getString("recordingId");
                String origin = checkpoint.getString("serverOrigin");
                int userId = checkpoint.optInt("userId", 0);
                double updatedAt = checkpoint.optDouble("updatedAt", 0);
                if (recordingId != null && !recordingId.isEmpty() && origin != null && userId > 0 && finite(updatedAt))
                    SonderSleepTimer.INSTANCE.setProgressContext(recordingId, trackId, userId, origin, (long) updatedAt);
            }
            loadingItem = true;
            stopTicker();
            seekInFlight = false;
            currentSrc = url;
            metadataEmittedForCurrentItem = false;

            ctrl.setPlayWhenReady(false);
            lastPlayWhenReady = false;

            MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(Uri.parse(url));
            if (trackId != null && !trackId.isEmpty()) itemBuilder.setMediaId(trackId);
            if (mimeType != null && !mimeType.isEmpty()) {
                itemBuilder.setMimeType(mimeType);
            }
            if (title != null || artist != null || album != null || artworkUrl != null) {
                pendingMetadata = buildMediaMetadata(title, artist, album, artworkUrl);
            }
            if (pendingMetadata != null) {
                itemBuilder.setMediaMetadata(pendingMetadata);
            }

            ctrl.setMediaItem(itemBuilder.build());
            if (position != null && position > 0) {
                ctrl.seekTo((long) (position * 1000.0));
            }
            ctrl.prepare();
            loadingItem = false;
            call.resolve(buildStatus(ctrl));
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        withController(call, ctrl -> {
            ctrl.play();
            call.resolve(buildStatus(ctrl));
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        withController(call, ctrl -> {
            ctrl.pause();
            call.resolve(buildStatus(ctrl));
        });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        Double position = call.getDouble("position");
        if (position == null || position < 0) {
            call.reject("Invalid position");
            return;
        }
        long targetMs = (long) (position * 1000.0);
        withController(call, ctrl -> {
            boolean alreadyAtTarget = Math.abs(ctrl.getCurrentPosition() - targetMs) < 50L;
            seekInFlight = !alreadyAtTarget;
            ctrl.seekTo(targetMs);
            JSObject status = buildStatus(ctrl);
            if (alreadyAtTarget) {
                notifyListeners("seeked", status);
            }
            call.resolve(status);
        });
    }

    @PluginMethod
    public void setPlaybackRate(PluginCall call) {
        Double rate = call.getDouble("rate");
        if (rate == null) {
            call.reject("Missing rate");
            return;
        }
        float clamped = (float) Math.max(0.5, Math.min(3.0, rate));
        withController(call, ctrl -> {
            ctrl.setPlaybackParameters(new PlaybackParameters(clamped, 1.0f));
            call.resolve(buildStatus(ctrl));
        });
    }

    @PluginMethod
    public void setSleep(PluginCall call) {
        String kind = call.getString("kind", "off");
        Double deadline = call.getDouble("deadline");
        Double duration = call.getDouble("duration");
        String trackId = call.getString("trackId");
        Double fadeSeconds = call.getDouble("fadeSeconds", 30.0);
        Double tail = call.getDouble("tailSeconds", 0.0);
        boolean fade = Boolean.TRUE.equals(call.getBoolean("fade", false));
        boolean continues = Boolean.TRUE.equals(call.getBoolean("continues", false));
        if ((!kind.equals("off") && !kind.equals("clock") && !kind.equals("chapter")) ||
            (kind.equals("clock") && (deadline == null || !finite(deadline))) ||
            (kind.equals("chapter") && (trackId == null || trackId.isEmpty() || duration == null || !finite(duration) || duration <= 0)) ||
            fadeSeconds == null || !finite(fadeSeconds) || fadeSeconds <= 0 ||
            tail == null || !finite(tail) || tail < 0) {
            call.reject("Invalid sleep timer");
            return;
        }
        JSArray array = call.getArray("boundaries", new JSArray());
        double[] boundaries = new double[array.length()];
        for (int i = 0; i < boundaries.length; i++) {
            boundaries[i] = array.optDouble(i, Double.NaN);
            if (!finite(boundaries[i]) || boundaries[i] < 0) {
                call.reject("Invalid chapter boundary");
                return;
            }
        }
        withController(call, ctrl -> {
            SonderSleepTimer timer = SonderSleepTimer.INSTANCE;
            timer.setListener(sleepFinished);
            if (kind.equals("clock")) timer.clock(deadline.longValue(), fade, fadeSeconds);
            else if (kind.equals("chapter")) timer.chapter(trackId, boundaries, duration, tail, continues, fade, fadeSeconds);
            else timer.clear();
            call.resolve();
        });
    }

    @PluginMethod
    public void getCheckpoint(PluginCall call) {
        JSObject result = new JSObject();
        JSObject checkpoint = NativeSleepCheckpoint.read(getContext());
        if (checkpoint != null) result.put("checkpoint", checkpoint);
        call.resolve(result);
    }

    @PluginMethod
    public void clearCheckpoint(PluginCall call) {
        String recordingId = call.getString("recordingId");
        String trackId = call.getString("trackId");
        String origin = call.getString("serverOrigin");
        Integer userId = call.getInt("userId");
        Double updatedAt = call.getDouble("updatedAt");
        if (recordingId != null && trackId != null && origin != null && userId != null && updatedAt != null)
            NativeSleepCheckpoint.clear(getContext(), recordingId, trackId, userId, origin, updatedAt);
        call.resolve();
    }

    @PluginMethod
    public void noteProgress(PluginCall call) {
        Double updatedAt = call.getDouble("updatedAt");
        if (updatedAt == null || !finite(updatedAt)) { call.reject("Invalid progress time"); return; }
        withController(call, ctrl -> {
            SonderSleepTimer.INSTANCE.noteProgress(updatedAt.longValue());
            call.resolve();
        });
    }

    @PluginMethod
    public void setMetadata(PluginCall call) {
        String title = call.getString("title");
        String artist = call.getString("artist");
        String album = call.getString("album");
        String artworkUrl = call.getString("artworkUrl");

        withController(call, ctrl -> {
            MediaMetadata.Builder builder = pendingMetadata != null
                ? pendingMetadata.buildUpon()
                : new MediaMetadata.Builder();
            if (title != null) builder.setTitle(title);
            if (artist != null) builder.setArtist(artist);
            if (album != null) builder.setAlbumTitle(album);
            if (artworkUrl != null && !artworkUrl.isEmpty()) {
                builder.setArtworkUri(Uri.parse(artworkUrl));
            }
            pendingMetadata = builder.build();

            MediaItem current = ctrl.getCurrentMediaItem();
            if (current != null) {
                ctrl.replaceMediaItem(
                    ctrl.getCurrentMediaItemIndex(),
                    current.buildUpon().setMediaMetadata(pendingMetadata).build()
                );
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        withController(call, ctrl -> call.resolve(buildStatus(ctrl)));
    }

    @Override
    protected void handleOnDestroy() {
        stopTicker();
        SonderSleepTimer.INSTANCE.clearListener(sleepFinished);
        if (controller != null) {
            controller.removeListener(playerListener);
            controller = null;
        }
        if (controllerFuture != null) {
            MediaController.releaseFuture(controllerFuture);
            controllerFuture = null;
        }
        super.handleOnDestroy();
    }
}
