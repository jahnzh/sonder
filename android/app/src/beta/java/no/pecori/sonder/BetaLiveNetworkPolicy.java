package no.pecori.sonder;

import java.io.File;
import java.net.URI;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Narrow plugin capabilities while unbundled live content is active. */
public final class BetaLiveNetworkPolicy {
    private static final Set<String> LISTENERS = set("addListener", "removeListener", "removeAllListeners");
    private static final Set<String> APP = set("getInfo", "getState");
    private static final Set<String> STATUS = set("setStyle", "setBackgroundColor", "show", "hide", "getInfo");
    private static final Set<String> PREFERENCES = set("get", "set", "remove", "keys", "clear");
    private static final Set<String> FILESYSTEM = set("readFile", "readFileInChunks", "writeFile", "appendFile",
        "deleteFile", "mkdir", "rmdir", "readdir", "getUri", "stat", "rename", "copy");
    private static final Set<String> AUDIO = set("load", "play", "pause", "seek", "setPlaybackRate", "setSleep",
        "getCheckpoint", "clearCheckpoint", "noteProgress", "setMetadata", "getStatus");

    private BetaLiveNetworkPolicy() {}

    private static Set<String> set(String... values) { return new HashSet<>(Arrays.asList(values)); }

    private static boolean privateFile(String value, File files, File cache) {
        if (value == null || value.isEmpty() || files == null || cache == null) return false;
        try {
            URI uri = new URI(value);
            if (!"file".equalsIgnoreCase(uri.getScheme()) || uri.getAuthority() != null || uri.getQuery() != null || uri.getFragment() != null) return false;
            String target = new File(uri).getCanonicalPath();
            String filesPath = files.getCanonicalPath();
            String cachePath = cache.getCanonicalPath();
            return target.startsWith(filesPath + File.separator) || target.startsWith(cachePath + File.separator);
        } catch (Exception error) { return false; }
    }

    public static boolean allows(String plugin, String method, String url, String artwork, File files, File cache) {
        if (plugin == null || method == null) return false;
        boolean listener = LISTENERS.contains(method);
        switch (plugin) {
            case "App": return listener || APP.contains(method);
            case "StatusBar": return listener || STATUS.contains(method);
            case "Preferences": return listener || PREFERENCES.contains(method);
            case "Filesystem": return listener || FILESYSTEM.contains(method);
            case "SonderAudio":
                if (!listener && !AUDIO.contains(method)) return false;
                if ("load".equals(method) && !privateFile(url, files, cache)) return false;
                return artwork == null || artwork.isEmpty() || privateFile(artwork, files, cache);
            default: return false;
        }
    }
}
