package no.pecori.sonder;

import java.io.File;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Narrow plugin capabilities while unbundled live content is active. */
public final class BetaLiveNetworkPolicy {
    private static final Set<String> LISTENERS = set("addListener", "removeListener", "removeAllListeners");
    private static final Set<String> APP = set("getInfo", "getState", "minimizeApp");
    private static final Set<String> STATUS = set("setStyle", "setBackgroundColor", "show", "hide", "getInfo");
    private static final Set<String> PREFERENCES = set("get", "set", "remove", "keys", "clear");
    private static final Set<String> FILESYSTEM = set("mkdir", "stat", "getUri", "deleteFile", "writeFile", "readFile", "downloadFile");
    private static final Set<String> AUDIO = set("load", "play", "pause", "seek", "setPlaybackRate", "setSleep", "getCheckpoint",
            "clearCheckpoint", "noteProgress", "setMetadata", "getStatus");

    private BetaLiveNetworkPolicy() {}

    private static Set<String> set(String... values) { return new HashSet<>(Arrays.asList(values)); }

    public static boolean allows(String plugin, String method, String url, String artwork, File files, File cache) {
        if (plugin == null || method == null) return false;
        boolean listener = LISTENERS.contains(method);
        switch (plugin) {
            case "App": return listener || APP.contains(method);
            case "StatusBar": return listener || STATUS.contains(method);
            case "Preferences": return listener || PREFERENCES.contains(method);
            case "Filesystem": return listener || FILESYSTEM.contains(method);
            case "SonderAudio": return listener || AUDIO.contains(method);
            default: return false;
        }
    }
}
