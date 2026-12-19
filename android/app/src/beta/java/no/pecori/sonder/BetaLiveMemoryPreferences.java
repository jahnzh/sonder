package no.pecori.sonder;

import android.content.SharedPreferences;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** Process-local SharedPreferences for the isolated live activity and application. */
public final class BetaLiveMemoryPreferences implements SharedPreferences {
    private static final Object REMOVED = new Object();
    private static final Map<String, BetaLiveMemoryPreferences> STORES = new ConcurrentHashMap<>();
    private final Map<String, Object> values = new HashMap<>();
    private final Set<OnSharedPreferenceChangeListener> listeners = new HashSet<>();

    private BetaLiveMemoryPreferences() {}

    public static SharedPreferences named(String name) {
        if (name == null) throw new IllegalArgumentException("A preference name is required");
        return STORES.computeIfAbsent(name, ignored -> new BetaLiveMemoryPreferences());
    }

    @Override public synchronized Map<String, ?> getAll() {
        Map<String, Object> copy = new HashMap<>();
        for (Map.Entry<String, Object> entry : values.entrySet()) copy.put(entry.getKey(), copyValue(entry.getValue()));
        return Collections.unmodifiableMap(copy);
    }
    private static Object copyValue(Object value) {
        return value instanceof Set ? new HashSet<>((Set<?>) value) : value;
    }
    @Override public synchronized String getString(String key, String fallback) {
        Object value = values.get(key); return value == null ? fallback : (String) value;
    }
    @SuppressWarnings("unchecked")
    @Override public synchronized Set<String> getStringSet(String key, Set<String> fallback) {
        Object value = values.get(key); return value == null ? fallback : new HashSet<>((Set<String>) value);
    }
    @Override public synchronized int getInt(String key, int fallback) {
        Object value = values.get(key); return value == null ? fallback : (Integer) value;
    }
    @Override public synchronized long getLong(String key, long fallback) {
        Object value = values.get(key); return value == null ? fallback : (Long) value;
    }
    @Override public synchronized float getFloat(String key, float fallback) {
        Object value = values.get(key); return value == null ? fallback : (Float) value;
    }
    @Override public synchronized boolean getBoolean(String key, boolean fallback) {
        Object value = values.get(key); return value == null ? fallback : (Boolean) value;
    }
    @Override public synchronized boolean contains(String key) { return values.containsKey(key); }
    @Override public Editor edit() { return new MemoryEditor(); }
    @Override public synchronized void registerOnSharedPreferenceChangeListener(OnSharedPreferenceChangeListener listener) {
        if (listener != null) listeners.add(listener);
    }
    @Override public synchronized void unregisterOnSharedPreferenceChangeListener(OnSharedPreferenceChangeListener listener) {
        listeners.remove(listener);
    }

    private final class MemoryEditor implements Editor {
        private final Map<String, Object> changes = new HashMap<>();
        private boolean clear;
        @Override public Editor putString(String key, String value) { changes.put(key, value == null ? REMOVED : value); return this; }
        @Override public Editor putStringSet(String key, Set<String> value) { changes.put(key, value == null ? REMOVED : new HashSet<>(value)); return this; }
        @Override public Editor putInt(String key, int value) { changes.put(key, value); return this; }
        @Override public Editor putLong(String key, long value) { changes.put(key, value); return this; }
        @Override public Editor putFloat(String key, float value) { changes.put(key, value); return this; }
        @Override public Editor putBoolean(String key, boolean value) { changes.put(key, value); return this; }
        @Override public Editor remove(String key) { changes.put(key, REMOVED); return this; }
        @Override public Editor clear() { clear = true; return this; }
        @Override public void apply() { commit(); }
        @Override public boolean commit() {
            Set<String> changed = new HashSet<>();
            Set<OnSharedPreferenceChangeListener> notify;
            synchronized (BetaLiveMemoryPreferences.this) {
                if (clear) { changed.addAll(values.keySet()); values.clear(); }
                for (Map.Entry<String, Object> entry : changes.entrySet()) {
                    String key = entry.getKey(); Object value = entry.getValue();
                    if (value == REMOVED) {
                        if (values.containsKey(key)) { values.remove(key); changed.add(key); }
                    } else if (!value.equals(values.get(key))) {
                        values.put(key, copyValue(value)); changed.add(key);
                    }
                }
                changes.clear();
                clear = false;
                notify = new HashSet<>(listeners);
            }
            for (String key : changed) for (OnSharedPreferenceChangeListener listener : notify) {
                listener.onSharedPreferenceChanged(BetaLiveMemoryPreferences.this, key);
            }
            return true;
        }
    }
}
