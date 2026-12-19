package no.pecori.sonder;

import static org.junit.Assert.*;
import java.io.File;
import org.junit.Test;

public class BetaLiveAudioAccessTest {
    @Test public void controllersCannotReplaceMediaWhileTrustedControlsRemainAvailable() {
        assertTrue(BetaLiveAudioAccess.accepts(123, 123, false));
        assertTrue(BetaLiveAudioAccess.accepts(456, 123, true));
        assertFalse(BetaLiveAudioAccess.accepts(456, 123, false));
        // Another process of the same app can forge the connection hint.
        assertFalse(BetaLiveAudioAccess.mayLoad(123, 123, true));
        assertFalse(BetaLiveAudioAccess.mayLoad(123, 123, false));
        assertFalse(BetaLiveAudioAccess.mayLoad(456, 123, true));
    }

    @Test public void playbackNeverEscapesTheSessionOrDisposableMediaRelay() throws Exception {
        File root = new File(System.getProperty("java.io.tmpdir"), "synthetic-live-audio").getCanonicalFile();
        assertTrue(BetaLiveAudioAccess.mediaUri(root, new File(root, "chapter.wav").toURI().toString(), 41000));
        assertTrue(BetaLiveAudioAccess.mediaUri(root, "http://127.0.0.1:41000/api/media/chapter?source=server", 41000));
        assertFalse(BetaLiveAudioAccess.mediaUri(root, "http://127.0.0.1:41001/api/media/chapter", 41000));
        assertFalse(BetaLiveAudioAccess.mediaUri(root, "http://example.test:41000/api/media/chapter", 41000));
        assertFalse(BetaLiveAudioAccess.mediaUri(root, "http://127.0.0.1:41000/api/other", 41000));
        assertFalse(BetaLiveAudioAccess.mediaUri(root, "http://127.0.0.1:41000/api/media/%2e%2e/secret", 41000));
        assertFalse(BetaLiveAudioAccess.mediaUri(root, new File(root.getParentFile(), "bundled-secret").toURI().toString(), 41000));
    }
}
