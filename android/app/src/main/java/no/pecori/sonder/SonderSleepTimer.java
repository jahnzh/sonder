package no.pecori.sonder;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.Bundle;
import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.Player;
import androidx.media3.common.MediaItem;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackParameters;
import com.getcapacitor.JSObject;
import java.util.HashMap;
import java.util.Map;

/** Runs on the playback service's looper even when the Capacitor web view is suspended. */
final class SonderSleepTimer implements Player.Listener {
    static final String TRACK_ID_EXTRA = "no.pecori.sonder.trackId";
    static final SonderSleepTimer INSTANCE = new SonderSleepTimer();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final SleepTimerModel model = new SleepTimerModel();
    @Nullable private Player player;
    @Nullable private Runnable onFinished;
    private float intendedVolume = 1;
    private float appliedVolume = 1;
    private float gain = 1;
    private boolean settingVolume;
    private boolean finishing;
    @Nullable private Chapter chapter;
    @Nullable private Context appContext;
    private final Map<String, ProgressContext> progressContexts = new HashMap<>();
    interface WallClock { long now(); }
    /** The time of day; a test sets its own. */
    WallClock wallClock = System::currentTimeMillis;
    /** When the place the player stands still at was reached; 0 when that is the place the app loaded or last saved. */
    private long reachedAt;
    /** How often the place is kept while the book plays and no page of the app saves it. */
    static final long KEEP_EVERY_MS = 60_000;
    private final Runnable keep = this::keepWhilePlaying;

    private static final class ProgressContext {
        final String recordingId, trackId, origin;
        final int userId;
        long updatedAt;
        ProgressContext(String recordingId, String trackId, int userId, String origin, long updatedAt) {
            this.recordingId = recordingId; this.trackId = trackId; this.userId = userId;
            this.origin = origin; this.updatedAt = updatedAt;
        }
    }

    private static final class Chapter {
        final String trackId;
        final double[] boundaries;
        final double duration, tail, fadeSeconds;
        final boolean continues, fade;
        Chapter(String trackId, double[] boundaries, double duration, double tail, boolean continues,
                boolean fade, double fadeSeconds) {
            this.trackId = trackId; this.boundaries = boundaries; this.duration = duration; this.tail = tail;
            this.continues = continues; this.fade = fade; this.fadeSeconds = fadeSeconds;
        }
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            Player current = player;
            if (current == null) return;
            SleepTimerModel.Step step = model.step(System.currentTimeMillis(), SystemClock.elapsedRealtime(),
                current.getCurrentPosition() / 1000.0, current.getPlaybackParameters().speed,
                !current.getPlayWhenReady(), current.getPlaybackState() == Player.STATE_ENDED);
            if (step.stop) {
                chapter = null;
                finishing = true;
                SonderAudioService.invalidateBridgeSeeksForSleep();
                current.pause();
                if (step.seekTo >= 0) current.seekTo((long) (step.seekTo * 1000));
                saveCheckpoint(current, step.seekTo, true);
                gain = 1;
                applyVolume();
                finishing = false;
                if (onFinished != null) onFinished.run();
            } else {
                gain = step.gain;
                applyVolume();
            }
            if (model.active()) handler.postDelayed(this, model.delay(System.currentTimeMillis(),
                current.getCurrentPosition() / 1000.0, current.getPlaybackParameters().speed, !current.getPlayWhenReady()));
        }
    };

    void attach(@NonNull Player player, @NonNull Context context) {
        detach();
        this.player = player;
        appContext = context.getApplicationContext();
        intendedVolume = appliedVolume = player.getVolume();
        player.addListener(this);
    }

    void detach() {
        // Android ends the service while the book plays. A book that stands still was kept when it stopped.
        if (player != null && player.isPlaying()) savePlaceWithoutPage();
        handler.removeCallbacks(tick);
        handler.removeCallbacks(keep);
        model.reset();
        chapter = null;
        if (player != null) {
            gain = 1;
            applyVolume();
            player.removeListener(this);
        }
        player = null;
        appContext = null;
        reachedAt = 0;
        progressContexts.clear();
    }

    void setListener(@Nullable Runnable listener) { onFinished = listener; }

    void setProgressContext(String recordingId, String trackId, int userId, String origin, long updatedAt) {
        ProgressContext previous = progressContexts.get(trackId);
        if (previous != null && previous.userId == userId && previous.origin.equals(origin) &&
            previous.recordingId.equals(recordingId)) updatedAt = Math.max(updatedAt, previous.updatedAt);
        progressContexts.put(trackId, new ProgressContext(recordingId, trackId, userId, origin, updatedAt));
    }

    void noteProgress(long updatedAt) {
        if (player == null || player.getCurrentMediaItem() == null) return;
        ProgressContext context = progressContexts.get(trackId(player.getCurrentMediaItem()));
        if (context != null) context.updatedAt = Math.max(context.updatedAt, updatedAt);
    }

    /** The recording in the player, or null when the player holds none the app has named. */
    @Nullable String recordingId() {
        if (player == null || player.getCurrentMediaItem() == null) return null;
        ProgressContext context = progressContexts.get(trackId(player.getCurrentMediaItem()));
        return context != null ? context.recordingId : null;
    }

    /**
     * The player stands still at a new place, or was moved from outside the app's page (which saves its own moves and
     * tells of them with `noteProgress`). After the last save known, also when that came from a clock ahead of this one.
     */
    void placeReached() {
        if (player == null || player.getCurrentMediaItem() == null) return;
        ProgressContext context = progressContexts.get(trackId(player.getCurrentMediaItem()));
        reachedAt = Math.max(wallClock.now(), context != null ? context.updatedAt + 1 : 0);
        savePlaceWithoutPage();
    }

    /** A page that holds the book saves its own places; without one the phone may switch off before anybody asks. */
    private void savePlaceWithoutPage() {
        if (!SonderAudioService.pageHoldsBook()) savePlace();
    }

    private void keepWhilePlaying() {
        savePlaceWithoutPage();
        handler.postDelayed(keep, KEEP_EVERY_MS);
    }

    /**
     * Keeps the current place for the app to take over, as after a sleep stop. While the book stands still the place
     * is as old as the moment it was reached: another device may have gone on since, and its place is then the newer.
     */
    void savePlace() {
        if (player != null) saveCheckpoint(player, -1, player.isPlaying());
    }

    private void saveCheckpoint(Player player, double sought, boolean reachedNow) {
        if (appContext == null || player.getCurrentMediaItem() == null) return;
        ProgressContext context = progressContexts.get(trackId(player.getCurrentMediaItem()));
        if (context == null) return;
        long measured = player.getDuration();
        double duration = measured == C.TIME_UNSET ? 0 : Math.max(0, measured / 1000.0);
        double position = sought >= 0 ? sought : Math.max(0, player.getCurrentPosition() / 1000.0);
        long reached = reachedNow ? Math.max(wallClock.now(), context.updatedAt + 1) : Math.max(reachedAt, context.updatedAt);
        // Loaded and never moved, with no save known: not a place anybody chose.
        if (reached <= 0) return;
        context.updatedAt = reached;
        JSObject saved = new JSObject();
        saved.put("recordingId", context.recordingId);
        saved.put("trackId", context.trackId);
        saved.put("userId", context.userId);
        saved.put("serverOrigin", context.origin);
        saved.put("position", position);
        saved.put("duration", duration);
        saved.put("updatedAt", context.updatedAt);
        NativeSleepCheckpoint.save(appContext, saved);
    }

    void clearListener(@NonNull Runnable listener) {
        if (onFinished == listener) onFinished = null;
    }

    void clock(long deadline, boolean fade, double fadeSeconds) {
        chapter = null;
        model.clock(deadline, fade, fadeSeconds);
        schedule();
    }

    void chapter(String trackId, double[] boundaries, double duration, double tail, boolean continues,
                 boolean fade, double fadeSeconds) {
        if (player == null) return;
        chapter = new Chapter(trackId, boundaries, duration, tail, continues, fade, fadeSeconds);
        applyChapter();
        schedule();
    }

    void clear() { chapter = null; model.clear(); schedule(); }

    private void applyChapter() {
        if (player == null || chapter == null) return;
        MediaItem item = player.getCurrentMediaItem();
        if (item == null || !chapter.trackId.equals(trackId(item))) {
            model.waitForTrack();
            return;
        }
        model.chapter(chapter.boundaries, chapter.duration, chapter.tail, chapter.continues,
            player.getCurrentPosition() / 1000.0, chapter.fade, chapter.fadeSeconds);
    }

    private static String trackId(MediaItem item) {
        Bundle extras = item.requestMetadata.extras;
        String trackId = extras != null ? extras.getString(TRACK_ID_EXTRA) : null;
        return trackId != null ? trackId : item.mediaId;
    }

    private void schedule() {
        handler.removeCallbacks(tick);
        handler.post(tick);
    }

    private void applyVolume() {
        if (player == null) return;
        float volume = Math.max(0, Math.min(1, intendedVolume * gain));
        if (Math.abs(player.getVolume() - volume) < 0.00001f) return;
        appliedVolume = volume;
        settingVolume = true;
        player.setVolume(volume);
        settingVolume = false;
    }

    @Override public void onVolumeChanged(float volume) {
        if (settingVolume || Math.abs(volume - appliedVolume) < 0.00001f) return;
        intendedVolume = volume;
        appliedVolume = volume;
        schedule();
    }

    @Override public void onPositionDiscontinuity(@NonNull Player.PositionInfo oldPosition,
                                                   @NonNull Player.PositionInfo newPosition, int reason) {
        if (!finishing && reason == Player.DISCONTINUITY_REASON_SEEK) {
            model.seek(newPosition.positionMs / 1000.0);
            schedule();
        }
    }

    @Override public void onPlaybackStateChanged(int playbackState) {
        if (playbackState == Player.STATE_ENDED) schedule();
    }

    @Override public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) { schedule(); }

    /** A pause, a loss of the sound to another app, unplugged headphones, the end and a stalled stream alike. */
    @Override public void onIsPlayingChanged(boolean isPlaying) {
        handler.removeCallbacks(keep);
        if (isPlaying) handler.postDelayed(keep, KEEP_EVERY_MS);
        else placeReached();
    }

    @Override public void onPlaybackParametersChanged(@NonNull PlaybackParameters parameters) { schedule(); }

    @Override public void onMediaItemTransition(@Nullable MediaItem item, int reason) {
        reachedAt = 0;
        if (chapter != null) { applyChapter(); schedule(); }
    }
}
