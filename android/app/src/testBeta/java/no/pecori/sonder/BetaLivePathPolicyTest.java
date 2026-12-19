package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import org.junit.Test;

public class BetaLivePathPolicyTest {
    @Test public void liveRevisionAllowsOnlyTheSameDocumentAndItsNavigationFragment() {
        assertTrue(BetaLivePathPolicy.liveDocument("https://localhost/?__sonder_beta_revision=7", 7));
        assertTrue(BetaLivePathPolicy.liveDocument("https://localhost/?__sonder_beta_revision=7#library", 7));
        assertFalse(BetaLivePathPolicy.liveDocument("https://localhost/?__sonder_beta_revision=8#library", 7));
        assertFalse(BetaLivePathPolicy.liveDocument("https://localhost/other?__sonder_beta_revision=7", 7));
        assertFalse(BetaLivePathPolicy.liveDocument("https://other/?__sonder_beta_revision=7", 7));
        assertFalse(BetaLivePathPolicy.liveDocument("https://localhost/?__sonder_beta_revision=7&extra=1", 7));
    }
    @Test public void rejectsTraversalAndAbsoluteDevicePaths() {
        assertTrue(BetaLivePathPolicy.relativePath("sonder-audio/fixture_123.audio"));
        assertFalse(BetaLivePathPolicy.relativePath("../bundled-token"));
        assertFalse(BetaLivePathPolicy.relativePath("a/../bundled-token"));
        assertFalse(BetaLivePathPolicy.relativePath("a//file"));
        assertFalse(BetaLivePathPolicy.relativePath("/data/user/0/bundled"));
        assertFalse(BetaLivePathPolicy.relativePath("file:///bundled"));
        assertFalse(BetaLivePathPolicy.relativePath("a/%2e%2e/bundled"));
        assertFalse(BetaLivePathPolicy.relativePath("a\\\\bundled"));
    }

    @Test public void admitsOnlyFilesInsideTheOwnedSessionEvenThroughSymlinks() throws Exception {
        Path owned = Files.createTempDirectory("sonder-live-policy-");
        try {
            Path session = Files.createDirectory(owned.resolve("session"));
            Path bundled = Files.write(owned.resolve("bundled-file"), new byte[] { 1 });
            Path saved = Files.write(session.resolve("saved-file"), new byte[] { 2 });
            Path link = Files.createSymbolicLink(session.resolve("link"), bundled);
            assertTrue(BetaLivePathPolicy.insideSession(session.toFile(), saved.toString()));
            assertTrue(BetaLivePathPolicy.sessionFileUri(session.toFile(), saved.toUri().toString()));
            assertFalse(BetaLivePathPolicy.sessionFileUri(session.toFile(), bundled.toUri().toString()));
            assertFalse(BetaLivePathPolicy.sessionFileUri(session.toFile(), "content://untrusted/file"));
            assertFalse(BetaLivePathPolicy.insideSession(session.toFile(), bundled.toString()));
            assertFalse(BetaLivePathPolicy.insideSession(session.toFile(), link.toString()));
            assertFalse(BetaLivePathPolicy.insideSession(session.toFile(), session.toString()));
        } finally {
            try (java.util.stream.Stream<Path> paths = Files.walk(owned)) {
                paths.sorted(Comparator.reverseOrder()).map(Path::toFile).forEach(File::delete);
            }
        }
    }

    @Test public void admitsOnlyTheDisposableApiOriginAndPath() {
        assertEquals("/api/media/fixture-track?source=server", BetaLivePathPolicy.apiResource("https://localhost/api/media/fixture-track?source=server"));
        assertNull(BetaLivePathPolicy.apiResource("http://127.0.0.1:9/api/media/fixture-track"));
        assertNull(BetaLivePathPolicy.apiResource("https://outside.invalid/api/media/fixture-track"));
        assertNull(BetaLivePathPolicy.apiResource("https://localhost.evil.invalid/api/media/fixture-track"));
        assertNull(BetaLivePathPolicy.apiResource("https://localhost/api/%2e%2e/secrets"));
        assertNull(BetaLivePathPolicy.apiResource("https://localhost/_capacitor_file_/data"));
        assertNull(BetaLivePathPolicy.apiResource("https://user@localhost/api/media/fixture-track"));
    }
}
