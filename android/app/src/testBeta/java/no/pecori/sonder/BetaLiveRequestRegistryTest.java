package no.pecori.sonder;

import static org.junit.Assert.*;
import java.net.HttpURLConnection;
import java.net.URL;
import org.junit.Test;

public class BetaLiveRequestRegistryTest {
    private static final String ID = "a".repeat(32);
    private static final class Connection extends HttpURLConnection {
        boolean disconnected;
        Connection() throws Exception { super(new URL("http://127.0.0.1/")); }
        @Override public void disconnect() { disconnected = true; }
        @Override public boolean usingProxy() { return false; }
        @Override public void connect() { }
    }

    @Test public void cancelDisconnectsOnlyTheMatchingRequest() throws Exception {
        BetaLiveRequestRegistry registry = new BetaLiveRequestRegistry();
        Connection one = new Connection(), other = new Connection();
        assertTrue(registry.register(ID, one));
        assertTrue(registry.register("b".repeat(32), other));
        registry.cancel(ID);
        assertTrue(one.disconnected);
        assertFalse(other.disconnected);
        registry.close();
        assertTrue(other.disconnected);
    }

    @Test public void cancellationBeforeRegistrationCannotStartAndDuplicateIdsFail() throws Exception {
        BetaLiveRequestRegistry registry = new BetaLiveRequestRegistry();
        registry.cancel(ID);
        assertFalse(registry.register(ID, new Connection()));
        assertTrue(registry.register("b".repeat(32), new Connection()));
        assertFalse(registry.register("b".repeat(32), new Connection()));
        assertFalse(registry.register("bad", new Connection()));
        registry.close();
        assertFalse(registry.register("c".repeat(32), new Connection()));
    }
}
