package no.pecori.sonder;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import org.junit.Test;

public class BetaLiveNetworkPolicyTest {
    private final File files = new File("/fixture/files");
    private final File cache = new File("/fixture/cache");

    private boolean allowed(String plugin, String method, String url, String artwork) {
        return BetaLiveNetworkPolicy.allows(plugin, method, url, artwork, files, cache);
    }

    @Test
    public void deniesNativeHttpFilesystemDownloadsAndRemoteAudio() {
        assertFalse(allowed("CapacitorHttp", "get", "http://127.0.0.1:9999/", null));
        assertFalse(allowed("CapacitorHttp", "post", "https://example.invalid/", null));
        assertFalse(allowed("Filesystem", "downloadFile", "http://127.0.0.1:9999/", null));
        assertFalse(allowed("SonderAudio", "load", "http://127.0.0.1:9999/", null));
        assertFalse(allowed("SonderAudio", "load", "https://example.invalid/", null));
        assertFalse(allowed("SonderAudio", "setMetadata", null, "https://example.invalid/art"));
        assertFalse(allowed("UnknownPlugin", "request", null, null));
    }

    @Test
    public void preservesRequiredBridgeWithoutExposingBundledFilesOrAudio() {
        assertTrue(allowed("App", "getInfo", null, null));
        assertTrue(allowed("App", "minimizeApp", null, null));
        assertTrue(allowed("Preferences", "get", null, null));
        assertFalse(allowed("Filesystem", "readFile", null, null));
        assertFalse(allowed("SonderAudio", "load", "file:///fixture/files/audio.wav", null));
        assertFalse(allowed("SonderAudio", "setMetadata", null, "file:///fixture/cache/art.png"));
        assertFalse(allowed("SonderAudio", "load", "file:///fixture/files/../../outside.wav", null));
        assertFalse(allowed("SonderAudio", "load", "content://untrusted/audio", null));
        assertFalse(allowed("App", "openUrl", "https://example.invalid/", null));
    }
}
