package no.pecori.sonder;

import static org.junit.Assert.*;
import org.junit.Test;

public class BetaLiveSessionFileTest {
    @Test public void onlyPrivateRelativeSessionNamesAreAccepted() {
        assertTrue(BetaLiveSessionFile.validTarget(".sonder-beta-live-0123456789abcdef"));
        for (String value : new String[]{null, "", "../.sonder-beta-live-0123456789abcdef",
                "/.sonder-beta-live-0123456789abcdef", ".sonder-beta-live-0123456789ABCDEF",
                ".sonder-beta-live-0123456789abcdef/child", "sonder-beta-live-0123456789abcdef",
                ".sonder-beta-live-0123456789abcdef0"}) {
            assertFalse(BetaLiveSessionFile.validTarget(value));
        }
    }
}
