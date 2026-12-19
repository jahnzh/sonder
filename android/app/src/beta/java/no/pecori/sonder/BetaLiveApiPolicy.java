package no.pecori.sonder;

import java.net.URI;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Only relative API requests may enter the capability-authenticated fixture bridge. */
public final class BetaLiveApiPolicy {
    private static final Set<String> METHODS = new HashSet<>(Arrays.asList("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"));
    private BetaLiveApiPolicy() {}

    public static boolean allows(String method, String path) {
        if (!METHODS.contains(method) || path == null || path.length() > 4096) return false;
        try {
            URI parsed = new URI(path);
            String rawPath = parsed.getRawPath();
            if (parsed.isAbsolute() || parsed.getRawAuthority() != null || parsed.getFragment() != null
                    || rawPath == null || !(rawPath.equals("/api") || rawPath.startsWith("/api/"))
                    || rawPath.startsWith("//") || rawPath.contains("\\") || rawPath.matches("(?i).*%(?:2e|2f|5c|25).*")) return false;
            for (String part : rawPath.split("/", -1)) if (part.equals(".") || part.equals("..")) return false;
            return true;
        } catch (Exception error) { return false; }
    }
}
