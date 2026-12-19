package no.pecori.sonder;

import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.system.Os;
import android.system.OsConstants;
import android.webkit.WebView;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileDescriptor;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;

/** Give the separate live process its own WebView data directory before initialization. */
public final class BetaApplication extends Application {
    private static volatile String liveProfile;
    private static volatile boolean liveProcess;
    private static volatile File liveFiles;
    private static volatile File liveCache;

    @Override
    protected void attachBaseContext(Context base) {
        super.attachBaseContext(base);
        liveProcess = isLiveProcess(base);
        if (!liveProcess || Build.VERSION.SDK_INT < 28) return;
        FileDescriptor fd = null;
        try {
            BetaLiveSessionConfig session = BetaLiveSessionConfig.read(base);
            if (session == null) return;
            String suffix = "sonder_live_" + session.profileId;
            File profile = new File(base.getDataDir(), "app_webview_" + suffix);
            File marker = new File(base.getFilesDir(), "sonder-beta-live-profile-" + session.profileId);
            File files = new File(base.getFilesDir(), "sonder-beta-live-data-" + session.profileId);
            if (Files.exists(profile.toPath(), LinkOption.NOFOLLOW_LINKS)
                    || Files.exists(marker.toPath(), LinkOption.NOFOLLOW_LINKS)
                    || Files.exists(files.toPath(), LinkOption.NOFOLLOW_LINKS)) return;
            fd = Os.open(marker.getAbsolutePath(), OsConstants.O_WRONLY | OsConstants.O_CREAT | OsConstants.O_EXCL | OsConstants.O_NOFOLLOW, 0600);
            byte[] value = session.profileId.getBytes(StandardCharsets.US_ASCII);
            if (Os.write(fd, value, 0, value.length) != value.length) return;
            Os.fsync(fd);
            Os.mkdir(files.getAbsolutePath(), 0700);
            File cache = new File(files, "cache");
            Os.mkdir(cache.getAbsolutePath(), 0700);
            WebView.setDataDirectorySuffix(suffix);
            liveFiles = files;
            liveCache = cache;
            liveProfile = session.profileId;
        } catch (Exception | LinkageError ignored) {
            // The live activity refuses to create a WebView unless this succeeded.
        } finally {
            if (fd != null) try { Os.close(fd); } catch (Exception ignored) { }
        }
    }

    private static boolean isLiveProcess(Context context) {
        try (FileInputStream input = new FileInputStream("/proc/self/cmdline")) {
            byte[] bytes = new byte[256]; int length = input.read(bytes);
            if (length <= 0) return false;
            int end = 0; while (end < length && bytes[end] != 0) end++;
            return new String(bytes, 0, end, StandardCharsets.UTF_8).equals(context.getPackageName() + ":sonder_live");
        } catch (Exception error) { return false; }
    }

    @Override
    public SharedPreferences getSharedPreferences(String name, int mode) {
        return liveProcess ? BetaLiveMemoryPreferences.named(name) : super.getSharedPreferences(name, mode);
    }

    static File liveFiles() {
        File files = liveFiles;
        if (files == null) throw new IllegalStateException("The live storage is unavailable");
        return files;
    }

    static File liveCache() {
        File cache = liveCache;
        if (cache == null) throw new IllegalStateException("The live storage is unavailable");
        return cache;
    }

    @Override public File getFilesDir() {
        if (!liveProcess) return super.getFilesDir();
        return liveFiles != null ? liveFiles : new File(super.getFilesDir(), "sonder-beta-live-unavailable");
    }
    @Override public File getCacheDir() {
        if (!liveProcess) return super.getCacheDir();
        return liveCache != null ? liveCache : new File(super.getFilesDir(), "sonder-beta-live-unavailable/cache");
    }

    public static boolean isIsolated(BetaLiveSessionConfig session) {
        return session != null && session.profileId.equals(liveProfile);
    }
}
