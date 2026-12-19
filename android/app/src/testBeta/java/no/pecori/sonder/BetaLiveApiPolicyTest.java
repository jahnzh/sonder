package no.pecori.sonder;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import org.junit.Test;

public class BetaLiveApiPolicyTest {
    @Test public void permitsOnlyRelativeFixtureApiPaths() {
        assertTrue(BetaLiveApiPolicy.allows("POST", "/api/auth/login"));
        assertTrue(BetaLiveApiPolicy.allows("GET", "/api/beta/check?user=fixture"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "http://127.0.0.1:9/api/auth/status"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "//127.0.0.1/api/auth/status"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/other"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/../other"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/./other"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/%2e%2e/other"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/%252e%252e/other"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/%2fother"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/%5cother"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/auth#fragment"));
        assertFalse(BetaLiveApiPolicy.allows("CONNECT", "/api/auth"));
        assertFalse(BetaLiveApiPolicy.allows("GET", "/api/" + "a".repeat(4096)));
    }
}
