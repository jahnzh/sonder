package no.pecori.sonder;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.net.URL;
import java.security.MessageDigest;
import javax.net.ssl.HttpsURLConnection;

/** A private, authenticated download; Android's installer verifies the APK signature again. */
final class NativeAppUpdate {
    private static final long MAX_SIZE = 500L * 1024 * 1024;
    private NativeAppUpdate() {}

    static String channel(String packageName) throws Exception {
        if ("no.pecori.sonder".equals(packageName)) return "stable";
        if ("no.pecori.sonder.beta".equals(packageName)) return "beta";
        throw new Exception("This Android package does not have an update channel.");
    }

    @SuppressWarnings("deprecation")
    static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Signature[] signers(PackageInfo info) {
        if (Build.VERSION.SDK_INT >= 28) {
            return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        }
        return info.signatures;
    }

    @SuppressWarnings("deprecation")
    static void verify(Context context, File apk, String expectedChannel, long expectedVersion) throws Exception {
        PackageManager pm = context.getPackageManager();
        String packageName = context.getPackageName();
        if (!channel(packageName).equals(expectedChannel)) throw new Exception("The update is for a different channel.");
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = pm.getPackageInfo(packageName, flags);
        PackageInfo candidate = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (candidate == null || !packageName.equals(candidate.packageName)) throw new Exception("The update has a different package.");
        if (expectedVersion <= version(installed) || version(candidate) != expectedVersion)
            throw new Exception("The update is not a newer version of this app.");
        Signature[] existing = signers(installed), replacement = signers(candidate);
        if (existing == null || replacement == null || existing.length != 1 || replacement.length != 1 || !existing[0].equals(replacement[0]))
            throw new Exception("The update was signed by a different key.");
    }

    static class Superseded extends Exception {
        Superseded() { super("This update was replaced. Check for the latest update."); }
    }

    /** No arbitrary URLs or redirects receive the bearer credential. HTTPS is required. */
    static File download(Context context, String origin, String token, String requestedChannel,
                         String digest, long size, long versionCode) throws Exception {
        String actualChannel = channel(context.getPackageName());
        if (!actualChannel.equals(requestedChannel)) throw new Exception("The update is for a different channel.");
        if (digest == null || !digest.matches("[a-f0-9]{64}") || size < 1 || size > MAX_SIZE ||
                versionCode < 1 || versionCode > 2100000000L) throw new Exception("The update information is invalid.");
        if (token == null || !token.matches("[\\x21-\\x7e]{1,512}")) throw new Exception("Sign in before downloading an update.");
        URI base;
        try { base = new URI(origin); } catch (Exception error) { throw new Exception("The server address is invalid."); }
        if (!"https".equalsIgnoreCase(base.getScheme()) || base.getHost() == null || base.getUserInfo() != null ||
                base.getRawQuery() != null || base.getRawFragment() != null ||
                (base.getRawPath() != null && !base.getRawPath().isEmpty() && !"/".equals(base.getRawPath())))
            throw new Exception("Updates require the configured HTTPS server.");
        String endpoint = "/api/app/android/updates/" + actualChannel + "/" + digest + ".apk";
        URL url = new URL(base.getScheme(), base.getHost(), base.getPort(), endpoint);
        File directory = new File(context.getCacheDir(), "android-updates");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new Exception("Could not prepare the update download.");
        File output = File.createTempFile("update-", ".apk", directory);
        HttpsURLConnection connection = null;
        boolean accepted = false;
        try {
            connection = (HttpsURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(45000);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept-Encoding", "identity");
            int status = connection.getResponseCode();
            if (status == 404 || status == 410) throw new Superseded();
            if (status != 200) throw new Exception("The server could not provide the update. Try again.");
            long length = connection.getContentLength();
            if (length != -1 && length != size) throw new Exception("The update download has the wrong size.");
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            long received = 0;
            try (InputStream input = connection.getInputStream(); FileOutputStream out = new FileOutputStream(output)) {
                byte[] buffer = new byte[65536];
                for (int count; (count = input.read(buffer)) != -1;) {
                    received += count;
                    if (received > size) throw new Exception("The update download has the wrong size.");
                    hash.update(buffer, 0, count);
                    out.write(buffer, 0, count);
                }
                out.getFD().sync();
            }
            StringBuilder actual = new StringBuilder();
            for (byte b : hash.digest()) actual.append(String.format(java.util.Locale.ROOT, "%02x", b & 0xff));
            if (received != size || !digest.equals(actual.toString())) throw new Exception("The update download failed its integrity check.");
            verify(context, output, actualChannel, versionCode);
            accepted = true;
            return output;
        } finally {
            if (connection != null) connection.disconnect();
            if (!accepted) output.delete();
        }
    }
}
