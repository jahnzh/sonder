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
    public void deniesUnrestrictedNativeHttpAndUnknownMethods() {
        assertFalse(allowed("CapacitorHttp", "get", "http://127.0.0.1:9999/", null));
        assertFalse(allowed("CapacitorHttp", "post", "https://example.invalid/", null));
        assertFalse(allowed("Filesystem", "rename", null, null));
        assertFalse(allowed("SonderAudio", "unknown", null, null));
        assertFalse(allowed("UnknownPlugin", "request", null, null));
    }

    @Test
    public void permitsOnlyTheSessionScopedPluginsAndSafeAppOperations() {
        assertTrue(allowed("App", "getInfo", null, null));
        assertTrue(allowed("App", "minimizeApp", null, null));
        assertTrue(allowed("Preferences", "get", null, null));
        assertTrue(allowed("Filesystem", "readFile", null, null));
        assertTrue(allowed("Filesystem", "downloadFile", null, null));
        assertTrue(allowed("SonderAudio", "load", null, null));
        assertTrue(allowed("SonderAudio", "play", null, null));
        assertFalse(allowed("App", "openUrl", "https://example.invalid/", null));
    }

}
