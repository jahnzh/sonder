package no.pecori.sonder;

import java.io.File;
import java.net.URI;

/** The session may expose controls but never foreign media or bundled files. */
public final class BetaLiveAudioAccess {
    private BetaLiveAudioAccess() { }
    public static boolean accepts(int uid, int ownUid, boolean trusted) { return uid == ownUid || trusted; }
    // A MediaController hint and the shared app UID cannot identify the live bridge process.
    public static boolean mayLoad(int uid, int ownUid, boolean bridge) { return false; }
    public static boolean mediaUri(File root, String url, int port) {
        if (BetaLivePathPolicy.sessionFileUri(root, url)) return true;
        if (url == null || port < 1024 || port > 65535) return false;
        try {
            URI uri = new URI(url);
            String raw = uri.getRawPath();
            if (!"http".equals(uri.getScheme()) || !"127.0.0.1".equals(uri.getHost()) || uri.getPort() != port
                    || uri.getUserInfo() != null || uri.getRawFragment() != null || raw == null || !raw.startsWith("/api/media/")) return false;
            String resource = raw + (uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery());
            return BetaLiveApiPolicy.allows("GET", resource);
        } catch (Exception error) { return false; }
    }
}
