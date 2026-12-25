package no.pecori.sonder;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.activity.result.ActivityResult;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.ActivityCallback;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.File;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import org.json.JSONArray;

@CapacitorPlugin(name = "SonderAudio")
@UnstableApi
public class SonderAudioPlugin extends Plugin {

    // This shared bridge is registered by both the stable activity and the existing beta activity.
    private final AtomicBoolean updateBusy = new AtomicBoolean(false);
    @Nullable private File pendingUpdate;

    @PluginMethod
    public void installUpdate(PluginCall call) {
        if (!updateBusy.compareAndSet(false, true)) { call.reject("An update is already in progress."); return; }
        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
            try {
                Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName()));
                getActivity().startActivity(settings);
                JSObject result = new JSObject(); result.put("status", "permission");
                call.resolve(result);
            } catch (Exception error) { call.reject("Allow Sonder to install updates in Android settings, then retry."); }
            finally { updateBusy.set(false); }
            return;
        }
        String origin = call.getString("origin");
        String token = call.getString("token");
        String channel = call.getString("channel");
        String digest = call.getString("sha256");
        Double size = number(call, "size"), version = number(call, "versionCode");
        if (size == null || version == null || !finite(size) || !finite(version) ||
            size != Math.floor(size) || version != Math.floor(version)) {
            updateBusy.set(false); call.reject("The update information is invalid."); return;
        }
        new Thread(() -> {
            try {
                File candidate = NativeAppUpdate.download(getContext(), origin, token, channel, digest, size.longValue(), version.longValue());
                getActivity().runOnUiThread(() -> {
                    try {
                        // Recheck the package immediately before asking the system installer.
                        NativeAppUpdate.verify(getContext(), candidate, channel, version.longValue());
                        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls())
                            throw new Exception("Allow Sonder to install updates in Android settings, then retry.");
                        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", candidate);
                        Intent intent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
                        intent.setData(uri);
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        intent.putExtra(Intent.EXTRA_RETURN_RESULT, true);
                        pendingUpdate = candidate;
                        startActivityForResult(call, intent, "updateInstallResult");
                    } catch (Exception error) {
                        candidate.delete(); pendingUpdate = null; updateBusy.set(false);
                        call.reject(error.getMessage() == null ? "Could not open the Android installer. Try again." : error.getMessage());
                    }
                });
            } catch (Exception error) {
                updateBusy.set(false);
                String message = error.getMessage() == null ? "Could not download the update. Try again." : error.getMessage();
                if (error instanceof NativeAppUpdate.Superseded) call.reject(message, "UPDATE_SUPERSEDED");
                else call.reject(message);
            }
        }, "sonder-update-download").start();
    }

    @ActivityCallback
    private void updateInstallResult(PluginCall call, ActivityResult activityResult) {
        if (pendingUpdate != null) pendingUpdate.delete();
        pendingUpdate = null;
        updateBusy.set(false);
        if (call == null) return;
        JSObject result = new JSObject();
        result.put("status", activityResult.getResultCode() == Activity.RESULT_OK ? "installed" : "cancelled");
        call.resolve(result);
    }

    private static final long TICK_INTERVAL_MS = 250L;
    @Nullable private String sleepId;
    private final Runnable sleepFinished = () -> {
        MediaController ctrl = this.controller;
        JSObject event = ctrl != null ? buildStatus(ctrl, true) : new JSObject();
        if ("service".equals(event.optString("positionSource"))) {
            clearMaskedSeek();
            event.put("paused", true);
            event.put("seeking", false);
        }
        if (sleepId != null) event.put("sleepId", sleepId);
        notifyListeners("sleepended", event);
    };

    private static boolean finite(double value) { return !Double.isNaN(value) && !Double.isInfinite(value); }

    // Capacitor's getDouble accepts Integer but not Long, which is how JSON epoch milliseconds arrive.
    @Nullable private static Double number(PluginCall call, String name) {
        Object value = call.getData().opt(name);
        return value instanceof Number ? ((Number) value).doubleValue() : null;
    }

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
    private String currentLoadId;

    @Nullable
    private MediaMetadata pendingMetadata;

    private boolean metadataEmittedForCurrentItem = false;
    private boolean loadingItem = false;
    private boolean lastPlayWhenReady = false;
    private boolean seekInFlight = false;
    private boolean correlatedSeeks = false;
    @Nullable private String maskedSeekLoadId;
    @Nullable private Long maskedSeekTargetMs;
    private long maskedSeekStartedAtMs;
    private long maskedSeekGeneration;
    private boolean maskedSeekConfirmed;

    private final SonderAudioService.ExternalSeekListener externalSeekListener = new SonderAudioService.ExternalSeekListener() {
        @Override public void onExternalSeek(@NonNull Player player, long jumpedFromMs) {
            if (!correlatedSeeks && jumpedFromMs < 0) return;
            JSObject status = buildStatus(player);
            if (currentLoadId == null || currentLoadId.equals(status.optString("loadId"))) {
                clearMaskedSeek();
                status.put("seeking", false);
            }
            status.put("seekOrigin", "external");
            if (jumpedFromMs >= 0) status.put("jumpedFrom", jumpedFromMs / 1000.0);
            notifyListeners("seeked", status);
            notifyListeners("state", status);
        }

        @Override public boolean onJumpPastFile(@NonNull Player player, long deltaMs) {
            // A page that holds no book (the app was swiped away and opened again) cannot make the jump.
            if (currentLoadId == null || !hasListeners("jump")) return false;
            JSObject status = buildStatus(player);
            status.put("jumpSeconds", deltaMs / 1000.0);
            notifyListeners("jump", status);
            return true;
        }

        @Override public boolean holdsBook() { return currentLoadId != null; }
    };
    private final Runnable externalTransportListener = () -> {
        JSObject event = new JSObject();
        event.put("feedbackIntentGeneration", SonderAudioService.getFeedbackTransportGeneration());
        notifyListeners("feedbackTransport", event);
    };

    @Override
    public void load() {
        super.load();
        SonderAudioService.setExternalSeekListener(externalSeekListener);
        SonderAudioService.setExternalTransportListener(externalTransportListener);
    }

    /** Capacitor calls this as a page starts, also when the same activity loads it again: the new page holds no book. */
    @Override
    public void removeAllListeners() {
        super.removeAllListeners();
        currentLoadId = null;
    }

    /** A tap on the media notification: the page is told which recording is in the player, once it listens. */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null || !intent.getBooleanExtra(SonderAudioService.OPEN_PLAYING_EXTRA, false)) return;
        intent.removeExtra(SonderAudioService.OPEN_PLAYING_EXTRA);
        // Recent apps starts the app again with the intent it was first opened with: that is not a tap.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        Player player = SonderAudioService.getActivePlayer();
        String recordingId = SonderSleepTimer.INSTANCE.recordingId();
        if (player == null || recordingId == null) return;
        // For a page that opens the book anew (the app was swiped away), and one that stood still while it played on.
        // It takes this place over only when it is newer than its own.
        SonderSleepTimer.INSTANCE.savePlace();
        JSObject event = new JSObject();
        event.put("recordingId", recordingId);
        event.put("playing", player.getPlayWhenReady() && player.getPlaybackState() != Player.STATE_ENDED);
        notifyListeners("openPlaying", event, true);
    }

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
                Bundle hints = new Bundle();
                hints.putBoolean(SonderAudioService.BRIDGE_CONTROLLER, true);
                controllerFuture = new MediaController.Builder(getContext(), token)
                    .setConnectionHints(hints).buildAsync();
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

    private void clearMaskedSeek() {
        seekInFlight = false;
        maskedSeekLoadId = null;
        maskedSeekTargetMs = null;
        maskedSeekConfirmed = false;
    }

    // MediaController can issue its only discontinuity while the service still holds the old
    // item. A later status may settle that seek only from the new item's actual service position.
    private void reconcileMaskedSeek(@NonNull Player servicePlayer, @Nullable MediaItem item) {
        if (!seekInFlight || maskedSeekLoadId == null || maskedSeekTargetMs == null || item == null ||
            !maskedSeekLoadId.equals(item.mediaId) || maskedSeekGeneration != SonderAudioService.getSeekGeneration()) return;
        long duration = servicePlayer.getDuration();
        long target = duration != C.TIME_UNSET && duration > 0 ? Math.min(maskedSeekTargetMs, duration) : maskedSeekTargetMs;
        long elapsed = Math.max(0L, SystemClock.elapsedRealtime() - maskedSeekStartedAtMs);
        long advanced = servicePlayer.getPlayWhenReady()
            ? (long) (elapsed * Math.max(1f, servicePlayer.getPlaybackParameters().speed)) : 0L;
        long position = Math.max(0L, servicePlayer.getCurrentPosition());
        if (position >= target - 500L && position <= target + advanced + 500L) {
            seekInFlight = false;
            maskedSeekTargetMs = null;
            maskedSeekLoadId = null;
            maskedSeekConfirmed = true;
        }
    }

    private JSObject buildStatus(@NonNull Player controllerPlayer) {
        return buildStatus(controllerPlayer, false);
    }

    private JSObject buildStatus(@NonNull Player controllerPlayer, boolean preferService) {
        Player servicePlayer = (correlatedSeeks || preferService || SonderAudioService.isSleepStopGeneration())
            ? SonderAudioService.getActivePlayer() : null;
        Player ctrl = servicePlayer != null ? servicePlayer : controllerPlayer;
        MediaItem item = ctrl.getCurrentMediaItem();
        if (servicePlayer != null) reconcileMaskedSeek(servicePlayer, item);
        JSObject status = new JSObject();
        long posMs = Math.max(0L, ctrl.getCurrentPosition());
        long durMs = ctrl.getDuration();
        long bufMs = Math.max(0L, ctrl.getBufferedPosition());
        int playbackState = ctrl.getPlaybackState();
        // MediaController masks play/pause commands immediately. The service player can still
        // have the old playWhenReady until that command reaches the session's player thread.
        int transportState = controllerPlayer.getPlaybackState();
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
        status.put("paused", !controllerPlayer.getPlayWhenReady() || transportState == Player.STATE_ENDED || transportState == Player.STATE_IDLE);
        status.put("ended", playbackState == Player.STATE_ENDED);
        status.put("seeking", seekInFlight);
        status.put("readyState", readyState);
        status.put("playbackRate", ctrl.getPlaybackParameters().speed);
        status.put("bufferedEnd", bufMs / 1000.0);
        status.put("src", currentSrc != null ? currentSrc : "");
        // Read the identity from the same player as the position. A MediaController can already
        // be masking a newer item while the service is still reporting the previous one.
        status.put("loadId", item != null ? item.mediaId : "");
        status.put("positionSource", servicePlayer != null ? "service" : "controller");
        status.put("seekConfirmed", maskedSeekConfirmed);
        status.put("seekGeneration", SonderAudioService.getSeekGeneration());
        status.put("feedbackIntentGeneration", SonderAudioService.getFeedbackTransportGeneration());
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
                if (!metadataEmittedForCurrentItem &&
                    (currentLoadId == null || currentLoadId.equals(status.optString("loadId")))) {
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
                JSObject status = buildStatus(ctrl);
                // A queued controller event may belong to an older item even after the service
                // has advanced. Never attach that event to a different item's position.
                String statusLoadId = status.optString("loadId");
                if (newPosition.mediaItem != null && !newPosition.mediaItem.mediaId.equals(statusLoadId)) return;
                if (currentLoadId != null && !currentLoadId.equals(statusLoadId)) return;
                if (correlatedSeeks && maskedSeekTargetMs != null) {
                    notifyListeners("state", status);
                    return;
                }
                seekInFlight = false;
                status.put("seeking", false);
                if (!correlatedSeeks) notifyListeners("seeked", status);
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
        String loadId = call.getString("loadId");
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
            // The first book of this page: a place still kept is one the page did not take.
            if (currentLoadId == null) NativeSleepCheckpoint.putAside(getContext());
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
            clearMaskedSeek();
            currentSrc = url;
            currentLoadId = loadId;
            metadataEmittedForCurrentItem = false;

            ctrl.setPlayWhenReady(false);
            lastPlayWhenReady = false;

            MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(Uri.parse(url));
            if (loadId != null && !loadId.isEmpty()) itemBuilder.setMediaId(loadId);
            else if (trackId != null && !trackId.isEmpty()) itemBuilder.setMediaId(trackId);
            if (trackId != null && !trackId.isEmpty()) {
                Bundle extras = new Bundle();
                extras.putString(SonderSleepTimer.TRACK_ID_EXTRA, trackId);
                itemBuilder.setRequestMetadata(new MediaItem.RequestMetadata.Builder().setExtras(extras).build());
            }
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
        boolean invalidateSeek = Boolean.TRUE.equals(call.getBoolean("invalidateSeek"));
        boolean checkpoint = Boolean.TRUE.equals(call.getBoolean("checkpoint"));
        String pauseLoadId = call.getString("loadId");
        withController(call, ctrl -> {
            if (invalidateSeek && pauseLoadId != null && !pauseLoadId.equals(currentLoadId)) {
                call.resolve(buildStatus(ctrl));
                return;
            }
            if (checkpoint) {
                Player service = SonderAudioService.getActivePlayer();
                MediaItem item = service != null ? service.getCurrentMediaItem() : null;
                if (pauseLoadId == null || !pauseLoadId.equals(currentLoadId) || item == null || !pauseLoadId.equals(item.mediaId)) {
                    call.reject("Could not confirm the playback position. Wait and retry.");
                    return;
                }
                // The service owns the real position; pausing only its controller is asynchronous.
                service.pause();
            }
            if (invalidateSeek) {
                SonderAudioService.invalidateBridgeSeeks();
                clearMaskedSeek();
                Player service = SonderAudioService.getActivePlayer();
                if (service != null) service.pause();
            }
            ctrl.pause();
            JSObject status = buildStatus(ctrl, checkpoint);
            if (invalidateSeek) status.put("seekInvalidated", true);
            call.resolve(status);
        });
    }

    // The controller masks pause immediately even while the service is still playing. Feedback
    // opens the microphone only after the actual service player has been paused on its looper.
    @PluginMethod
    public void pauseForFeedback(PluginCall call) {
        Double generation = number(call, "intentGeneration");
        Double seekGeneration = number(call, "seekGeneration");
        String expectedLoadId = call.getString("loadId");
        if (generation == null || !finite(generation) || generation < 0 || generation != Math.floor(generation) ||
            seekGeneration == null || !finite(seekGeneration) || seekGeneration < 0 || seekGeneration != Math.floor(seekGeneration) || expectedLoadId == null) {
            call.reject("Invalid feedback playback identity.");
            return;
        }
        withController(call, ctrl -> {
            Player service = SonderAudioService.getActivePlayer();
            if (service == null) {
                call.reject("The audiobook player is unavailable.");
                return;
            }
            MediaItem item = service.getCurrentMediaItem();
            boolean matches = generation.longValue() == SonderAudioService.getFeedbackTransportGeneration()
                && seekGeneration.longValue() == SonderAudioService.getSeekGeneration()
                && item != null && expectedLoadId.equals(item.mediaId);
            if (matches) {
                service.pause();
                ctrl.pause();
            }
            JSObject status = buildStatus(ctrl, true);
            status.put("feedbackPauseConfirmed", matches && !service.getPlayWhenReady());
            call.resolve(status);
        });
    }

    @PluginMethod
    public void resumeAfterFeedback(PluginCall call) {
        Double generation = number(call, "intentGeneration");
        Double seekGeneration = number(call, "seekGeneration");
        String expectedLoadId = call.getString("loadId");
        if (generation == null || !finite(generation) || generation < 0 || generation != Math.floor(generation) ||
            seekGeneration == null || !finite(seekGeneration) || seekGeneration < 0 || seekGeneration != Math.floor(seekGeneration) || expectedLoadId == null) {
            call.reject("Invalid feedback playback identity.");
            return;
        }
        withController(call, ctrl -> {
            boolean resumed = SonderAudioService.resumeFeedbackFromBridge(generation.longValue(), seekGeneration.longValue(), expectedLoadId);
            JSObject status = buildStatus(ctrl, true);
            if (resumed) status.put("paused", false);
            status.put("feedbackResumeConfirmed", resumed);
            call.resolve(status);
        });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        Double position = call.getDouble("position");
        if (position == null || position < 0) {
            call.reject("Invalid position");
            return;
        }
        String seekId = call.getString("seekId");
        String seekLoadId = call.getString("loadId");
        Double generation = call.getDouble("seekGeneration");
        long targetMs = (long) (position * 1000.0);
        withController(call, ctrl -> {
            if (seekId != null && generation != null) {
                correlatedSeeks = true;
                clearMaskedSeek();
                if (SonderAudioService.getActivePlayer() == null) {
                    call.reject("Audio service is unavailable");
                    return;
                }
                Player service = SonderAudioService.getActivePlayer();
                MediaItem item = service != null ? service.getCurrentMediaItem() : null;
                if (seekLoadId != null && (!seekLoadId.equals(currentLoadId) || item == null ||
                    !seekLoadId.equals(item.mediaId))) {
                    JSObject status = buildStatus(ctrl);
                    status.put("seekId", seekId);
                    status.put("seekDeferred", true);
                    call.resolve(status);
                    return;
                }
                boolean accepted = SonderAudioService.seekFromBridge(generation.longValue(), targetMs, seekLoadId);
                JSObject status = buildStatus(ctrl);
                status.put("seekId", seekId);
                if (accepted) notifyListeners("seeked", status);
                else status.put("seekRejected", true);
                call.resolve(status);
                return;
            }
            boolean alreadyAtTarget = Math.abs(ctrl.getCurrentPosition() - targetMs) < 50L;
            if (correlatedSeeks && currentLoadId != null) {
                Player service = SonderAudioService.getActivePlayer();
                MediaItem item = service != null ? service.getCurrentMediaItem() : null;
                alreadyAtTarget = item != null && currentLoadId.equals(item.mediaId) &&
                    Math.abs(service.getCurrentPosition() - targetMs) < 50L;
            }
            seekInFlight = !alreadyAtTarget;
            maskedSeekConfirmed = alreadyAtTarget && correlatedSeeks && currentLoadId != null;
            maskedSeekLoadId = seekInFlight && correlatedSeeks ? currentLoadId : null;
            maskedSeekTargetMs = maskedSeekLoadId != null ? targetMs : null;
            maskedSeekGeneration = SonderAudioService.getSeekGeneration();
            maskedSeekStartedAtMs = SystemClock.elapsedRealtime();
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
        String sleepId = call.getString("sleepId");
        Double deadline = number(call, "deadline");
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
            this.sleepId = sleepId;
            timer.setListener(sleepFinished);
            if (kind.equals("clock")) timer.clock(deadline.longValue(), fade, fadeSeconds);
            else if (kind.equals("chapter")) timer.chapter(trackId, boundaries, duration, tail, continues, fade, fadeSeconds);
            else timer.clear();
            call.resolve();
        });
    }

    @PluginMethod
    public void getCheckpoint(PluginCall call) {
        mainHandler.post(() -> {
            // The app was swiped away and opened again: the service may have played on since it last kept its place.
            if (currentLoadId == null) SonderSleepTimer.INSTANCE.savePlace();
            JSObject result = new JSObject();
            JSObject checkpoint = NativeSleepCheckpoint.read(getContext());
            if (checkpoint != null) result.put("checkpoint", checkpoint);
            JSONArray left = NativeSleepCheckpoint.left(getContext());
            if (left.length() > 0) result.put("left", left);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void clearCheckpoint(PluginCall call) {
        String recordingId = call.getString("recordingId");
        String trackId = call.getString("trackId");
        String origin = call.getString("serverOrigin");
        Integer userId = call.getInt("userId");
        Double updatedAt = number(call, "updatedAt");
        if (recordingId != null && trackId != null && origin != null && userId != null && updatedAt != null && finite(updatedAt))
            NativeSleepCheckpoint.clear(getContext(), recordingId, trackId, userId, origin, updatedAt);
        call.resolve();
    }

    @PluginMethod
    public void noteProgress(PluginCall call) {
        Double updatedAt = number(call, "updatedAt");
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
        SonderAudioService.clearExternalSeekListener(externalSeekListener);
        // From here on the service keeps the place; the page's last save may be some seconds old.
        if (currentLoadId != null) SonderSleepTimer.INSTANCE.savePlace();
        SonderAudioService.clearExternalTransportListener(externalTransportListener);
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
