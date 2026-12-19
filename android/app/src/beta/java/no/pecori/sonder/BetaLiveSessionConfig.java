package no.pecori.sonder;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.File;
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
        File file = new File(context.getApplicationInfo().dataDir, "files/sonder-beta-live.json");
        if (!file.isFile() || file.length() < 2 || file.length() > 2048) return null;
        try (InputStream input = new FileInputStream(file); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[512]; int count;
            while ((count = input.read(buffer)) != -1) {
                if (output.size() + count > 2048) return null;
                output.write(buffer, 0, count);
            }
            return new BetaLiveSessionConfig(new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8)));
        } catch (Exception error) { return null; }
    }
}
