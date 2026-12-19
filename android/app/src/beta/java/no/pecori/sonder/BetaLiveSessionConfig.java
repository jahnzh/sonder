package no.pecori.sonder;

import android.content.Context;
import android.os.Process;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** A live session is opt-in and described only by a private beta app file. */
public final class BetaLiveSessionConfig {
    public final int relayPort;
    public final int apiPort;
    public final String capability;
    public final String profileId;
    public final boolean fixtureBridgeFailure;
    public final boolean fixtureProbeFailure;

    private BetaLiveSessionConfig(JSONObject json) throws Exception {
        relayPort = json.getInt("relayPort");
        apiPort = json.getInt("apiPort");
        capability = json.getString("capability");
        profileId = json.getString("profileId");
        fixtureBridgeFailure = json.optBoolean("fixtureBridgeFailure", false);
        fixtureProbeFailure = json.optBoolean("fixtureProbeFailure", false);
        if (json.getInt("version") != 1 || relayPort < 1024 || relayPort > 65535 || apiPort < 1024 || apiPort > 65535
                || relayPort != apiPort || !capability.matches("[a-f0-9]{64}") || !profileId.matches("[a-f0-9]{32}")) {
            throw new IllegalArgumentException();
        }
    }

    public static BetaLiveSessionConfig read(Context context) {
        FileDescriptor descriptor = null;
        try {
            File directory = new File(context.getApplicationInfo().dataDir, "files");
            StructStat parent = Os.lstat(directory.getAbsolutePath());
            if (!OsConstants.S_ISDIR(parent.st_mode) || parent.st_uid != Process.myUid()) return null;
            File link = new File(directory, "sonder-beta-live.json");
            if (!OsConstants.S_ISLNK(Os.lstat(link.getAbsolutePath()).st_mode)) return null;
            String target = Os.readlink(link.getAbsolutePath());
            if (!BetaLiveSessionFile.validTarget(target)) return null;
            descriptor = Os.open(new File(directory, target).getAbsolutePath(),
                    OsConstants.O_RDONLY | OsConstants.O_CLOEXEC | OsConstants.O_NOFOLLOW, 0);
            StructStat file = Os.fstat(descriptor);
            if (!OsConstants.S_ISREG(file.st_mode) || file.st_uid != Process.myUid() ||
                    (file.st_mode & 0777) != 0600 || file.st_nlink != 1 || file.st_size < 2 || file.st_size > 2048) return null;
            try (InputStream input = new FileInputStream(descriptor); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                descriptor = null;
                byte[] buffer = new byte[512]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > 2048) return null;
                    output.write(buffer, 0, count);
                }
                return new BetaLiveSessionConfig(new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8)));
            }
        } catch (Exception | LinkageError error) { return null; }
        finally { if (descriptor != null) try { Os.close(descriptor); } catch (Exception ignored) { } }
    }
}
