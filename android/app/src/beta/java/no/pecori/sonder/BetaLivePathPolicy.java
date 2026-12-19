package no.pecori.sonder;

import java.io.File;
import java.io.IOException;
import java.net.URI;

/** Bound live storage and native network requests to this disposable session. */
public final class BetaLivePathPolicy {
    private BetaLivePathPolicy() {}

    public static boolean relativePath(String path) {
        if (path == null || path.isEmpty() || path.length() > 1024 || path.startsWith("/")
                || !path.matches("[A-Za-z0-9._/-]+")) return false;
        for (String part : path.split("/", -1)) if (part.isEmpty() || part.equals(".") || part.equals("..")) return false;
        return true;
    }

    public static boolean insideSession(File root, String absolutePath) {
        if (root == null || absolutePath == null || absolutePath.length() > 4096) return false;
        File target = new File(absolutePath);
        if (!target.isAbsolute()) return false;
        try {
            String base = root.getCanonicalPath();
            String resolved = target.getCanonicalPath();
            return resolved.startsWith(base + File.separator);
        } catch (IOException | SecurityException error) { return false; }
    }

    public static boolean sessionFileUri(File root, String url) {
        if (url == null || url.length() > 4096) return false;
        try {
            URI uri = new URI(url);
            return "file".equals(uri.getScheme()) && uri.getRawAuthority() == null && uri.getRawQuery() == null
                    && uri.getRawFragment() == null && insideSession(root, uri.getPath());
        } catch (Exception error) { return false; }
    }

    /** The app may navigate by fragment while the verified revision stays loaded. */
    public static boolean liveDocument(String url, long revision) {
        if (url == null || revision < 0) return false;
        try {
            URI uri = new URI(url);
            return "https".equals(uri.getScheme()) && "localhost".equals(uri.getHost()) && uri.getUserInfo() == null
                    && (uri.getPort() == -1 || uri.getPort() == 443) && "/".equals(uri.getRawPath())
                    && ("__sonder_beta_revision=" + revision).equals(uri.getRawQuery());
        } catch (Exception error) { return false; }
    }

    /** Return the safe relative API resource for an app-origin URL, else null. */
    public static String apiResource(String url) {
        if (url == null || url.length() > 4096) return null;
        try {
            URI uri = new URI(url);
            if (!"https".equals(uri.getScheme()) || !"localhost".equals(uri.getHost()) || uri.getUserInfo() != null
                    || (uri.getPort() != -1 && uri.getPort() != 443) || uri.getFragment() != null) return null;
            String rawPath = uri.getRawPath();
            if (rawPath == null) return null;
            String resource = rawPath + (uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery());
            return BetaLiveApiPolicy.allows("GET", resource) ? resource : null;
        } catch (Exception error) { return null; }
    }
}
