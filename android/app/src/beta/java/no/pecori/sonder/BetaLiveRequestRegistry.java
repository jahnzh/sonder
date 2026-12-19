package no.pecori.sonder;

import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

/** Only the originating live session can cancel its bounded, disposable requests. */
public final class BetaLiveRequestRegistry implements AutoCloseable {
    private final Map<String, HttpURLConnection> active = new HashMap<>();
    private final LinkedHashMap<String, Boolean> canceled = new LinkedHashMap<>();
    private boolean closed;

    private static boolean valid(String id) { return id != null && id.matches("[a-f0-9]{32}"); }

    public synchronized boolean register(String id, HttpURLConnection connection) {
        if (!valid(id) || connection == null || closed || active.size() >= 64 || active.containsKey(id)
                || canceled.remove(id) != null) return false;
        active.put(id, connection);
        return true;
    }

    public void cancel(String id) {
        if (!valid(id)) return;
        HttpURLConnection connection;
        synchronized (this) {
            if (closed) return;
            connection = active.remove(id);
            canceled.put(id, Boolean.TRUE);
            while (canceled.size() > 512) canceled.remove(canceled.keySet().iterator().next());
        }
        if (connection != null) connection.disconnect();
    }

    public synchronized boolean active(String id, HttpURLConnection connection) {
        return !closed && active.get(id) == connection;
    }

    public synchronized void finish(String id, HttpURLConnection connection) {
        if (active.get(id) == connection) active.remove(id);
        canceled.remove(id);
    }

    @Override public void close() {
        ArrayList<HttpURLConnection> connections;
        synchronized (this) {
            closed = true; connections = new ArrayList<>(active.values()); active.clear(); canceled.clear();
        }
        for (HttpURLConnection connection : connections) connection.disconnect();
    }
}
